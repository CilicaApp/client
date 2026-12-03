//! Secret keys on this computer, kept in the OS keychain through a [`KeyVault`].
//!
//! Three entries sit beside the session token, each JSON naming the account it belongs to:
//!
//! - `server.device-keys`: this device's id and its own key pair, with the server and account.
//! - `server.account-keys`: the account's bundle (crypto.md §15): its private keys of the current
//!   generation, the record-id key and the recovery public key, shared by every device of the account.
//! - `server.space-keys`: the newest key of each of the account's spaces, cached so a key granted
//!   by a device that was later removed still opens here. Older epochs come from the epoch chain.
//!
//! The device entry is written last and removed first, so its presence means the other two are
//! complete. Keys never leave this module except as the crypto crate's zeroizing types.

use std::collections::BTreeMap;
use std::sync::Arc;

use base64ct::{Base64UrlUnpadded, Encoding};
use cilica_crypto::{AccountBundle, AccountKeys, DeviceKeys, Id, SpaceKey};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::account::VaultError;
use crate::error::{SyncError, SyncResult};

// ---------- Vault ---------- //

/// A keychain entry for encryption keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum KeyEntry {
    /// This device's id and key pair.
    Device,
    /// The account's private keys.
    Account,
    /// Cached space keys.
    Spaces,
}

impl KeyEntry {
    /// The keychain account the entry is saved under.
    pub fn name(self) -> &'static str {
        match self {
            Self::Device => "server.device-keys",
            Self::Account => "server.account-keys",
            Self::Spaces => "server.space-keys",
        }
    }
}

/// Where secret keys are kept. The app uses the OS keychain; tests keep them in memory.
/// Implementations must never log what they store.
pub trait KeyVault: Send + Sync + 'static {
    /// The saved value, or `None` when there is none.
    fn read(&self, entry: KeyEntry) -> Result<Option<Zeroizing<String>>, VaultError>;
    /// Saves `value`, replacing what was there.
    fn write(&self, entry: KeyEntry, value: &str) -> Result<(), VaultError>;
    /// Removes the entry. Removing a missing entry is fine.
    fn delete(&self, entry: KeyEntry) -> Result<(), VaultError>;
}

// ---------- In memory ---------- //

/// This computer's identity in the account: who it is, and the keys it holds.
pub(crate) struct Identity {
    /// The server address the keys belong to.
    pub server: String,
    pub account_id: Uuid,
    pub device_id: Uuid,
    pub device: DeviceKeys,
    /// The account's keys of the current generation, its record-id key and recovery public key.
    pub bundle: AccountBundle,
}

impl Identity {
    /// The account id as the crypto layouts carry it.
    pub fn account(&self) -> Id {
        crypto_id(self.account_id)
    }

    /// This device's id as the crypto layouts carry it.
    pub fn device(&self) -> Id {
        crypto_id(self.device_id)
    }
}

/// A space's newest key known here.
#[derive(Clone)]
pub(crate) struct CachedSpace {
    pub epoch: u32,
    pub key: SpaceKey,
    /// A device was removed but the key couldn't be rotated yet; try again.
    pub rotate: bool,
}

/// Space keys by space id.
pub(crate) type SpaceKeys = BTreeMap<Uuid, CachedSpace>;

/// A UUID as the 16-byte id the crypto layouts use.
pub(crate) fn crypto_id(id: Uuid) -> Id {
    Id::from_bytes(*id.as_bytes())
}

// ---------- Stored form ---------- //

/// `server.device-keys`.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceEntry {
    server: String,
    account_id: Uuid,
    device_id: Uuid,
    keys: Secret<64>,
}

/// `server.account-keys`. `bundle` is the full bundle (crypto.md §15); entries from before it have
/// only `keys`, the generation-0 account keys, from which the bundle follows.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountEntry {
    account_id: Uuid,
    keys: Secret<64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bundle: Option<Secret<132>>,
}

/// `server.space-keys`.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpacesEntry {
    account_id: Uuid,
    spaces: BTreeMap<Uuid, SpaceEntry>,
}

/// One cached space key.
#[derive(Serialize, Deserialize)]
struct SpaceEntry {
    epoch: u32,
    key: Secret<32>,
    #[serde(default)]
    rotate: bool,
}

/// Secret bytes stored as unpadded base64url. Zeroized on drop, and the text form is zeroized
/// too as far as serde lets it be.
struct Secret<const N: usize>(Zeroizing<[u8; N]>);

impl<const N: usize> Serialize for Secret<N> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let text = Zeroizing::new(Base64UrlUnpadded::encode_string(self.0.as_ref()));
        serializer.serialize_str(&text)
    }
}

