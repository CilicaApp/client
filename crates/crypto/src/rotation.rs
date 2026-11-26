//! §15 Account key generations: the bundle of account secrets every device holds (§2 v2), the
//! signed statement that moves an account to new keys after a device is removed, the record-id
//! key that outlives rotations (§14), and the recovery wrap that survives them (§3 v2).

use core::fmt;

use zeroize::Zeroizing;

use crate::encoding::Reader;
use crate::keys::EncryptionPublicKey;
use crate::primitives::{hkdf_expand, hkdf_extract, hpke_open, hpke_seal};
use crate::{AccountKeys, AccountPublicKeys, DeviceCertificate, DeviceKeys, Error, Id, RecoverySecret, Result, SigningPublicKey};

/// HPKE info prefix for a bundle sealed to a device.
const BUNDLE_CONTEXT: &[u8] = b"cilica/account-keys/v2";

/// HPKE info prefix for the bundle sealed to the recovery key.
const RECOVERY_CONTEXT: &[u8] = b"cilica/recovery/v2";

/// Signature prefix for a rotation statement.
const ROTATION_CONTEXT: &[u8] = b"cilica/account-rotation/v1";

/// Info prefix for record ids (crypto.md §14, unchanged).
const RECORD_ID_CONTEXT: &[u8] = b"cilica/record-id/v1";

/// Length of a bundle's plaintext.
const BUNDLE_LEN: usize = 4 + 64 + 32 + 32;

/// Length of an encoded rotation statement.
const ROTATION_LEN: usize = 16 + 4 + 32 + 32 + 64 + 64;

/// Length of a v1 recovery wrap: `nonce(24) || ciphertext(64 + 16)`.
const RECOVERY_V1_LEN: usize = 24 + 64 + 16;

// ---------- Record ids ---------- //

/// The key record ids derive from (crypto.md §14). It is HKDF-Extract over the account's first
/// keys, so ids stay byte for byte what §14 v1 gives, and it carries on unchanged when the
/// account keys rotate: renaming every record on every rotation would serve no one.
pub struct RecordIdKey(Zeroizing<[u8; 32]>);

impl RecordIdKey {
    /// The key for an account whose generation-0 keys are `keys`:
    /// `HKDF-Extract(salt = account_id, ikm = sign_seed || enc_secret)`.
    pub fn derive(account_id: Id, keys: &AccountKeys) -> Self {
        Self(hkdf_extract(keys.to_bytes().as_ref(), account_id.as_bytes()))
    }

    /// Restores a key kept in local storage.
    pub fn from_bytes(bytes: &[u8; 32]) -> Self {
        Self(Zeroizing::new(*bytes))
    }

    /// The raw key, for local storage. Handle with care.
    pub fn to_bytes(&self) -> Zeroizing<[u8; 32]> {
        self.0.clone()
    }

    /// The server id of a record (§14): `HKDF-Expand(key, "cilica/record-id/v1" ||
    /// len(collection) || collection || local_id)`, first 16 bytes, as a version-8 UUID.
    pub fn record_id(&self, collection: &str, local_id: &str) -> Id {
        let length = u8::try_from(collection.len()).expect("collection names are short");
        let info = [RECORD_ID_CONTEXT, &[length], collection.as_bytes(), local_id.as_bytes()].concat();
        uuid_v8(&hkdf_expand(&self.0, &info))
    }
}

impl Clone for RecordIdKey {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

impl fmt::Debug for RecordIdKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("RecordIdKey(..)")
    }
}

/// The first 16 bytes of `okm` with the UUID version (8) and RFC 9562 variant bits set.
pub(crate) fn uuid_v8(okm: &[u8; 32]) -> Id {
    let mut id = [0u8; 16];
    id.copy_from_slice(&okm[..16]);
    id[6] = (id[6] & 0x0f) | 0x80;
    id[8] = (id[8] & 0x3f) | 0x80;
    Id::from_bytes(id)
}

// ---------- The bundle ---------- //

