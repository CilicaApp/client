//! End-to-end encryption on this computer (docs/proposals/server-plan.md §6, phase 2): setting up
//! the account's keys on its first device, unlocking a new device with the password, a passkey or
//! the recovery key, removing devices and making a new recovery key.
//!
//! Signing in is not unlocking. After the [`Account`] signs in, [`Keys`] checks the account's key
//! directory and lands in one [`EncryptionStatus`]. Secret keys live only in the OS keychain
//! (see [`store`]) and in memory while the app runs; they never cross IPC, reach a log or the
//! database. The account's public keys are pinned on first sight (see [`trust`]): if a server
//! ever hands out different ones, everything stops and the person is told plainly.

mod access;
mod devices;
mod history;
mod join;
mod material;
mod passkeys;
mod password;
mod store;
mod trust;
mod watch;

#[cfg(test)]
mod tests;

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use cilica_crypto::{AccountPublicKeys, DevicePublicKeys, Id, REBIND_CHALLENGE_LEN};
use cilica_domain::{AccountStatus, AppEvent, EncryptionStatus, Events, Timestamp};
use cilica_store::Db;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub use self::access::ServiceAccess;
pub(crate) use self::history::account_history as account_history_of;
#[cfg(test)]
pub(crate) use self::material::KnownDevice;
pub(crate) use self::material::{AccountDevices, KeySource, PersonalKey};
pub(crate) use self::store::{CachedSpace, Identity, crypto_id};
pub use self::store::{KeyEntry, KeyVault};

use self::passkeys::PasskeyHandoff;
use self::store::{KeyStore, SpaceKeys};
use self::trust::TrustRecord;
pub(crate) use self::trust::public_keys;
use crate::account::{Account, Session};
use crate::connection::{Caller, KeyStatusWire};
use crate::error::{SyncError, SyncResult};

/// Longest device name the server accepts.
const MAX_NAME_CHARS: usize = 80;

// ---------- This computer ---------- //

/// This computer as the account's other devices see it: "Neo's MacBook Pro" on `macos`.
#[derive(Debug, Clone)]
pub struct ThisDevice {
    pub name: String,
    /// `macos`, `windows` or `linux`.
    pub platform: String,
}

impl ThisDevice {
    /// The name trimmed to what the server accepts, with a plain fallback.
    fn name(&self) -> String {
        let name: String = self.name.trim().chars().take(MAX_NAME_CHARS).collect();
        if name.trim().is_empty() {
            "Computer".into()
        } else {
            name.trim().to_string()
        }
    }
}

/// How often the service asks the server while waiting.
#[derive(Debug, Clone, Copy)]
struct Timing {
    /// Between looks at the account, while unlocked.
    watch: Duration,
    /// Between looks at the key relay, while the browser unlocks with a passkey.
    relay: Duration,
}

impl Timing {
    /// The app's pace. Realtime push replaces the watch in phase 4.
    const APP: Self = Self {
        watch: Duration::from_secs(10),
        relay: Duration::from_secs(3),
    };
}

// ---------- State ---------- //

/// The ways a locked device can get the account's keys.
#[derive(Debug, Clone, Copy, Default)]
struct Ways {
    /// The account has a recovery wrap.
    recovery_key: bool,
    /// A passkey can unlock it, and the server serves the page that asks for it.
    passkey: bool,
    /// The account's keys are sealed to its password.
    password: bool,
}

/// Where encryption stands, with what each stage needs in memory.
enum Phase {
    Checking,
    Off,
    Unavailable(String),
    NeedsSetUp,
    NeedsUnlock {
        ways: Ways,
        problem: Option<String>,
    },
    /// Waiting for the person to touch their passkey in the browser.
    AwaitingPasskey(Arc<PasskeyHandoff>),
    Ready,
    /// The server's keys differ from the pinned ones. Holds the server's name.
    KeysChanged(String),
    /// The account started over, so the pinned keys are gone. Holds the server's name and when.
    StartedOver(String, Timestamp),
}

