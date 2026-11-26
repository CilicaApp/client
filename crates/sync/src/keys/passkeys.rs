//! Passkeys on this computer (crypto.md §11, §18). The app's web view can't ask for a passkey, so
//! it borrows the person's browser: it opens the server's `/unlock` page with a key relay's secret
//! in the link's fragment, and the browser does the passkey part.
//!
//! - **Unlocking** a new computer: the browser touches the passkey, opens the account bundle sealed
//!   to it, and seals it into the relay; this computer opens it, checks it against the pinned keys,
//!   certifies itself and registers, as with the recovery key.
//! - **Adding** a passkey: this computer seals its bundle into the relay; the browser registers the
//!   passkey, certifies its key with the account key and seals the bundle to it.
//!
//! The relay secret only ever sits in memory here and in the link; it never crosses IPC or a log.

use std::sync::Arc;

use base64ct::{Base64UrlUnpadded, Encoding};
use cilica_domain::chrono::Duration;
use cilica_crypto::{PasskeyCertificate, RelayKey, RelayPurpose};
use cilica_domain::{AccountPasskey, AccountStatus, EncryptionStatus, ServerFeature, Timestamp, now};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zeroize::Zeroizing;

use super::history::{account_history, on_path};
use super::store::crypto_id;
use super::{Keys, Phase, Ways, account_id, unverified};
use crate::connection::Caller;
use crate::error::{SyncError, SyncResult};

/// How long the server keeps a relay.
const RELAY_MINUTES: i64 = 10;

/// How long past its expiry this computer keeps looking at a relay the server stopped answering,
/// in seconds.
const EXPIRY_GRACE_SECONDS: i64 = 30;

// ---------- State ---------- //

/// This computer waiting for the browser to unlock it with a passkey.
pub(super) struct PasskeyHandoff {
    relay_id: Uuid,
    key: RelayKey,
    /// The page with the relay's secret in its fragment, to open again if the person closed it.
    url: Zeroizing<String>,
    /// The ways back in, for when the handoff ends without the keys.
    pub ways: Ways,
    /// When the server drops the relay.
    pub expires_at: Timestamp,
    server: String,
    account_id: Uuid,
}

/// What one look at the relay found.
enum RelayAnswer {
    Waiting,
    Sealed(Vec<u8>),
    Ended(SyncError),
}

impl Keys {
    // ---------- Unlocking with a passkey ---------- //

    /// Starts unlocking this computer with a passkey: makes a relay and returns the browser page
    /// to open, then waits in the background for the keys (`encryption_changed` says how it went).
    /// Asking again while waiting returns the same page.
    pub async fn unlock_with_passkey(self: &Arc<Self>) -> SyncResult<Zeroizing<String>> {
        let _op = self.op.lock().await;
        let ways = match &self.live().phase {
            Phase::NeedsUnlock { ways, .. } => *ways,
            Phase::Awaiting(joining) => joining.ways,
            Phase::AwaitingPasskey(handoff) => return Ok(handoff.url.clone()),
            Phase::Ready => return Err(SyncError::AlreadySetUp),
            Phase::KeysChanged(server) => return Err(SyncError::KeysChanged { server: server.clone() }),
            _ => return Err(SyncError::Locked),
        };
        let session = self.session().await?;
        if !ways.passkey {
            return Err(SyncError::PasskeyUnavailable { server: session.connection.server_name.clone() });
        }

        // An approval request made earlier stops waiting on the other devices
        let asked = match &self.live().phase {
            Phase::Awaiting(joining) => Some(joining.approval_id()),
            _ => None,
        };
        if let Some(id) = asked {
            let caller = Caller::session(&session.token);
            if let Err(error) = session.client.cancel_approval(caller, id).await {
                tracing::info!(code = ?error.code(), "could not end the approval request; it expires by itself");
            }
        }

        // An empty relay for the browser to fill, and the page that fills it
        let relay_id = self.settle(session.client.create_relay(Caller::session(&session.token), None).await).await?;
        let key = RelayKey::generate();
        let url = page_url(&session.connection.url, "unlock", relay_id, &key);
        let handoff = Arc::new(PasskeyHandoff {
            relay_id,
            key,
            url: url.clone(),
            ways,
            expires_at: now() + Duration::minutes(RELAY_MINUTES),
            server: session.connection.url.clone(),
            account_id: account_id(&session)?,
        });

        // Wait for the browser
        self.lock_down(Phase::AwaitingPasskey(Arc::clone(&handoff)));
        let stop = CancellationToken::new();
        self.live().poller = Some(stop.clone());
        self.spawn_relay_poll(handoff, stop);
        Ok(url)
    }