/// Everything secret a device holds for its account: the account keys of the current generation,
/// the record-id key, and the recovery key's public half when the device knows it (so a rotation
/// can re-wrap the account for recovery without the recovery key itself).
///
/// The plaintext is `generation(u32) || sign_seed(32) || enc_secret(32) || record_id_key(32) ||
/// recovery_pk(32)`, the recovery key all zeros when unknown.
pub struct AccountBundle {
    /// Starts at 0 and counts up with each rotation.
    pub generation: u32,
    pub keys: AccountKeys,
    pub record_key: RecordIdKey,
    pub recovery: Option<EncryptionPublicKey>,
}

impl AccountBundle {
    /// The bundle of an account's first keys, made on its first device.
    pub fn first(account_id: Id, keys: AccountKeys, recovery: Option<EncryptionPublicKey>) -> Self {
        let record_key = RecordIdKey::derive(account_id, &keys);
        Self { generation: 0, keys, record_key, recovery }
    }

    /// The plaintext layout, for local storage. Handle with care.
    pub fn to_bytes(&self) -> Zeroizing<Vec<u8>> {
        let recovery = self.recovery.map_or([0u8; 32], |key| key.to_bytes());
        Zeroizing::new([self.generation.to_be_bytes().as_slice(), self.keys.to_bytes().as_ref(), self.record_key.0.as_ref(), &recovery].concat())
    }

    /// Restores a bundle from [`Self::to_bytes`]. Fails with [`Error::Malformed`] on any other
    /// layout.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        if bytes.len() != BUNDLE_LEN {
            return Err(Error::Malformed);
        }
        let mut reader = Reader::new(bytes);
        let generation = reader.u32()?;
        let keys: Zeroizing<[u8; 64]> = Zeroizing::new(reader.array()?);
        let record: Zeroizing<[u8; 32]> = Zeroizing::new(reader.array()?);
        let recovery: [u8; 32] = reader.array()?;
        reader.finish()?;
        let recovery = if recovery == [0; 32] { None } else { Some(EncryptionPublicKey::from_bytes(&recovery).map_err(|_| Error::Malformed)?) };
        Ok(Self { generation, keys: AccountKeys::from_bytes(&keys), record_key: RecordIdKey::from_bytes(&record), recovery })
    }

    /// §2 v2: HPKE-seals the bundle to a device this account has certified. Returns
    /// `enc(32) || ciphertext`. Fails with [`Error::Certificate`] unless `device` was signed by
    /// these account keys.
    pub fn seal_to_device(&self, device: &DeviceCertificate) -> Result<Vec<u8>> {
        let reissued = self.keys.certify_device(device.account_id(), device.device_id(), device.keys(), device.created_at_ms());
        if reissued != *device {
            return Err(Error::Certificate);
        }
        let info = [BUNDLE_CONTEXT, device.account_id().as_bytes(), device.device_id().as_bytes()].concat();
        Ok(hpke_seal(device.keys().enc.as_bytes(), &info, &self.to_bytes()))
    }

    /// §3 v2: HPKE-seals the bundle to the recovery key's public half, for the server to keep.
    /// `None` when this bundle doesn't know the recovery key.
    pub fn wrap_for_recovery(&self, account_id: Id) -> Option<Vec<u8>> {
        let recovery = self.recovery?;
        Some(hpke_seal(recovery.as_bytes(), &recovery_info(account_id), &self.to_bytes()))
    }

    /// §15: moves the account to new keys. Returns the next generation's bundle (same record-id
    /// key and recovery key) and the statement, signed by both the old and the new signing key,
    /// that lets every device and contact follow the change.
    pub fn rotate(&self, account_id: Id) -> (AccountBundle, AccountRotation) {
        let keys = AccountKeys::generate();
        let mut statement = AccountRotation { account_id, generation: self.generation + 1, keys: keys.public_keys(), old_signature: [0; 64], new_signature: [0; 64] };
        let message = statement.signed_message();
        statement.old_signature = self.keys.sign(&message);
        statement.new_signature = keys.sign(&message);
        (AccountBundle { generation: statement.generation, keys, record_key: self.record_key.clone(), recovery: self.recovery }, statement)
    }

    /// Restores a bundle from a decrypted plaintext of either version and checks its keys are the
    /// account's at `generation`. A v1 plaintext is the bare 64-byte account keys of generation 0.
    pub(crate) fn from_plaintext(account_id: Id, plaintext: &[u8], expected: &AccountPublicKeys, generation: u32, recovery: Option<EncryptionPublicKey>) -> Result<Self> {
        let bundle = if plaintext.len() == 64 {
            let keys: Zeroizing<[u8; 64]> = Zeroizing::new(plaintext.try_into().map_err(|_| Error::AccountKeys)?);
            AccountBundle::first(account_id, AccountKeys::from_bytes(&keys), recovery)
        } else {
            let mut bundle = Self::from_bytes(plaintext).map_err(|_| Error::AccountKeys)?;
            bundle.recovery = bundle.recovery.or(recovery);
            bundle
        };
        if bundle.generation != generation || bundle.keys.public_keys() != *expected {
            return Err(Error::AccountKeys);
        }
        Ok(bundle)
    }
}