/// What the service knows while the app runs. Secret keys sit here only while unlocked.
struct Live {
    phase: Phase,
    /// This computer's keys, while `Ready`.
    identity: Option<Arc<Identity>>,
    /// Newest key per space, while `Ready`.
    spaces: SpaceKeys,
    /// False while a recovery key shown here hasn't been confirmed as saved.
    recovery_key_saved: bool,
    /// False when `Ready` came from keys on this computer without reaching the server; the
    /// next poll checks the server again.
    verified: bool,
    /// Stops the watch (while `Ready`) or the relay poll (while the browser unlocks).
    poller: Option<CancellationToken>,
    /// A passkey that unlocked was removed where keys couldn't be rotated: this device moves the
    /// account to new keys at its next chance.
    rotation_owed: bool,
    /// Looks at the account so far, to ask the key directory every few of them.
    looks: u32,
    /// The account's password unlocks its keys on a new device, as last heard.
    password_unlock: bool,
}

// ---------- Keys ---------- //

/// The encryption service. One per app, beside the [`Account`]; share it behind an `Arc`.
pub struct Keys {
    account: Arc<Account>,
    store: KeyStore,
    trust: TrustRecord,
    events: Events,
    this_device: ThisDevice,
    timing: Timing,
    live: Mutex<Live>,
    /// Serialises everything that changes keys, so two windows can't race.
    op: tokio::sync::Mutex<()>,
}

impl Keys {
    /// The service for `account`, with secret keys in `vault` and public records in `db`. Call
    /// [`Keys::account_changed`] with every `account_changed` event so it follows sign-in.
    pub fn new(
        account: Arc<Account>,
        db: Db,
        vault: Arc<dyn KeyVault>,
        events: Events,
        this_device: ThisDevice,
    ) -> Arc<Self> {
        Self::with_timing(account, db, vault, events, this_device, Timing::APP)
    }

    /// As [`Keys::new`], polling at `timing` (tests use milliseconds).
    fn with_timing(
        account: Arc<Account>,
        db: Db,
        vault: Arc<dyn KeyVault>,
        events: Events,
        this_device: ThisDevice,
        timing: Timing,
    ) -> Arc<Self> {
        let live = Live {
            phase: Phase::Checking,
            identity: None,
            spaces: SpaceKeys::new(),
            recovery_key_saved: true,
            verified: false,
            poller: None,
            rotation_owed: false,
            looks: 0,
            password_unlock: false,
        };
        Arc::new(Self {
            account,
            store: KeyStore::new(vault),
            trust: TrustRecord::new(db),
            events,
            this_device,
            timing,
            live: Mutex::new(live),
            op: tokio::sync::Mutex::new(()),
        })
    }

    // ---------- Reading ---------- //

    /// Where encryption stands, from memory. No network.
    pub fn status(&self) -> EncryptionStatus {
        let live = self.live();
        match &live.phase {
            Phase::Checking => EncryptionStatus::Checking,
            Phase::Off => EncryptionStatus::Off,
            Phase::Unavailable(problem) => EncryptionStatus::Unavailable {
                problem: problem.clone(),
            },
            Phase::NeedsSetUp => EncryptionStatus::NeedsSetUp,
            Phase::NeedsUnlock { ways, problem } => EncryptionStatus::NeedsUnlock {
                has_recovery_key: ways.recovery_key,
                has_passkey: ways.passkey,
                has_password: ways.password,
                problem: problem.clone(),
            },
            Phase::AwaitingPasskey(handoff) => passkeys::awaiting_status(handoff),
            Phase::Ready => EncryptionStatus::Ready {
                recovery_key_saved: live.recovery_key_saved,
                password_unlock: live.password_unlock,
            },
            Phase::KeysChanged(server_name) => EncryptionStatus::KeysChanged {
                server_name: server_name.clone(),
            },
            Phase::StartedOver(server_name, at) => EncryptionStatus::StartedOver {
                server_name: server_name.clone(),
                at: *at,
            },
        }
    }

