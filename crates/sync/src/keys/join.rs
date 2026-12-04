//! Setting up this device: the account's first device creates the keys (crypto.md §1–§4); any
//! later device opens them itself, with the password (§20), a passkey (§18) or the recovery key
//! (§3), then certifies and registers itself.

use std::sync::Arc;

use cilica_crypto::{AccountBundle, AccountKeys, DeviceKeys, DevicePublicKeys, RecoverySecret, Role, SpaceEpoch, SpaceKey};
use cilica_domain::{EncryptionStatus, RecoveryKey, new_id};
use uuid::Uuid;

use super::store::{CachedSpace, Identity, SpaceKeys, crypto_id};
use super::{Keys, Phase, account_id, now_ms, unverified};
use crate::connection::{Caller, CertifiedDeviceWire, DeviceWire, InitializeWire, PersonalSpaceWire, SealedGrantWire};
use crate::account::Session;
use crate::error::{SyncError, SyncResult};

impl Keys {
    // ---------- First device ---------- //

    /// Sets up encryption for an account that has none, from this, its first device: the
    /// account keys, this device's keys and certificate, the recovery key and the personal
    /// space. Returns the recovery key to show once.
    pub async fn set_up(self: &Arc<Self>) -> SyncResult<RecoveryKey> {
        let _op = self.op.lock().await;
        if !matches!(self.live().phase, Phase::NeedsSetUp) {
            return Err(SyncError::AlreadySetUp);
        }
        let session = self.session().await?;
        let account_id = account_id(&session)?;
        let aid = crypto_id(account_id);

        // The account's keys, this device's keys and its certificate
        let recovery = RecoverySecret::generate();
        let bundle = AccountBundle::first(aid, AccountKeys::generate(), Some(recovery.public_key(aid)));
        let account = &bundle.keys;
        let device = DeviceKeys::generate();
        let device_id = new_id();
        let certified_at_ms = now_ms();
        let certificate = account.certify_device(aid, crypto_id(device_id), &device.public_keys(), certified_at_ms);

        // The personal space at epoch 0 granted to the account as owner
        let space_id = new_id();
        let space_key = SpaceKey::generate();
        let at = SpaceEpoch::new(crypto_id(space_id), 0);
        let grant = device.grant_space_key(crypto_id(device_id), &space_key, at, aid, &account.public_keys(), Role::Owner);
        let published = account.public_keys();
        let body = InitializeWire {
            sign_pk: published.sign.to_bytes().as_slice().into(),
            enc_pk: published.enc.to_bytes().as_slice().into(),
            recovery_wrap: bundle.wrap_for_recovery(aid).expect("set-up knows the recovery key").into(),
            recovery_version: 2,
            device: CertifiedDeviceWire { device: self.introduce(device_id, &device.public_keys()), certificate: certificate.signature().as_slice().into(), certified_at_ms },
            personal_space: PersonalSpaceWire { id: space_id, grant: SealedGrantWire { wrapped: grant.wrapped().into(), signature: grant.signature().as_slice().into() } },
        };

        // Keep the keys before publishing them, so a lost answer can't leave the account with
        // keys no device holds; until the recovery key is confirmed, it counts as unsaved
        let identity = Identity { server: session.connection.url.clone(), account_id, device_id, device, bundle };
        let spaces = SpaceKeys::from([(space_id, CachedSpace { epoch: 0, key: space_key, rotate: false })]);
        self.store.save(&identity, &spaces)?;
        self.trust.set_recovery_key_unsaved(&session.connection, true).await?;

        // Publish. Only a refusal means it certainly didn't land; otherwise the next check finds out
        if let Err(error) = self.settle(session.client.initialize_keys(Caller::session(&session.token), &body).await).await {
            if matches!(&error, SyncError::Server { status, .. } if (400..500).contains(status)) {
                self.store.clear()?;
                self.trust.set_recovery_key_unsaved(&session.connection, false).await?;
                self.check().await?;
            } else if !matches!(error, SyncError::SessionEnded) {
                self.lock_down(Phase::Unavailable(error.to_string()));
            }
            return Err(error);
        }

        tracing::info!("set up encryption for the account");
        self.trust.pin(&session.connection, &published).await?;
        self.become_ready(Arc::new(identity), spaces, false, true);
        Ok(RecoveryKey { code: recovery.to_code().to_string() })
    }

