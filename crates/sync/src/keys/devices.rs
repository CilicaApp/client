//! The account's devices and keys once unlocked: listing and removing devices, the personal
//! space key and its rotation after a removal (crypto.md §4, §5, §11, §15), and making a new
//! recovery key.

use cilica_crypto::{AccountBundle, AccountHistory, DeviceKeys, Id, PasskeyCertificate, RecoverySecret, Role, SpaceEpoch, SpaceKey, SpaceKeyGrant};
use cilica_domain::{AccountDevice, AccountStatus, EncryptionStatus, RecoveryKey, now};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::store::{CachedSpace, Identity, crypto_id};
use super::history::{account_history, certified_keys, on_path};
use super::{Keys, account_id, now_ms, unverified};
use crate::account::Session;
use crate::connection::{Caller, HandoffOutWire, KeyStatusWire, NextEpochWire, PasskeyRewrapWire, RecertifiedWire, RotateAccountWire, SealedGrantWire, SpaceWire};
use crate::error::{SyncError, SyncResult};

/// The kind the server gives each account's own space.
const PERSONAL: &str = "personal";

impl Keys {
    // ---------- Devices ---------- //

    /// The account's devices, this one first, then the most recently seen. A device whose
    /// certificate isn't signed by the account's pinned key is marked unverified.
    pub async fn devices(&self) -> SyncResult<Vec<AccountDevice>> {
        let session = self.session().await?;
        let aid = crypto_id(account_id(&session)?);
        let directory = self.settle(session.client.key_status(Caller::session(&session.token)).await).await?;
        let pinned = self.trust.pinned(&session.connection).await?;
        let history = directory.account.as_ref().and_then(|wire| account_history(aid, wire)).filter(|history| pinned.as_ref().is_some_and(|pinned| on_path(history, pinned)));
        let this = self.live().identity.as_ref().map(|identity| identity.device_id);

        let mut devices: Vec<AccountDevice> = directory
            .devices
            .iter()
            .map(|device| AccountDevice {
                id: device.id.to_string(),
                name: device.name.clone(),
                platform: device.platform.clone(),
                added_at: device.created_at,
                last_seen_at: device.last_seen_at,
                this_device: Some(device.id) == this,
                verified: history.as_ref().is_some_and(|history| certified_keys(aid, device.listed(), history).is_some()),
            })
            .collect();
        devices.sort_by(|a, b| b.this_device.cmp(&a.this_device).then(b.last_seen_at.cmp(&a.last_seen_at)));
        Ok(devices)
    }

    /// Removes another device from the account: its session ends and it gets nothing new. Then
    /// the account moves to new keys (crypto.md §15), so the removed device can't read anything
    /// new or act as the account: new certificates for the other devices, the new keys sealed to
    /// each, the recovery wrap, and the personal space's next key. A rotation that fails is tried
    /// again on later polls; the server already refuses everything from the removed device.
    pub async fn remove_device(&self, id: &str) -> SyncResult<Vec<AccountDevice>> {
        let target = Uuid::parse_str(id).map_err(|_| SyncError::UnknownDevice)?;
        {
            let _op = self.op.lock().await;
            let identity = self.identity()?;
            if target == identity.device_id {
                return Err(SyncError::ThisDevice);
            }
            let session = self.session().await?;

            // Learn the current key first, while every grant still verifies
            let (space_id, current) = self.personal_key(&session, &identity).await?;
            let removed = self.settle(session.client.remove_device(Caller::device(&session.token, identity.device_id), target).await).await;
            if let Err(error) = removed {
                return Err(if error.has_status(404) { SyncError::UnknownDevice } else { error });
            }
            tracing::info!("removed a device from the account");

            // New keys the removed device was never given
            if let Err(error) = self.rotate_account(&session, &identity, space_id, &current).await {
                tracing::warn!(code = ?error.code(), "removed the device, but the account's keys will be changed later");
                self.cache_space(&identity, space_id, CachedSpace { rotate: true, ..current })?;
            }
        }
        self.devices().await
    }

