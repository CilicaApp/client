//! The account's keys through its rotations (crypto.md §15), as the key directory lists them, and
//! the devices whose certificates verify under the generation they name.

use cilica_crypto::{AccountHistory, AccountPublicKeys, DevicePublicKeys, EncryptionPublicKey, Id, SigningPublicKey};

use super::certificate_bytes;
use super::store::crypto_id;
use super::trust::public_keys;
use crate::connection::{AccountKeysWire, ListedKeys};

/// The account's verified history from its published keys and rotations, or `None` when the
/// rotations don't lead to the published keys.
pub(crate) fn account_history(account: Id, wire: &AccountKeysWire) -> Option<AccountHistory> {
    let published = public_keys(wire).ok()?;
    AccountHistory::verify(account, &wire.rotation_pairs(), &published, wire.generation).ok()
}

/// Whether `pinned` keys are one of the generations on the account's path.
pub(crate) fn on_path(history: &AccountHistory, pinned: &AccountPublicKeys) -> bool {
    (0..=history.current().1).any(|generation| history.includes(pinned, generation))
}

/// A listed device's keys, current or removed, when its certificate verifies under the
/// account's keys of the generation it names.
pub(crate) fn certified_keys(account: Id, device: ListedKeys<'_>, history: &AccountHistory) -> Option<DevicePublicKeys> {
    let keys = DevicePublicKeys {
        sign: SigningPublicKey::from_bytes(&device.sign_pk.array()?).ok()?,
        enc: EncryptionPublicKey::from_bytes(&device.enc_pk.array()?).ok()?,
    };
    let bytes = certificate_bytes(account, crypto_id(device.id), &keys, device.certified_at_ms, &device.certificate.0);
    history.certify(&bytes, device.generation)
}
