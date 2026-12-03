//! The operations the browser can ask for. Each takes its keys as arguments and keeps nothing.
//!
//! Ids are 16 raw UUID bytes, epochs and times big-endian integers, keys their raw bytes
//! (`sign_seed || enc_secret` for a 64-byte secret). Every check the desktop app makes before
//! trusting something is made here too: certificates against the pinned account keys, opened
//! account keys against the published ones, signatures before decryption.

use cilica_crypto::plaintext::{frame, unframe};
use cilica_crypto::{
    AccountBundle, AccountKeys, AccountPublicKeys, BlobKey, DeviceCertificate, DeviceKeys,
    DevicePublicKeys, EncryptionPublicKey, Envelope, EnvelopeHeader, Id, Kind, PairingCode,
    RecoverySecret, Role, SigningPublicKey, SpaceEpoch, SpaceKey, SpaceKeyGrant,
};
use cilica_notedoc::NoteDoc;
use zeroize::Zeroizing;

use crate::abi::{Args, BAD_REQUEST, Failure, OpResult, encode_reply, parse_request};

/// Runs one framed request and returns the framed reply.
pub fn call(request: &[u8]) -> Vec<u8> {
    let result = parse_request(request).and_then(|(op, values)| dispatch(&op, Args::new(values)));
    encode_reply(result)
}

/// Runs the operation called `op`.
fn dispatch(op: &str, mut args: Args) -> OpResult {
    let args = &mut args;
    match op {
        // Device keys and joining an account
        "device_new" => device_new(),
        "set_up" => set_up(args),
        "new_recovery" => new_recovery(args),
        "public_keys" => public_keys(args),
        "pairing_code" => pairing_code(args),
        "open_approval" => open_approval(args),
        "recovery_open" => recovery_open(args),
        "certify" => certify(args),
        "verify_certificate" => verify_certificate(args),
        "seal_account_keys" => seal_account_keys(args),
        "rebind" => rebind(args),

        // The account bundle and its generations (§15)
        "bundle_first" => bundle::bundle_first(args),
        "bundle_open" => bundle::bundle_open(args),
        "open_bundle" => bundle::open_bundle(args),
        "follow_rotations" => bundle::follow_rotations(args),
        "account_history" => bundle::account_history(args),
        "record_id_key" => bundle::record_id_key(args),

        // Passkeys and the key relay
        "passkey_prf_salt" => passkey::passkey_prf_salt_op(),
        "passkey_public_key" => passkey::passkey_public_key(args),
        "passkey_open" => passkey::passkey_open(args),
        "passkey_add" => passkey::passkey_add(args),
        "passkey_verify" => passkey::passkey_verify(args),
        "relay_seal" => passkey::relay_seal(args),
        "relay_open" => passkey::relay_open(args),

        // Space keys
        "open_grant" => open_grant(args),
        "open_chain" => open_chain(args),

        // Shared spaces, links, guests and members (§4–§6, §10, §14 v2, §16, §17, §19)
        "space_key_new" => shared::space_key_new(),
        "grant" => shared::grant(args),
        "chain_previous" => shared::chain_previous(args),
        "space_record_id" => shared::space_record_id(args),
        "link_new" => shared::link_new(),
        "link_sign_pk" => shared::link_sign_pk(args),
        "link_session" => shared::link_session(args),
        "link_wrap" => shared::link_wrap(args),
        "link_open" => shared::link_open(args),
        "link_certify" => shared::link_certify(args),
        "link_certify_guest" => shared::link_certify_guest(args),
        "link_seal_secret" => shared::link_seal_secret(args),
        "link_open_secret" => shared::link_open_secret(args),
        "roster" => shared::roster(args),
        "open_signed" => shared::open_signed(args),
        "safety_code" => shared::safety_code(args),
        "member_sign" => shared::member_sign(args),
        "member_verify" => shared::member_verify(args),

        // Content
        "record_id" => record_id(args),
        "seal" => seal(args),
        "header" => header(args),
        "open" => open(args),
        "blob_open" => blob_open(args),

        // Note bodies
        "markdown" => markdown(args),
        "apply_markdown" => apply_markdown(args),
        _ => Err(Failure("unknown_op")),
    }
}