    /// Moves the account to its next key generation and the personal space to its next epoch, all
    /// in one request (crypto.md §15). Someone else rotating first counts as done: this device then
    /// collects the new keys like any other.
    pub(super) async fn rotate_account(&self, session: &Session, identity: &Identity, space_id: Uuid, current: &CachedSpace) -> SyncResult<()> {
        let aid = identity.account();
        let directory = self.settle(session.client.key_status(Caller::session(&session.token)).await).await?;
        let history = self.verified_history(session, &directory, aid).await?;

        // New keys, and every current device certified under them; the others get the keys sealed
        let (next, statement) = identity.bundle.rotate(aid);
        let certified_at_ms = now_ms();
        let mut devices = Vec::new();
        let mut handoffs = Vec::new();
        for device in &directory.devices {
            let keys = certified_keys(aid, device.listed(), &history).ok_or_else(|| unverified(session))?;
            let certificate = next.keys.certify_device(aid, crypto_id(device.id), &keys, certified_at_ms);
            devices.push(RecertifiedWire { id: device.id, certificate: certificate.signature().as_slice().into(), certified_at_ms });
            if device.id != identity.device_id {
                handoffs.push(HandoffOutWire { device_id: device.id, sealed: next.seal_to_device(&certificate).map_err(|_| unverified(session))?.into() });
            }
        }

        // Every passkey that unlocks, certified again under the new key and given the new keys. One
        // whose certificate doesn't verify under the current key never gets them
        let mut passkeys = Vec::new();
        for passkey in self.settle(session.client.passkeys(Caller::session(&session.token)).await).await? {
            let Some(unlock) = passkey.unlock else { continue };
            let Ok(current) = PasskeyCertificate::verify(&unlock.certificate.0, aid, &passkey.credential_id, &identity.bundle.keys.public_keys()) else {
                tracing::warn!("a passkey's certificate didn't verify, so it stops unlocking");
                continue;
            };
            let certificate = next.keys.certify_passkey(aid, &passkey.credential_id, current.public_key(), certified_at_ms);
            passkeys.push(PasskeyRewrapWire { id: passkey.id, wrap: next.wrap_for_passkey(aid, &certificate).into(), certificate: certificate.to_bytes().into() });
        }

        // The personal space's next key, granted to the new account key, the old one chained under it
        let epoch = current.epoch + 1;
        let key = SpaceKey::generate();
        let at = SpaceEpoch::new(crypto_id(space_id), epoch);
        let grant = identity.device.grant_space_key(identity.device(), &key, at, aid, &next.keys.public_keys(), Role::Owner);
        let recovery = next.wrap_for_recovery(aid);
        let body = RotateAccountWire {
            statement: statement.to_bytes().into(),
            devices,
            handoffs,
            recovery_wrap: recovery.clone().map(Into::into),
            passkeys,
            personal_space: NextEpochWire {
                epoch,
                grant: SealedGrantWire { wrapped: grant.wrapped().into(), signature: grant.signature().as_slice().into() },
                wrapped_previous: key.chain_previous(at, &current.key).into(),
            },
        };

        // Publish; a conflict means another device already moved the account on
        match self.settle(session.client.rotate_account(Caller::device(&session.token, identity.device_id), &body).await).await {
            Ok(()) => {}
            Err(SyncError::Server { code: Some(code), .. }) if code == "rotation_conflict" || code == "epoch_conflict" => return Ok(()),
            Err(error) => return Err(error),
        }
        tracing::info!(generation = next.generation, "moved the account to new keys");
        self.live().rotation_owed = false;

        // Keep the new keys; without a recovery wrap the person needs a new recovery key
        let published = next.keys.public_keys();
        let renewed = Identity { server: identity.server.clone(), account_id: identity.account_id, device_id: identity.device_id, device: DeviceKeys::from_bytes(&identity.device.to_bytes()), bundle: next };
        self.trust.pin(&session.connection, &published).await?;
        self.replace_identity(renewed, space_id, CachedSpace { epoch, key, rotate: false })?;
        if recovery.is_none() {
            self.trust.set_recovery_key_unsaved(&session.connection, true).await?;
            self.recovery_saved(false);
        }
        Ok(())
    }

