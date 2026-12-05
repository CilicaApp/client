//! What this computer remembers about each account's encryption, in the database (nothing here
//! is secret): the account's public keys as first seen, pinned so a server can't swap them later,
//! the devices it saw removed from the account (by itself, or by another device that signed it),
//! so a server can't bring one back, and whether a recovery key shown here still has to be
//! confirmed as saved.

use std::collections::{BTreeMap, BTreeSet};

use cilica_crypto::{AccountPublicKeys, EncryptionPublicKey, SigningPublicKey};
use cilica_domain::ServerConnection;
use cilica_store::Db;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::connection::{AccountKeysWire, Bytes};
use crate::error::{SyncError, SyncResult};

/// The settings-table key for every account's record.
const KEY: &str = "server_account_keys";

/// One account's record.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KnownAccount {
    /// `sign_pk(32) || enc_pk(32)` as first seen, or empty before then.
    #[serde(default)]
    pinned: Bytes,
    #[serde(default)]
    recovery_key_unsaved: bool,
    /// Devices removed from the account, by this computer or by another device that signed it
    /// (crypto.md §21). None is trusted as current again (crypto.md §15).
    #[serde(default)]
    removed_devices: BTreeSet<Uuid>,
}

/// Reads and writes the records, keyed by server address and account id. Records outlive
/// signing out, so signing in again still checks the keys against the ones seen before.
pub(crate) struct TrustRecord {
    db: Db,
}

impl TrustRecord {
    /// A record backed by `db`.
    pub fn new(db: Db) -> Self {
        Self { db }
    }

    /// The account's pinned public keys, if it has been seen with keys before.
    pub async fn pinned(&self, connection: &ServerConnection) -> SyncResult<Option<AccountPublicKeys>> {
        let pinned = self.load(connection).await?.pinned.0;
        if pinned.is_empty() {
            return Ok(None);
        }

        // A record this app wrote always parses; anything else is treated as a changed key
        let parsed = (pinned.len() == 64).then(|| {
            let (sign, enc) = pinned.split_at(32);
            public_keys(&AccountKeysWire { sign_pk: Bytes(sign.to_vec()), enc_pk: Bytes(enc.to_vec()), generation: 0, rotations: Vec::new() }).ok()
        });
        parsed.flatten().map(Some).ok_or_else(|| SyncError::KeysChanged { server: connection.server_name.clone() })
    }

    /// Pins the account's public keys. Only called when none are pinned yet.
    pub async fn pin(&self, connection: &ServerConnection, keys: &AccountPublicKeys) -> SyncResult<()> {
        self.update(connection, |record| record.pinned = Bytes([keys.sign.to_bytes(), keys.enc.to_bytes()].concat())).await
    }

    /// Forgets the account's pinned keys, removed devices and unsaved recovery key, after it
    /// started over.
    pub async fn forget(&self, connection: &ServerConnection) -> SyncResult<()> {
        self.update(connection, |record| *record = KnownAccount::default()).await
    }

    /// The devices this computer saw removed from the account.
    pub async fn removed_devices(&self, connection: &ServerConnection) -> SyncResult<BTreeSet<Uuid>> {
        Ok(self.load(connection).await?.removed_devices)
    }

    /// Remembers `devices` as removed from the account. Saves only when one is new.
    pub async fn remember_removed(&self, connection: &ServerConnection, devices: impl IntoIterator<Item = Uuid>) -> SyncResult<()> {
        let mut removed = self.removed_devices(connection).await?;
        let new: Vec<Uuid> = devices.into_iter().filter(|id| removed.insert(*id)).collect();
        if !new.is_empty() {
            self.update(connection, |record| record.removed_devices.extend(new)).await?;
        }
        Ok(())
    }

    /// Forgets a device remembered as removed, when the server refused to remove it.
    pub async fn forget_removed(&self, connection: &ServerConnection, device: Uuid) -> SyncResult<()> {
        self.update(connection, |record| {
            record.removed_devices.remove(&device);
        })
        .await
    }

    /// Whether a recovery key shown here hasn't been confirmed as saved yet.
    pub async fn recovery_key_unsaved(&self, connection: &ServerConnection) -> SyncResult<bool> {
        Ok(self.load(connection).await?.recovery_key_unsaved)
    }

    /// Marks a recovery key shown here as unsaved (`true`) or saved.
    pub async fn set_recovery_key_unsaved(&self, connection: &ServerConnection, unsaved: bool) -> SyncResult<()> {
        self.update(connection, |record| record.recovery_key_unsaved = unsaved).await
    }

    /// This account's record, or an empty one.
    async fn load(&self, connection: &ServerConnection) -> SyncResult<KnownAccount> {
        let all: BTreeMap<String, KnownAccount> = self.db.get_json(KEY).await?.unwrap_or_default();
        Ok(all.get(&key(connection)).cloned().unwrap_or_default())
    }

    /// Changes this account's record and saves every record.
    async fn update(&self, connection: &ServerConnection, change: impl FnOnce(&mut KnownAccount)) -> SyncResult<()> {
        let mut all: BTreeMap<String, KnownAccount> = self.db.get_json(KEY).await?.unwrap_or_default();
        change(all.entry(key(connection)).or_default());
        Ok(self.db.set_json(KEY, &all).await?)
    }
}

/// The record key: the server address and the account id.
fn key(connection: &ServerConnection) -> String {
    format!("{} {}", connection.url, connection.account_id)
}

/// The account's published keys, rejecting anything that isn't a valid, strong public key.
pub(crate) fn public_keys(wire: &AccountKeysWire) -> Result<AccountPublicKeys, cilica_crypto::Error> {
    let sign = wire.sign_pk.array().ok_or(cilica_crypto::Error::InvalidPublicKey)?;
    let enc = wire.enc_pk.array().ok_or(cilica_crypto::Error::InvalidPublicKey)?;
    Ok(AccountPublicKeys { sign: SigningPublicKey::from_bytes(&sign)?, enc: EncryptionPublicKey::from_bytes(&enc)? })
}
