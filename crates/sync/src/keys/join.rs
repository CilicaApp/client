//! Setting up this device: the account's first device creates the keys (crypto.md §1–§4); any
//! later device is approved from one the account already has (§2, §13) or unlocks with the
//! recovery key (§3).

use std::sync::Arc;

use cilica_crypto::{AccountBundle, AccountKeys, DeviceCertificate, DeviceKeys, DevicePublicKeys, PairingCode, RecoverySecret, Role, SpaceEpoch, SpaceKey};
use cilica_domain::{EncryptionStatus, RecoveryKey, Timestamp, new_id, now};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::store::{CachedSpace, Identity, SpaceKeys, crypto_id};
use super::{Keys, Phase, Ways, account_id, certificate_bytes, now_ms, unverified};
use crate::connection::{ApprovalResultWire, Caller, CertifiedDeviceWire, DeviceWire, InitializeWire, PersonalSpaceWire, SealedGrantWire};
use crate::account::Session;
use crate::error::{SyncError, SyncResult};

/// How long past its expiry this device keeps asking about a request the server stopped
/// answering, in seconds.
const EXPIRY_GRACE_SECONDS: i64 = 30;

/// This device waiting for approval: its new keys, held in memory only until the account keys
/// arrive (a request left behind by quitting is simply never collected).
pub(super) struct Joining {
    approval_id: Uuid,
    pub pairing_code: String,
    pub expires_at: Timestamp,
    /// The ways back in, for when this request ends without an answer.
    pub ways: Ways,
    server: String,
    account_id: Uuid,
    device_id: Uuid,
    device: DeviceKeys,
}

impl Joining {
    /// The server's id for this request.
    pub fn approval_id(&self) -> Uuid {
        self.approval_id
    }
}

