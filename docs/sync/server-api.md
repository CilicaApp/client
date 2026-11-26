# Server API for clients

What the desktop app and the web editor call on a Cilica server. The server's source is the `cilica-server` repository; its sync protocol schema is `proto/cilica/sync/v1/sync.proto` there (vendored into this repo by `crates/sync`). Encryption formats are in [crypto.md](crypto.md).

## Conventions

- Base URL: the server address the person chose. All paths below are absolute on it.
- **Session:** `Authorization: Bearer <token>` from device sign-in (stored in the OS keychain only). The web editor, served by the server at `/app`, uses the server's own session cookie instead; changes made with a cookie must come from the server's origin (`Origin`), or they answer 403.
- **Device:** most routes also need `X-Cilica-Device: <device id>`, which must be a registered device bound to this session (see Devices). Without it, or from another session, they answer 403.
- JSON routes take and return JSON with bytes as **unpadded base64url**. Sync routes take and return `application/x-protobuf`.
- Errors from `/api/v1` and `/api/manage` are `{ "error": { "code", "message", "requestId" } }`. Errors from `/api/auth` are Better Auth's `{ "message", "code"? }`, or OAuth-style `{ "error", "error_description" }` for device sign-in. Messages are written for people and can be shown as they are.
- Ids are lowercase UUID strings. Epochs start at 0.

## Server and account

| | |
| --- | --- |
| `GET /.well-known/cilica` | Public capabilities: name, version, `protocol { current, minimum }`, sign-in methods, sign-up policy, `features` (with details), operator `links`, limits. The client supports protocol 1. |
| `POST /api/auth/device/code` `{ client_id: "cilica-desktop" }` | Starts device sign-in. Open `verification_uri_complete` in the browser. |
| `POST /api/auth/device/token` | Poll with the device code (RFC 8628 errors: `authorization_pending`, `slow_down`, `expired_token`, `access_denied`). Success: `{ access_token, token_type: "Bearer" }`. |
| `GET /api/v1/me` | `{ account, entitlements: { plan, addons, features, quotas, state, validUntil }, usage: { period, aiCredits, transcriptionSeconds, storageBytes } }`. 401 means the session ended. |
| `POST /api/auth/sign-out` | Ends the session. |
| `GET /api/v1/web-editor` | `{ state: "ready" \| "off" \| "not_installed" \| "no_plan", scope: "full" \| "shared", upgradeUrl }`: whether the web editor opens for the signed-in person, and for everything or only what's shared with them (a free account with notes shared with it; guests don't pay). |

## Keys and devices (phase 2)

Passkeys and relays answer only the account that owns them. `GET /unlock` serves the web build to anyone (like shared links) for the app's passkey handoffs: `#unlock=<relay id>.<secret>` unlocks a new computer, `#add=<relay id>.<secret>` adds a passkey (crypto.md §18). The capabilities say whether it's offered (`features.passkeyUnlock`).

Browsers are devices with platform `web`. Registering one, and every request from one, answers 403 `web_editor_unavailable` while the server's web editor is off or the person's plan doesn't include it.