    /// The passkey page this computer is waiting on, to open it again.
    pub fn passkey_page(&self) -> Option<Zeroizing<String>> {
        match &self.live().phase {
            Phase::AwaitingPasskey(handoff) => Some(handoff.url.clone()),
            _ => None,
        }
    }

    /// Stops waiting for the browser and ends the relay. `problem` says why, when it failed.
    pub(super) async fn end_passkey_handoff(&self, handoff: &PasskeyHandoff, problem: Option<String>) {
        self.lock_down(Phase::NeedsUnlock { ways: handoff.ways, problem });
        if let Ok(session) = self.account.session().await
            && let Err(error) = session.client.end_relay(Caller::session(&session.token), handoff.relay_id).await
        {
            tracing::info!(code = ?error.code(), "could not end the key relay; it expires by itself");
        }
    }

    /// Looks at the relay every few seconds until the keys come or `stop` is cancelled.
    fn spawn_relay_poll(self: &Arc<Self>, handoff: Arc<PasskeyHandoff>, stop: CancellationToken) {
        let keys = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop.cancelled() => return,
                    _ = tokio::time::sleep(keys.timing.result) => {}
                }
                let answer = keys.look_at_relay(&handoff).await;
                if matches!(answer, RelayAnswer::Waiting) {
                    continue;
                }

