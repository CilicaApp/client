//! Password sign-in and unlock in the browser (crypto.md §20): the client side of OPAQUE in two
//! stateless halves, opening the account bundle sealed to the password's key once the password's
//! endorsement checks out, and sealing it to that key with a fresh endorsement when password
//! unlock is turned on or brought up to date.
//!
//! The password, the sign-in's state and the export key are passed in for each call and zeroed
//! with the request; nothing here keeps them.

use cilica_crypto::{PasswordCertificate, PasswordEndorsement, PasswordLogin, PasswordSecret};
use zeroize::Zeroizing;

use super::{account_public_keys, bundle, id};
use crate::abi::{Args, BAD_REQUEST, Failure, OpResult};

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

/// `(export_key, account_id, certificate, wrap, pinned_sign, pinned_enc, generation
/// [, endorsement_generation, endorsement, endorsed_sign, endorsed_enc])` → `[bundle, current]`:
/// the account bundle sealed to the password's key. The certificate must verify under the pinned
/// keys (`certificate` otherwise). The endorsement the server keeps comes with the account's keys
/// at its generation from the verified history; a key that needs one and doesn't have it fails
/// with `password_endorsement`. Another password, or keys of another generation, fail with
/// `account_keys`. `current` is `[1]` when the unlock is as this build writes it, `[0]` when it
/// should be written again.
pub(super) fn password_open(args: &mut Args) -> OpResult {
    let secret = password(args)?;
    let account = id(args)?;
    let certificate = args.bytes()?.to_vec();
    let wrap = args.bytes()?.to_vec();
    let pinned = account_public_keys(args)?;
    let generation = args.u32()?;
    let endorsement = match args.rest() {
        [] => None,
        [at, signature, sign, enc] => {
            let mut endorsed = Args::new(vec![sign.clone(), enc.clone()]);
            let generation = u32::from_be_bytes(at.as_slice().try_into().map_err(|_| BAD_REQUEST)?);
            let signature = signature.as_slice().try_into().map_err(|_| BAD_REQUEST)?;
            Some((PasswordEndorsement { generation, signature }, account_public_keys(&mut endorsed)?))
        }
        _ => return Err(BAD_REQUEST),
    };
    let certificate = PasswordCertificate::verify(&certificate, account, &pinned)?;
    let opened = secret.open_bundle(account, &certificate, &wrap, &pinned, generation, endorsement.as_ref().map(|(endorsement, keys)| (endorsement, keys)))?;
    Ok(vec![opened.bundle.to_bytes().to_vec(), vec![u8::from(opened.current)]])
}

/// `(bundle, export_key, account_id, created_at_ms)` → `[certificate, wrap, endorsement]`:
/// turning password unlock on, or bringing it up to date. The account certifies the password's
/// key and seals the bundle to it, and the password endorses the bundle's keys at its generation.
pub(super) fn password_add(args: &mut Args) -> OpResult {
    let bundle = bundle::bundle(args)?;
    let secret = password(args)?;
    let account = id(args)?;
    let at = args.u64()?;
    let certificate = bundle.keys.certify_password(account, secret.public_key(account), at);
    let wrap = bundle.wrap_for_password(account, &certificate);
    let endorsement = secret.endorse(account, &bundle.keys.public_keys(), bundle.generation);
    Ok(vec![certificate.to_bytes(), wrap, endorsement.signature.to_vec()])
}

/// The password's 64-byte export key.
fn password(args: &mut Args) -> Result<PasswordSecret, Failure> {
    let bytes = Zeroizing::new(args.array::<64>()?);
    Ok(PasswordSecret::from_export_key(bytes.as_ref())?)
}
