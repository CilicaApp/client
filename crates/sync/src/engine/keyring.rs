//! The keys sync works with while it runs: this device's keys, the personal space's key for every
//! epoch it has needed, and the account's devices whose certificates verify under the account's
//! pinned key, current and removed (so what a removed device wrote before still opens). Seals
//! what goes up and opens what comes down (crypto.md §7), signature first.

use std::collections::BTreeMap;
use std::sync::Arc;

use cilica_crypto::plaintext::{frame, unframe};
use cilica_crypto::{Envelope, EnvelopeHeader, Kind, SpaceKey};
use uuid::Uuid;

use crate::keys::{AccountDevices, Identity, crypto_id};

/// Why an envelope couldn't be opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Unopened {
    /// Signed by a device this keyring doesn't know (yet): refresh the devices and try again.
    UnknownDevice,
    /// Sealed under an epoch this keyring has no key for (yet): refresh the keys and try again.
    UnknownEpoch,
    /// Doesn't verify or decrypt: never use it.
    Invalid,
}

/// The keys for the personal space.
pub(crate) struct Keyring {
    pub identity: Arc<Identity>,
    pub space_id: Uuid,
    /// The epoch new content is sealed under.
    pub epoch: u32,
    keys: BTreeMap<u32, SpaceKey>,
    devices: AccountDevices,
}

impl Keyring {
    /// A keyring for the personal space at its current epoch, trusting `devices`.
    pub fn new(identity: Arc<Identity>, space_id: Uuid, epoch: u32, key: SpaceKey, devices: AccountDevices) -> Self {
        Self { identity, space_id, epoch, keys: BTreeMap::from([(epoch, key)]), devices }
    }

    /// Adds keys for older epochs (from the epoch chain).
    pub fn add_keys(&mut self, keys: BTreeMap<u32, SpaceKey>) {
        for (epoch, key) in keys {
            self.keys.entry(epoch).or_insert(key);
        }
    }

    /// Replaces the trusted devices.
    pub fn set_devices(&mut self, devices: AccountDevices) {
        self.devices = devices;
    }

    /// The account's devices, current and removed.
    pub fn devices(&self) -> &AccountDevices {
        &self.devices
    }

    /// The server id of the record for a row (crypto.md §14).
    pub fn record_id(&self, collection: &str, local_id: &str) -> Uuid {
        Uuid::from_bytes(*self.identity.account.record_id(self.identity.account(), collection, local_id).as_bytes())
    }

    /// Seals `plaintext` as `kind` for `object`, under the current epoch, signed by this device.
    /// Large plaintexts are deflated first.
    pub fn seal(&self, kind: Kind, object: Uuid, plaintext: &[u8]) -> Vec<u8> {
        let header = EnvelopeHeader { kind, space_id: crypto_id(self.space_id), epoch: self.epoch, object_id: crypto_id(object), author_device_id: self.identity.device() };
        let key = &self.keys[&self.epoch];
        self.identity.device.seal_envelope(&header, key, &frame(plaintext))
    }

    /// Opens an envelope of `kind` for `object` in the personal space: checks the author is one
    /// of the account's certified devices (a removed one included: the server takes nothing new
    /// from it, so what it signed is from before) and the signature verifies, then decrypts.
    pub fn open(&self, bytes: &[u8], kind: Kind, object: Uuid) -> Result<Vec<u8>, Unopened> {
        let envelope = Envelope::parse(bytes).map_err(|_| Unopened::Invalid)?;
        let header = envelope.header();
        if header.kind != kind || header.space_id != crypto_id(self.space_id) || header.object_id != crypto_id(object) {
            return Err(Unopened::Invalid);
        }
        let author = Uuid::from_bytes(*header.author_device_id.as_bytes());
        let device = self.devices.author(&author).ok_or(Unopened::UnknownDevice)?;
        let key = self.keys.get(&header.epoch).ok_or(Unopened::UnknownEpoch)?;
        let framed = envelope.open(kind, crypto_id(self.space_id), crypto_id(object), device, key).map_err(|_| Unopened::Invalid)?;
        unframe(&framed).ok_or(Unopened::Invalid)
    }
}
