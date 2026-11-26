//! The account's devices and keys once unlocked: listing and removing devices, the personal
//! space key and its rotation after a removal (crypto.md §4, §5), and making a new recovery key.

use cilica_crypto::{AccountPublicKeys, DeviceCertificate, DevicePublicKeys, EncryptionPublicKey, Id, RecoverySecret, Role, SigningPublicKey, SpaceEpoch, SpaceKey, SpaceKeyGrant};
use cilica_domain::{AccountDevice, AccountStatus, EncryptionStatus, RecoveryKey, now};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::store::{CachedSpace, Identity, crypto_id};
use super::{Keys, account_id, certificate_bytes, unverified};
use crate::account::Session;
use crate::connection::{Caller, ListedKeys, MemberGrantWire, RotateWire, SpaceWire};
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
                verified: pinned.as_ref().is_some_and(|pinned| certified_keys(aid, device.listed(), pinned).is_some()),
            })
            .collect();
        devices.sort_by(|a, b| b.this_device.cmp(&a.this_device).then(b.last_seen_at.cmp(&a.last_seen_at)));
        Ok(devices)
    }

    /// Removes another device from the account: its session ends and it gets nothing new. Then
    /// the personal space moves to a new key, chained to the old one. A rotation that fails is
    /// tried again on later polls.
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

            // New content gets a key the removed device was never given
            if let Err(error) = self.rotate(&session, &identity, space_id, &current).await {
                tracing::warn!(code = ?error.code(), "removed the device, but the space key will be changed later");
                self.cache_space(&identity, space_id, CachedSpace { rotate: true, ..current })?;
            }
        }
        self.devices().await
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
        let pinned = self.trust.pinned(&session.connection).await?.ok_or_else(|| unverified(session))?;
        // Only a current device: one removed from the account can't grant anything any more
        let granter = directory.devices.iter().find(|device| device.id == personal.granted_by).and_then(|device| certified_keys(identity.account(), device.listed(), &pinned)).ok_or_else(|| unverified(session))?;

        // Open it as the account it was made for
        let grant = SpaceKeyGrant::from_bytes(&grant_bytes(&personal, identity.account())).map_err(|_| unverified(session))?;
        let at = SpaceEpoch::new(crypto_id(personal.space_id), personal.epoch);
        let (key, role) = grant.open(at, identity.account(), &identity.account, &granter).map_err(|_| unverified(session))?;
        if role != Role::Owner {
            return Err(unverified(session));
        }
        let cached = CachedSpace { epoch: personal.epoch, key, rotate: false };
        self.cache_space(identity, personal.space_id, cached.clone())?;
        Ok((personal.space_id, cached))
    }

    /// Moves the personal space to its next epoch: a new key granted to the account as owner and
    /// the previous key chained under it. Someone else rotating first counts as done.
    async fn rotate(&self, session: &Session, identity: &Identity, space_id: Uuid, current: &CachedSpace) -> SyncResult<()> {
        // The new key, granted to the account and signed by this device
        let next = current.epoch + 1;
        let key = SpaceKey::generate();
        let at = SpaceEpoch::new(crypto_id(space_id), next);
        let grant = identity.device.grant_space_key(identity.device(), &key, at, identity.account(), &identity.account.public_keys(), Role::Owner);
        let body = RotateWire {
            epoch: next,
            grants: vec![MemberGrantWire {
                user_id: session.connection.account_id.clone(),
                role: Role::Owner as u8,
                wrapped: grant.wrapped().into(),
                signature: grant.signature().as_slice().into(),
            }],
            wrapped_previous: key.chain_previous(at, &current.key).into(),
        };

        // Publish; a conflict means another device already moved it on
        match self.settle(session.client.rotate(Caller::device(&session.token, identity.device_id), space_id, &body).await).await {
            Ok(()) => {
                tracing::info!(epoch = next, "changed the personal space key");
                self.cache_space(identity, space_id, CachedSpace { epoch: next, key, rotate: false })
            }
            Err(SyncError::Server { code: Some(code), .. }) if code == "epoch_conflict" => self.personal_key(session, identity).await.map(drop),
            Err(error) => Err(error),
        }
    }

    /// Tries again to rotate keys a device removal left owed.
    pub(super) async fn retry_rotations(&self, session: &Session, identity: &Identity) {
        if !self.live().spaces.values().any(|space| space.rotate) {
            return;
        }
        let _op = self.op.lock().await;
        let outcome = async {
            let (space_id, current) = self.personal_key(session, identity).await?;
            if current.rotate { self.rotate(session, identity, space_id, &current).await } else { Ok(()) }
        }
        .await;
        if let Err(error) = outcome {
            tracing::debug!(code = ?error.code(), "the space key still couldn't be changed");
        }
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
        let wrapped = identity.account.wrap_for_recovery(identity.account(), &secret);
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

/// A listed device's keys, current or removed, when its certificate verifies under the account's
/// pinned key.
pub(super) fn certified_keys(account: Id, device: ListedKeys<'_>, pinned: &AccountPublicKeys) -> Option<DevicePublicKeys> {
    let keys = DevicePublicKeys {
        sign: SigningPublicKey::from_bytes(&device.sign_pk.array()?).ok()?,
        enc: EncryptionPublicKey::from_bytes(&device.enc_pk.array()?).ok()?,
    };
    let bytes = certificate_bytes(account, crypto_id(device.id), &keys, device.certified_at_ms, &device.certificate.0);
    DeviceCertificate::verify(&bytes, account, pinned).ok().map(|certificate| *certificate.keys())
}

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
