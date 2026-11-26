//! What the sync engine takes from the keys while this computer is unlocked: its identity, the
//! personal space's current key, and the account's devices whose certificates verify under the
//! account's pinned key (the only authors whose content is accepted), current and removed.

use std::collections::HashMap;
use std::sync::Arc;

use cilica_crypto::{DevicePublicKeys, SpaceKey};
use futures_util::future::BoxFuture;
use uuid::Uuid;

use super::devices::certified_keys;
use super::store::Identity;
use super::{Keys, account_id, unverified};
use crate::account::Session;
use crate::connection::Caller;
use crate::error::{SyncError, SyncResult};

/// The personal space's current key, with this computer's identity.
pub(crate) struct PersonalKey {
    pub identity: Arc<Identity>,
    pub space_id: Uuid,
    pub epoch: u32,
    pub key: SpaceKey,
}

/// One of the account's devices whose certificate verifies.
#[derive(Debug, Clone)]
pub(crate) struct KnownDevice {
    pub name: String,
    pub keys: DevicePublicKeys,
}

/// The account's devices whose certificates verify under the pinned account key, by id.
///
/// Removed devices are here so what they wrote while they belonged to the account still opens:
/// the server ends a removed device's session and refuses anything new from it, so nothing it
/// signed afterwards can arrive. They are never offered as a choice anywhere and never accepted
/// as the granter of a space key (see `Keys::personal_key`).
#[derive(Debug, Clone, Default)]
pub(crate) struct AccountDevices {
    pub current: HashMap<Uuid, KnownDevice>,
    pub removed: HashMap<Uuid, KnownDevice>,
}

impl AccountDevices {
    /// The keys of the device with this id, current or removed.
    pub fn author(&self, id: &Uuid) -> Option<&DevicePublicKeys> {
        self.current.get(id).or_else(|| self.removed.get(id)).map(|device| &device.keys)
    }
}

/// Where the sync engine gets keys. [`Keys`] in the app; tests hand out fixed ones.
pub(crate) trait KeySource: Send + Sync + 'static {
    /// The identity and the personal space's current key. Fails with [`SyncError::Locked`]
    /// unless this computer holds the keys of the session's account.
    fn personal<'a>(&'a self, session: &'a Session) -> BoxFuture<'a, SyncResult<PersonalKey>>;

    /// The account's devices whose certificates verify, current and removed.
    fn devices<'a>(&'a self, session: &'a Session) -> BoxFuture<'a, SyncResult<AccountDevices>>;
}

impl KeySource for Keys {
    fn personal<'a>(&'a self, session: &'a Session) -> BoxFuture<'a, SyncResult<PersonalKey>> {
        Box::pin(async move {
            // Only for the account these keys belong to
            let identity = self.identity()?;
            if identity.server != session.connection.url || identity.account_id != account_id(session)? {
                return Err(SyncError::Locked);
            }
            let (space_id, cached) = self.personal_key(session, &identity).await?;
            Ok(PersonalKey { identity, space_id, epoch: cached.epoch, key: cached.key })
        })
    }

    fn devices<'a>(&'a self, session: &'a Session) -> BoxFuture<'a, SyncResult<AccountDevices>> {
        Box::pin(async move {
            let identity = self.identity()?;
            let directory = session.client.key_status(Caller::session(&session.token)).await?;
            let pinned = self.trust.pinned(&session.connection).await?.ok_or_else(|| unverified(session))?;
            let known = |id: Uuid, name: &str, listed| certified_keys(identity.account(), listed, &pinned).map(|keys| (id, KnownDevice { name: name.to_string(), keys }));

            // A device listed both ways counts as removed
            let removed: HashMap<Uuid, KnownDevice> = directory.removed_devices.iter().filter_map(|device| known(device.id, &device.name, device.listed())).collect();
            let current = directory.devices.iter().filter(|device| !removed.contains_key(&device.id)).filter_map(|device| known(device.id, &device.name, device.listed())).collect();
            Ok(AccountDevices { current, removed })
        })
    }
}