// ---------- Device keys and joining ---------- //

/// New keys for this device: `[secret(64), sign_pk(32), enc_pk(32)]`.
fn device_new() -> OpResult {
    let device = DeviceKeys::generate();
    let public = device.public_keys();
    Ok(vec![device.to_bytes().to_vec(), public.sign.to_bytes().to_vec(), public.enc.to_bytes().to_vec()])
}

/// `(account_id, device_id, certified_at_ms, space_id)` → everything an account's first device
/// makes (crypto.md §1, §3 v2, §4, §15): `[bundle, account_sign_pk, account_enc_pk,
/// device_secret, device_sign_pk, device_enc_pk, certificate, recovery_code, recovery_wrap,
/// space_key, grant_wrapped, grant_signature]`. The bundle is generation 0 and knows the recovery
/// key, and the recovery wrap is v2. The personal space's epoch-0 key is granted to the account as
/// owner and signed by the new device.
fn set_up(args: &mut Args) -> OpResult {
    let (account_id, device_id) = (id(args)?, id(args)?);
    let certified_at_ms = args.u64()?;
    let space_id = id(args)?;

    // The account's keys, this device's keys and its certificate
    let account = AccountKeys::generate();
    let device = DeviceKeys::generate();
    let certificate = account.certify_device(account_id, device_id, &device.public_keys(), certified_at_ms);

    // The recovery key, and the personal space at epoch 0 granted to the account as owner
    let recovery = RecoverySecret::generate();
    let space_key = SpaceKey::generate();
    let at = SpaceEpoch::new(space_id, 0);
    let grant = device.grant_space_key(device_id, &space_key, at, account_id, &account.public_keys(), Role::Owner);

    // The bundle every device of the account holds, wrapped for recovery
    let (published, own) = (account.public_keys(), device.public_keys());
    let bundle = AccountBundle::first(account_id, account, Some(recovery.public_key(account_id)));
    let wrap = bundle.wrap_for_recovery(account_id).ok_or(BAD_REQUEST)?;
    Ok(vec![
        bundle.to_bytes().to_vec(),
        published.sign.to_bytes().to_vec(),
        published.enc.to_bytes().to_vec(),
        device.to_bytes().to_vec(),
        own.sign.to_bytes().to_vec(),
        own.enc.to_bytes().to_vec(),
        certificate.signature().to_vec(),
        recovery.to_code().as_bytes().to_vec(),
        wrap,
        space_key.to_bytes().to_vec(),
        grant.wrapped().to_vec(),
        grant.signature().to_vec(),
    ])
}

/// `(bundle, account_id)` → `[recovery_code, recovery_wrap, bundle]`: a new recovery key, the
/// bundle wrapped by it (§3 v2), and the bundle that now knows the new recovery key's public half,
/// replacing the old one.
fn new_recovery(args: &mut Args) -> OpResult {
    let mut bundle = bundle::bundle(args)?;
    let account_id = id(args)?;
    let recovery = RecoverySecret::generate();
    bundle.recovery = Some(recovery.public_key(account_id));
    let wrap = bundle.wrap_for_recovery(account_id).ok_or(BAD_REQUEST)?;
    Ok(vec![recovery.to_code().as_bytes().to_vec(), wrap, bundle.to_bytes().to_vec()])
}

/// `(secret)` → `[sign_pk, enc_pk]` of a 64-byte device or account secret.
fn public_keys(args: &mut Args) -> OpResult {
    let public = device_keys(args)?.public_keys();
    Ok(vec![public.sign.to_bytes().to_vec(), public.enc.to_bytes().to_vec()])
}

/// `(account_id, device_id, sign_pk, enc_pk)` → the six-digit pairing code as `"042 917"`
/// (crypto.md §13).
fn pairing_code(args: &mut Args) -> OpResult {
    let (account, device) = (id(args)?, id(args)?);
    let keys = device_public_keys(args)?;
    Ok(vec![PairingCode::new(account, device, &keys).to_string().into_bytes()])
}

