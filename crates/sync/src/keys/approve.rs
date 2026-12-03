//! Approving other devices from this one (crypto.md §1, §2, §13): new devices asking to join show
//! up here with their pairing code; approving certifies the device and seals the account keys to
//! it, so the server only ever relays them.

use std::sync::Arc;

use cilica_crypto::{DevicePublicKeys, EncryptionPublicKey, PairingCode, SigningPublicKey};
use cilica_domain::{AppEvent, DeviceApprovalRequest};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::store::{Identity, crypto_id};
use super::{Keys, now_ms, unverified};
use crate::connection::{ApproveWire, Caller, PendingApprovalWire};
use crate::error::{SyncError, SyncResult};

/// A request from a new device, with the keys its pairing code was computed from.
#[derive(Clone)]
pub(super) struct Incoming {
    request: DeviceApprovalRequest,
    id: Uuid,
    device_id: Uuid,
    keys: DevicePublicKeys,
}

impl Incoming {
    /// The request as the server relayed it, or `None` when its keys aren't valid public keys
    /// (nothing could be sealed to them).
    fn new(identity: &Identity, wire: PendingApprovalWire) -> Option<Self> {
        let keys = DevicePublicKeys {
            sign: SigningPublicKey::from_bytes(&wire.sign_pk.array()?).ok()?,
            enc: EncryptionPublicKey::from_bytes(&wire.enc_pk.array()?).ok()?,
        };
        let code = PairingCode::new(identity.account(), crypto_id(wire.device_id), &keys);
        let request = DeviceApprovalRequest {
            id: wire.id.to_string(),
            name: wire.name,
            platform: wire.platform,
            pairing_code: code.to_string(),
            requested_at: wire.created_at,
            expires_at: wire.expires_at,
        };
        Some(Self { request, id: wire.id, device_id: wire.device_id, keys })
    }
}

/// How many approval polls pass between looks at the key directory for a rotation owed.
const ROTATION_LOOK_EVERY: u32 = 3;

impl Keys {
    // ---------- Reading ---------- //

    /// New devices waiting for this one to approve them. Empty unless unlocked.
    pub fn approvals(&self) -> Vec<DeviceApprovalRequest> {
        self.live().approvals.iter().map(|incoming| incoming.request.clone()).collect()
    }

    /// Replaces the list from the server's answer and tells the UI when it changed.
    pub(super) fn set_approvals(&self, identity: &Identity, wire: Vec<PendingApprovalWire>) {
        let incoming: Vec<Incoming> = wire.into_iter().filter_map(|w| Incoming::new(identity, w)).collect();
        let changed = {
            let mut live = self.live();
            let changed = live.approvals.iter().map(|i| &i.request).ne(incoming.iter().map(|i| &i.request));
            live.approvals = incoming;
            changed
        };
        if changed {
            self.events.emit(AppEvent::DeviceApprovalsChanged { requests: self.approvals() });
        }
    }

    // ---------- Polling ---------- //

    /// Asks the server for new requests every few seconds until `stop` is cancelled.
    pub(super) fn spawn_approvals_poll(self: &Arc<Self>, stop: CancellationToken) {
        let keys = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop.cancelled() => return,
                    _ = tokio::time::sleep(keys.timing.approvals) => {}
                }
                keys.poll_approvals().await;
            }
        });
    }

    /// One poll: the list of requests, a full check when the last one couldn't reach the server
    /// or the session moved, and any key rotation still owed (looked up every few polls).
    async fn poll_approvals(self: &Arc<Self>) {
        let (identity, verified) = {
            let live = self.live();
            (live.identity.clone(), live.verified)
        };
        let Some(identity) = identity else { return };
        if !verified {
            if let Err(error) = self.refresh().await {
                tracing::debug!(code = ?error.code(), "the encryption check failed again");
            }
            return;
        }
        let Ok(session) = self.session().await else { return };

        // The requests; a refused device route means the session moved, so check again
        let caller = Caller::device(&session.token, identity.device_id);
        match self.settle(session.client.pending_approvals(caller).await).await {
            Ok(requests) => self.set_approvals(&identity, requests),
            Err(error) if error.has_status(403) => {
                let _ = self.refresh().await;
                return;
            }
            Err(error) => tracing::debug!(code = ?error.code(), "could not ask for devices to approve"),
        }

        // Every few polls, whether a passkey removed elsewhere left a rotation for this device
        let look = {
            let mut live = self.live();
            live.polls = live.polls.wrapping_add(1);
            live.polls.is_multiple_of(ROTATION_LOOK_EVERY)
        };
        if look && let Ok(directory) = session.client.key_status(Caller::session(&session.token)).await {
            self.live().rotation_owed |= directory.rotation_pending;
        }
        self.retry_rotations(&session, &identity).await;
    }

    // ---------- Answering ---------- //

    /// Approves a new device after the person confirmed its pairing code matches: certifies its
    /// keys with the account key and seals the account keys to it.
    pub async fn approve(&self, id: &str) -> SyncResult<Vec<DeviceApprovalRequest>> {
        let _op = self.op.lock().await;
        let identity = self.identity()?;
        let incoming = self.incoming(id)?;
        let session = self.session().await?;

        // Never a device the account removed, even asking again under its old id
        if self.trust.removed_devices(&session.connection).await?.contains(&incoming.device_id) {
            return Err(unverified(&session));
        }

        // Certify exactly the keys the pairing code was shown for, then seal to them
        let certified_at_ms = now_ms();
        let certificate = identity.bundle.keys.certify_device(identity.account(), crypto_id(incoming.device_id), &incoming.keys, certified_at_ms);
        let sealed = identity.bundle.seal_to_device(&certificate).map_err(|_| unverified(&session))?;
        let body = ApproveWire { sealed_account_keys: sealed.as_slice().into(), certificate: certificate.signature().as_slice().into(), certified_at_ms };
        let caller = Caller::device(&session.token, identity.device_id);
        self.settle(session.client.approve(caller, incoming.id, &body).await).await?;

        tracing::info!("approved a new device");
        self.forget_request(incoming.id);
        Ok(self.approvals())
    }

    /// Turns a new device down.
    pub async fn deny(&self, id: &str) -> SyncResult<Vec<DeviceApprovalRequest>> {
        let _op = self.op.lock().await;
        let identity = self.identity()?;
        let incoming = self.incoming(id)?;
        let session = self.session().await?;
        let caller = Caller::device(&session.token, identity.device_id);
        self.settle(session.client.deny(caller, incoming.id).await).await?;
        self.forget_request(incoming.id);
        Ok(self.approvals())
    }

    /// A request this device has on its list. Only those are answered, so the keys certified
    /// are the ones whose code the person saw.
    fn incoming(&self, id: &str) -> SyncResult<Incoming> {
        self.live().approvals.iter().find(|incoming| incoming.request.id == id).cloned().ok_or(SyncError::RequestEnded)
    }

    /// Drops an answered request from the list and tells the UI.
    fn forget_request(&self, id: Uuid) {
        self.live().approvals.retain(|incoming| incoming.id != id);
        self.events.emit(AppEvent::DeviceApprovalsChanged { requests: self.approvals() });
    }
}
