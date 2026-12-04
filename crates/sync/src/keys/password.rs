//! Password unlock (crypto.md §20): the account's keys sealed to a key the password derives, so
//! signing in with the password on a new device opens them, with nothing else to do.
//!
//! - **Signing in** with the password hands its secret to this service through the [`Account`],
//!   held until it's used or the person signs out. A locked device unlocks with it; a device that unlocks another way, or
//!   already holds the keys while password unlock is off, turns password unlock on with it.
//! - **On the locked screen**, the password unlocks without signing in again.
//!
//! It can't be turned off: every account has a password, and it always unlocks. A password reset
//! removes the old password's wrap; the next password sign-in on a device that holds the keys
//! seals them to the new one.
//!
//! [`Account`]: crate::Account

use std::sync::Arc;

use cilica_crypto::{PasswordCertificate, PasswordSecret};
use cilica_domain::EncryptionStatus;

use super::store::{Identity, crypto_id};
use super::{Keys, Phase, account_id, now_ms, unverified};
use crate::account::Session;
use crate::connection::{Caller, PasswordWrapWire};
use crate::error::{SyncError, SyncResult};

impl Keys {
    // ---------- Unlocking ---------- //

    /// Unlocks this device with the account's password, from the locked screen.
    pub async fn unlock_with_password(self: &Arc<Self>, password: &str) -> SyncResult<EncryptionStatus> {
        let _op = self.op.lock().await;
        match &self.live().phase {
            Phase::NeedsUnlock { .. } | Phase::AwaitingPasskey(_) => {}
            Phase::Ready => return Ok(self.status()),
            Phase::KeysChanged(server) => return Err(SyncError::KeysChanged { server: server.clone() }),
            _ => return Err(SyncError::Locked),
        }
        let session = self.session().await?;
        let (_, secret) = self.settle(session.client.prove_password(&session.connection.account_email, password).await).await?;
        self.unlock_with_secret(&session, &secret).await?;
        Ok(self.status())
    }

    /// Opens the account keys sealed to the password's key, after checking the account certified
    /// that key, then registers this device. Fails with [`SyncError::PasswordCannotUnlock`] when
    /// password unlock is off or the password changed since it was set up. The caller holds `op`.
    pub(super) async fn unlock_with_secret(self: &Arc<Self>, session: &Session, secret: &PasswordSecret) -> SyncResult<()> {
        let account_id = account_id(session)?;
        let aid = crypto_id(account_id);

        // The sealed keys, under a certificate from the pinned account keys
        let pinned = self.trust.pinned(&session.connection).await?.ok_or_else(|| unverified(session))?;
        let wire = self.settle(session.client.password_unlock(Caller::session(&session.token)).await).await?.ok_or(SyncError::PasswordCannotUnlock)?;
        let generation = self.published_generation(session).await?;
        PasswordCertificate::verify(&wire.certificate.0, aid, &pinned).map_err(|_| unverified(session))?;
        if wire.generation != generation {
            return Err(SyncError::PasswordCannotUnlock);
        }

        // Open them; they must be the account's pinned keys
        let bundle = secret.open_bundle(aid, &wire.wrap.0, &pinned, generation).map_err(|_| SyncError::PasswordCannotUnlock)?;
        self.account.forget_password_secret();
        self.live().password_unlock = true;
        self.register_self_certified(session, account_id, bundle).await?;
        tracing::info!("unlocked this device with the password");
        Ok(())
    }

    // ---------- Turning it on ---------- //

    /// Turns password unlock on with the password just signed in with, if there is one: done
    /// silently after unlocking another way, or when this device signs in while it is off.
    pub(super) async fn adopt_password(&self, session: &Session, identity: &Identity) {
        let Some(secret) = self.account.password_secret(&session.connection) else { return };
        self.account.forget_password_secret();
        match self.seal_to_password(session, identity, &secret).await {
            Ok(()) => tracing::info!("turned on password unlock with the password just signed in with"),
            Err(error) => tracing::info!(code = ?error.code(), "could not turn on password unlock"),
        }
    }

    /// Certifies the password's key with the account key and seals the account keys to it, for
    /// the server to keep.
    async fn seal_to_password(&self, session: &Session, identity: &Identity, secret: &PasswordSecret) -> SyncResult<()> {
        let aid = identity.account();
        let certificate = identity.bundle.keys.certify_password(aid, secret.public_key(aid), now_ms());
        let body = PasswordWrapWire {
            certificate: certificate.to_bytes().into(),
            wrap: identity.bundle.wrap_for_password(aid, &certificate).into(),
        };
        self.settle(session.client.set_password_unlock(Caller::session(&session.token), &body).await).await?;
        self.live().password_unlock = true;
        self.publish();
        Ok(())
    }
}