    /// Checks the account's keys with the server and settles on a status: set up, unlocked,
    /// locked, or stopped because the keys changed. An unreachable server keeps keys already on
    /// this computer working. A device waiting for a passkey keeps waiting.
    pub async fn refresh(self: &Arc<Self>) -> SyncResult<EncryptionStatus> {
        let _op = self.op.lock().await;
        self.check().await?;
        Ok(self.status())
    }

    /// After the account started over: forgets the keys this computer saw before and held, then
    /// checks again, which lands on setting up (or unlocking, when another device already made new
    /// keys). Does nothing in any other status.
    pub async fn start_fresh(self: &Arc<Self>) -> SyncResult<EncryptionStatus> {
        let _op = self.op.lock().await;
        if matches!(self.live().phase, Phase::StartedOver(..)) {
            let session = self.account.session().await?;
            self.store.clear()?;
            self.trust.forget(&session.connection).await?;
            tracing::info!("forgot the keys from before the account started over");
            self.check().await?;
        }
        Ok(self.status())
    }

    /// Follows the account: signing out locks everything away, signing in (or the server coming
    /// back) checks the keys in the background. Cheap; call it with every `account_changed`.
    pub fn account_changed(self: &Arc<Self>, status: &AccountStatus) {
        match status {
            AccountStatus::Local => {
                if !matches!(self.live().phase, Phase::Off) {
                    self.lock_down(Phase::Off);
                }
            }
            AccountStatus::SignedIn { .. } => {
                if matches!(
                    self.live().phase,
                    Phase::Off | Phase::Checking | Phase::Unavailable(_)
                ) {
                    let keys = Arc::clone(self);
                    tokio::spawn(async move {
                        if let Err(error) = keys.refresh().await {
                            tracing::info!(code = ?error.code(), "could not check the encryption keys");
                        }
                    });
                }
            }
        }
    }

    // ---------- Checking ---------- //

    /// The work of [`Keys::refresh`]. The caller holds `op`.
    async fn check(self: &Arc<Self>) -> SyncResult<()> {
        // Signed out: nothing to hold
        let session = match self.account.session().await {
            Ok(session) => session,
            Err(SyncError::NotSignedIn | SyncError::SessionEnded) => {
                self.lock_down(Phase::Off);
                return Ok(());
            }
            Err(error) => return Err(error),
        };
        if matches!(self.live().phase, Phase::AwaitingPasskey(_)) {
            return Ok(());
        }
        let account_id = account_id(&session)?;
        let local = self.store.load(&session.connection.url, account_id)?;

        // Ask the server; when that fails, keys already here keep working
        let directory = match session
            .client
            .key_status(Caller::session(&session.token))
            .await
        {
            Ok(directory) => directory,
            Err(error) => {
                return self
                    .unreachable(
                        error,
                        local.map(|(identity, spaces)| (Arc::new(identity), spaces)),
                    )
                    .await;
            }
        };

        // The account's keys must be the ones seen before
        let Some(published) = self
            .trusted_keys(
                &session,
                &directory,
                local.as_ref().map(|(identity, _)| identity),
            )
            .await?
        else {
            return Ok(());
        };

        // No keys here: the password just signed in with opens them, or the person picks a way
        let ways = self.ways(&directory).await;
        self.live().password_unlock = directory.password_unlock;
        let Some((identity, spaces)) = local else {
            let problem = match self.account.password_secret(&session.connection) {
                Some(secret) if ways.password => match self.unlock_with_secret(&session, &secret).await {
                    Ok(()) => return Ok(()),
                    Err(SyncError::SessionEnded) => return Ok(()),
                    Err(error) => Some(error.to_string()),
                },
                _ => None,
            };
            self.lock_down(Phase::NeedsUnlock { ways, problem });
            return Ok(());
        };
        // Still on the account, and attached to this session. Only a removal a device of the
        // account signed counts (crypto.md §21); without one the server is misbehaving, and the
        // keys here keep working as when it can't be reached
        let identity = Arc::new(identity);
        let bound = if directory
            .devices
            .iter()
            .any(|device| device.id == identity.device_id)
        {
            self.bind(&session, &identity).await
        } else {
            Err(SyncError::DeviceRemoved)
        };
        match bound {
            Ok(()) => {}
            Err(SyncError::DeviceRemoved) if removal_signed(&session, &directory, &published, identity.device_id)? => {
                return self.removed(&session, ways).await;
            }
            Err(SyncError::DeviceRemoved) => {
                tracing::warn!("the server says this device was removed, but no device of the account signed that");
                return self.unreachable(unverified(&session), Some((identity, spaces))).await;
            }
            Err(error) => return self.unreachable(error, Some((identity, spaces))).await,
        }

        // The account moved to new keys: collect them, sealed to this device
        let identity = if identity.bundle.keys.public_keys() == published {
            identity
        } else {
            match self.collect_rotation(&session, &directory, &identity).await {
                Ok(renewed) => Arc::new(renewed),
                Err(SyncError::KeysChanged { .. }) => {
                    self.lock_down(Phase::KeysChanged(session.connection.server_name.clone()));
                    return Ok(());
                }
                Err(error) => return self.unreachable(error, Some((identity, spaces))).await,
            }
        };

        // Unlocked; space keys catch up in the background of this check
        let saved = !self.trust.recovery_key_unsaved(&session.connection).await?;
        self.become_ready(Arc::clone(&identity), spaces, saved, true);
        self.live().rotation_owed = directory.rotation_pending;
        if let Err(error) = self.refresh_space_keys(&session).await {
            tracing::warn!(code = ?error.code(), "could not bring the space keys up to date");
        }

        // Signed in with the password while it doesn't unlock: it does from now on
        if directory.password_unlock {
            self.account.forget_password_secret();
        } else {
            self.adopt_password(&session, &identity).await;
        }
        Ok(())
    }

