//! The account bundle every device holds and the account's key generations (crypto.md §2 v2, §3
//! v2, §14, §15): reading a bundle, opening one sealed to this browser after a rotation, following
//! rotation statements from pinned keys, an account's keys at every generation, and record ids
//! from the record-id key.

use cilica_crypto::{AccountBundle, AccountHistory, AccountRotation, RecordIdKey};
use zeroize::Zeroizing;

use super::{account_keys, account_public_keys, device_keys, id};
use crate::abi::{Args, BAD_REQUEST, Failure, OpResult};

// ---------- Bundles ---------- //

/// The next argument as a bundle (§15, 132 bytes).
pub(super) fn bundle(args: &mut Args) -> Result<AccountBundle, Failure> {
    AccountBundle::from_bytes(args.bytes()?).map_err(Failure::from)
}

/// `(account_id, account_secret)` → the generation-0 bundle for account keys kept before bundles
/// existed (not knowing the recovery key).
pub(super) fn bundle_first(args: &mut Args) -> OpResult {
    let account_id = id(args)?;
    let keys = account_keys(args)?;
    Ok(vec![AccountBundle::first(account_id, keys, None).to_bytes().to_vec()])
}

/// `(bundle)` → `[generation(u32), account_secret(64), record_id_key(32), recovery_pk]`, the
/// recovery key's public half empty when the bundle doesn't know it.
pub(super) fn bundle_open(args: &mut Args) -> OpResult {
    let bundle = bundle(args)?;
    Ok(vec![
        bundle.generation.to_be_bytes().to_vec(),
        bundle.keys.to_bytes().to_vec(),
        bundle.record_key.to_bytes().to_vec(),
        bundle.recovery.map(|key| key.to_bytes().to_vec()).unwrap_or_default(),
    ])
}

/// `(device_secret, account_id, device_id, sealed, expected_sign, expected_enc, generation)` →
/// the bundle another device sealed to this one (§2, a rotation's handoff), checked to hold the
/// account's keys at `generation` as this browser followed them.
pub(super) fn open_bundle(args: &mut Args) -> OpResult {
    let device = device_keys(args)?;
    let (account, device_id) = (id(args)?, id(args)?);
    let sealed = args.bytes()?.to_vec();
    let expected = account_public_keys(args)?;
    let generation = args.u32()?;
    let bundle = device.open_account_bundle(account, device_id, &sealed, &expected, generation)?;
    Ok(vec![bundle.to_bytes().to_vec()])
}

// ---------- Generations ---------- //

/// `(account_id, pinned_sign, pinned_enc, from_generation, statement…)` → `[sign_pk, enc_pk,
/// generation(u32)]`: the account's keys after following every statement newer than the pin, each
/// verified under the keys before it (§15). Fails with `account_rotation`.
pub(super) fn follow_rotations(args: &mut Args) -> OpResult {
    let account = id(args)?;
    let pinned = account_public_keys(args)?;
    let from = args.u32()?;
    let statements = args.rest().iter().map(|bytes| AccountRotation::from_bytes(bytes)).collect::<Result<Vec<_>, _>>().map_err(|_| Failure("account_rotation"))?;
    let (keys, generation) = AccountRotation::follow(account, &pinned, from, &statements)?;
    Ok(vec![keys.sign.to_bytes().to_vec(), keys.enc.to_bytes().to_vec(), generation.to_be_bytes().to_vec()])
}

/// `(account_id, published_sign, published_enc, generation, (statement, previous)…)` → the
/// account's `sign_pk || enc_pk` at every generation from 0, verified through its rotations to the
/// published keys (§15, §17). Fails with `account_rotation`.
pub(super) fn account_history(args: &mut Args) -> OpResult {
    let account = id(args)?;
    let published = account_public_keys(args)?;
    let generation = args.u32()?;
    let rest = args.rest();
    if !rest.len().is_multiple_of(2) {
        return Err(BAD_REQUEST);
    }
    let rotations: Vec<(Vec<u8>, Vec<u8>)> = rest.chunks_exact(2).map(|pair| (pair[0].clone(), pair[1].clone())).collect();
    let history = AccountHistory::verify(account, &rotations, &published, generation)?;
    Ok((0..=generation)
        .filter_map(|at| history.at(at))
        .map(|keys| [keys.sign.to_bytes(), keys.enc.to_bytes()].concat())
        .collect())
}

// ---------- Record ids ---------- //

/// `(record_id_key, collection, local_id)` → the record's 16-byte id (§14), the same at every
/// generation.
pub(super) fn record_id_key(args: &mut Args) -> OpResult {
    let key = RecordIdKey::from_bytes(&Zeroizing::new(args.array()?));
    let collection = args.str()?.to_string();
    if collection.len() > 255 {
        return Err(BAD_REQUEST);
    }
    let local_id = args.str()?;
    Ok(vec![key.record_id(&collection, local_id).as_bytes().to_vec()])
}