/// `(device_secret, account_id, device_id, sealed, certificate, certified_at_ms, pinned_sign,
/// pinned_enc, generation)` → the bundle. Opens the bundle (or v1 account keys) another device
/// sealed to this one (§2), checks they are the account's keys at `generation` (pinned, or
/// followed through verified rotations) and that the certificate it was given verifies under them
/// (§1).
fn open_approval(args: &mut Args) -> OpResult {
    let device = device_keys(args)?;
    let (account, device_id) = (id(args)?, id(args)?);
    let sealed = args.bytes()?.to_vec();
    let signature = args.array::<64>()?;
    let certified_at_ms = args.u64()?;
    let pinned = account_public_keys(args)?;
    let generation = args.u32()?;

    // HPKE doesn't say who sealed it: the opened keys must be the expected ones
    let bundle = device.open_account_bundle(account, device_id, &sealed, &pinned, generation)?;
    let certificate = certificate_bytes(account, device_id, &device.public_keys(), certified_at_ms, &signature);
    DeviceCertificate::verify(&certificate, account, &pinned)?;
    Ok(vec![bundle.to_bytes().to_vec()])
}

/// `(recovery_code, account_id, wrap, pinned_sign, pinned_enc, generation)` → the bundle (§3, v1
/// or v2), knowing the recovery key. A typo fails with `recovery_typo` before anything is opened;
/// the wrong key, or keys of another generation, with `account_keys`.
fn recovery_open(args: &mut Args) -> OpResult {
    let secret = RecoverySecret::from_code(args.str()?)?;
    let account = id(args)?;
    let wrap = args.bytes()?.to_vec();
    let pinned = account_public_keys(args)?;
    let generation = args.u32()?;
    let bundle = secret.open_bundle(account, &wrap, &pinned, generation)?;
    Ok(vec![bundle.to_bytes().to_vec()])
}

/// `(account_secret, account_id, device_id, sign_pk, enc_pk, certified_at_ms)` → the
/// certificate's signature (§1), for a device this account vouches for.
fn certify(args: &mut Args) -> OpResult {
    let account = account_keys(args)?;
    let (account_id, device_id) = (id(args)?, id(args)?);
    let keys = device_public_keys(args)?;
    let at = args.u64()?;
    Ok(vec![account.certify_device(account_id, device_id, &keys, at).signature().to_vec()])
}

/// `(account_id, device_id, sign_pk, enc_pk, certified_at_ms, signature, pinned_sign,
/// pinned_enc)` → nothing, or `certificate` when the device isn't the account's.
fn verify_certificate(args: &mut Args) -> OpResult {
    let (account, device) = (id(args)?, id(args)?);
    let keys = device_public_keys(args)?;
    let at = args.u64()?;
    let signature = args.array::<64>()?;
    let pinned = account_public_keys(args)?;
    DeviceCertificate::verify(&certificate_bytes(account, device, &keys, at, &signature), account, &pinned)?;
    Ok(Vec::new())
}

/// `(bundle, account_id, device_id, sign_pk, enc_pk, certified_at_ms)` → `[sealed,
/// certificate]`: approving a new device after the person compared pairing codes. The bundle is
/// sealed to the device (§2 v2) and its certificate signed by the current account keys (§1).
fn seal_account_keys(args: &mut Args) -> OpResult {
    let bundle = bundle::bundle(args)?;
    let (account_id, device_id) = (id(args)?, id(args)?);
    let keys = device_public_keys(args)?;
    let at = args.u64()?;
    let certificate = bundle.keys.certify_device(account_id, device_id, &keys, at);
    let sealed = bundle.seal_to_device(&certificate)?;
    Ok(vec![sealed, certificate.signature().to_vec()])
}

/// `(device_secret, device_id, challenge(40))` → the rebind signature (§12).
fn rebind(args: &mut Args) -> OpResult {
    let device = device_keys(args)?;
    let device_id = id(args)?;
    let challenge = args.array()?;
    Ok(vec![device.sign_rebind(device_id, &challenge).to_vec()])
}

