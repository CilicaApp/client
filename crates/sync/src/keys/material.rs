//! What the sync engine takes from the keys while this computer is unlocked: its identity, the
//! personal space's current key, and the account's devices whose certificates verify under the
//! account's pinned key (the only authors whose content is accepted).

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

/// Where the sync engine gets keys. [`Keys`] in the app; tests hand out fixed ones.
pub(crate) trait KeySource: Send + Sync + 'static {
    /// The identity and the personal space's current key. Fails with [`SyncError::Locked`]
    /// unless this computer holds the keys of the session's account.
    fn personal<'a>(&'a self, session: &'a Session) -> BoxFuture<'a, SyncResult<PersonalKey>>;

    /// The account's devices whose certificates verify, by id.
    fn devices<'a>(&'a self, session: &'a Session) -> BoxFuture<'a, SyncResult<HashMap<Uuid, DevicePublicKeys>>>;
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

    fn devices<'a>(&'a self, session: &'a Session) -> BoxFuture<'a, SyncResult<HashMap<Uuid, DevicePublicKeys>>> {
        Box::pin(async move {
            let identity = self.identity()?;
            let directory = session.client.key_status(Caller::session(&session.token)).await?;
            let pinned = self.trust.pinned(&session.connection).await?.ok_or_else(|| unverified(session))?;
            Ok(directory.devices.iter().filter_map(|device| certified_keys(identity.account(), device, &pinned).map(|keys| (device.id, keys))).collect())
        })
    }
}