/// What one look at the approval request found.
enum Answer {
    Waiting,
    Approved { sealed: Vec<u8>, signature: Vec<u8>, certified_at_ms: u64 },
    Ended(SyncError),
}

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

    // ---------- Approval from another device ---------- //

    /// Asks the account's other devices to approve this one, and waits in the background for
    /// the answer (`encryption_changed` says how it went). Both devices show the pairing code.
    pub async fn request_approval(self: &Arc<Self>) -> SyncResult<EncryptionStatus> {
        let _op = self.op.lock().await;
        let Phase::NeedsUnlock { ways, .. } = self.live().phase else { return Ok(self.status()) };
        let session = self.session().await?;
        let account_id = account_id(&session)?;

        // New keys for this device, introduced to the account
        let device = DeviceKeys::generate();
        let device_id = new_id();
        let wire = self.introduce(device_id, &device.public_keys());
        let ticket = self.settle(session.client.request_approval(Caller::session(&session.token), &wire).await).await?;
        let pairing_code = PairingCode::new(crypto_id(account_id), crypto_id(device_id), &device.public_keys()).to_string();

        // Wait for the answer
        let joining = Arc::new(Joining {
            approval_id: ticket.id,
            pairing_code,
            expires_at: ticket.expires_at,
            ways,
            server: session.connection.url.clone(),
            account_id,
            device_id,
            device,
        });
        self.lock_down(Phase::Awaiting(Arc::clone(&joining)));
        let stop = CancellationToken::new();
        self.live().poller = Some(stop.clone());
        self.spawn_result_poll(joining, stop);
        Ok(self.status())
    }

    /// Stops waiting for approval (or for the passkey in the browser) and ends the request on the
    /// server, so the account's other devices stop offering to approve it. A server that can't be
    /// reached lets it expire.
    pub async fn cancel_approval(&self) -> SyncResult<EncryptionStatus> {
        let _op = self.op.lock().await;
        let phase = match &self.live().phase {
            Phase::Awaiting(joining) => Ok(Arc::clone(joining)),
            Phase::AwaitingPasskey(handoff) => Err(Some(Arc::clone(handoff))),
            _ => Err(None),
        };
        let joining = match phase {
            Ok(joining) => joining,
            Err(Some(handoff)) => {
                self.end_passkey_handoff(&handoff, None).await;
                return Ok(self.status());
            }
            Err(None) => return Ok(self.status()),
        };
        self.lock_down(Phase::NeedsUnlock { ways: joining.ways, problem: None });
        if let Ok(session) = self.account.session().await
            && let Err(error) = session.client.cancel_approval(Caller::session(&session.token), joining.approval_id).await
        {
            tracing::info!(code = ?error.code(), "could not end the approval request; it expires by itself");
        }
        Ok(self.status())
    }

    /// Asks for the answer every few seconds until it comes or `stop` is cancelled.
    fn spawn_result_poll(self: &Arc<Self>, joining: Arc<Joining>, stop: CancellationToken) {
        let keys = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop.cancelled() => return,
                    _ = tokio::time::sleep(keys.timing.result) => {}
                }
                let answer = keys.look_for_answer(&joining).await;
                if matches!(answer, Answer::Waiting) {
                    continue;
                }

                // Settle it, unless the person cancelled meanwhile
                let _op = keys.op.lock().await;
                if stop.is_cancelled() {
                    return;
                }
                let outcome = match answer {
                    Answer::Approved { sealed, signature, certified_at_ms } => keys.finish_approval(&joining, &sealed, &signature, certified_at_ms).await,
                    Answer::Ended(error) => Err(error),
                    Answer::Waiting => unreachable!("handled above"),
                };
                match outcome {
                    Ok(()) => {}
                    Err(SyncError::SessionEnded) => keys.session_ended().await,
                    Err(error) => keys.lock_down(Phase::NeedsUnlock { ways: joining.ways, problem: Some(error.to_string()) }),
                }
                return;
            }
        });
    }

    /// One look at the request. Network failures keep waiting until well past its expiry.
    async fn look_for_answer(&self, joining: &Joining) -> Answer {
        let session = match self.account.session().await {
            Ok(session) => session,
            Err(error) => return Answer::Ended(error),
        };
        let expired = (now() - joining.expires_at).num_seconds() > EXPIRY_GRACE_SECONDS;
        match session.client.approval_result(Caller::session(&session.token), joining.approval_id).await {
            Ok(ApprovalResultWire::Pending) if expired => Answer::Ended(SyncError::ApprovalExpired),
            Ok(ApprovalResultWire::Pending) => Answer::Waiting,
            Ok(ApprovalResultWire::Denied) => Answer::Ended(SyncError::ApprovalDenied),
            Ok(ApprovalResultWire::Expired) => Answer::Ended(SyncError::ApprovalExpired),
            Ok(ApprovalResultWire::Approved { sealed_account_keys, certificate, certified_at_ms }) => Answer::Approved { sealed: sealed_account_keys.0, signature: certificate.0, certified_at_ms },
            Err(error) if error.is_transient() && !expired => Answer::Waiting,
            Err(error) if error.has_status(404) => Answer::Ended(SyncError::RequestEnded),
            Err(error) => Answer::Ended(error),
        }
    }

    /// Opens the account keys the approving device sealed to this one, checks them against the
    /// pinned keys and the certificate against the account key, then keeps them.
    async fn finish_approval(self: &Arc<Self>, joining: &Joining, sealed: &[u8], signature: &[u8], certified_at_ms: u64) -> SyncResult<()> {
        // Still the same account
        let session = self.session().await?;
        if session.connection.url != joining.server || account_id(&session)? != joining.account_id {
            return Err(SyncError::NotSignedIn);
        }
        let pinned = self.trust.pinned(&session.connection).await?.ok_or_else(|| unverified(&session))?;
        let (aid, did) = (crypto_id(joining.account_id), crypto_id(joining.device_id));

        // HPKE doesn't say who sealed it: the keys must be the account's pinned ones
        let generation = self.published_generation(&session).await?;
        let bundle = joining.device.open_account_bundle(aid, did, sealed, &pinned, generation).map_err(|_| unverified(&session))?;
        let certificate = certificate_bytes(aid, did, &joining.device.public_keys(), certified_at_ms, signature);
        DeviceCertificate::verify(&certificate, aid, &pinned).map_err(|_| unverified(&session))?;

        // Keep them, and unlock
        let identity = Identity {
            server: joining.server.clone(),
            account_id: joining.account_id,
            device_id: joining.device_id,
            device: DeviceKeys::from_bytes(&joining.device.to_bytes()),
            bundle,
        };
        self.store.save(&identity, &SpaceKeys::new())?;
        self.trust.set_recovery_key_unsaved(&session.connection, false).await?;
        tracing::info!("this device was approved");
        self.become_ready(Arc::new(identity), SpaceKeys::new(), true, true);
        if let Err(error) = self.refresh_space_keys(&session).await {
            tracing::warn!(code = ?error.code(), "could not bring the space keys up to date");
        }
        Ok(())
    }

    // ---------- Recovery key ---------- //

    /// Unlocks this device with the recovery key: opens the account keys the server keeps
    /// wrapped by it, checks them against the pinned keys, then certifies and registers this
    /// device. A typo is caught before anything is sent.
    pub async fn recover(self: &Arc<Self>, recovery_key: &str) -> SyncResult<EncryptionStatus> {
        let secret = RecoverySecret::from_code(recovery_key).map_err(|_| SyncError::RecoveryKeyTypo)?;
        let _op = self.op.lock().await;
        match &self.live().phase {
            Phase::NeedsUnlock { .. } | Phase::Awaiting(_) | Phase::AwaitingPasskey(_) => {}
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

    /// Finishes unlocking with keys this device opened itself (the recovery key, or a passkey in
    /// the browser): certifies new keys for this device with the account key, keeps them, and
    /// registers the device, then unlocks.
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
        self.trust.set_recovery_key_unsaved(&session.connection, false).await?;
        self.become_ready(Arc::new(identity), SpaceKeys::new(), true, true);
        if let Err(error) = self.refresh_space_keys(session).await {
            tracing::warn!(code = ?error.code(), "could not bring the space keys up to date");
        }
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