// ---------- Space keys ---------- //

/// `(account_secret, member_account_id, grant(197), granter_sign_pk, granter_enc_pk, space_id,
/// epoch)` → `[space_key, role]`. The grant must be for this space, epoch and member and signed by
/// the granter, whose certificate the caller has checked (§4).
fn open_grant(args: &mut Args) -> OpResult {
    let account = account_keys(args)?;
    let member = id(args)?;
    let grant = SpaceKeyGrant::from_bytes(args.bytes()?)?;
    let granter = device_public_keys(args)?;
    let at = SpaceEpoch::new(id(args)?, args.u32()?);
    let (key, role) = grant.open(at, member, &account, &granter)?;
    Ok(vec![key.to_bytes().to_vec(), vec![role as u8]])
}

/// `(key, space_id, epoch, link)` → the key of the epoch before `epoch`, from the chain link
/// sealed under `key` (§5).
fn open_chain(args: &mut Args) -> OpResult {
    let key = space_key(args)?;
    let at = SpaceEpoch::new(id(args)?, args.u32()?);
    let previous = key.open_previous(at, args.bytes()?)?;
    Ok(vec![previous.to_bytes().to_vec()])
}

// ---------- Content ---------- //

/// `(account_secret, account_id, collection, local_id)` → the record's 16-byte id (§14).
fn record_id(args: &mut Args) -> OpResult {
    let account = account_keys(args)?;
    let account_id = id(args)?;
    let collection = args.str()?.to_string();
    if collection.len() > 255 {
        return Err(BAD_REQUEST);
    }
    let local_id = args.str()?;
    Ok(vec![account.record_id(account_id, &collection, local_id).as_bytes().to_vec()])
}

/// `(device_secret, kind, space_id, epoch, object_id, author_device_id, space_key, content,
/// framed)` → the envelope (§7). With `framed` = 1 the content is framed first (and deflated when
/// that helps), as every synced plaintext is.
fn seal(args: &mut Args) -> OpResult {
    let device = device_keys(args)?;
    let header = EnvelopeHeader { kind: kind(args.u8()?)?, space_id: id(args)?, epoch: args.u32()?, object_id: id(args)?, author_device_id: id(args)? };
    let key = space_key(args)?;
    let content = Zeroizing::new(args.bytes()?.to_vec());
    let plaintext = match args.u8()? {
        0 => content,
        _ => Zeroizing::new(frame(&content)),
    };
    Ok(vec![device.seal_envelope(&header, &key, &plaintext)])
}

/// `(envelope)` → `[kind, space_id, epoch, object_id, author_device_id]`, the claimed header
/// for routing. Nothing in it is trusted until [`open`] succeeds.
fn header(args: &mut Args) -> OpResult {
    let envelope = Envelope::parse(args.bytes()?)?;
    let header = envelope.header();
    Ok(vec![
        vec![header.kind as u8],
        header.space_id.as_bytes().to_vec(),
        header.epoch.to_be_bytes().to_vec(),
        header.object_id.as_bytes().to_vec(),
        header.author_device_id.as_bytes().to_vec(),
    ])
}

/// `(envelope, kind, space_id, object_id, author_sign_pk, author_enc_pk, space_key, framed)` →
/// the content. Checks the context, then the author's signature, and only then decrypts (§7);
/// with `framed` = 1 the frame is removed afterwards.
fn open(args: &mut Args) -> OpResult {
    let bytes = args.bytes()?.to_vec();
    let envelope = Envelope::parse(&bytes)?;
    let (expected, space, object) = (kind(args.u8()?)?, id(args)?, id(args)?);
    let author = device_public_keys(args)?;
    let key = space_key(args)?;
    let framed = args.u8()?;
    let plaintext = Zeroizing::new(envelope.open(expected, space, object, &author, &key)?);
    match framed {
        0 => Ok(vec![plaintext.to_vec()]),
        _ => unframe(&plaintext).map(|content| vec![content]).ok_or(Failure("envelope")),
    }
}

