//! Signing in with the account's email and password, in the app (crypto.md §20). The password
//! never leaves this computer: OPAQUE proves it to the server, and the proof signs in. The same
//! login gives the password's secret, which this service holds in memory until [`Keys`] has used
//! it to unlock the account's notes or to turn password unlock on, so a slow setup still ends with
//! the password unlocking. Signing out forgets it.
//!
//! [`Keys`]: crate::Keys

use std::sync::Arc;

use cilica_crypto::PasswordSecret;
use cilica_domain::{AccountStatus, AppEvent, PasswordSignIn, ServerConnection, ServerInfo};
use tokio_util::sync::CancellationToken;

use super::Account;
use crate::connection::{CodeKind, PasswordSession, ServerAddress, ServerClient, SessionToken, TwoFactorCookie};
use crate::error::{SyncError, SyncResult};

// ---------- State ---------- //

/// A password sign-in waiting for its two-factor code.
pub(super) struct PendingCode {
    client: ServerClient,
    cookie: TwoFactorCookie,
    server: ServerInfo,
    secret: Arc<PasswordSecret>,
}

/// The password's secret from the latest sign-in, for the account it signed in to. Held until
/// the keys use it, or until signing out.
pub(super) struct HeldPassword {
    server: String,
    account_id: String,
    secret: Arc<PasswordSecret>,
}

impl Account {
    // ---------- Signing in ---------- //

    /// Signs in to the server at `address` with `email` and `password`. Either signs in, or says
    /// a two-factor code has to follow ([`Account::verify_code`]). A wrong password and an
    /// unknown email fail the same way, with [`SyncError::WrongPassword`].
    pub async fn sign_in_with_password(&self, address: &str, email: &str, password: &str) -> SyncResult<PasswordSignIn> {
        // One server at a time, and only one that takes passwords
        self.cancel_sign_in();
        self.cancel_code();
        if let Some(connection) = self.record.load().await? {
            return Err(SyncError::AlreadySignedIn { server: connection.server_name });
        }
        let client = ServerClient::new(ServerAddress::parse(address)?)?;
        let server = client.capabilities().await?;
        if !server.sign_in.password {
            return Err(SyncError::PasswordsOff { server: server.name });
        }

        // Prove the password, then sign in with the proof
        let email = email.trim();
        let (proof, secret) = client.prove_password(email, password).await?;
        let secret = Arc::new(secret);
        match client.sign_in_with_proof(email, &proof).await? {
            PasswordSession::SignedIn(token) => {
                let status = self.signed_in_with_password(&client, token, server, secret).await?;
                Ok(PasswordSignIn::SignedIn { status })
            }
            PasswordSession::NeedsCode(cookie) => {
                self.live().two_factor = Some(PendingCode { client, cookie, server: server.clone(), secret });
                Ok(PasswordSignIn::NeedsCode { server })
            }
        }
    }

    /// Finishes a password sign-in waiting for its two-factor code: six digits from the
    /// authenticator app, or a backup code when `backup` is set. A wrong code can be tried again;
    /// a sign-in that ran out has to start over.
    pub async fn verify_code(&self, code: &str, backup: bool) -> SyncResult<AccountStatus> {
        let pending = self.live().two_factor.take().ok_or(SyncError::TwoFactorExpired)?;
        let kind = if backup { CodeKind::Backup } else { CodeKind::Authenticator };
        match pending.client.verify_two_factor(&pending.cookie, kind, code).await {
            Ok(token) => self.signed_in_with_password(&pending.client, token, pending.server, pending.secret).await,
            Err(error) => {
                // Only a wrong code keeps the sign-in going
                if matches!(error, SyncError::WrongCode) {
                    self.live().two_factor.get_or_insert(pending);
                }
                Err(error)
            }
        }
    }

    /// Drops a password sign-in waiting for its code. Does nothing when none is waiting.
    pub fn cancel_code(&self) {
        self.live().two_factor = None;
    }

    /// Keeps the new session, holds the password's secret for the keys, and tells the UI.
    async fn signed_in_with_password(&self, client: &ServerClient, token: SessionToken, server: ServerInfo, secret: Arc<PasswordSecret>) -> SyncResult<AccountStatus> {
        let connection = self.keep_token(client, token, server, &CancellationToken::new()).await?;
        self.live().password = Some(HeldPassword {
            server: connection.url.clone(),
            account_id: connection.account_id.clone(),
            secret,
        });
        tracing::info!("signed in with a password");
        let status = self.status().await?;
        self.events.emit(AppEvent::AccountChanged { status: status.clone() });
        Ok(status)
    }

    // ---------- The password's secret ---------- //

    /// The secret from signing in with the password, when it was for `connection` and the keys
    /// haven't used it yet.
    pub(crate) fn password_secret(&self, connection: &ServerConnection) -> Option<Arc<PasswordSecret>> {
        let mut live = self.live();
        let held = live.password.as_ref()?;
        if held.server != connection.url || held.account_id != connection.account_id {
            live.password = None;
            return None;
        }
        Some(Arc::clone(&held.secret))
    }

    /// Drops the password's secret once it has done its job.
    pub(crate) fn forget_password_secret(&self) {
        self.live().password = None;
    }
}