    /// The account's published keys, pinned on first sight. Returns `None` after settling on a
    /// status that needs no keys: set up from scratch, or stopped because the keys changed.
    async fn trusted_keys(
        &self,
        session: &Session,
        directory: &KeyStatusWire,
        local: Option<&Identity>,
    ) -> SyncResult<Option<AccountPublicKeys>> {
        // Keys that aren't valid public keys are the server's fault, not a change
        let published = directory
            .account
            .as_ref()
            .map(public_keys)
            .transpose()
            .map_err(|_| unverified(session))?;
        let pinned = match self.trust.pinned(&session.connection).await {
            Ok(pinned) => pinned,
            Err(SyncError::KeysChanged { .. }) => return self.keys_changed(session),
            Err(error) => return Err(error),
        };

        match (published, pinned) {
            // Seen before: they must not have changed, and the server can't forget them
            (Some(published), Some(pinned)) if published == pinned => Ok(Some(published)),
            // Moved on through rotations that verify from the pinned keys: pin the new ones
            (Some(published), Some(pinned))
                if directory
                    .account
                    .as_ref()
                    .and_then(|wire| {
                        history::account_history(crypto_id(account_id(session).ok()?), wire)
                    })
                    .is_some_and(|history| history::on_path(&history, &pinned)) =>
            {
                self.trust.pin(&session.connection, &published).await?;
                Ok(Some(published))
            }
            (_, Some(_)) => self.keys_changed_or_started_over(session, directory),
            // First sight: pin them, unless this computer already holds other keys
            (Some(published), None) => {
                if local.is_some_and(|identity| identity.bundle.keys.public_keys() != published) {
                    return self.keys_changed_or_started_over(session, directory);
                }
                self.trust.pin(&session.connection, &published).await?;
                Ok(Some(published))
            }
            // No keys anywhere: this is the first device. Keys here are left from a setup the
            // server never finished, and are useless.
            (None, None) => {
                if local.is_some() {
                    self.store.clear()?;
                }
                self.lock_down(Phase::NeedsSetUp);
                Ok(None)
            }
        }
    }