| | |
| --- | --- |
| `GET /api/v1/keys` | `{ account: { signPk, encPk, generation, rotations: [{ statement, previous }] } \| null, hasRecovery, recoveryVersion, passkeys, rotationPending, devices: [{ id, name, platform, signPk, encPk, certificate, certifiedAtMs, createdAt, lastSeenAt }], removedDevices: [{ id, name, signPk, encPk, certificate, certifiedAtMs, revokedAt }] }`. `certificate` is the 64-byte signature of crypto.md §1. Removed devices stay listed so their earlier writes can still be verified; the server refuses anything new from them. `passkeys` counts the passkeys that can unlock the account (crypto.md §11). `rotationPending` is true after a passkey that unlocked was removed where the keys couldn't be rotated: the next desktop device online rotates (`POST /api/v1/keys/rotate`), which clears it. |
| `POST /api/v1/keys` | First device sets up encryption: `{ signPk, encPk, recoveryWrap, device: { id, name, platform, signPk, encPk, certificate, certifiedAtMs }, personalSpace: { id, grant: { wrapped, signature } } }`. The grant is for epoch 0, role owner, signed by this device (crypto.md §4: `wrapped` is `enc ‖ ciphertext`, `signature` covers the granter device id). 409 `keys_exist` if already set up. Binds this session to the device. |
| `POST /api/v1/devices/approvals` | A signed-in device without keys asks to join: `{ id, name, platform, signPk, encPk }` → `{ id, expiresAt }` (10 minutes). Show the pairing code (crypto.md §13). |
| `GET /api/v1/devices/approvals/{id}/result` | The new device polls: `{ status: "pending" \| "denied" \| "expired" }`, or once `{ status: "approved", sealedAccountKeys, certificate, certifiedAtMs }` (the request is then gone). |
| `GET /api/v1/devices/approvals` *(device)* | Requests an existing device can approve. Show each with its pairing code; only offer Approve after the person confirms the codes match. |
| `POST /api/v1/devices/approvals/{id}/approve` *(device)* | `{ sealedAccountKeys, certificate, certifiedAtMs }` — the account keys sealed to the new device (§2) and its certificate (§1). |
| `POST /api/v1/devices/approvals/{id}/deny` *(device)* | |
| `GET /api/v1/keys/recovery` | `{ wrapped }` — the recovery wrap (§3), for a device that has the recovery key. |
| `POST /api/v1/devices/recovered` | A device that unlocked with the recovery key registers itself with a self-made certificate: same body as `device` above. |
| `PUT /api/v1/keys/recovery` *(device)* | `{ wrapped, version? }` — replace the recovery wrap after making a new recovery key (`version: 2` for §3 v2; `POST /api/v1/keys` calls the same field `recoveryVersion`). |
| `GET /api/v1/keys/passkeys` | The account's passkeys (Better Auth's, which also sign in): `{ passkeys: [{ id, name, credentialId, createdAt, backedUp, unlock: { publicKey, certificate, generation, lastUsedAt } \| null }] }`. `unlock` is set for passkeys that can unlock the account; check `certificate` (crypto.md §11) under the account key before trusting `publicKey`. |
| `PUT /api/v1/keys/passkeys/{id}` | Lets one of the account's passkeys unlock it: `{ certificate, wrap }`, the certificate signed by the account's current key for this passkey's credential id, and the bundle sealed to the key it names. 400 `bad_certificate`, 404 for someone else's passkey. Needs a session, not a device: a browser adding a passkey for the app holds the keys without being a device. |
| `GET /api/v1/keys/passkeys/wrap?credentialId=…` | `{ passkeyId, wrap, generation }` for a passkey of the signed-in account that unlocks it, and notes it as used. 404 `no_passkey_wrap` when that passkey doesn't unlock the account. |
| `DELETE /api/v1/keys/passkeys/{id}` | Removes the passkey (it no longer signs in or unlocks). When it unlocked, sets `rotationPending`; a desktop device that removes one rotates the account right after. |
| `POST /api/v1/keys/relays` | Starts a key relay (crypto.md §18): `{ sealed? }` → `{ id, expiresAt }` (10 minutes). |
| `PUT /api/v1/keys/relays/{id}` | Fills an empty relay: `{ sealed }`. 409 `relay_filled`. |
| `GET /api/v1/keys/relays/{id}` | `{ sealed \| null, expiresAt }`. 404 once it ended or expired. |
| `DELETE /api/v1/keys/relays/{id}` | Ends it. |
| `POST /api/v1/devices/{id}/challenge` | After signing in again on a registered device: `{ challenge }`. |
| `POST /api/v1/devices/{id}/rebind` | `{ challenge, signature }` (crypto.md §12) — binds the new session to the device. |
| `DELETE /api/v1/devices/{id}` *(device)* | Removes a device and ends its session. Then rotate the account keys. |
| `POST /api/v1/keys/rotate` *(device)* | After removing a device or a passkey, moves the account to new keys (crypto.md §15): `{ statement, devices: [{ id, certificate, certifiedAtMs }], handoffs: [{ deviceId, sealed }], recoveryWrap \| null, passkeys: [{ id, certificate, wrap }], personalSpace: { epoch, grant: { wrapped, signature }, wrappedPrevious } }` → `{ generation }`. Every current device needs a certificate, every other one a handoff. `passkeys` re-certifies (§11, under the new key) and re-wraps each passkey that should keep unlocking; any passkey left out stops unlocking (it can still sign in). Clears `rotationPending`. 400 `bad_rotation`, 409 `rotation_conflict` or `epoch_conflict`. Marks every shared space the account is in for a new key. |
| `GET /api/v1/keys/handoff` *(device)* | `{ handoff: { generation, sealed } \| null }`: the new bundle sealed to this device after a rotation. |
| `DELETE /api/v1/keys/handoff/{generation}` *(device)* | The device stored it; drops what was sealed to it up to there. |
| `GET /api/v1/spaces` *(device)* | Spaces the account belongs to with its newest grant: `{ spaces: [{ spaceId, epoch, role, wrapped, grantedBy, signature, kind, currentEpoch, ownerId }] }`. |
| `GET /api/v1/spaces/{id}/chain` *(device)* | `{ chain: [{ epoch, wrappedPrevious }] }` (§5). |
| `POST /api/v1/spaces/{id}/rotate` *(device, owner)* | The personal space only: `{ epoch: current + 1, grants: [{ userId, role, wrapped, signature }], wrappedPrevious }`. 409 `epoch_conflict` if someone else rotated first. Shared spaces rotate through `/api/v1/shares`. |

