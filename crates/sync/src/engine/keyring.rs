//! The keys sync works with while it runs: this device's keys, the personal space's key for every
//! epoch it has needed, and the account's devices whose certificates verify under the account's
//! pinned key, current and removed (so what a removed device wrote before still opens). Seals
//! what goes up and opens what comes down (crypto.md §7), signature first. The [`Opener`] half
//! is shared with the server's task runner, which only ever opens.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::sync::Arc;

use cilica_crypto::{Envelope, EnvelopeHeader, Kind, SpaceKey};
use flate2::Compression;
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use uuid::Uuid;

use crate::keys::{AccountDevices, Identity, crypto_id};

/// Plaintext framing: one byte saying how the rest is stored.
const RAW: u8 = 0;
/// The rest is deflated.
const DEFLATE: u8 = 1;
/// Smaller payloads aren't worth compressing.
const COMPRESS_FROM: usize = 256;
/// Largest plaintext a payload may inflate to, so a hostile one can't fill memory.
const MAX_PLAINTEXT: u64 = 256 * 1024 * 1024;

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

/// What opening envelopes in one space needs: the space's key for every epoch known, and the
/// devices whose signatures are accepted. The sync engine's [`Keyring`] holds one, and so does the
/// server's task runner, which can open but never write.
#[derive(Clone)]
pub(crate) struct Opener {
    pub space_id: Uuid,
    keys: BTreeMap<u32, SpaceKey>,
    devices: AccountDevices,
}

impl Opener {
    /// An opener for `space_id` with `keys` by epoch, trusting `devices`.
    pub fn new(space_id: Uuid, keys: BTreeMap<u32, SpaceKey>, devices: AccountDevices) -> Self {
        Self { space_id, keys, devices }
    }

    /// The key for an epoch, if known.
    pub fn key(&self, epoch: u32) -> Option<&SpaceKey> {
        self.keys.get(&epoch)
    }

    /// The account's devices, current and removed.
    pub fn devices(&self) -> &AccountDevices {
        &self.devices
    }

    /// Opens an envelope of `kind` for `object` in the space: checks the author is one of the
    /// account's certified devices (a removed one included: the server takes nothing new from
    /// it, so what it signed is from before) and the signature verifies, then decrypts.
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

/// The keys for the personal space, with this device's identity to seal under.
pub(crate) struct Keyring {
    pub identity: Arc<Identity>,
    pub space_id: Uuid,
    /// The epoch new content is sealed under.
    pub epoch: u32,
    opener: Opener,
}

impl Keyring {
    /// A keyring for the personal space at its current epoch, trusting `devices`.
    pub fn new(identity: Arc<Identity>, space_id: Uuid, epoch: u32, key: SpaceKey, devices: AccountDevices) -> Self {
        Self { identity, space_id, epoch, opener: Opener::new(space_id, BTreeMap::from([(epoch, key)]), devices) }
    }

    /// Adds keys for older epochs (from the epoch chain).
    pub fn add_keys(&mut self, keys: BTreeMap<u32, SpaceKey>) {
        for (epoch, key) in keys {
            self.opener.keys.entry(epoch).or_insert(key);
        }
    }

    /// Replaces the trusted devices.
    pub fn set_devices(&mut self, devices: AccountDevices) {
        self.opener.devices = devices;
    }

    /// The account's devices, current and removed.
    pub fn devices(&self) -> &AccountDevices {
        self.opener.devices()
    }

    /// The server id of the record for a row (crypto.md §14).
    pub fn record_id(&self, collection: &str, local_id: &str) -> Uuid {
        Uuid::from_bytes(*self.identity.account.record_id(self.identity.account(), collection, local_id).as_bytes())
    }

    /// Seals `plaintext` as `kind` for `object`, under the current epoch, signed by this device.
    /// Large plaintexts are deflated first.
    pub fn seal(&self, kind: Kind, object: Uuid, plaintext: &[u8]) -> Vec<u8> {
        let header = EnvelopeHeader { kind, space_id: crypto_id(self.space_id), epoch: self.epoch, object_id: crypto_id(object), author_device_id: self.identity.device() };
        let key = self.opener.key(self.epoch).expect("the keyring holds its current epoch");
        self.identity.device.seal_envelope(&header, key, &frame(plaintext))
    }

    /// Opens an envelope of `kind` for `object` in the personal space (see [`Opener::open`]).
    pub fn open(&self, bytes: &[u8], kind: Kind, object: Uuid) -> Result<Vec<u8>, Unopened> {
        self.opener.open(bytes, kind, object)
    }
}

/// `RAW || plaintext`, or `DEFLATE || deflate(plaintext)` when that is smaller.
pub(crate) fn frame(plaintext: &[u8]) -> Vec<u8> {
    if plaintext.len() >= COMPRESS_FROM {
        let mut encoder = DeflateEncoder::new(vec![DEFLATE], Compression::default());
        if encoder.write_all(plaintext).is_ok()
            && let Ok(compressed) = encoder.finish()
            && compressed.len() < plaintext.len() + 1
        {
            return compressed;
        }
    }
    [&[RAW], plaintext].concat()
}

/// The plaintext inside a frame, or `None` for an unknown framing or damaged data.
pub(crate) fn unframe(framed: &[u8]) -> Option<Vec<u8>> {
    let (&format, rest) = framed.split_first()?;
    match format {
        RAW => Some(rest.to_vec()),
        DEFLATE => {
            let mut out = Vec::new();
            DeflateDecoder::new(rest).take(MAX_PLAINTEXT + 1).read_to_end(&mut out).ok()?;
            (out.len() as u64 <= MAX_PLAINTEXT).then_some(out)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_compress_large_plaintexts_only() {
        let small = b"tiny".to_vec();
        assert_eq!(frame(&small)[0], RAW);
        assert_eq!(unframe(&frame(&small)).unwrap(), small);
        let large = "the same words again and again ".repeat(100).into_bytes();
        let framed = frame(&large);
        assert_eq!(framed[0], DEFLATE);
        assert!(framed.len() < large.len() / 4);
        assert_eq!(unframe(&framed).unwrap(), large);
        assert_eq!(unframe(&[9, 1, 2]), None);
        assert_eq!(unframe(&[]), None);
    }
}
