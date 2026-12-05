//! What the sync engine takes from the keys while this computer is unlocked: its identity, the
//! personal space's current key, and the account's devices whose certificates verify under the
//! account's pinned key (the only authors whose content is accepted), current and removed, with
//! the removals a device of the account signed.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

use cilica_crypto::{AccountHistory, AccountPublicKeys, DevicePublicKeys, DeviceRemoval, SpaceEpoch, SpaceKey};
use futures_util::future::BoxFuture;
use uuid::Uuid;

use super::history::{account_history, certified_keys, on_path};
use super::store::{Identity, crypto_id};
use super::{Keys, account_id, unverified};
use crate::account::Session;
use crate::connection::{Caller, KeyStatusWire};
use crate::error::{SyncError, SyncResult};

/// The personal space's current key, with this computer's identity.
pub(crate) struct PersonalKey {
    pub identity: Arc<Identity>,
    pub space_id: Uuid,
    pub epoch: u32,
    pub key: SpaceKey,
}

impl PersonalKey {
    /// The space's key for every epoch reachable from the current one through the epoch chain
    /// (crypto.md §5), the current one included. A link that is missing or doesn't open ends the
    /// walk there, so older content stays closed rather than failing everything.
    pub async fn with_history(&self, session: &Session) -> SyncResult<BTreeMap<u32, SpaceKey>> {
        let links = session.client.space_chain(Caller::device(&session.token, self.identity.device_id), self.space_id).await?;
        let mut keys = BTreeMap::from([(self.epoch, self.key.clone())]);
        let (mut key, mut epoch) = (self.key.clone(), self.epoch);
        while epoch > 0 {
            let Some(link) = links.iter().find(|link| link.epoch == epoch) else { break };
            let Ok(previous) = key.open_previous(SpaceEpoch::new(crypto_id(self.space_id), epoch), &link.wrapped_previous.0) else { break };
            keys.insert(epoch - 1, previous.clone());
            key = previous;
            epoch -= 1;
        }
        Ok(keys)
    }
}

/// One of the account's devices whose certificate verifies.
#[derive(Debug, Clone)]
pub(crate) struct KnownDevice {
    pub name: String,
    pub keys: DevicePublicKeys,
}

/// The account's devices whose certificates verify under the pinned account key, by id.
///
/// Only current devices get keys and new certificates, and only their grants are
/// accepted. Removed devices are here so what they wrote while they belonged to the account still
/// opens: the server ends a removed device's session and refuses anything new from it, so nothing
/// it signed afterwards can arrive. They are never offered as a choice anywhere.
#[derive(Debug, Clone, Default)]
pub(crate) struct AccountDevices {
    pub current: HashMap<Uuid, KnownDevice>,
    pub removed: HashMap<Uuid, KnownDevice>,
    /// The devices whose removal a device of the account signed (crypto.md §21): the only
    /// removals believed, of another device or of this one.
    pub removals: BTreeSet<Uuid>,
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

impl Keys {
    /// The account's devices as this computer trusts them, from a key directory that must lead
    /// from the pinned keys (see [`AccountDevices::from_directory`]). Devices whose removal a
    /// device of the account signed are remembered as removed, so the server can't list them as
    /// current later; a removal the server lists without one changes nothing.
    pub(super) async fn account_devices(&self, session: &Session, directory: &KeyStatusWire) -> SyncResult<AccountDevices> {
        let pinned = self.trust.pinned(&session.connection).await?.ok_or_else(|| unverified(session))?;
        let removed_here = self.trust.removed_devices(&session.connection).await?;
        let devices = AccountDevices::from_directory(crypto_id(account_id(session)?), directory, &pinned, &removed_here).ok_or_else(|| unverified(session))?;
        self.trust.remember_removed(&session.connection, devices.removals.iter().copied()).await?;
        Ok(devices)
    }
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
            // Only while unlocked
            self.identity()?;
            let directory = session.client.key_status(Caller::session(&session.token)).await?;
            self.account_devices(session, &directory).await
        })
    }
}

impl AccountDevices {
    /// The devices in a key directory whose certificates verify under the generation they name, on
    /// the account's verified path through its rotations, which must pass through `pinned`; `None`
    /// when it doesn't.
    ///
    /// A device is current only when its certificate is of the account's current generation, no
    /// device of the account signed its removal, and it isn't one of `removed_here`, the devices
    /// this computer saw removed (crypto.md §15, §21). Every other device whose certificate
    /// verifies counts as removed, whatever the server says.
    pub(crate) fn from_directory(account: cilica_crypto::Id, directory: &KeyStatusWire, pinned: &AccountPublicKeys, removed_here: &BTreeSet<Uuid>) -> Option<Self> {
        let history = directory.account.as_ref().and_then(|wire| account_history(account, wire)).filter(|history| on_path(history, pinned))?;
        let (_, generation) = history.current();
        let known = |name: &str, listed| certified_keys(account, listed, &history).map(|keys| KnownDevice { name: name.to_string(), keys });

        // Removed as listed (for what they wrote before), then each listed device by whether it's
        // still current
        let removed = directory.removed_devices.iter().filter_map(|device| Some((device.id, known(&device.name, device.listed())?))).collect();
        let mut devices = Self { current: HashMap::new(), removed, removals: signed_removals(account, directory, &history) };
        for device in &directory.devices {
            let Some(keys) = known(&device.name, device.listed()) else { continue };
            let current = device.generation == generation && !removed_here.contains(&device.id) && !devices.removals.contains(&device.id);
            if current {
                devices.current.insert(device.id, keys);
            } else {
                devices.removed.entry(device.id).or_insert(keys);
            }
        }
        Some(devices)
    }
}

/// The devices the directory lists as removed whose removal a device of the account signed
/// (crypto.md §21): the statement verifies under the signer's certified key, for this account and
/// device, and the signer's certificate is of a generation no older than the removed device's (so
/// a device removed earlier can't sign away one that joined or stayed after it).
fn signed_removals(account: cilica_crypto::Id, directory: &KeyStatusWire, history: &AccountHistory) -> BTreeSet<Uuid> {
    // Every listed device whose certificate verifies, with its newest generation
    let listed = directory.devices.iter().map(|device| device.listed()).chain(directory.removed_devices.iter().map(|device| device.listed()));
    let mut certified: HashMap<Uuid, (DevicePublicKeys, u32)> = HashMap::new();
    for device in listed {
        let (id, generation) = (device.id, device.generation);
        let Some(keys) = certified_keys(account, device, history) else { continue };
        if certified.get(&id).is_none_or(|(_, newest)| generation > *newest) {
            certified.insert(id, (keys, generation));
        }
    }

    // Each removal whose signer could remove that device and signed it
    directory
        .removed_devices
        .iter()
        .filter(|device| {
            let (Some(removal), Some((_, target))) = (&device.removal, certified.get(&device.id)) else { return false };
            let Some((signer, signer_generation)) = certified.get(&removal.device_id) else { return false };
            let Some(signature) = removal.signature.array() else { return false };
            *signer_generation >= *target && DeviceRemoval::new(account, crypto_id(device.id), crypto_id(removal.device_id), removal.at_ms, signature).verify(&signer.sign).is_ok()
        })
        .map(|device| device.id)
        .collect()
}