    /// Opens the account's new keys after another device rotated them (crypto.md §15): the bundle
    /// sealed to this device must hold exactly the published keys at the published generation.
    /// Fails with [`SyncError::KeysChanged`] when there's none for this device or it doesn't match.
    async fn collect_rotation(
        &self,
        session: &Session,
        directory: &KeyStatusWire,
        identity: &Identity,
    ) -> SyncResult<Identity> {
        let wire = directory
            .account
            .as_ref()
            .ok_or_else(|| unverified(session))?;
        let published = public_keys(wire).map_err(|_| unverified(session))?;
        let changed = || SyncError::KeysChanged {
            server: session.connection.server_name.clone(),
        };
        let caller = Caller::device(&session.token, identity.device_id);
        let handoff = match session.client.handoff(caller).await {
            Ok(Some(handoff)) if handoff.generation == wire.generation => handoff,
            Ok(_) => return Err(changed()),
            Err(error) => return Err(error),
        };
        let mut bundle = identity
            .device
            .open_account_bundle(
                identity.account(),
                identity.device(),
                &handoff.sealed.0,
                &published,
                wire.generation,
            )
            .map_err(|_| changed())?;
        bundle.recovery = bundle.recovery.or(identity.bundle.recovery);
        let renewed = Identity {
            server: identity.server.clone(),
            account_id: identity.account_id,
            device_id: identity.device_id,
            device: cilica_crypto::DeviceKeys::from_bytes(&identity.device.to_bytes()),
            bundle,
        };
        let spaces = self
            .store
            .load(&renewed.server, renewed.account_id)?
            .map(|(_, spaces)| spaces)
            .unwrap_or_default();
        self.store.save(&renewed, &spaces)?;
        if let Err(error) = session
            .client
            .collected_handoff(caller, wire.generation)
            .await
        {
            tracing::debug!(code = ?error.code(), "could not tell the server the new keys were collected");
        }
        tracing::info!(
            generation = wire.generation,
            "collected the account's new keys"
        );
        Ok(renewed)
    }

    /// The keys seen before are gone. When the account started over, that's said, and the person
    /// continues with [`Keys::start_fresh`]; otherwise the keys changed underneath this computer.
    fn keys_changed_or_started_over<T>(
        &self,
        session: &Session,
        directory: &KeyStatusWire,
    ) -> SyncResult<Option<T>> {
        let Some(at) = directory.started_over_at else {
            return self.keys_changed(session);
        };
        tracing::info!("the account started over; the keys seen before are gone");
        self.lock_down(Phase::StartedOver(
            session.connection.server_name.clone(),
            at,
        ));
        Ok(None)
    }

    /// Stops everything because the server's keys for the account changed.
    fn keys_changed<T>(&self, session: &Session) -> SyncResult<Option<T>> {
        tracing::warn!("the server's public keys for the account changed; encryption stopped");
        self.lock_down(Phase::KeysChanged(session.connection.server_name.clone()));
        Ok(None)
    }

    /// Re-attaches this device to the session after signing in again (crypto.md §12), proving it
    /// still holds its key. Fails with [`SyncError::DeviceRemoved`] when the account removed it.
    async fn bind(&self, session: &Session, identity: &Identity) -> SyncResult<()> {
        // Already attached when a device route answers
        let caller = Caller::device(&session.token, identity.device_id);
        match session.client.current_device(caller).await {
            Ok(()) => return Ok(()),
            Err(error) if error.has_status(403) => {}
            Err(error) => return Err(error),
        }

        // Sign the server's challenge with the device key
        let plain = Caller::session(&session.token);
        let challenge = session
            .client
            .rebind_challenge(plain, identity.device_id)
            .await?;
        let challenge: [u8; REBIND_CHALLENGE_LEN] = challenge
            .try_into()
            .map_err(|_| session.client.unexpected())?;
        let signature = identity.device.sign_rebind(identity.device(), &challenge);
        match session
            .client
            .rebind(plain, identity.device_id, &challenge, &signature)
            .await
        {
            Err(error) if error.has_status(404) => return Err(SyncError::DeviceRemoved),
            result => result?,
        }
        tracing::info!("re-attached this device to the new session");
        Ok(())
    }