    // ---------- Recovery key ---------- //

    /// Unlocks this device with the recovery key: opens the account keys the server keeps
    /// wrapped by it, checks them against the pinned keys, then certifies and registers this
    /// device. A typo is caught before anything is sent.
    pub async fn recover(self: &Arc<Self>, recovery_key: &str) -> SyncResult<EncryptionStatus> {
        let secret = RecoverySecret::from_code(recovery_key).map_err(|_| SyncError::RecoveryKeyTypo)?;
        let _op = self.op.lock().await;
        match &self.live().phase {
            Phase::NeedsUnlock { .. } | Phase::AwaitingPasskey(_) => {}
            Phase::Ready => return Ok(self.status()),
            Phase::KeysChanged(server) => return Err(SyncError::KeysChanged { server: server.clone() }),
            _ => return Err(SyncError::Locked),
        }
        let session = self.session().await?;
        let account_id = account_id(&session)?;
        let aid = crypto_id(account_id);

        // Open the account keys; they must be the ones pinned for the account
        let pinned = self.trust.pinned(&session.connection).await?.ok_or_else(|| unverified(&session))?;
        let wrap = self.settle(session.client.recovery_wrap(Caller::session(&session.token)).await).await?;
        let generation = self.published_generation(&session).await?;
        let bundle = secret.open_bundle(aid, &wrap, &pinned, generation).map_err(|_| SyncError::WrongRecoveryKey)?;
        self.register_self_certified(&session, account_id, bundle).await?;
        tracing::info!("unlocked this device with the recovery key");
        Ok(self.status())
    }

    /// Finishes unlocking with keys this device opened itself (the password, the recovery key, or a
    /// passkey in the browser): certifies new keys for this device with the account key, keeps
    /// them, and registers the device, then unlocks. A password signed in with a moment ago then
    /// unlocks the account's notes too, from now on.
    pub(super) async fn register_self_certified(self: &Arc<Self>, session: &Session, account_id: Uuid, bundle: AccountBundle) -> SyncResult<()> {
        let aid = crypto_id(account_id);

        // Certify new keys for this device with the account key, keep them, register
        let device = DeviceKeys::generate();
        let device_id = new_id();
        let certified_at_ms = now_ms();
        let certificate = bundle.keys.certify_device(aid, crypto_id(device_id), &device.public_keys(), certified_at_ms);
        let wire = CertifiedDeviceWire { device: self.introduce(device_id, &device.public_keys()), certificate: certificate.signature().as_slice().into(), certified_at_ms };
        let identity = Identity { server: session.connection.url.clone(), account_id, device_id, device, bundle };
        self.store.save(&identity, &SpaceKeys::new())?;
        if let Err(error) = self.settle(session.client.register_recovered(Caller::session(&session.token), &wire).await).await {
            self.store.clear()?;
            return Err(error);
        }

        // Unlock, then bring the space keys up to date
        let identity = Arc::new(identity);
        self.trust.set_recovery_key_unsaved(&session.connection, false).await?;
        self.become_ready(Arc::clone(&identity), SpaceKeys::new(), true, true);
        if let Err(error) = self.refresh_space_keys(session).await {
            tracing::warn!(code = ?error.code(), "could not bring the space keys up to date");
        }
        self.adopt_password(session, &identity).await;
        Ok(())
    }

    // ---------- Helpers ---------- //

    /// The generation of the account's published keys.
    pub(super) async fn published_generation(&self, session: &Session) -> SyncResult<u32> {
        let directory = self.settle(session.client.key_status(Caller::session(&session.token)).await).await?;
        Ok(directory.account.map_or(0, |account| account.generation))
    }

    /// This device as it introduces itself to the account.
    fn introduce(&self, device_id: Uuid, keys: &DevicePublicKeys) -> DeviceWire {
        DeviceWire {
            id: device_id,
            name: self.this_device.name(),
            platform: self.this_device.platform.clone(),
            sign_pk: keys.sign.to_bytes().as_slice().into(),
            enc_pk: keys.enc.to_bytes().as_slice().into(),
        }
    }
}
