//! Passkey unlock and the key relay in the browser (crypto.md §11, §18): the passkey's derived key
//! and its certificate, opening the account bundle sealed to it, and sealing or opening a bundle
//! relayed between the app and this browser under a secret from the link's fragment.
//!
//! A passkey's PRF output and a relay secret are passed in for each call and zeroed with the
//! request; nothing here keeps them.

use cilica_crypto::{EncryptionPublicKey, PasskeyCertificate, PasskeySecret, RelayKey, RelayPurpose, passkey_prf_salt};
use zeroize::Zeroizing;

use super::{account_public_keys, bundle, id};
use crate::abi::{Args, BAD_REQUEST, Failure, OpResult};

// ---------- Passkeys ---------- //

/// `()` → `[salt(32)]`: the PRF input every client asks a passkey to evaluate.
pub(super) fn passkey_prf_salt_op() -> OpResult {
    Ok(vec![passkey_prf_salt().to_vec()])
}

/// `(prf_output(32), account_id)` → `[passkey_pk(32)]`: the key this passkey derives for the
/// account, which the account certifies.
pub(super) fn passkey_public_key(args: &mut Args) -> OpResult {
    let secret = passkey(args)?;
    let account = id(args)?;
    Ok(vec![secret.public_key(account).to_bytes().to_vec()])
}

/// `(prf_output, account_id, wrap, pinned_sign, pinned_enc, generation)` → `[bundle]`: the account
/// bundle sealed to this passkey, checked to hold the account's keys at `generation`. The wrong
/// passkey, or keys of another generation, fail with `account_keys`.
pub(super) fn passkey_open(args: &mut Args) -> OpResult {
    let secret = passkey(args)?;
    let account = id(args)?;
    let wrap = args.bytes()?.to_vec();
    let pinned = account_public_keys(args)?;
    let generation = args.u32()?;
    let bundle = secret.open_bundle(account, &wrap, &pinned, generation)?;
    Ok(vec![bundle.to_bytes().to_vec()])
}

/// `(bundle, account_id, credential_id, passkey_pk(32), created_at_ms)` → `[certificate, wrap]`:
/// adding a passkey. The account certifies the passkey's key for this credential and seals the
/// bundle to it.
pub(super) fn passkey_add(args: &mut Args) -> OpResult {
    let bundle = bundle::bundle(args)?;
    let account = id(args)?;
    let credential = args.str()?.to_string();
    let key = EncryptionPublicKey::from_bytes(&args.array()?)?;
    let at = args.u64()?;
    let certificate = bundle.keys.certify_passkey(account, &credential, key, at);
    let wrap = bundle.wrap_for_passkey(account, &certificate);
    Ok(vec![certificate.to_bytes(), wrap])
}

/// `(certificate, account_id, credential_id, pinned_sign, pinned_enc)` → `[passkey_pk]`, or
/// `certificate` when the account didn't certify this passkey.
pub(super) fn passkey_verify(args: &mut Args) -> OpResult {
    let bytes = args.bytes()?.to_vec();
    let account = id(args)?;
    let credential = args.str()?.to_string();
    let pinned = account_public_keys(args)?;
    let certificate = PasskeyCertificate::verify(&bytes, account, &credential, &pinned)?;
    Ok(vec![certificate.public_key().to_bytes().to_vec()])
}

/// The passkey's 32-byte PRF output.
fn passkey(args: &mut Args) -> Result<PasskeySecret, Failure> {
    let output = Zeroizing::new(args.array::<32>()?);
    Ok(PasskeySecret::from_prf(&output))
}

// ---------- Relay ---------- //

/// `(relay_key(32), account_id, relay_id, purpose(u32), bundle)` → `[sealed]`.
pub(super) fn relay_seal(args: &mut Args) -> OpResult {
    let key = relay_key(args)?;
    let (account, relay) = (id(args)?, id(args)?);
    let purpose = relay_purpose(args)?;
    let bundle = bundle::bundle(args)?;
    Ok(vec![key.seal_bundle(account, relay, purpose, &bundle)])
}

/// `(relay_key, account_id, relay_id, purpose, sealed, pinned_sign, pinned_enc, generation)` →
/// `[bundle]`, checked to hold the account's keys at `generation`.
pub(super) fn relay_open(args: &mut Args) -> OpResult {
    let key = relay_key(args)?;
    let (account, relay) = (id(args)?, id(args)?);
    let purpose = relay_purpose(args)?;
    let sealed = args.bytes()?.to_vec();
    let pinned = account_public_keys(args)?;
    let generation = args.u32()?;
    let bundle = key.open_bundle(account, relay, purpose, &sealed, &pinned, generation)?;
    Ok(vec![bundle.to_bytes().to_vec()])
}

/// The relay's 32-byte secret from the link.
fn relay_key(args: &mut Args) -> Result<RelayKey, Failure> {
    let bytes = Zeroizing::new(args.array::<32>()?);
    Ok(RelayKey::from_bytes(&bytes))
}

/// `1` unlocks a new device, `2` adds a passkey.
fn relay_purpose(args: &mut Args) -> Result<RelayPurpose, Failure> {
    match args.u32()? {
        1 => Ok(RelayPurpose::Unlock),
        2 => Ok(RelayPurpose::AddPasskey),
        _ => Err(BAD_REQUEST),
    }
}