    /// The account's history from the key directory, which must pass through the pinned keys.
    pub(super) async fn verified_history(&self, session: &Session, directory: &KeyStatusWire, account: Id) -> SyncResult<AccountHistory> {
        let pinned = self.trust.pinned(&session.connection).await?.ok_or_else(|| unverified(session))?;
        directory.account.as_ref().and_then(|wire| account_history(account, wire)).filter(|history| on_path(history, &pinned)).ok_or_else(|| unverified(session))
    }

    // ---------- Space keys ---------- //

    /// Brings the cached personal space key up to date with the server.
    pub(super) async fn refresh_space_keys(&self, session: &Session) -> SyncResult<()> {
        let identity = self.identity()?;
        self.personal_key(session, &identity).await.map(drop)
    }

    /// The personal space and its current key: from the cache when it is current, otherwise
    /// opened from the newest grant after checking the granting device's certificate.
    pub(super) async fn personal_key(&self, session: &Session, identity: &Identity) -> SyncResult<(Uuid, CachedSpace)> {
        // Find the space; a cached key at its current epoch is all that's needed
        let caller = Caller::device(&session.token, identity.device_id);
        let spaces = self.settle(session.client.spaces(caller).await).await?;
        let personal = spaces.into_iter().find(|space| space.kind == PERSONAL && space.owner_id == session.connection.account_id).ok_or_else(|| unverified(session))?;
        if let Some(cached) = self.live().spaces.get(&personal.space_id).filter(|cached| cached.epoch == personal.current_epoch) {
            return Ok((personal.space_id, cached.clone()));
        }

        // The grant must be current and signed by a device the account certified
        if personal.epoch != personal.current_epoch {
            return Err(unverified(session));
        }
        let directory = self.settle(session.client.key_status(Caller::session(&session.token)).await).await?;
        let history = self.verified_history(session, &directory, identity.account()).await?;
        // Only a current device: one removed from the account can't grant anything any more
        let granter = directory.devices.iter().find(|device| device.id == personal.granted_by).and_then(|device| certified_keys(identity.account(), device.listed(), &history)).ok_or_else(|| unverified(session))?;

        // Open it as the account it was made for
        let grant = SpaceKeyGrant::from_bytes(&grant_bytes(&personal, identity.account())).map_err(|_| unverified(session))?;
        let at = SpaceEpoch::new(crypto_id(personal.space_id), personal.epoch);
        let (key, role) = grant.open(at, identity.account(), &identity.bundle.keys, &granter).map_err(|_| unverified(session))?;
        if role != Role::Owner {
            return Err(unverified(session));
        }
        let cached = CachedSpace { epoch: personal.epoch, key, rotate: false };
        self.cache_space(identity, personal.space_id, cached.clone())?;
        Ok((personal.space_id, cached))
    }

    /// Tries again to rotate keys a device or passkey removal left owed.
    pub(super) async fn retry_rotations(&self, session: &Session, identity: &Identity) {
        let owed = self.live().rotation_owed;
        if !owed && !self.live().spaces.values().any(|space| space.rotate) {
            return;
        }
        let _op = self.op.lock().await;
        let outcome = async {
            let (space_id, current) = self.personal_key(session, identity).await?;
            if owed || current.rotate { self.rotate_account(session, identity, space_id, &current).await } else { Ok(()) }
        }
        .await;
        if let Err(error) = outcome {
            tracing::debug!(code = ?error.code(), "the space key still couldn't be changed");
        }
    }

    /// Replaces this computer's identity (new account keys) and the personal space's key, in memory
    /// and in the keychain.
    fn replace_identity(&self, identity: Identity, space_id: Uuid, personal: CachedSpace) -> SyncResult<()> {
        let spaces = {
            let mut live = self.live();
            live.spaces.insert(space_id, personal);
            live.spaces.clone()
        };
        self.store.save(&identity, &spaces)?;
        self.live().identity = Some(std::sync::Arc::new(identity));
        Ok(())
    }

    /// Replaces this computer's identity, keeping the space keys.
    pub(super) fn replace_identity_only(&self, identity: Identity) -> SyncResult<()> {
        let spaces = self.live().spaces.clone();
        self.store.save(&identity, &spaces)?;
        self.live().identity = Some(std::sync::Arc::new(identity));
        Ok(())
    }