impl<'de, const N: usize> Deserialize<'de> for Secret<N> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = Zeroizing::new(String::deserialize(deserializer)?);
        let mut bytes = Zeroizing::new([0u8; N]);
        let decoded = Base64UrlUnpadded::decode(text.as_bytes(), bytes.as_mut()).map_err(serde::de::Error::custom)?;
        if decoded.len() != N {
            return Err(serde::de::Error::custom("wrong key length"));
        }
        Ok(Self(bytes))
    }
}

// ---------- Store ---------- //

/// Reads and writes this computer's keys in the vault.
pub(crate) struct KeyStore {
    vault: Arc<dyn KeyVault>,
}

impl KeyStore {
    /// A store over `vault`.
    pub fn new(vault: Arc<dyn KeyVault>) -> Self {
        Self { vault }
    }

    /// The identity and cached space keys kept for `server` and `account_id`. Keys kept for
    /// another server or account are removed (one account at a time), and so are incomplete or
    /// unreadable ones, which can only be left from an interrupted setup.
    pub fn load(&self, server: &str, account_id: Uuid) -> SyncResult<Option<(Identity, SpaceKeys)>> {
        let Some(device) = self.read::<DeviceEntry>(KeyEntry::Device)? else { return Ok(None) };
        let account = self.read::<AccountEntry>(KeyEntry::Account)?;

        // Only a complete set for this account counts
        let Some(account) = account.filter(|a| device.server == server && device.account_id == account_id && a.account_id == account_id) else {
            self.clear()?;
            return Ok(None);
        };
        let spaces = self.read::<SpacesEntry>(KeyEntry::Spaces)?.filter(|s| s.account_id == account_id).map(|s| s.spaces).unwrap_or_default();
        let identity = Identity {
            server: device.server,
            account_id,
            device_id: device.device_id,
            device: DeviceKeys::from_bytes(&device.keys.0),
            bundle: match &account.bundle {
                Some(bundle) => AccountBundle::from_bytes(bundle.0.as_ref()).map_err(|_| SyncError::Keychain)?,
                None => AccountBundle::first(crypto_id(account_id), AccountKeys::from_bytes(&account.keys.0), None),
            },
        };
        let spaces = spaces.into_iter().map(|(id, s)| (id, CachedSpace { epoch: s.epoch, key: SpaceKey::from_bytes(&s.key.0), rotate: s.rotate })).collect();
        Ok(Some((identity, spaces)))
    }

    /// Saves an identity and its space keys: account and spaces first, the device entry last.
    pub fn save(&self, identity: &Identity, spaces: &SpaceKeys) -> SyncResult<()> {
        let bundle: [u8; 132] = identity.bundle.to_bytes().as_slice().try_into().map_err(|_| SyncError::Keychain)?;
        let account = AccountEntry { account_id: identity.account_id, keys: Secret(identity.bundle.keys.to_bytes()), bundle: Some(Secret(Zeroizing::new(bundle))) };
        self.write(KeyEntry::Account, &account)?;
        self.save_spaces(identity.account_id, spaces)?;
        let device = DeviceEntry { server: identity.server.clone(), account_id: identity.account_id, device_id: identity.device_id, keys: Secret(identity.device.to_bytes()) };
        self.write(KeyEntry::Device, &device)
    }

    /// Replaces the cached space keys.
    pub fn save_spaces(&self, account_id: Uuid, spaces: &SpaceKeys) -> SyncResult<()> {
        let spaces = spaces.iter().map(|(id, s)| (*id, SpaceEntry { epoch: s.epoch, key: Secret(s.key.to_bytes()), rotate: s.rotate })).collect();
        self.write(KeyEntry::Spaces, &SpacesEntry { account_id, spaces })
    }

    /// Removes every key: the device entry first, so a partial removal reads as no keys.
    pub fn clear(&self) -> SyncResult<()> {
        for entry in [KeyEntry::Device, KeyEntry::Account, KeyEntry::Spaces] {
            self.vault.delete(entry).map_err(|_| SyncError::Keychain)?;
        }
        Ok(())
    }

    /// Reads and parses one entry. An entry that doesn't parse reads as missing.
    fn read<T: for<'de> Deserialize<'de>>(&self, entry: KeyEntry) -> SyncResult<Option<T>> {
        let Some(text) = self.vault.read(entry).map_err(|_| SyncError::Keychain)? else { return Ok(None) };
        let parsed = serde_json::from_str(&text).ok();
        if parsed.is_none() {
            tracing::warn!(entry = entry.name(), "a keychain entry for encryption didn't parse; ignoring it");
        }
        Ok(parsed)
    }

    /// Serialises and writes one entry.
    fn write<T: Serialize>(&self, entry: KeyEntry, value: &T) -> SyncResult<()> {
        let text = Zeroizing::new(serde_json::to_string(value).map_err(|_| SyncError::Keychain)?);
        self.vault.write(entry, &text).map_err(|_| SyncError::Keychain)
    }
}
