//! Password sign-in and unlock in the browser (crypto.md §20): the client side of OPAQUE in two
//! stateless halves, opening the account bundle sealed to the password's key, and sealing it to
//! that key when password unlock is turned on.
//!
//! The password, the sign-in's state and the export key are passed in for each call and zeroed
//! with the request; nothing here keeps them.

use cilica_crypto::{PasswordCertificate, PasswordLogin, PasswordSecret};
use zeroize::Zeroizing;

use super::{account_public_keys, bundle, id};
use crate::abi::{Args, Failure, OpResult};

// ---------- Sign-in ---------- //

/// `(password)` → `[state, request]`: starts a sign-in. `request` goes to the server's
/// `/opaque/login`; `state` comes back with the server's answer.
pub(super) fn password_login_start(args: &mut Args) -> OpResult {
    let password = Zeroizing::new(args.str()?.to_string());
    let (login, request) = PasswordLogin::start(&password)?;
    Ok(vec![login.to_state().to_vec(), request])
}

/// `(password, state, response)` → `[finalization, export_key(64)]`: finishes a sign-in with the
/// server's answer. A wrong password, or an account without one, fails with `password`.
pub(super) fn password_login_finish(args: &mut Args) -> OpResult {
    let password = Zeroizing::new(args.str()?.to_string());
    let state = Zeroizing::new(args.bytes()?.to_vec());
    let response = args.bytes()?.to_vec();
    let login = PasswordLogin::from_state(&password, &state)?;
    let (finalization, secret) = login.finish(&response)?;
    Ok(vec![finalization, secret.export_key().to_vec()])
}

// ---------- Unlock ---------- //

/// `(export_key, account_id, certificate, wrap, pinned_sign, pinned_enc, generation)` →
/// `[bundle]`: the account bundle sealed to the password's key. The certificate must verify
/// under the pinned keys (`certificate` otherwise); another password, or keys of another
/// generation, fail with `account_keys`.
pub(super) fn password_open(args: &mut Args) -> OpResult {
    let secret = password(args)?;
    let account = id(args)?;
    let certificate = args.bytes()?.to_vec();
    let wrap = args.bytes()?.to_vec();
    let pinned = account_public_keys(args)?;
    let generation = args.u32()?;
    PasswordCertificate::verify(&certificate, account, &pinned)?;
    let bundle = secret.open_bundle(account, &wrap, &pinned, generation)?;
    Ok(vec![bundle.to_bytes().to_vec()])
}

/// `(bundle, export_key, account_id, created_at_ms)` → `[certificate, wrap]`: turning password
/// unlock on. The account certifies the password's key and seals the bundle to it.
pub(super) fn password_add(args: &mut Args) -> OpResult {
    let bundle = bundle::bundle(args)?;
    let secret = password(args)?;
    let account = id(args)?;
    let at = args.u64()?;
    let certificate = bundle.keys.certify_password(account, secret.public_key(account), at);
    let wrap = bundle.wrap_for_password(account, &certificate);
    Ok(vec![certificate.to_bytes(), wrap])
}

/// The password's 64-byte export key.
fn password(args: &mut Args) -> Result<PasswordSecret, Failure> {
    let bytes = Zeroizing::new(args.array::<64>()?);
    Ok(PasswordSecret::from_export_key(bytes.as_ref())?)
}