    /// Another device removed this one, and signed that it did: forget its keys and say so.
    async fn removed(&self, session: &Session, ways: Ways) -> SyncResult<()> {
        self.store.clear()?;
        self.trust
            .set_recovery_key_unsaved(&session.connection, false)
            .await?;
        self.lock_down(Phase::NeedsUnlock {
            ways,
            problem: Some(SyncError::DeviceRemoved.to_string()),
        });
        Ok(())
    }

    /// The ways in a locked device can offer, from the key directory and the server's features.
    async fn ways(&self, directory: &KeyStatusWire) -> Ways {
        Ways {
            recovery_key: directory.has_recovery,
            passkey: directory.passkeys > 0 && self.offers_passkeys().await,
            password: directory.password_unlock,
        }
    }

    /// The server couldn't answer. Keys already on this computer keep working until it can;
    /// otherwise the reason is shown. An ended session signs the app out.
    async fn unreachable(
        self: &Arc<Self>,
        error: SyncError,
        local: Option<(Arc<Identity>, SpaceKeys)>,
    ) -> SyncResult<()> {
        if matches!(error, SyncError::SessionEnded) {
            self.session_ended().await;
            return Ok(());
        }
        tracing::info!(code = ?error.code(), "could not check the encryption keys with the server");
        match local {
            Some((identity, spaces)) => {
                let saved = self.live().recovery_key_saved;
                self.become_ready(identity, spaces, saved, false);
            }
            None => self.lock_down(Phase::Unavailable(error.to_string())),
        }
        Ok(())
    }

    // ---------- Transitions ---------- //

    /// Enters a stage that holds no keys: stops polling, drops keys from memory, and tells the UI.
    fn lock_down(&self, phase: Phase) {
        {
            let mut live = self.live();
            if let Some(poller) = live.poller.take() {
                poller.cancel();
            }
            live.phase = phase;
            live.identity = None;
            live.spaces.clear();
            live.verified = false;
        }
        self.publish();
    }

    /// Unlocks: keeps the keys in memory, starts watching the account, tells the UI.
    fn become_ready(
        self: &Arc<Self>,
        identity: Arc<Identity>,
        spaces: SpaceKeys,
        recovery_key_saved: bool,
        verified: bool,
    ) {
        let poller = CancellationToken::new();
        {
            let mut live = self.live();
            if let Some(previous) = live.poller.replace(poller.clone()) {
                previous.cancel();
            }
            live.phase = Phase::Ready;
            live.identity = Some(identity);
            live.spaces = spaces;
            live.recovery_key_saved = recovery_key_saved;
            live.verified = verified;
        }
        self.spawn_watch(poller);
        self.publish();
    }

    /// The session ended on the server: let the account sign out (it tells the person), and lock.
    async fn session_ended(&self) {
        if let Err(error) = self.account.refresh().await {
            tracing::info!(code = ?error.code(), "could not sign out after the session ended");
        }
        self.lock_down(Phase::Off);
    }

    /// Tells the UI where encryption stands.
    fn publish(&self) {
        self.events.emit(AppEvent::EncryptionChanged {
            status: self.status(),
        });
    }

    // ---------- Helpers ---------- //

    /// This computer's keys, when unlocked, for sharing.
    pub(crate) fn unlocked(&self) -> SyncResult<Arc<Identity>> {
        self.identity()
    }

    /// The newest key of a space kept here (a shared space's key survives this account's own
    /// rotations this way, until the space's owner moves it on).
    pub(crate) fn cached_space(&self, space: Uuid) -> Option<CachedSpace> {
        self.live().spaces.get(&space).cloned()
    }