    /// Keeps a space key in memory and in the keychain.
    fn cache_space(&self, identity: &Identity, space_id: Uuid, cached: CachedSpace) -> SyncResult<()> {
        let spaces = {
            let mut live = self.live();
            live.spaces.insert(space_id, cached);
            live.spaces.clone()
        };
        self.store.save_spaces(identity.account_id, &spaces)
    }

    // ---------- Recovery key ---------- //

    /// Makes a new recovery key and replaces the server's wrap with one under it, so the old key
    /// stops working. Returns the new key to show once; it counts as unsaved until confirmed.
    pub async fn new_recovery_key(&self) -> SyncResult<RecoveryKey> {
        let _op = self.op.lock().await;
        let identity = self.identity()?;
        let session = self.session().await?;

        // Unsaved from the moment it might replace the old one
        let was_unsaved = !self.live().recovery_key_saved;
        let secret = RecoverySecret::generate();
        let mut bundle = AccountBundle::from_bytes(&identity.bundle.to_bytes()).map_err(|_| SyncError::Keychain)?;
        bundle.recovery = Some(secret.public_key(identity.account()));
        let wrapped = bundle.wrap_for_recovery(identity.account()).expect("the bundle knows the recovery key");
        self.trust.set_recovery_key_unsaved(&session.connection, true).await?;
        let replaced = self.settle(session.client.replace_recovery_wrap(Caller::device(&session.token, identity.device_id), &wrapped).await).await;
        if let Err(error) = replaced {
            // A refusal leaves the old key in place
            if matches!(&error, SyncError::Server { status, .. } if (400..500).contains(status)) {
                self.trust.set_recovery_key_unsaved(&session.connection, was_unsaved).await?;
            } else {
                self.recovery_saved(false);
            }
            return Err(error);
        }

        tracing::info!("made a new recovery key");
        let renewed = Identity { server: identity.server.clone(), account_id: identity.account_id, device_id: identity.device_id, device: DeviceKeys::from_bytes(&identity.device.to_bytes()), bundle };
        self.replace_identity_only(renewed)?;
        self.recovery_saved(false);
        Ok(RecoveryKey { code: secret.to_code().to_string() })
    }

    /// The person confirmed they saved the recovery key shown here.
    pub async fn confirm_recovery_key(&self) -> SyncResult<EncryptionStatus> {
        let session = self.session().await?;
        self.trust.set_recovery_key_unsaved(&session.connection, false).await?;
        self.recovery_saved(true);
        Ok(self.status())
    }

    /// The text of a file holding a recovery key, saying what it is for. Fails on anything that
    /// isn't a well-formed recovery key, so nothing else is written this way.
    pub async fn recovery_key_file(&self, recovery_key: &str) -> SyncResult<Zeroizing<String>> {
        let code = RecoverySecret::from_code(recovery_key).map_err(|_| SyncError::RecoveryKeyTypo)?.to_code();
        let AccountStatus::SignedIn { connection, .. } = self.account.status().await? else { return Err(SyncError::NotSignedIn) };
        Ok(Zeroizing::new(format!(
            "Cilica recovery key\n\nAccount: {}\nServer: {} ({})\nMade: {}\n\n{}\n\nKeep this somewhere safe and private. Anyone with it can unlock your notes on a new device.\nWithout it and without your devices, your notes can't be recovered.\n",
            connection.account_email,
            connection.server_name,
            connection.url,
            now().format("%-d %B %Y"),
            code.as_str(),
        )))
    }

    /// Records whether the recovery key is saved and tells the UI.
    fn recovery_saved(&self, saved: bool) {
        self.live().recovery_key_saved = saved;
        self.publish();
    }
}

// ---------- Verifying what the server lists ---------- //

/// The encoded grant for the account's newest grant in a space, as crypto.md §4 lays it out.
fn grant_bytes(space: &SpaceWire, member: Id) -> Vec<u8> {
    [
        crypto_id(space.space_id).as_bytes().as_slice(),
        &space.epoch.to_be_bytes(),
        member.as_bytes(),
        &[space.role],
        crypto_id(space.granted_by).as_bytes(),
        &space.wrapped.0,
        &space.signature.0,
    ]
    .concat()
}