impl fmt::Debug for AccountBundle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "AccountBundle(generation {}, ..)", self.generation)
    }
}

impl DeviceKeys {
    /// Opens a bundle sealed to this device by [`AccountBundle::seal_to_device`], or account
    /// keys sealed by [`AccountKeys::seal_to_device`] (§2 v1, generation 0).
    ///
    /// `expected` and `generation` are the account's public keys and generation as this device
    /// knows them (pinned, or followed through verified rotations). HPKE base mode doesn't
    /// authenticate the sender, so this check is what stops a server from handing the device
    /// someone else's keys. Fails with [`Error::AccountKeys`].
    pub fn open_account_bundle(&self, account_id: Id, device_id: Id, sealed: &[u8], expected: &AccountPublicKeys, generation: u32) -> Result<AccountBundle> {
        let v2 = [BUNDLE_CONTEXT, account_id.as_bytes(), device_id.as_bytes()].concat();
        if let Some(plaintext) = hpke_open(self.enc_secret(), &v2, sealed) {
            return AccountBundle::from_plaintext(account_id, &plaintext, expected, generation, None);
        }
        let keys = self.open_account_keys(account_id, device_id, sealed, expected)?;
        if generation != 0 {
            return Err(Error::AccountKeys);
        }
        Ok(AccountBundle::first(account_id, keys, None))
    }
}

// ---------- Recovery ---------- //

impl RecoverySecret {
    /// The public half of the key the recovery secret derives for §3 v2: the X25519 key for
    /// `HKDF-SHA256(ikm = recovery_secret, salt = account_id, info = "cilica/recovery-kem/v1")`.
    pub fn public_key(&self, account_id: Id) -> EncryptionPublicKey {
        EncryptionPublicKey::for_secret(&self.kem_secret(account_id))
    }

    /// Opens the account's recovery wrap of either version and checks it holds the account's
    /// keys at `generation`. A v1 wrap (§3) only ever holds generation 0. Either way the bundle
    /// comes back knowing the recovery key, so this device can re-wrap after a rotation. Fails
    /// with [`Error::AccountKeys`].
    pub fn open_bundle(&self, account_id: Id, wrap: &[u8], expected: &AccountPublicKeys, generation: u32) -> Result<AccountBundle> {
        let recovery = Some(self.public_key(account_id));
        if wrap.len() == RECOVERY_V1_LEN {
            let keys = self.open_account_keys(account_id, wrap, expected)?;
            if generation != 0 {
                return Err(Error::AccountKeys);
            }
            return Ok(AccountBundle::first(account_id, keys, recovery));
        }
        let plaintext = hpke_open(&self.kem_secret(account_id), &recovery_info(account_id), wrap).ok_or(Error::AccountKeys)?;
        AccountBundle::from_plaintext(account_id, &plaintext, expected, generation, recovery)
    }
}

/// `"cilica/recovery/v2" || account_id`.
fn recovery_info(account_id: Id) -> Vec<u8> {
    [RECOVERY_CONTEXT, account_id.as_bytes()].concat()
}

// ---------- Rotation statements ---------- //