## Sharing (phase 8)

A shared note is a space of its own (server plan §9, crypto.md §14–§17). Only its owner manages it; editors edit, viewers read. JSON, device required. Bytes are base64url; roles are 1 viewer, 2 editor, 3 owner. Sharing needs `features.sharing` on the server and in the owner's plan (402 `not_included`, 503 `sharing_unavailable`), links `features.linkSharing`, presence `features.collaboration`. Writing in a shared space needs the **owner's** plan to include sync; members' own plans don't matter.

| | |
| --- | --- |
| `POST /api/v1/shares` | Starts sharing: `{ spaceId, grant: { wrapped, signature } }` (the owner's epoch-0 grant, signed by this device). Then delete the note's body in the personal space (`DELETE /api/v1/sync/docs/{note}`) and upload it into the new space under the same id, with its record. A body its owner deleted may move between their own spaces this way, and back when sharing stops. 409 `space_exists`. |
| `GET /api/v1/shares` | `{ shared: [{ spaceId, role, epoch, ownerId, ownerName, hasKey, rotationNeeded, createdAt }], invites: [{ id, spaceId, role, ownerName, createdAt, expiresAt }] }`. `hasKey` false means waiting for the owner's computer; `invites` are ones the person can take up once they have keys. Invites to the person's verified email turn into memberships here once they have keys. |
| `GET /api/v1/shares/pending` | For the owner's devices: `{ grants: [{ spaceId, userId, role, epoch, name, keys: { signPk, encPk, generation, rotations } }], rotations: [{ spaceId, epoch }] }`: members waiting for the key, and spaces that need a new one. |
| `GET /api/v1/shares/{space}` | The roster (crypto.md §17): `{ space: { id, ownerId, epoch, rotationNeeded, createdAt }, role, people: [{ userId, name, email (owner only), member, role, addedAt, hasKey, keys, devices: [{ id, signPk, encPk, certificate, certifiedAtMs, generation, removed }] }], grants: [{ userId, epoch, role, grantedBy, wrapped, signature }], invites (owner only): [{ id, email, role, createdAt, expiresAt }], link: { id, role, certificate, sealedSecret, secretEpoch, wrapEpoch, createdAt } \| null, links: [{ id, on, certificates }], guests: [{ id, linkId, signPk, certificate }] }`. `people` includes anyone who ever held a grant, so what they wrote still verifies. |
| `DELETE /api/v1/shares/{space}` *(owner)* | Stops sharing: the space and what's stored in it go, and every member and link loses access. The owner's device then uploads the note into their own space again; members' devices see the space gone from `GET /shares` and delete their copy. |
| `GET /api/v1/shares/people?q=` | People to share with, for the share panel: `{ people: [{ userId, name, email }] }`, at most 10, matched anywhere in name or email, only members of an organisation the caller belongs to with a verified email and keys, never the caller. `q` 2–100 characters (400). 60 a minute, 2000 a day (429), apart from adding people. |
| `POST /api/v1/shares/{space}/people` *(owner)* | `{ email, role, invite? }` → 201 `{ member: { userId, name, email, role, epoch, keys } }` for a verified account with keys (then wrap the key: next row), 201 `{ invite: { id, email, role, expiresAt } }` for an account that exists without keys (an email with no key in it; they become a member once they have keys), or 200 `{ noAccount: { email, canSignUp } }` when nobody has that email: nothing is created, and `canSignUp` says whether the sign-up policy would let them join. With `invite: true` and no account, an invite is created where `canSignUp`, else 403 `signup_closed`. 30 an hour, 200 a day (429). 409 `already_member`. |
| `POST /api/v1/shares/{space}/people/{user}/grant` *(owner)* | `{ userId, role, epoch, wrapped, signature }`: the key for a member at the current epoch. |
| `PUT /api/v1/shares/{space}/people/{user}` *(owner)* | `{ userId, role, epoch, wrapped, signature }`: a new role, with a grant signed for it. |
| `DELETE /api/v1/shares/{space}/people/{user}` | The owner removes someone, or someone leaves. Their access ends at once and the space is marked for a new key; their devices delete their copy once it's gone from `GET /shares`. 400 `owner_leaving`. |
| `DELETE /api/v1/shares/{space}/invites/{invite}` *(owner)* | Cancels an invite. Invites close by themselves after `sharing.inviteDays` (14). |
| `POST /api/v1/shares/{space}/rotate` *(owner)* | `{ epoch: current + 1, grants: [{ userId, role, wrapped, signature }], wrappedPrevious, link?: { wrap, sealedSecret } }`: grants only for members, each for their role, the owner included; the link's key re-wrapped when it's on (400 `link_key_missing`). |
| `POST /api/v1/shares/{space}/owner` *(owner)* | The same body plus `userId`: a rotation that makes them owner (grant role 3) and this person an editor. Their plan must include sharing (402). |
| `POST /api/v1/shares/{space}/link` *(owner)* | `{ id, role, certificate, wrap, sealedSecret, epoch }`: turns the link on (crypto.md §6, §16). 409 `link_exists`. |
| `PUT /api/v1/shares/{space}/link` *(owner)* | `{ role, certificate }`: what the link allows. |
| `DELETE /api/v1/shares/{space}/link` *(owner)* | Turns it off: every session through it ends, and the space is marked for a new key. |

Live: the account's devices get `SharesChanged` on the socket whenever any of this changes for them.

### Links, without an account

`<server>/shared/<link id>#<secret>` serves the web editor in its shared-link mode to anyone, even with the full web editor turned off (`webEditor.enabled` is about using Cilica in a browser; a link is its owner's choice). Without a build, or with links off, the account pages explain instead.

| | |
| --- | --- |
| `GET /api/v1/links/{link}` | `{ id, spaceId, role: "viewer" \| "editor", ownerName }`, or 404 when it's off. `spaceId` is the salt the link's signing key derives with (crypto.md §16). |
| `POST /api/v1/links/{link}/challenge` | `{ challenge }`, valid five minutes. |
| `POST /api/v1/links/{link}/session` | `{ challenge, signature, guest?: { id, signPk, certificate } }` (crypto.md §16) → `{ token, role, spaceId, actorId, guest, expiresAt, wrap, wrapEpoch }`. A guest is only accepted on an editing link. 60 sessions per address per ten minutes, 50 new guests per link per hour. |
| `GET /api/v1/links/{link}/roster`, `/chain` *(link session)* | The roster (as above, without emails or invites) and the epoch chain. |
| `POST /api/v1/links/{link}/report` | `{ reason: "spam" \| "harassment" \| "illegal" \| "malware" \| "other", details?, secret? }`: "Report this link". `secret` (the fragment) only when the reporter agrees to send it; it's sealed at rest. 10 an hour per address. |

A link session's token goes in `Authorization: Bearer cilica-link.…`, with `X-Cilica-Device` not needed, and works for `/api/v1/sync` (reads; writes only for a guest of an editing link, as that guest), `POST /api/v1/realtime/ticket`, and the routes above. Everything checks that the link is still on. A socket whose link is turned off closes with code 4403.

## Sync (phase 4)

Protobuf, device required. Envelope headers (crypto.md §7) must match the request: right kind, space, item id and this device as author, and an epoch no newer than the space's. Writing needs the space owner's plan to include sync (402 `sync_unavailable` otherwise; reads always work).

| | |
| --- | --- |
| `POST /api/v1/sync/push` | `PushRequest { space_id, records: [RecordWrite { id, base_change, envelope, tombstone }], docs: [DocAppend { doc_id, envelopes }] }` → `PushResponse { records: [RecordResult { id, change \| current }], docs: [DocAppendResult { doc_id, first_seq, last_seq }], change }`. Record writes are compare-and-set on `base_change` (0 for new); a refused write returns the current version (change 0 and an empty envelope mean it doesn't exist) to merge and retry. At most 500 items; records ≤ 256 KiB, updates ≤ 1 MiB. |
| `GET /api/v1/sync/spaces/{space}/changes?since=&limit=` | `Changes { records, docs: [DocHead { doc_id, seq, snapshot_seq, change, deleted }], cursor, more }`. Store `cursor`; ask again while `more`. |
| `GET /api/v1/sync/docs/{doc}?after=` | `DocLog { snapshot?, updates, more }` — the snapshot first when `after` is older than it. Pages of 1000 updates. |
| `POST /api/v1/sync/docs/{doc}/snapshot` | `Snapshot { doc_id, seq, envelope }` → `SnapshotAck { seq }`. Compacts the log up to `seq`. Snapshots up to 64 MiB. |
| `DELETE /api/v1/sync/docs/{doc}` | Deletes a note body for good; others see `deleted` in changes. |
| `POST /api/v1/sync/blobs` | `BlobUpload { blob_id, space_id, size }` → `BlobTicket { url, method, headers }`. Upload the encrypted bytes (crypto.md §8) to `url`, then `POST /api/v1/sync/blobs/{blob}/complete`. 507 `storage_full` when over quota (text keeps syncing). |
| `GET /api/v1/sync/blobs/{blob}` | `BlobTicket` to download from. Links last 15 minutes. |

## Realtime (phase 4)

1. `POST /api/v1/realtime/ticket` *(device)* → `{ ticket }`, valid for one minute.
2. Open a WebSocket at `wss://<server>/api/v1/realtime?ticket=…` (binary frames: `ClientFrame` up, `ServerFrame` down).
3. `Subscribe { space_ids, doc_ids }` for open spaces and notes (only notes that exist on the server). Each frame's `ref` comes back in its `Ack` or `Error`.
4. You receive `SpaceChanged` (pull changes), `DocUpdates` (apply; your own appends come back too, which is harmless for CRDT updates), `Presence` (encrypted awareness, never stored), `EntitlementsChanged` (fetch `/api/v1/me`), `SharesChanged` (fetch `/api/v1/shares`, and `/pending` on the owner's devices), and `GoingAway { retry_after_ms }` before a server restart.
5. `DocAppend` over the socket is acknowledged with `Ack { append }`, the same as an HTTP push. `Presence` needs a `presence` envelope (kind 4) for a note you follow, written by you, in its space; it's refused (`collaboration_unavailable`) where the server or the owner's plan doesn't allow it, and for someone only viewing through a link.
6. Rate limit: 50 frames a second. Reconnect with backoff and jitter, and pull on reconnect: the socket is a fast hint, the server's log is the source of truth.

## Remote tasks (phase 9)

A task the server runs (server plan §12, crypto.md §9). JSON, device required. The task key is sealed to the runner on the device; the server seals it again under its master key and only a runner process ever opens it.

| | |
| --- | --- |
| `GET /api/v1/tasks/runner` | `{ runner: { id, keyId, encPk, signPk } \| null }`: the runner to seal task keys to, or `null` when the server doesn't run tasks or the plan doesn't include them (`features.remoteTasks` and `features.ai`). Pin it on first sight; never seal to a different one without asking the person. |
| `PUT /api/v1/tasks/remote/{task}` | `{ runnerId, runnerKeyId, sealedKey, keyEpoch, scopeTag, schedule: { type: "daily" \| "weekly" \| "every_n_days", hour, minute, weekday?, days? }, timeZone, model? }` → the task's state. Replaces any key the task had. 409 `runner_key_changed` (not the active runner key), 409 `key_outdated` (`keyEpoch` isn't the personal space's current epoch), 402 `not_included`, 402 `quota_exceeded` (`quotas.remoteTasks`), 503 `remote_tasks_unavailable`. |
| `PATCH /api/v1/tasks/remote/{task}` | `{ schedule, timeZone }`: a new schedule; the key stays. |
| `DELETE /api/v1/tasks/remote/{task}` | Destroys the key. Send when the task is turned off, deleted, given a new scope or moved to a computer. 404 when the server holds none. |
| `GET /api/v1/tasks/remote` | `{ tasks: [{ taskId, status: "active" \| "needs_key" \| "paused", reason: "space_key_rotated" \| "runner_key_changed" \| "refused" \| "plan_lapsed" \| null, activeRun: { runId, status: "queued" \| "running" } \| null, keyEpoch, nextRunAt, lastRunAt }], runs: [{ runId, taskId, status: "succeeded" \| "failed", startedAt, finishedAt, errorCode, envelope }] }`. `runs` are outcomes not collected yet: `envelope` is the sealed result (kind 5), or `null` when the runner couldn't write one and `errorCode` says why. A task whose scope changed, that was turned off or deleted, has its key destroyed by the server at its next run and drops out of `tasks`. |
| `POST /api/v1/tasks/remote/{task}/run` | Run now, on the server: 202 `{ runId, status: "queued" }`. The run is metered, collected and reported like a scheduled one. 409 `run_in_progress` while a run of the task is queued or running (the schedule skips its turn then too), 409 `needs_key`, 402 `plan_paused`. |
| `POST /api/v1/tasks/remote/runs/{run}/ack` | The outcome was collected and written here; the server drops the result. |

While the owner's plan doesn't include remote tasks, their tasks are `paused` (`plan_lapsed`): no runs and no failures, the key is kept, and they resume by themselves when the plan includes them again. Uncollected results are kept 30 days, run metadata 90 days.

Schedules are wall-clock times in `timeZone`, worked out like the app does, spread over up to five minutes of jitter. Each scheduled time runs at most once, on the server only: computers don't run a task whose runner is the server.

**The runner's routes** (`/api/v1/runner/changes?since=&limit=`, `/api/v1/runner/docs/{doc}?after=`, protobuf like Sync) and the AI gateway accept a job token (`Authorization: Bearer cilica-run.…`, `X-Cilica-Device: <runner id>`) instead of a session, for the job account's personal space only and only while its run is running. AI use with a job token is metered to the task's owner.