    /// Keeps a shared space's newest key in memory and in the keychain.
    pub(crate) fn remember_space(
        &self,
        space: Uuid,
        epoch: u32,
        key: cilica_crypto::SpaceKey,
    ) -> SyncResult<()> {
        let identity = self.identity()?;
        let spaces = {
            let mut live = self.live();
            if live
                .spaces
                .get(&space)
                .is_some_and(|cached| cached.epoch > epoch)
            {
                return Ok(());
            }
            live.spaces.insert(
                space,
                CachedSpace {
                    epoch,
                    key,
                    rotate: false,
                },
            );
            live.spaces.clone()
        };
        self.store.save_spaces(identity.account_id, &spaces)
    }

    /// Forgets a shared space's key (it was left, removed or stopped).
    pub(crate) fn forget_space(&self, space: Uuid) -> SyncResult<()> {
        let identity = self.identity()?;
        let spaces = {
            let mut live = self.live();
            live.spaces.remove(&space);
            live.spaces.clone()
        };
        self.store.save_spaces(identity.account_id, &spaces)
    }

    /// This computer's keys, when unlocked.
    fn identity(&self) -> SyncResult<Arc<Identity>> {
        let live = self.live();
        match (&live.phase, &live.identity) {
            (Phase::Ready, Some(identity)) => Ok(Arc::clone(identity)),
            (Phase::KeysChanged(server), _) => Err(SyncError::KeysChanged {
                server: server.clone(),
            }),
            _ => Err(SyncError::Locked),
        }
    }

    /// The session, signing out here when the server ended it.
    async fn session(&self) -> SyncResult<Session> {
        match self.account.session().await {
            Err(error @ (SyncError::NotSignedIn | SyncError::SessionEnded)) => {
                self.lock_down(Phase::Off);
                Err(error)
            }
            other => other,
        }
    }

    /// Passes `result` through, signing out first when it says the session ended.
    async fn settle<T>(&self, result: SyncResult<T>) -> SyncResult<T> {
        if matches!(result, Err(SyncError::SessionEnded)) {
            self.session_ended().await;
        }
        result
    }

    /// The in-memory state. A panic elsewhere never makes it unusable.
    fn live(&self) -> MutexGuard<'_, Live> {
        self.live
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

// ---------- Free helpers ---------- //

/// The signed-in account's id as a UUID, which every key layout needs.
fn account_id(session: &Session) -> SyncResult<Uuid> {
    Uuid::parse_str(&session.connection.account_id).map_err(|_| session.client.unexpected())
}

/// Whether a device of the account signed the removal of `device` (crypto.md §21), from a key
/// directory that leads from the `pinned` keys.
fn removal_signed(session: &Session, directory: &KeyStatusWire, pinned: &AccountPublicKeys, device: Uuid) -> SyncResult<bool> {
    let account = crypto_id(account_id(session)?);
    Ok(AccountDevices::from_directory(account, directory, pinned, &Default::default()).is_some_and(|devices| devices.removals.contains(&device)))
}

/// The error for keys or signatures from the server that don't verify.
fn unverified(session: &Session) -> SyncError {
    SyncError::Unverified {
        host: session.client.address().host(),
    }
}

/// A device certificate as crypto.md §1 encodes it, from the fields the server stores apart:
/// `account_id || device_id || sign_pk || enc_pk || created_at_ms || signature`.
fn certificate_bytes(
    account: Id,
    device: Id,
    keys: &DevicePublicKeys,
    certified_at_ms: u64,
    signature: &[u8],
) -> Vec<u8> {
    [
        account.as_bytes().as_slice(),
        device.as_bytes(),
        &keys.sign.to_bytes(),
        &keys.enc.to_bytes(),
        &certified_at_ms.to_be_bytes(),
        signature,
    ]
    .concat()
}

/// Milliseconds since the Unix epoch, for certificates.
fn now_ms() -> u64 {
    u64::try_from(cilica_domain::now().timestamp_millis()).unwrap_or_default()
}