                // Settle it, unless the person cancelled meanwhile
                let _op = keys.op.lock().await;
                if stop.is_cancelled() {
                    return;
                }
                let outcome = match answer {
                    RelayAnswer::Sealed(sealed) => keys.finish_passkey_unlock(&handoff, &sealed).await,
                    RelayAnswer::Ended(error) => Err(error),
                    RelayAnswer::Waiting => unreachable!("handled above"),
                };
                match outcome {
                    Ok(()) => tracing::info!("unlocked this device with a passkey"),
                    Err(SyncError::SessionEnded) => keys.session_ended().await,
                    Err(error) => keys.end_passkey_handoff(&handoff, Some(error.to_string())).await,
                }
                return;
            }
        });
    }

    /// One look at the relay. Network failures keep waiting until well past its expiry.
    async fn look_at_relay(&self, handoff: &PasskeyHandoff) -> RelayAnswer {
        let session = match self.account.session().await {
            Ok(session) => session,
            Err(error) => return RelayAnswer::Ended(error),
        };
        let expired = (now() - handoff.expires_at).num_seconds() > EXPIRY_GRACE_SECONDS;
        match session.client.relay(Caller::session(&session.token), handoff.relay_id).await {
            Ok(relay) => match relay.sealed {
                Some(sealed) => RelayAnswer::Sealed(sealed.0),
                None if expired => RelayAnswer::Ended(SyncError::PasskeyExpired),
                None => RelayAnswer::Waiting,
            },
            Err(error) if error.is_transient() && !expired => RelayAnswer::Waiting,
            Err(error) if error.has_status(404) => RelayAnswer::Ended(SyncError::PasskeyExpired),
            Err(error) => RelayAnswer::Ended(error),
        }
    }

    /// Opens the bundle the browser relayed, checks it holds the pinned keys at the published
    /// generation, then certifies and registers this device.
    async fn finish_passkey_unlock(self: &Arc<Self>, handoff: &PasskeyHandoff, sealed: &[u8]) -> SyncResult<()> {
        // Still the same account
        let session = self.session().await?;
        if session.connection.url != handoff.server || account_id(&session)? != handoff.account_id {
            return Err(SyncError::NotSignedIn);
        }
        let aid = crypto_id(handoff.account_id);

        // The relay secret only this computer and the browser know; the keys must be the pinned ones
        let pinned = self.trust.pinned(&session.connection).await?.ok_or_else(|| unverified(&session))?;
        let generation = self.published_generation(&session).await?;
        let bundle = handoff.key.open_bundle(aid, crypto_id(handoff.relay_id), RelayPurpose::Unlock, sealed, &pinned, generation).map_err(|_| unverified(&session))?;
        if let Err(error) = session.client.end_relay(Caller::session(&session.token), handoff.relay_id).await {
            tracing::info!(code = ?error.code(), "could not end the key relay; it expires by itself");
        }
        self.register_self_certified(&session, handoff.account_id, bundle).await
    }

    // ---------- Adding and listing ---------- //

    /// Starts adding a passkey: seals this computer's bundle into a relay and returns the browser
    /// page that registers the passkey and seals the bundle to it. The list shows it once done.
    pub async fn add_passkey(&self) -> SyncResult<Zeroizing<String>> {
        let _op = self.op.lock().await;
        let identity = self.identity()?;
        let session = self.session().await?;
        if !self.offers_passkeys().await {
            return Err(SyncError::PasskeyUnavailable { server: session.connection.server_name.clone() });
        }

        // The relay's id is part of what's sealed, so make it first, then fill it
        let caller = Caller::session(&session.token);
        let relay_id = self.settle(session.client.create_relay(caller, None).await).await?;
        let key = RelayKey::generate();
        let sealed = key.seal_bundle(identity.account(), crypto_id(relay_id), RelayPurpose::AddPasskey, &identity.bundle);
        self.settle(session.client.fill_relay(caller, relay_id, &sealed).await).await?;
        Ok(page_url(&session.connection.url, "add", relay_id, &key))
    }

    /// The account's passkeys, newest first. A passkey the server says unlocks is `verified` only
    /// when the account's key certified it.
    pub async fn passkeys(&self) -> SyncResult<Vec<AccountPasskey>> {
        let identity = self.identity()?;
        let session = self.session().await?;
        let caller = Caller::session(&session.token);
        let listed = self.settle(session.client.passkeys(caller).await).await?;

        // Certificates are signed by the account's current keys, which this computer may not have
        // collected yet: check them against the verified history from the pinned keys
        let directory = self.settle(session.client.key_status(caller).await).await?;
        let pinned = self.trust.pinned(&session.connection).await?;
        let published = directory
            .account
            .as_ref()
            .and_then(|wire| account_history(identity.account(), wire))
            .filter(|history| pinned.as_ref().is_some_and(|pinned| on_path(history, pinned)))
            .map(|history| history.current().0);
        let mut passkeys: Vec<AccountPasskey> = listed
            .into_iter()
            .map(|passkey| AccountPasskey {
                verified: passkey.unlock.as_ref().is_none_or(|unlock| published.is_some_and(|published| PasskeyCertificate::verify(&unlock.certificate.0, identity.account(), &passkey.credential_id, &published).is_ok())),
                last_used_at: passkey.unlock.as_ref().and_then(|unlock| unlock.last_used_at),
                unlocks: passkey.unlock.is_some(),
                added_at: passkey.created_at.unwrap_or_else(now),
                name: passkey.name.filter(|name| !name.trim().is_empty()),
                id: passkey.id,
            })
            .collect();
        passkeys.sort_by(|a, b| b.added_at.cmp(&a.added_at));
        Ok(passkeys)
    }

    /// Removes a passkey. One that unlocked moves the account to new keys right away, as removing
    /// a device does, so a copy of the old keys taken with it opens nothing new.
    pub async fn remove_passkey(&self, id: &str) -> SyncResult<Vec<AccountPasskey>> {
        {
            let _op = self.op.lock().await;
            let identity = self.identity()?;
            let session = self.session().await?;
            let caller = Caller::session(&session.token);
            let listed = self.settle(session.client.passkeys(caller).await).await?;
            let unlocked = listed.iter().find(|passkey| passkey.id == id).ok_or(SyncError::UnknownPasskey)?.unlock.is_some();

            // Learn the current key first, while every grant still verifies
            let personal = if unlocked { Some(self.personal_key(&session, &identity).await?) } else { None };
            if let Err(error) = self.settle(session.client.remove_passkey(caller, id).await).await {
                return Err(if error.has_status(404) { SyncError::UnknownPasskey } else { error });
            }
            tracing::info!("removed a passkey from the account");

            // New keys the passkey was never given
            if let Some((space_id, current)) = personal
                && let Err(error) = self.rotate_account(&session, &identity, space_id, &current).await
            {
                tracing::warn!(code = ?error.code(), "removed the passkey, but the account's keys will be changed later");
                self.live().rotation_owed = true;
            }
        }
        self.passkeys().await
    }

    /// Whether the signed-in server serves the page that asks a browser for a passkey.
    pub(super) async fn offers_passkeys(&self) -> bool {
        matches!(
            self.account.status().await,
            Ok(AccountStatus::SignedIn { details: Some(details), .. }) if details.server.features.contains(&ServerFeature::PasskeyUnlock)
        )
    }
}

/// `EncryptionStatus` while waiting on the browser.
pub(super) fn awaiting_status(handoff: &PasskeyHandoff) -> EncryptionStatus {
    EncryptionStatus::AwaitingPasskey { expires_at: handoff.expires_at }
}

/// `<server>/unlock#<mode>=<relay id>.<secret>`: the fragment never reaches the server.
fn page_url(server: &str, mode: &str, relay_id: Uuid, key: &RelayKey) -> Zeroizing<String> {
    let secret = Zeroizing::new(Base64UrlUnpadded::encode_string(key.to_bytes().as_ref()));
    Zeroizing::new(format!("{}/unlock#{mode}={relay_id}.{}", server.trim_end_matches('/'), secret.as_str()))
}
