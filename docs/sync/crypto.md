# Cilica end-to-end encryption: format v1

What `crates/crypto` implements and every client (desktop, web editor through WASM, task runner) relies on. The server never runs this code and can't open anything it produces, except the task runner (`docs/proposals/server-plan.md` §12), which opens task keys sealed to it and signs the results it writes back.

The goals and key hierarchy are in the server plan, §6. This document fixes the exact constructions and byte layouts so every build agrees byte for byte.

## Primitives

| Use                                      | Primitive                                                                                                  | Rust crate                |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------- |
| Symmetric encryption                     | XChaCha20-Poly1305 (24-byte random nonce)                                                                  | `chacha20poly1305`        |
| Large blobs                              | STREAM (big-endian 32-bit counter, as `aead-stream`'s `StreamBE32`) over XChaCha20-Poly1305, 64 KiB chunks | `chacha20poly1305`        |
| Public-key encryption (key wrapping)     | HPKE base mode, RFC 9180: DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20-Poly1305                       | `hpke`                    |
| Signatures                               | Ed25519, verified with `verify_strict`                                                                     | `ed25519-dalek`           |
| Key derivation from high-entropy secrets | HKDF-SHA256                                                                                                | `hkdf`, `sha2`            |
| Randomness                               | OS CSPRNG (`getrandom` 0.4; its `wasm_js` feature on `wasm32-unknown-unknown`)                             | `rand_core` / `getrandom` |

These are the primitives libsodium offers, used through audited pure-Rust crates so the same code builds natively and for `wasm32-unknown-unknown`. Secret key material is held in types that zeroize on drop and never implement `Debug` with their bytes.

## Identifiers

Accounts, devices, spaces, documents, records, blobs, links, invites and tasks are identified by UUIDs, encoded as 16 raw bytes inside every binary layout below. An epoch is a `u32`, big-endian, starting at 0 and counting up with each rotation. All integers are big-endian.

X25519 secrets are 32 random bytes, clamped when used (RFC 7748). Public keys are rejected when they can't be trusted: Ed25519 keys that don't decode or have small order, and X25519 keys of low order. Every HPKE seal below is base mode with empty AAD; the context is bound through `info`.

## Keys

| Key                    | Type                                          | Created by                           | Stored on the server as                                                                     |
| ---------------------- | --------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------- |
| Account signing key    | Ed25519                                       | First device                         | Public half in the key directory                                                            |
| Account encryption key | X25519                                        | First device                         | Public half in the key directory                                                            |
| Device signing key     | Ed25519                                       | Each device                          | Public half in the device certificate                                                       |
| Device encryption key  | X25519                                        | Each device                          | Public half in the device certificate                                                       |
| Space key              | 32 random bytes, one per epoch                | Space owner (or any editor rotating) | Wrapped per member, and chained to the previous epoch                                       |
| Blob key               | 32 random bytes                               | Uploading device                     | Only inside the encrypted record that references the blob                                   |
| Recovery secret        | 32 random bytes                               | First device                         | Never. Shown once to the person                                                             |
| Link secret            | 32 random bytes                               | Owner's device                       | Never in the clear. Lives in the URL fragment; sealed under the space key for members (§16) |
| Record-id key          | HKDF-Extract of the generation-0 account keys | First device                         | Never. Every device holds it in its bundle (§15)                                            |
| Password key           | X25519 derived from the OPAQUE export key     | The device that turns it on          | Public half in its certificate (§20); the server never sees the password or the export key |

## Constructions

Every construction binds a **context** so a ciphertext or signature made for one purpose can't be replayed as another. Context strings are ASCII, start with `cilica/`, and end with a version.

### 1. Device certificate

The account signing key signs:

```
"cilica/device-cert/v1" || account_id(16) || device_id(16) || device_sign_pk(32) || device_enc_pk(32) || created_at_ms(u64)
```

and the certificate is encoded as those fields followed by the signature: `account_id(16) || device_id(16) || device_sign_pk(32) || device_enc_pk(32) || created_at_ms(u64) || signature(64)`, 168 bytes.

Clients trust a device's keys only through a certificate that verifies under the account signing key they have pinned for that account.

### 2. Account keys to a device

Version 2 (current) seals the account's **bundle** (§15) instead of the bare keys, with `info = "cilica/account-keys/v2" || account_id || device_id`. Openers try v2, then v1 (which is the bare keys of generation 0). Version 1 is described here:

When a rotation (§15) hands the account's keys to one of its other devices, the rotating device HPKE-seals to that device's encryption key:

- `info = "cilica/account-keys/v1" || account_id || device_id`
- plaintext = `account_sign_seed(32) || account_enc_secret(32)`
- output: `enc(32) || ciphertext`

The sending device only seals to a device whose certificate its account key signed. HPKE base mode doesn't authenticate the sender, so the receiving device checks that the public keys derived from the opened secrets are the account's published (or pinned) keys, and rejects them otherwise. The same check applies after opening the recovery and vault wraps.

### 3. Recovery wrap

Version 2 (current, the server's `recoveryVersion: 2`) seals the bundle to a key the recovery secret derives, so it can be made again after a rotation without the recovery key: `recovery_kem_secret = HKDF-SHA256(ikm = recovery_secret, salt = account_id, info = "cilica/recovery-kem/v1")`, its X25519 public key is the **recovery public key**, and the wrap is an HPKE seal to it with `info = "cilica/recovery/v2" || account_id`, plaintext the bundle (§15). Openers tell the versions apart by length (v1 is 104 bytes). A v1 wrap only ever holds generation 0. Version 1 is described here:

- `wrap_key = HKDF-SHA256(ikm = recovery_secret, salt = account_id, info = "cilica/recovery/v1")`
- XChaCha20-Poly1305 over the same 64-byte plaintext as §2, `aad = "cilica/recovery/v1" || account_id`
- output: `nonce(24) || ciphertext`

The recovery secret is shown to the person as Crockford base32 (`0123456789ABCDEFGHJKMNPQRSTVWXYZ`), read most significant bit first: 52 symbols for the 256 bits of the secret (the last symbol padded with 4 zero bits), then 4 checksum symbols for the first 20 bits of SHA-256 of the secret. The 56 symbols are printed in 14 groups of four joined by hyphens, so a typo is caught before any network request. When reading one back, case, hyphens and whitespace are ignored, `I` and `L` read as `1` and `O` as `0`, and anything else outside the alphabet, the wrong length, non-zero padding bits or a checksum mismatch is rejected.

### 4. Space key wrap for a member

The granting device HPKE-seals the space key to the member's **account** encryption key:

- `info = "cilica/space-key/v1" || space_id || epoch || member_account_id`
- output: `enc(32) || ciphertext`

and signs, with its device signing key:

```
"cilica/space-grant/v1" || space_id || epoch || member_account_id || role(u8) || granter_device_id || sha256(enc || ciphertext)
```

The grant is encoded as `space_id(16) || epoch(u32) || member_account_id(16) || role(u8) || granter_device_id(16) || enc(32) || ciphertext(48) || signature(64)`, 197 bytes. It names its signer so the reader can find the granter's certificate, and, like the envelope's `author_device_id`, that claim is covered by the signature. The reader checks the space, epoch and member it expects and verifies the signature under the granter's certified key before decrypting; the role is only trusted after that.

Roles: `1` viewer, `2` editor, `3` owner.

### 5. Epoch chain

When a space key is rotated to epoch `n + 1`, the previous key is encrypted under the new one, so a member holding the newest key can read the whole history while a removed member, who never gets the new key, reads nothing new:

- XChaCha20-Poly1305, key = epoch `n + 1` key, `aad = "cilica/epoch-chain/v1" || space_id || (n + 1)`
- plaintext = epoch `n` key
- output: `nonce(24) || ciphertext`

A client takes a new key from what the server sends (a grant, or a link's wrap) only when the chain from it opens every key down to epoch 0 and passes through the key it already holds; otherwise it keeps the space as it was. So a server can't swap a space's history for one under keys of its own.

### 6. Link wraps

A shared link holds a secret in the URL fragment (`<server>/shared/<link_id>#<secret>`). The server stores the current space key wrapped by it, re-wrapped by the owner's device at every rotation while the link is on. Invites by email carry no key at all: the owner's device grants the key (§4) once the invitee has keys of their own (server plan §9).

- `wrap_key = HKDF-SHA256(ikm = link_secret, salt = space_id, info = "cilica/link/v1")`
- XChaCha20-Poly1305, `aad = "cilica/link/v1" || space_id || epoch || link_id`
- output: `nonce(24) || ciphertext`

`link_id` is the link's UUID. The link secret is encoded in the fragment as base64url without padding (43 characters); anything else is rejected.

### 7. Content envelope

Every document update, snapshot, record and presence message is sealed in one envelope:

```
header  = version(u8 = 1) || kind(u8) || space_id(16) || epoch(u32) || object_id(16) || author_device_id(16)
nonce   = 24 random bytes
body    = XChaCha20-Poly1305(key = space key at epoch, nonce, plaintext, aad = header)
sig     = Ed25519(device signing key, "cilica/envelope/v1" || header || nonce || body)
envelope = header(54) || nonce(24) || body || sig(64)
```

Kinds: `1` document update, `2` document snapshot, `3` record, `4` presence, `5` task result (§9). An unknown kind or version is rejected. Presence (kind 4) carries a Yjs awareness update for the note `object_id` names; it's relayed and never stored.

Opening checks, in order: version, kind is expected by the caller, space and object match what the caller asked for, the author device's certificate is valid for a current member with the right role (the caller supplies the verifying key and has done the membership check), the signature verifies, then decryption. Nothing is decrypted before the signature verifies.

### 8. Blobs

```
header = version(u8 = 1) || blob_id(16) || nonce_prefix(19)
then the STREAM chunks: each 64 KiB of plaintext becomes 64 KiB + 16 bytes; the last chunk is marked final
chunk nonce = nonce_prefix(19) || chunk_index(u32) || last(u8: 1 for the final chunk, else 0)
per-chunk aad = "cilica/blob/v1" || blob_id
```

Every chunk but the last carries exactly 64 KiB of plaintext, and the last carries less, possibly none, so a blob whose size is a multiple of 64 KiB ends with an empty final chunk. A reader can then tell each chunk's role from its length alone, without looking ahead: a full-length chunk is never final. Blobs are limited to 2^32 chunks.

The blob key is random per blob and is carried inside the (encrypted) record that references the blob, so rotating a space key never re-encrypts files. Truncation is detected by STREAM's final-chunk flag, and reordering by the chunk index in the nonce.

### 9. Task keys

A task key gives the server's task runner the keys of the personal space, every epoch the owner's device holds, so it can run one of the owner's scheduled tasks while their computers are off (server plan §12). Personal notes all share one space key, so a task key opens every personal note; the runner reads only the task's scope, and the app says so plainly before handing one over. The key itself doesn't limit the scope. The owner's device HPKE-seals to the runner's published X25519 key:

- `info = "cilica/task-key/v1" || task_id || runner_key_id(8)`
- `runner_key_id` = the first 8 bytes of `SHA-256("cilica/runner-key-id/v1" || runner_pk)`
- plaintext: `count(u32) || count × (space_id(16) || epoch(u32) || key(32))`, ordered by space id then epoch, with no space and epoch repeated
- output: `enc(32) || ciphertext`

**The runner's identity.** The runner holds an Ed25519 signing key beside its X25519 key, kept as `sign_seed(32) || enc_secret(32)` like device keys and sealed under the server's master key. The server publishes the runner's id (a UUID), its runner key id (hex), both public keys, and nothing else. Clients pin all of them on first sight per server and account, never seal to a different key without the person's explicit go-ahead, and accept results only under the pinned signing key.

**Scope tag.** The owner registers, beside the sealed key, `HKDF-SHA256(ikm = newest key of the first space in the task key, salt = task_id, info = "cilica/task-scope/v1" || scope)`, where `scope` is the task's scope as JSON (`TaskScope`, serialised the way the app writes it). The runner recomputes it from the task's record and refuses the run when it differs, so a task whose scope changed since its key was handed over doesn't run with that key. Only holders of the space key can make or check a tag, so the server learns nothing from it. A fresh key after a rotation has a fresh tag.

**Task results.** The runner writes a run's outcome as a content envelope (§7) of kind `5`, `object_id = run_id`, `author_device_id = runner id`, under the newest personal space epoch the task key holds, signed with the runner's signing key. The plaintext (framed as usual) is UTF-8 JSON `{ "v": 1, "taskId", "run": TaskRun, "proposals": [Proposal] }`. A client opens it only with the pinned runner keys, checks the run and task are the ones it was sent as, and accepts only pending task proposals of that run; it then writes them as its own rows, which sync like any run. A device's key is never accepted for kind `5`, and the runner's key is accepted for nothing else.

### 10. Safety codes

To compare identities in person, both sides compute `SHA-512("cilica/safety/v1" || min(a, b) || max(a, b))` over the two accounts' `account_id || sign_pk || enc_pk` strings (ordered bytewise), take the first 30 bytes as twelve 5-digit groups: each 5 bytes, read as a big-endian 40-bit integer, give two groups, its high 20 bits and its low 20 bits, each modulo 100000. The code is shown as the twelve groups, zero-padded to five digits.

### 11. Passkey unlock

A passkey can unlock the account on a new browser or computer without another device or the recovery key. It uses the WebAuthn PRF extension: the browser asks the passkey to evaluate a fixed input, and the passkey returns 32 bytes only it can compute. Those bytes stay in the browser that asked; the server never sees them (clients drop `clientExtensionResults` before sending an assertion to Better Auth).

- PRF input (`prf.eval.first`) = `SHA-256("cilica/passkey-prf/v1")`, the same for every passkey and client
- `passkey_kem_secret = HKDF-SHA256(ikm = prf_output, salt = account_id, info = "cilica/passkey-kem/v1")`; its X25519 public key is the **passkey key**
- **Passkey certificate**, signed by the account signing key: `account_id(16) || credential_hash(32) || passkey_pk(32) || created_at_ms(u64) || signature(64)`, 152 bytes, the signature over `"cilica/passkey-cert/v1" ||` the fields before it. `credential_hash` = SHA-256 of the WebAuthn credential id as unpadded base64url text (the form Better Auth stores).
- **Wrap**: the account bundle (§15) HPKE-sealed to the passkey key, `info = "cilica/passkey/v1" || account_id`

A device only seals the account's keys to a passkey whose certificate verifies under the account's current signing key, so a server can't substitute a key of its own. Opening checks the bundle holds the account's keys and generation as the opener knows them, as for §2 and §3. A rotation (§15) re-certifies every passkey that unlocks under the new key and seals the new bundle to it. Removing a passkey moves the account to new keys, as removing a device does; when the removal happens where keys can't be rotated (the web editor), the server marks the account and the next desktop device online rotates.

A synced passkey (iCloud Keychain, Google Password Manager) carries its PRF secret with it, so it unlocks wherever it syncs.

### 12. Device rebind

When a registered device signs in again (its old session ended), it re-attaches to its new session by proving it still holds its device key. The server issues a challenge (`issued_at_ms(u64) || hmac(32)`, valid for five minutes) and the device signs, with its device signing key:

```
"cilica/device-rebind/v1" || device_id(16) || challenge(40)
```

Replaying a signature within the five minutes only repeats the same rebind, so the server doesn't track used challenges.

### 13. Pairing code (removed)

Earlier builds let a new device join by being approved from another device, which both showed a six-digit pairing code. That way in is gone: a new device unlocks with the password (§20), a passkey (§11) or the recovery key (§3), and certifies itself. The number stays unused so the others keep theirs.

### 14. Record ids

A record's id on the server is derived from what it holds, so every device of the account names the same row the same way without asking, while the server can't tell which note, person or setting a record is:

```
okm = HKDF-SHA256(ikm = account_sign_seed || account_enc_secret, salt = account_id,
                  info = "cilica/record-id/v1" || len(collection)(u8) || collection || local_id)
id  = okm[0..16], with byte 6 = (byte 6 & 0x0f) | 0x80 (version 8) and byte 8 = (byte 8 & 0x3f) | 0x80 (RFC 9562 variant)
```

`collection` is the record's kind (`note`, `person`, `setting`, …, at most 255 bytes) and `local_id` the row's id in the app (or a fixed name such as `settings`), both UTF-8. A reader checks that a record's payload names the collection and id its record id derives from, and drops it otherwise.

The HKDF-Extract half of this derivation, `record_id_key = HKDF-Extract(salt = account_id, ikm = account_sign_seed || account_enc_secret)` over the **generation-0** keys, is kept in the account's bundle (§15) and carries on through rotations, so ids never change; `id` is then `HKDF-Expand(record_id_key, info)`.

**Version 2, shared spaces.** Records in a shared space use a key every member has instead:

```
space_record_key = HKDF-SHA256(ikm = the space's epoch-0 key, salt = space_id, info = "cilica/space-record-key/v1")
okm = HKDF-SHA256(ikm = space_record_key, salt = space_id, info = "cilica/space-record-id/v1" || len(collection)(u8) || collection || local_id)
id  = okm[0..16] with the version and variant bits set as above
```

Members reach the epoch-0 key through the epoch chain (§5), so the ids never change when the space key rotates. A shared space holds collection `note` (the note's own fields: title, kind, meeting times, properties and so on; its category, order and Trash state are each person's own and stay in their personal space) and `transcript` (`local_id` the note id; the final lines with each speaker's name as plain text, written by the owner; never people, voiceprints or speaker links).

### 15. Account key generations

Removing a device must leave it unable to read anything new or to act as the account, but it holds the account keys. So removing a device moves the account to new keys, generation `g + 1` (generation 0 is set-up's).

**The bundle** every device holds (and §2 v2 and §3 v2 seal): `generation(u32) || sign_seed(32) || enc_secret(32) || record_id_key(32) || recovery_pk(32)`, 132 bytes, `recovery_pk` all zeros when this device doesn't know the recovery public key (devices that set up the account, made a recovery key, recovered with one, or were handed the bundle by one that knew it, do).

**The statement**, signed by the old signing key (which ties it to what was pinned) and by the new one (which proves it's held):

```
fields    = account_id(16) || generation(u32 = g + 1) || new_sign_pk(32) || new_enc_pk(32)
message   = "cilica/account-rotation/v1" || fields
statement = fields || old_signature(64) || new_signature(64)        212 bytes
```

The removing device sends, in one request (`POST /api/v1/keys/rotate`): the statement; a new certificate (§1) under the new key for every current device; the new bundle sealed (§2 v2) to every other current device, which each collects once (`GET /api/v1/keys/handoff`); the password's key certified again under the new key and the new bundle sealed to it (§20), required while password unlock is on; the bundle sealed for recovery (§3 v2), or nothing when it doesn't know the recovery public key, in which case the server drops the old wrap (it would only open keys the account replaced) and the app asks the person to make a new recovery key; and the personal space's next epoch granted to the new encryption key (§4, §5). The server checks both signatures and every certificate and stores the keys each statement moved from beside it. Every shared space the account belongs to is marked for a new key (§17), because its current key was sealed to keys the removed device holds; its owner's next device online rotates it.

**Following a rotation.** A device or contact that pinned keys at generation `p` follows the statements from there: each must verify under the keys before it, in order, ending at the published keys. A device then opens its handoff and checks the bundle's keys and generation are the ones it reached. Anything else is a key change that didn't verify, and stops everything (§10, Pinned contacts).

**Starting over.** Someone who lost every device, their password unlock, every unlocking passkey and the recovery key can delete everything encrypted and their keys (`POST /api/v1/keys/start-over`). The key directory then reports `startedOverAt`. A device whose pinned keys are gone or don't follow from the pin, while `startedOverAt` is set, shows `started_over` instead of `keys_changed`: it says the notes were deleted and when, and does nothing until the person continues (`encryption_start_fresh`). Continuing forgets the pin and the keys held there, and checks again: the device makes new keys as the first device, or unlocks when another device already did. A server could claim a start-over it didn't have, so the device never continues by itself: the person sees the claim with its time, and the server emails them every time it really happens. When the account has no keys, the device makes its own, which the server can't read. When another device already made new ones, this one unlocks as any new device does (the password, a passkey or the recovery key). Without `startedOverAt`, a missing or unrelated key is still a key change. The browser that started over wipes its vault, so it goes straight to making new keys.

**Which devices are current.** A device is current while its certificate verifies under the account's current generation. Only current devices are certified again and sealed the new bundle at a rotation, and grant the personal space's keys; the device rotating seals to no other. A certificate of an older generation still verifies under the generation it names, so what that device wrote before still opens, but it makes the device nothing more: every device still on the account was certified again at the last rotation, so a removed device a server goes on listing as current is caught by its certificate. Until the rotation after a removal goes through, though, the removed device's certificate is still of the current generation. So each device also keeps the ids of the devices it saw removed (removed there, or listed under `removedDevices` with a removal statement that verifies, §21) and never takes one as current again, whatever its certificate. The removing device records the removal before asking the server, so a rotation that failed and is tried later, even after a restart, still leaves it out. A device rejoining gets a new id, so this never stands in the way of adding a computer back.

**What the removed device can still do.** It keeps what it could already read. It can't open grants at new epochs (sealed to the new key), can't certify devices anyone accepts (certificates must verify under the generation they name, and new ones under the current one), and can't rotate (the server only takes statements signed by the current key). Certificates of older generations still verify, so what removed devices wrote before still opens. With a server that colludes with it, it could still write content under epochs it holds the key for; clients verify signatures, not the server's clock, so that limit is inherent to any system that keeps history readable.

### 16. Links and guests

A link's secret derives an Ed25519 **link signing key**: the seed is `HKDF-SHA256(ikm = link_secret, salt = space_id, info = "cilica/link-sign/v1")`.

- **Link certificate**, made by the owner's device: `space_id(16) || link_id(16) || role(u8: 1 view, 2 edit) || link_sign_pk(32) || granter_device_id(16) || signature(64)`, 145 bytes, the signature over `"cilica/link-cert/v1" || the fields before it`. Changing the link's role makes a new certificate; the server keeps every one, so what guests wrote under an earlier role still verifies.
- **Proving the link** without showing it: the server issues a challenge and the visitor signs `"cilica/link-session/v1" || link_id || challenge` with the link signing key; the server checks it under the certified `link_sign_pk` and opens a link session.
- **Guests.** Someone editing through a link makes their own Ed25519 key, a guest id (UUID), and a **guest certificate** signed by the link signing key: `space_id(16) || link_id(16) || guest_id(16) || guest_sign_pk(32) || created_at_ms(u64) || signature(64)`, 152 bytes, the signature over `"cilica/guest-cert/v1" || the fields before it`. Envelopes they write name `guest_id` as `author_device_id` and are signed with that key. A view link has no guests: it reads and shows no presence. A guest whose id is a device's the roster lists, or that more than one guest certificate names, counts for nothing, so a guest never stands in for a member's device; the server refuses such ids too.
- **The secret for members.** So any member can copy the link and the owner's devices can re-wrap it at a rotation, the link secret is kept sealed under the space key: XChaCha20-Poly1305 with `aad = "cilica/link-secret/v1" || space_id || epoch || link_id`, `nonce(24) || ciphertext`.

Turning a link off rotates the space (§17) without it, so the link's holders can't read anything new.

### 17. Shared space rosters

Clients check every envelope in a shared space against a roster they verify themselves from what the server lists (`GET /api/v1/shares/{space}`, or `GET /api/v1/links/{link}/roster` for a link session):

- A roster that lists an account, or a device, more than once is refused whole.
- Each person's keys follow their rotations (§15) from the keys the first statement moved from to the published ones. Keys the client already trusts for them (its own account's, a contact's pin, below) must be on that path, or nothing of that person's counts. Their devices count when their certificate verifies under the generation it names; a device is current while that's the account's current generation and no device of the account signed its removal (§21), as the roster lists it beside the device, from a certificate of that generation or a later one. The server's own flag that a device was removed is unsigned, so clients don't act on it.
- The owner at epoch 0 is the account whose role-3 grant there is signed by its own device. The owner at epoch `n > 0` holds the role-3 grant at `n`, signed by a device of the owner at `n - 1`. Every other grant at epoch `n` must be signed by a device of the owner at `n` or `n - 1` (the outgoing owner signs a transfer).
- A space has one owner at a time: an epoch whose qualifying role-3 grants name more than one account verifies nothing, and neither does any epoch after it. At epoch 0 this stops a server listing a self-signed owner grant of its own beside the real one.
- **Pinned owners.** The first time a client verifies a space's roster it pins the epoch-0 owner (the desktop app's settings key `server_space_owners`, per server and account; the web editor's vault, `sharing:owners`), and every owner's account keys as a contact (below). A roster whose epoch-0 owner differs afterwards, or that has no epoch-0 owner, is refused whole, so a server can't rewrite the space's history under an owner of its own. Owners are found from the roster as listed, trusting only the client's own account keys; an owner whose keys don't follow from their pin keeps the space closed and is marked `key_changed`, as any contact is (below), and the share dialog (or, for a note that never opened on this device, Shared with me) shows that roster with their safety code. Confirming, there or in the share dialog, sends the code the person compared, and keys whose code differs (changed again since) are refused. Only when the person compares codes with the owner and confirms do the new keys become the pin and the space open, so a server can't stand in for the owner with keys of its own, and an owner who really has new keys (after starting over, §15) can be accepted. A link page pins the same for each space it opens (`link:owners:<space>` in the browser's vault, or in memory where the vault can't open), and refuses outright a roster where an owner's keys don't follow from their pin: it has no one signed in to compare codes.
- **Stopped spaces.** A space this account stopped sharing, on this device or (seen as its own space dropping out of the list) another of its own, is noted (the desktop app's settings key `server_stopped_spaces`, per server and account; the web editor's vault, `sharing:stopped`) and never opens again, whatever the server lists, so a server can't replay it to take the note, now back in the personal space, into it again. A device that was offline the whole time the space was gone can't tell a replay from the space, and opens it as before. A member's device notes nothing: being removed and added again is the same space coming back.
- Links count when a certificate is signed by a device of any owner the space has had, and their guests when the guest certificate is signed by the link's key.
- The owner raises a role with a new grant at the current epoch, which takes the place of the old one (the server keeps one grant per person and epoch). It lowers a role only by moving the space to a new epoch whose grant for them carries the lower role (below), never by replacing their grant at the current epoch: that would make what they wrote while they could stop verifying. So what someone wrote while they could still counts, and nothing new from them counts at the old role. Should a roster list more than one grant for an account at an epoch, the highest role among them counts.
- Content (kinds 1, 2, 3) at epoch `n` opens only when its author is a device of an account whose grant at `n` is editor or owner, or a guest of an editing link. Presence (kind 4) opens from anyone in the roster. Content a client can't check yet, at its newest epoch or a later one (an author, role or key it doesn't know: someone added or raised since it loaded the roster, a key not here yet), stops the reading of that body there until the client has loaded the roster and keys again; it isn't skipped. A record like that holds the space's change cursor just before it, so the next pull reads it again. Anything else that fails (a bad signature, an author who couldn't write at an older epoch) is skipped for good.
- A space holds one note. One that holds none yet takes the first that arrives, but never a note another space on this client holds, nor one the client keeps in the person's own space unless this account is the space's epoch-0 owner (it shared that note). So a server can't pull someone's own note into a space and write over it.

The owner's device rotates a shared space when someone leaves or is removed, when it lowers someone's role, when the link is turned off, and when a member's account keys rotate: a new key, the previous key chained under the new one (§5), the link re-wrapped (§6, §16) when it's on, and a grant to each member's current published key. Only people the server still lists as members whose grant at the current epoch verified get one, at the role that grant says or the lower role the server lists, never a higher one, and the person whose role is being lowered at that lower role; the person being removed is left out whatever the server says, and members still waiting for a key stay waiting (§19 says when they get one). Role 3 is only ever signed for the owner, or for the new owner in a transfer. Members verify grants they receive as in §4, with the owner rule above.

**Pinned contacts.** The first time a computer wraps a key for someone or checks their grant, it pins their account keys and generation (settings key `server_contact_keys`). Later keys must be reached from the pin through verified rotations; then the pin moves on quietly. A change that doesn't verify marks the person `key_changed`: nothing new is wrapped for them, and nothing of an owner's opens, until the person compares the safety code (§10) and confirms. Confirming sends the code they compared; if the keys listed by then give another code, nothing is pinned.

### 18. Key relay

The key relay hands an account bundle between the desktop app and a browser on the same person's computer, through the server, for two moments: a new computer unlocking with a passkey (the browser touches the passkey and sends the bundle to the app), and the app adding a passkey (the app sends the bundle to the browser, which registers the passkey and seals the bundle to it). The device that starts the relay makes a 32-byte **relay secret** and opens the browser at `<server>/unlock#<mode>=<relay_id>.<base64url secret>`; the fragment never reaches the server.

- `relay_key = HKDF-SHA256(ikm = relay_secret, salt = relay_id, info = "cilica/relay/v1")`
- XChaCha20-Poly1305 over the bundle (§15), `aad = "cilica/relay/v1" || account_id || relay_id || purpose(u8)`, purpose `1` to unlock a new device and `2` to add a passkey
- output: `nonce(24) || ciphertext`

The opener checks the bundle holds the account's keys and generation as it knows them, as for §2. A relay lives on the server for ten minutes; whoever reads the bundle ends it right after (`DELETE`), and the server sweeps any left behind.

### 19. Member statements

A space's owner adds people by email, and the server says which account an email belongs to and lists who is waiting for the key. So that a server can't add accounts of its own and have the owner's devices hand them the key, the device that adds someone signs who it added:

```
email_hash = SHA-256(email, trimmed and lowercased, as UTF-8)
message    = "cilica/share-member/v1" || space_id(16) || email_hash(32) || role(u8: 1 viewer, 2 editor) || signer_device_id(16) || signed_at_ms(u64)
signature  = Ed25519(device signing key, message)
```

The server keeps `{ deviceId, atMs, signature }` beside the person (or the invite, until it becomes a membership) and lists it with each member waiting for a key (`GET /api/v1/shares/pending`, `added`), with their email. Nobody is added as owner: role 3 is refused. Every role change signs a new statement for the new role, so someone still waiting gets the key at the role the owner last chose.

An owner's device hands the key to someone waiting (§4), whom the roster still lists as a member, only when one of these holds; otherwise it leaves them waiting and logs a warning:

- the statement verifies under the certified signing key (§1) of a current device (§15, §17) of an account that has owned the space (so statements outlive a transfer, but not the device's removal), for this space, the email the entry lists and the role it asks for, and was signed no earlier than the person's latest removal or role change this device knows of: the key goes at that role; or
- the verified roster (§17) shows them with a grant at an earlier epoch (a re-grant after their keys changed and the owner confirmed them, say), and this device hasn't removed them since: the key goes at no more than the role of their latest such grant, the role the entry asks for, and editor.

Each owner's device keeps when it removed someone or changed their role, and the first time it saw someone without the grant they last held (the desktop app's settings key `server_share_departures`, per server and account; the web editor's vault, `sharing:departures`). So a server can't bring someone back by listing a statement from before, or the grant they held before they were removed. Another of the owner's devices only knows a removal from when it first sees it: if it first sees the person added again, it takes the new statement as older than the removal and gives them at most the role they held before. The device that adds them again grants at once, so this rarely shows; the ledger isn't synced between devices.

### 20. Password unlock

Signing in with the account's password on a new browser or computer also unlocks it, without another device, a passkey or the recovery key. The password never leaves the device that types it. The server, though, holds what it takes to test guesses offline (below, What it trusts); someone with only a copy of its database doesn't.

**OPAQUE.** Servers sign people in with OPAQUE (RFC 9807), and clients run its client side: `crates/crypto` (`opaque.rs`, on opaque-ke 4) natively and in the web core, the server's sign-in pages through `@serenity-kit/opaque` 1.1.0, which wraps the same library. Every side uses this suite, byte for byte:

- OPRF and key exchange on Ristretto255, triple Diffie-Hellman with SHA-512
- key stretching with Argon2id v0x13, `t = 3`, `m = 65536` KiB, `p = 4` (RFC 9106 §4, the second recommendation), over the OPRF output with an all-zero 16-byte salt and an output as long as its input
- no custom identifiers (both default to the public keys)
- messages are opaque-ke's serialization, sent as unpadded base64url; the export key is 64 bytes

A sign-in is `POST /api/auth/opaque/login` then `/opaque/login/finish` (server-api.md). The client finishes the login itself and gets the **export key**, which only the right password produces and the server never sees; the server answers a proof, which signs in once.

**The password key and the wrap**, like a passkey's (§11):

- `password_kem_secret = HKDF-SHA256(ikm = export_key(64), salt = account_id, info = "cilica/password-kem/v2")`; its X25519 public key is the **password key**. Password unlocks set up before endorsements used `info = "cilica/password-kem/v1"`, the **legacy password key**; clients still open those but never certify one again
- **Password certificate**, signed by the account signing key: `account_id(16) || password_pk(32) || created_at_ms(u64) || signature(64)`, 120 bytes, the signature over `"cilica/password-cert/v1" ||` the fields before it
- **Wrap**: the account bundle (§15) HPKE-sealed to the password key, `info = "cilica/password/v1" || account_id`, 180 bytes for the 132-byte bundle
- **Endorsement**, the password's own say-so on the account's keys: an Ed25519 key seeded by `HKDF-SHA256(ikm = export_key(64), salt = account_id, info = "cilica/password-endorse/v1")` signs `"cilica/password-endorsement/v1" || account_id(16) || generation(u32) || sign_pk(32) || enc_pk(32)`, the account's keys at that generation. Its public key is never stored or sent: a device that knows the password works it out

The server keeps one certificate, wrap and endorsement per account (`/api/v1/keys/password`; the endorsement as its generation and 64-byte signature), and can't check the endorsement. A device only opens the wrap, or seals a new bundle to the password key, once the certificate verifies under the account keys it pinned (or followed, §15), so a server can't put in a key of its own. Then:

- A certificate for the **password key** opens only with an endorsement that verifies under the endorsement key the device derived, of the account's keys at the endorsement's generation as the device's verified history (§15) gives them, no later than the published generation. The published keys must follow from the endorsed ones through rotation statements that verify. Without one, or with one that doesn't verify, the device stops and says it couldn't verify the server's answer.
- A certificate for the **legacy password key** opens without one, trusting the keys as first seen (§15), as before endorsements.
- A certificate for neither is another password's, and the password doesn't unlock.

Since a server only ever learns the password key from certificates, and clients certify only the current one, it can't seal keys of its own to a key that opens without an endorsement, unless it kept a legacy key's certificate from before (below). Opening checks the bundle holds the account's keys at the published generation, as for §2. The device that opened it then certifies its own keys (§1) and registers.

**Keeping endorsements current.** A rotation re-certifies the same password key and leaves the endorsement as it is, since it happens without the password; a new device follows the rotations from the endorsed generation. Whenever a device holds both the keys and the password's secret (it just unlocked with the password, or signs in with it while it has the keys), it checks what the server keeps and writes it again when it isn't current: a legacy password key, an endorsement of an older generation, one that doesn't verify, or none. That upgrades a legacy unlock to the password key and endorses the current generation. Endorsing the current keys keeps the gap short in which a device removed later, holding older keys, could help a server sign a different chain of rotations from the endorsed ones.

**Always on.** Every account has a password, and it always unlocks; there is no setting to turn it off. A device that holds the keys turns password unlock on by itself with the secret of a password sign-in (as above), sending the certificate, wrap and endorsement: when it sets the account up, when it unlocks another way, or when it signs in while there's none. A rotation re-certifies the password key under the new key and seals the new bundle to it, without the password, keeping the endorsement. Resetting the password by email removes it for a while: the new password's export key is different, so the old wrap can't open, and the server deletes it and marks the account for a rotation, since whoever knew the old password could have opened the bundle. The next password sign-in on a device that holds the keys seals them to the new password. A device about to rotate that finds a password certificate that doesn't verify under the account keys removes it rather than seal new keys to it.

**In the browser.** The web editor runs the same client in its core (`password_login_start`, `password_login_finish`, `password_open`, `password_add`). When someone signs in with their password on the server's sign-in page, the page leaves `{ exportKey, at }` in `sessionStorage` under `cilica.password-unlock` for the editor; the editor moves it into memory as it starts and ignores one more than two minutes old, as with a passkey's touch. From there the editor, like the desktop app, holds the secret in memory only, until it has used it once: to unlock, or to turn password unlock on after the person sets up or unlocks another way, however long that takes. Locking or signing out forgets it.

**What it trusts.** Whoever knows the password can open the account's keys, so password unlock trusts the server more than the other ways in:

- **Offline guessing by the server.** The server keeps each account's OPAQUE record and its own OPAQUE setup (the OPRF key), and the wrap. So the server, or anyone holding its database together with `CILICA_MASTER_KEY` (which seals the setup), can test guesses offline without any attempt limit: for each guess, run the client side of OPAQUE against the stored record (one Argon2id, 64 MiB, `t = 3`, `p = 4`), derive the password key and try to open the wrap, which confirms a hit. A hit opens the account's keys and every note. A copy of the database alone, without the master key, can't be used this way, and the attempt limit (`auth.passwordAttempts`) covers only guesses made through sign-in.
- **The pages that set passwords.** Passwords are chosen on pages the server serves (sign-up, reset, first-run setup), and typed there again on its browser sign-in page, so a server that serves a modified page can capture the password itself. That is the same trust the web editor already places in the server that serves its code.
- **The defence** is the password's strength and the Argon2id cost. Servers enforce their rules where people choose passwords (`signIn.passwordRules`: `auth.passwordMinLength`, 12 characters by default and never fewer than 8, and `auth.passwordBlockCommon`, on by default, which refuses widely used passwords), but those rules are checked on the server's own pages, so they bind an honest server only.
- **What the endorsement covers.** It stops a server handing a new device keys of its own when the password is typed into the desktop app, which runs OPAQUE itself. It adds nothing where the server's own code computes the secret: in the browser the export key comes from the server's sign-in page, and a passkey's PRF output is only ever computed in the web editor or the `/unlock` page, so those paths trust the served page, as above. A server that cracks the password offline (above) can forge an endorsement too. A legacy password key stays open to a server that kept its old certificate until the password changes or a device that knows it writes the unlock again; after that the server only knows the new password key, which needs an endorsement. This is accepted: nothing forces the rewrite, and an account whose devices never sign in with the password again keeps a legacy key.
- **Turning it off.** A server's admin can turn password sign-in, and with it password unlock, off entirely with the `auth.password` setting. That stops new sign-ins; records and wraps already stored stay on the server.

This is the trade most password-based end-to-end encrypted services make.

### 21. Device removals

A device leaves the account only when one of the account's devices removes it, so a server can't, on its own say, make a device forget its keys or make the others stop trusting it. The removing device signs, with its device signing key:

```
message   = "cilica/device-removal/v1" || account_id(16) || device_id(16) || signer_device_id(16) || signed_at_ms(u64)
signature = Ed25519(device signing key, message)
```

It sends `{ atMs, signature }` with `DELETE /api/v1/devices/{id}`. The server checks it under the acting device's key, keeps it beside the removed device and lists it there as `removal: { deviceId, atMs, signature }`.

A client believes a removal only when the statement verifies, for this account and device, under the certified signing key (§1) of the device it names, a device of the account (current or removed) whose certificate verifies under the generation it names, and that generation is no older than the removed device's: a device removed before a rotation can't sign away one certified at or after it. Only then does it remember the device as removed (§15), and only then does a device that finds itself removed forget its keys and ask to be unlocked again. A device the server leaves out of the list, refuses to rebind, or lists as removed without such a statement, keeps its keys and carries on as when the server can't be reached: the desktop app works from the keys it holds and checks again later, and the web editor says it couldn't verify what the server sent. Rows removed before statements existed are listed with `removal: null` and are never believed. A device that is ready, the desktop app or the web editor, signs a statement for each of them that its own record says was removed (it removed it, or saw it removed before statements existed) and sends it the same way; the server keeps it on the already-removed row. It never signs one for itself or for a device the server lists as current, nor on the server's word alone, since a device's record only takes in removals it made or verified.

What this doesn't stop: a server can always refuse to serve a device, which is denial of service and opens nothing. Until the rotation after a removal goes through, the removed device still has a certificate of the current generation, so with the server's help it could sign away another device; that device has to be unlocked again, and nothing is read.

## Plaintexts

What the envelopes of §7 carry, as the desktop app writes them:

- **Framing** (`cilica_crypto::plaintext`). Every plaintext starts with one byte: `0` means the rest is the content as it is, `1` that it is raw DEFLATE (RFC 1951) of the content. Writers deflate content of 256 bytes or more when that makes it smaller; readers refuse anything that inflates past 256 MiB and any other first byte.
- **Document updates (kind 1) and snapshots (kind 2):** a Yjs update in v2 encoding. A snapshot holds the whole document as of its sequence number (it may hold more: updates commute).
- **Records (kind 3):** UTF-8 JSON `{ "v": 1, "collection", "id", "fields": { name: [value, clock] }, "deleted": clock | null }`, where a clock is 24 lowercase hex digits (12 of Unix milliseconds, 4 of counter, 8 of the writing device's id) that compares as text. Blob values are unpadded base64url. A record for a file carries its blob's id and its 32-byte key (§8) in `fields`, which is the only place a blob key is stored.

## Test vectors

`crates/crypto/tests/vectors/` holds JSON vectors for every construction above, generated with fixed inputs and randomness from ChaCha20 seeded with SHA-256 of the file's name. The test regenerates every vector and compares it byte for byte with the committed file, then opens each committed vector through the public API, as another implementation would. Large blobs are given as a plaintext pattern (byte `i` is `i mod 251`) with the ciphertext's length, first 64 bytes and SHA-256.

The native and WASM builds run the same vectors. The web editor's core (`crates/web`, the crate as the browser runs it) opens every committed vector in `apps/desktop/src/ipc/web/core/core.test.ts`, which the app's vitest suite runs against the real WebAssembly. To run the crate's own tests as WebAssembly without extra tooling, build them for `wasm32-wasip1` (`cargo test -p cilica-crypto --target wasm32-wasip1 --no-run`) and run each test binary under Node's `node:wasi`. Any change to a layout is a new version, never an edit to v1: `CILICA_UPDATE_VECTORS=1` regenerates the files only when adding vectors.
