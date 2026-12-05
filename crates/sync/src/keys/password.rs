//! Password unlock (crypto.md §20): the account's keys sealed to a key the password derives, so
//! signing in with the password on a new device opens them, with nothing else to do.
//!
//! - **Signing in** with the password hands its secret to this service through the [`Account`],
//!   held until it's used or the person signs out. A locked device unlocks with it; a device that unlocks another way, or
//!   already holds the keys while password unlock is off, turns password unlock on with it.
//! - **On the locked screen**, the password unlocks without signing in again.
//! - **Endorsements**: a new device believes the keys it opens only when the password endorsed
//!   them, or keys they follow from through verified rotations, so a server can't hand it keys of
//!   its own. A device that holds the keys and the password writes the unlock again whenever it
//!   isn't as this build writes it: set up before endorsements, or endorsing an older generation.
//!
//! It can't be turned off: every account has a password, and it always unlocks. A password reset
//! removes the old password's wrap; the next password sign-in on a device that holds the keys
//! seals them to the new one.
//!
//! [`Account`]: crate::Account

use std::sync::Arc;

use cilica_crypto::{Error, PasswordCertificate, PasswordEndorsement, PasswordSecret};
use cilica_domain::EncryptionStatus;

use super::history::account_history;
use super::store::{Identity, crypto_id};
use super::{Keys, Phase, account_id, now_ms, unverified};
use crate::account::Session;
use crate::connection::{Caller, EndorsementWire, PasswordWrapWire};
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
    /// that key and the password endorsed the keys (or keys they follow from), then registers this
    /// device. Fails with [`SyncError::PasswordCannotUnlock`] when password unlock is off or the
    /// password changed since it was set up. The caller holds `op`.
    pub(super) async fn unlock_with_secret(self: &Arc<Self>, session: &Session, secret: &PasswordSecret) -> SyncResult<()> {
        let account_id = account_id(session)?;
        let aid = crypto_id(account_id);

        // The sealed keys, under a certificate from the pinned account keys
        let pinned = self.trust.pinned(&session.connection).await?.ok_or_else(|| unverified(session))?;
        let wire = self.settle(session.client.password_unlock(Caller::session(&session.token)).await).await?.ok_or(SyncError::PasswordCannotUnlock)?;
        let directory = self.settle(session.client.key_status(Caller::session(&session.token)).await).await?;
        let generation = directory.account.as_ref().map_or(0, |account| account.generation);
        let certificate = PasswordCertificate::verify(&wire.certificate.0, aid, &pinned).map_err(|_| unverified(session))?;
        if wire.generation != generation {
            return Err(SyncError::PasswordCannotUnlock);
        }

        // The keys the password endorsed, from the account's verified history
        let history = directory.account.as_ref().and_then(|account| account_history(aid, account));
        let endorsement = wire.endorsement.as_ref().map(endorsement).transpose().map_err(|_| unverified(session))?;
        let endorsed = endorsement.as_ref().and_then(|endorsement| Some((endorsement, history.as_ref()?.at(endorsement.generation)?)));

        // Open them; they must be the account's pinned keys
        let opened = secret.open_bundle(aid, &certificate, &wire.wrap.0, &pinned, generation, endorsed).map_err(|error| match error {
            Error::PasswordEndorsement => unverified(session),
            _ => SyncError::PasswordCannotUnlock,
        })?;
        self.account.forget_password_secret();
        self.live().password_unlock = true;
        self.register_self_certified(session, account_id, opened.bundle).await?;
        tracing::info!("unlocked this device with the password");

        // Set up before endorsements, or endorsing older keys: bring it up to date
        if let (false, Ok(identity)) = (opened.current, self.identity()) {
            if let Err(error) = self.seal_to_password(session, &identity, secret).await {
                tracing::info!(code = ?error.code(), "could not bring password unlock up to date");
            }
        }
        Ok(())
    }

    // ---------- Turning it on ---------- //

    /// Turns password unlock on with the password just signed in with, if there is one, or writes
    /// it again when it isn't as this build writes it. Done silently after unlocking another way,
    /// or when this device signs in.
    pub(super) async fn adopt_password(&self, session: &Session, identity: &Identity) {
        let Some(secret) = self.account.password_secret(&session.connection) else { return };
        self.account.forget_password_secret();
        match self.password_current(session, identity, &secret).await {
            Ok(true) => {}
            Ok(false) => match self.seal_to_password(session, identity, &secret).await {
                Ok(()) => tracing::info!("brought password unlock up to date with the password just signed in with"),
                Err(error) => tracing::info!(code = ?error.code(), "could not turn on password unlock"),
            },
            Err(error) => tracing::info!(code = ?error.code(), "could not check password unlock"),
        }
    }

    /// Whether the password unlock the server keeps is this password's, as this build writes it,
    /// for the keys this device holds.
    async fn password_current(&self, session: &Session, identity: &Identity, secret: &PasswordSecret) -> SyncResult<bool> {
        if !self.live().password_unlock {
            return Ok(false);
        }
        let Some(wire) = self.settle(session.client.password_unlock(Caller::session(&session.token)).await).await? else { return Ok(false) };
        let (aid, keys) = (identity.account(), identity.bundle.keys.public_keys());
        let Ok(certificate) = PasswordCertificate::verify(&wire.certificate.0, aid, &keys) else { return Ok(false) };
        let endorsement = wire.endorsement.as_ref().and_then(|wire| endorsement(wire).ok());
        Ok(secret.is_current(aid, &certificate, endorsement.as_ref(), &keys, identity.bundle.generation))
    }

    /// Certifies the password's key with the account key, seals the account keys to it and
    /// endorses them with the password, for the server to keep.
    async fn seal_to_password(&self, session: &Session, identity: &Identity, secret: &PasswordSecret) -> SyncResult<()> {
        let aid = identity.account();
        let certificate = identity.bundle.keys.certify_password(aid, secret.public_key(aid), now_ms());
        let endorsement = secret.endorse(aid, &identity.bundle.keys.public_keys(), identity.bundle.generation);
        let body = PasswordWrapWire {
            certificate: certificate.to_bytes().into(),
            wrap: identity.bundle.wrap_for_password(aid, &certificate).into(),
            endorsement: Some(EndorsementWire { generation: endorsement.generation, signature: endorsement.signature.as_slice().into() }),
        };
        self.settle(session.client.set_password_unlock(Caller::session(&session.token), &body).await).await?;
        self.live().password_unlock = true;
        self.publish();
        Ok(())
    }
}

/// An endorsement as the server lists it. Fails when the signature isn't 64 bytes.
fn endorsement(wire: &EndorsementWire) -> Result<PasswordEndorsement, Error> {
    Ok(PasswordEndorsement { generation: wire.generation, signature: wire.signature.array().ok_or(Error::Malformed)? })
}