/// §15: an account's statement that it moved from the keys of one generation to the next.
///
/// Signed over `"cilica/account-rotation/v1" || account_id || generation || new_sign_pk ||
/// new_enc_pk` by the previous signing key, which ties it to what devices and contacts pinned,
/// and by the new one, which proves the new keys are held. Encoded as `account_id(16) ||
/// generation(u32) || new_sign_pk(32) || new_enc_pk(32) || old_signature(64) ||
/// new_signature(64)`, 212 bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountRotation {
    account_id: Id,
    generation: u32,
    keys: AccountPublicKeys,
    old_signature: [u8; 64],
    new_signature: [u8; 64],
}

impl AccountRotation {
    /// Parses a statement without verifying it.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        if bytes.len() != ROTATION_LEN {
            return Err(Error::Malformed);
        }
        let mut reader = Reader::new(bytes);
        let account_id = reader.id()?;
        let generation = reader.u32()?;
        let sign = SigningPublicKey::from_bytes(&reader.array()?)?;
        let enc = EncryptionPublicKey::from_bytes(&reader.array()?)?;
        let old_signature = reader.array()?;
        let new_signature = reader.array()?;
        reader.finish()?;
        Ok(Self { account_id, generation, keys: AccountPublicKeys { sign, enc }, old_signature, new_signature })
    }

    /// The encoded statement.
    pub fn to_bytes(&self) -> Vec<u8> {
        [self.signed_fields().as_slice(), &self.old_signature, &self.new_signature].concat()
    }

    /// The generation this statement moves to.
    pub fn generation(&self) -> u32 {
        self.generation
    }

    /// The new public keys it claims, trusted only after [`Self::verify`].
    pub fn keys(&self) -> &AccountPublicKeys {
        &self.keys
    }

    /// Checks the statement moves `account_id` from `previous` (the keys of `generation - 1`) to
    /// its new keys, and returns them. Fails with [`Error::AccountRotation`].
    pub fn verify(&self, account_id: Id, previous: &AccountPublicKeys, previous_generation: u32) -> Result<AccountPublicKeys> {
        let message = self.signed_message();
        if self.account_id != account_id
            || Some(self.generation) != previous_generation.checked_add(1)
            || !previous.sign.verifies(&message, &self.old_signature)
            || !self.keys.sign.verifies(&message, &self.new_signature)
        {
            return Err(Error::AccountRotation);
        }
        Ok(self.keys)
    }

    /// Follows `rotations` (oldest first; earlier generations than `from` are skipped) from the
    /// keys pinned at generation `from`, and returns the newest keys and their generation. A
    /// statement that doesn't follow on stops everything with [`Error::AccountRotation`].
    pub fn follow(account_id: Id, pinned: &AccountPublicKeys, from: u32, rotations: &[AccountRotation]) -> Result<(AccountPublicKeys, u32)> {
        let mut current = (*pinned, from);
        let mut ordered: Vec<&AccountRotation> = rotations.iter().filter(|rotation| rotation.generation > from).collect();
        ordered.sort_by_key(|rotation| rotation.generation);
        for rotation in ordered {
            current = (rotation.verify(account_id, &current.0, current.1)?, rotation.generation);
        }
        Ok(current)
    }

    /// The fields in front of the signatures.
    fn signed_fields(&self) -> Vec<u8> {
        [self.account_id.as_bytes().as_slice(), &self.generation.to_be_bytes(), &self.keys.sign.to_bytes(), &self.keys.enc.to_bytes()].concat()
    }

    /// `"cilica/account-rotation/v1" || fields`.
    fn signed_message(&self) -> Vec<u8> {
        [ROTATION_CONTEXT, &self.signed_fields()].concat()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(byte: u8) -> Id {
        Id::from_bytes([byte; 16])
    }

    #[test]
    fn record_id_key_gives_the_v1_ids() {
        let keys = AccountKeys::generate();
        let key = RecordIdKey::derive(id(1), &keys);
        assert_eq!(key.record_id("note", "019a"), keys.record_id(id(1), "note", "019a"));
        assert_eq!(key.record_id("person", "x"), keys.record_id(id(1), "person", "x"));
    }

    #[test]
    fn bundles_round_trip_and_open_only_for_their_generation() {
        let account = id(1);
        let secret = RecoverySecret::generate();
        let first = AccountBundle::first(account, AccountKeys::generate(), Some(secret.public_key(account)));
        let device = DeviceKeys::generate();
        let cert = first.keys.certify_device(account, id(2), &device.public_keys(), 1);
        let sealed = first.seal_to_device(&cert).unwrap();
        let opened = device.open_account_bundle(account, id(2), &sealed, &first.keys.public_keys(), 0).unwrap();
        assert_eq!(*opened.to_bytes(), *first.to_bytes());
        assert_eq!(device.open_account_bundle(account, id(2), &sealed, &first.keys.public_keys(), 1).unwrap_err(), Error::AccountKeys);
        assert_eq!(*AccountBundle::from_bytes(&first.to_bytes()).unwrap().to_bytes(), *first.to_bytes());

        // v1 sealing still opens, as generation 0
        let v1 = first.keys.seal_to_device(&cert).unwrap();
        let opened = device.open_account_bundle(account, id(2), &v1, &first.keys.public_keys(), 0).unwrap();
        assert_eq!(opened.keys.public_keys(), first.keys.public_keys());
        assert_eq!(opened.record_key.record_id("note", "a"), first.record_key.record_id("note", "a"));
    }

    #[test]
    fn rotations_chain_and_reject_forks() {
        let account = id(1);
        let first = AccountBundle::first(account, AccountKeys::generate(), None);
        let (second, statement) = first.rotate(account);
        let (third, statement2) = second.rotate(account);
        assert_eq!(third.generation, 2);
        let parsed = AccountRotation::from_bytes(&statement.to_bytes()).unwrap();
        assert_eq!(parsed.verify(account, &first.keys.public_keys(), 0).unwrap(), second.keys.public_keys());
        let followed = AccountRotation::follow(account, &first.keys.public_keys(), 0, &[statement2.clone(), statement.clone()]).unwrap();
        assert_eq!(followed, (third.keys.public_keys(), 2));
        // The record-id key and recovery key carry on
        assert_eq!(third.record_key.record_id("note", "a"), first.record_key.record_id("note", "a"));

        // A statement signed only by new keys (someone without the old ones) doesn't verify
        let (forged, _) = AccountBundle::first(account, AccountKeys::generate(), None).rotate(account);
        let mut fake = statement.clone();
        fake.keys = forged.keys.public_keys();
        assert_eq!(fake.verify(account, &first.keys.public_keys(), 0).unwrap_err(), Error::AccountRotation);
        // Skipping a generation, or another account, doesn't either
        assert!(AccountRotation::follow(account, &first.keys.public_keys(), 0, std::slice::from_ref(&statement2)).is_err());
        assert!(statement.verify(id(9), &first.keys.public_keys(), 0).is_err());
    }

    #[test]
    fn recovery_v2_survives_rotation_and_v1_still_opens() {
        let account = id(1);
        let secret = RecoverySecret::generate();
        let first = AccountBundle::first(account, AccountKeys::generate(), Some(secret.public_key(account)));
        let (second, _) = first.rotate(account);
        let wrap = second.wrap_for_recovery(account).unwrap();
        let opened = secret.open_bundle(account, &wrap, &second.keys.public_keys(), 1).unwrap();
        assert_eq!(*opened.to_bytes(), *second.to_bytes());
        assert!(RecoverySecret::generate().open_bundle(account, &wrap, &second.keys.public_keys(), 1).is_err());

        // A v1 wrap opens as generation 0 and learns the recovery key
        let v1 = first.keys.wrap_for_recovery(account, &secret);
        let opened = secret.open_bundle(account, &v1, &first.keys.public_keys(), 0).unwrap();
        assert_eq!(opened.recovery, Some(secret.public_key(account)));
        assert!(secret.open_bundle(account, &v1, &first.keys.public_keys(), 1).is_err());
        assert!(AccountBundle::first(account, AccountKeys::generate(), None).wrap_for_recovery(account).is_none());
    }
}