/// `(blob_key, blob_id, sealed)` → the file's bytes (§8).
fn blob_open(args: &mut Args) -> OpResult {
    let key = BlobKey::from_bytes(&Zeroizing::new(args.array()?));
    let blob = id(args)?;
    Ok(vec![key.open(blob, args.bytes()?)?])
}

// ---------- Note bodies ---------- //

/// `(update_v2…)` → the Markdown the editor writes for the document those updates build.
fn markdown(args: &mut Args) -> OpResult {
    let doc = NoteDoc::with_client_id(1);
    for update in args.rest() {
        doc.apply_update_v2(update).map_err(|_| Failure("document"))?;
    }
    let markdown = doc.to_markdown().map_err(|_| Failure("document"))?;
    Ok(vec![markdown.into_bytes()])
}

/// `(state_v2, markdown, client_id(u32))` → the v2 updates that change the document to
/// `markdown` with the smallest edit, made as `client_id` (none when it already reads so).
fn apply_markdown(args: &mut Args) -> OpResult {
    let state = args.bytes()?.to_vec();
    let markdown = args.str()?.to_string();
    let doc = NoteDoc::load(&state, u64::from(args.u32()?)).map_err(|_| Failure("document"))?;
    let changes = doc.track_changes().map_err(|_| Failure("document"))?;
    doc.apply_markdown(&markdown).map_err(|_| Failure("document"))?;
    Ok(changes.take())
}

// ---------- Arguments ---------- //

/// A 16-byte id.
fn id(args: &mut Args) -> Result<Id, Failure> {
    Ok(Id::from_bytes(args.array()?))
}

/// An envelope kind by its wire byte.
fn kind(byte: u8) -> Result<Kind, Failure> {
    Ok(match byte {
        1 => Kind::DocumentUpdate,
        2 => Kind::DocumentSnapshot,
        3 => Kind::Record,
        4 => Kind::Presence,
        _ => return Err(BAD_REQUEST),
    })
}

/// A device's 64-byte secret.
fn device_keys(args: &mut Args) -> Result<DeviceKeys, Failure> {
    Ok(DeviceKeys::from_bytes(&Zeroizing::new(args.array()?)))
}

/// The account's 64-byte secret.
fn account_keys(args: &mut Args) -> Result<AccountKeys, Failure> {
    Ok(AccountKeys::from_bytes(&Zeroizing::new(args.array()?)))
}

/// A 32-byte space key.
fn space_key(args: &mut Args) -> Result<SpaceKey, Failure> {
    Ok(SpaceKey::from_bytes(&Zeroizing::new(args.array()?)))
}

/// A signing and an encryption public key, rejecting weak or invalid ones.
fn public_pair(args: &mut Args) -> Result<(SigningPublicKey, EncryptionPublicKey), Failure> {
    let sign = SigningPublicKey::from_bytes(&args.array()?)?;
    let enc = EncryptionPublicKey::from_bytes(&args.array()?)?;
    Ok((sign, enc))
}

/// A device's public keys.
fn device_public_keys(args: &mut Args) -> Result<DevicePublicKeys, Failure> {
    let (sign, enc) = public_pair(args)?;
    Ok(DevicePublicKeys { sign, enc })
}

/// The account's pinned public keys.
fn account_public_keys(args: &mut Args) -> Result<AccountPublicKeys, Failure> {
    let (sign, enc) = public_pair(args)?;
    Ok(AccountPublicKeys { sign, enc })
}

/// A certificate as crypto.md §1 encodes it, from the fields the server lists.
fn certificate_bytes(account: Id, device: Id, keys: &DevicePublicKeys, at: u64, signature: &[u8; 64]) -> Vec<u8> {
    [account.as_bytes().as_slice(), device.as_bytes(), &keys.sign.to_bytes(), &keys.enc.to_bytes(), &at.to_be_bytes(), signature].concat()
}

mod bundle;
mod passkey;
mod shared;

#[cfg(test)]
mod tests;
