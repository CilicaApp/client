//! The app's account on a server: which server it is signed in to, signing in (with a password in
//! the app, see `password`, or through the browser by redirect to a loopback listener, see
//! `browser`), keeping the account's details fresh, and signing out.
//!
//! The server address and the account's id and email are kept in the database (nothing secret).
//! The session token lives only in the [`SessionVault`] (the OS keychain in the app) and is never
//! logged, returned or emitted.

mod browser;
mod password;
mod record;

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use cilica_domain::{
    AccountDetails, AccountStatus, AppEvent, BrowserSignIn, Events, Id, ServerConnection,
    ServerInfo, ToastAction, ToastKind, ToastRequest, new_id, now,
};
use cilica_store::Db;
use tokio_util::sync::CancellationToken;

use self::browser::{LoopbackListener, Outcome, Pkce};
use self::record::ConnectionRecord;
use crate::connection::{ServerAddress, ServerClient, SessionToken, SignInPage};
use crate::error::{SyncError, SyncResult};

// ---------- Session vault ---------- //

/// The OS keychain refused an operation. Carries no detail, so nothing secret can leak through it.
#[derive(Debug, Clone, Copy)]
pub struct VaultError;

/// Where the one session token is kept. The app uses the OS keychain; tests keep it in memory.
pub trait SessionVault: Send + Sync + 'static {
    /// The saved token, or `None` when there is none.
    fn read(&self) -> Result<Option<SessionToken>, VaultError>;
    /// Saves `token`, replacing any other.
    fn write(&self, token: &SessionToken) -> Result<(), VaultError>;
    /// Removes the token. Removing a missing token is fine.
    fn delete(&self) -> Result<(), VaultError>;
}

// ---------- Account ---------- //

/// The signed-in session, for services that call the server as this account.
pub(crate) struct Session {
    pub connection: ServerConnection,
    pub client: ServerClient,
    pub token: SessionToken,
}

/// A browser sign-in in progress.
struct PendingSignIn {
    id: Id,
    cancel: CancellationToken,
}

/// What the app learned from the server since it started. Cleared on sign-out.
#[derive(Default)]
struct Live {
    details: Option<Box<AccountDetails>>,
    problem: Option<String>,
    sign_in: Option<PendingSignIn>,
    /// A password sign-in waiting for its two-factor code.
    two_factor: Option<password::PendingCode>,
    /// The password's secret from signing in with it, until the keys use it or this signs out.
    password: Option<password::HeldPassword>,
}

/// The account service. One per app; share it behind an `Arc`.
pub struct Account {
    record: ConnectionRecord,
    vault: Arc<dyn SessionVault>,
    events: Events,
    live: Mutex<Live>,
    /// How long a browser sign-in waits for the browser to come back.
    sign_in_timeout: Duration,
}

/// How long a browser sign-in waits: long enough to create an account and confirm an email.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(15 * 60);

impl Account {
    /// The service, reading and writing the connection in `db` and the token in `vault`.
    pub fn new(db: Db, vault: Arc<dyn SessionVault>, events: Events) -> Arc<Self> {
        Self::with_sign_in_timeout(db, vault, events, SIGN_IN_TIMEOUT)
    }

    /// As [`Account::new`], with a shorter wait for the browser (tests).
    pub(crate) fn with_sign_in_timeout(
        db: Db,
        vault: Arc<dyn SessionVault>,
        events: Events,
        sign_in_timeout: Duration,
    ) -> Arc<Self> {
        Arc::new(Self {
            record: ConnectionRecord::new(db),
            vault,
            events,
            live: Mutex::default(),
            sign_in_timeout,
        })
    }

    // ---------- Reading ---------- //

    /// How the app is used right now, from what is stored and last fetched. No network.
    pub async fn status(&self) -> SyncResult<AccountStatus> {
        let connection = self.record.load().await?;
        Ok(self.status_for(connection))
    }

    /// Fetches a server's public description for the address the person typed, checking the
    /// app can speak to it. Nothing is stored.
    pub async fn inspect(&self, address: &str) -> SyncResult<ServerInfo> {
        ServerClient::new(ServerAddress::parse(address)?)?
            .capabilities()
            .await
    }

    /// Asks the server about the account and its plan. A session the server has ended signs
    /// the app out and says so; an unreachable server keeps the last details with a `problem`.
    pub async fn refresh(&self) -> SyncResult<AccountStatus> {
        // Nothing to refresh without a connection; without a token the session is gone
        let Some(connection) = self.record.load().await? else {
            return Ok(AccountStatus::Local);
        };
        let Some(token) = self.vault.read().map_err(|_| SyncError::Keychain)? else {
            return self.end_session(&connection).await;
        };

        // Ask for the server's description and the account together
        let client = ServerClient::new(ServerAddress::parse(&connection.url)?)?;
        let (server, me) = tokio::join!(client.capabilities(), client.me(&token));
        let outcome = match (server, me) {
            (_, Err(SyncError::SessionEnded)) => return self.end_session(&connection).await,
            (Ok(server), Ok((account, entitlements))) => Ok(Box::new(AccountDetails {
                server,
                account,
                entitlements,
                checked_at: now(),
            })),
            (Err(error), _) | (_, Err(error)) => Err(error),
        };

        // Apply the answer only if the app is still signed in to the same account
        if self.record.load().await?.as_ref() != Some(&connection) {
            return self.status().await;
        }
        match outcome {
            Ok(details) => {
                let updated = ServerConnection {
                    server_name: details.server.name.clone(),
                    account_email: details.account.email.clone(),
                    ..connection.clone()
                };
                if updated != connection {
                    self.record.save(&updated).await?;
                }
                let mut live = self.live();
                live.details = Some(details);
                live.problem = None;
            }
            Err(error) => self.live().problem = Some(error.to_string()),
        }
        let status = self.status().await?;
        self.events.emit(AppEvent::AccountChanged {
            status: status.clone(),
        });
        Ok(status)
    }

    /// The stored connection with its token and a client for its server. Fails with
    /// [`SyncError::NotSignedIn`] without a connection; a missing token signs the app out.
    pub(crate) async fn session(&self) -> SyncResult<Session> {
        let connection = self.record.load().await?.ok_or(SyncError::NotSignedIn)?;
        let Some(token) = self.vault.read().map_err(|_| SyncError::Keychain)? else {
            self.end_session(&connection).await?;
            return Err(SyncError::SessionEnded);
        };
        let client = ServerClient::new(ServerAddress::parse(&connection.url)?)?;
        Ok(Session {
            connection,
            client,
            token,
        })
    }

    // ---------- Signing in ---------- //

    /// Starts signing in to the server at `address` through the browser: checks the server,
    /// starts listening on this computer for the browser to come back, and returns the server's
    /// sign-in page for the caller to open. `device_name` is what the page calls this computer.
    /// The outcome arrives as `sign_in_finished` (and, when it worked, `account_changed`).
    /// Starting again cancels a sign-in already waiting.
    pub async fn start_sign_in(
        self: &Arc<Self>,
        address: &str,
        device_name: &str,
    ) -> SyncResult<BrowserSignIn> {
        // One server at a time
        if let Some(connection) = self.record.load().await? {
            return Err(SyncError::AlreadySignedIn {
                server: connection.server_name,
            });
        }

        // Check the server, then get ready for the browser to come back
        let client = ServerClient::new(ServerAddress::parse(address)?)?;
        let server = client.capabilities().await?;
        let listener =
            LoopbackListener::bind(client.address().endpoint("/desktop-sign-in")).await?;
        let pkce = Pkce::generate();
        let url = client.sign_in_page(&SignInPage {
            redirect_uri: listener.redirect_uri(),
            code_challenge: pkce.challenge(),
            state: pkce.state(),
            device_name,
        });

        // Replace any sign-in already waiting
        let id = new_id();
        let cancel = CancellationToken::new();
        if let Some(previous) = self.live().sign_in.replace(PendingSignIn {
            id,
            cancel: cancel.clone(),
        }) {
            previous.cancel.cancel();
        }

        // Wait for the browser in the background
        let account = Arc::clone(self);
        let waiting_for = server.clone();
        tokio::spawn(async move {
            let result = account
                .complete_sign_in(&client, &listener, &pkce, waiting_for, &cancel)
                .await;
            account.finish_sign_in(id, result).await;
        });

        Ok(BrowserSignIn { id, url, server })
    }

    /// Stops waiting for a browser sign-in. Does nothing when none is waiting.
    pub fn cancel_sign_in(&self) {
        if let Some(pending) = self.live().sign_in.take() {
            pending.cancel.cancel();
        }
    }

    /// Waits for the browser's code, keeps the session it stands for, then sends the waiting
    /// browser to the server's page saying how it went.
    async fn complete_sign_in(
        &self,
        client: &ServerClient,
        listener: &LoopbackListener,
        pkce: &Pkce,
        server: ServerInfo,
        cancel: &CancellationToken,
    ) -> SyncResult<()> {
        let (code, finish) = listener
            .wait_for_code(pkce.state(), self.sign_in_timeout, cancel)
            .await?;
        let result = self
            .keep_session(client, &code, listener.redirect_uri(), pkce, server, cancel)
            .await;
        finish.send(if result.is_ok() {
            Outcome::SignedIn
        } else {
            Outcome::Failed
        });
        result
    }

    /// Swaps the browser's code for a token, then keeps the session it stands for.
    async fn keep_session(
        &self,
        client: &ServerClient,
        code: &str,
        redirect_uri: &str,
        pkce: &Pkce,
        server: ServerInfo,
        cancel: &CancellationToken,
    ) -> SyncResult<()> {
        let token = tokio::select! {
            _ = cancel.cancelled() => return Err(SyncError::Cancelled),
            token = client.exchange_sign_in_code(code, pkce.verifier(), redirect_uri) => token?,
        };
        self.keep_token(client, token, server, cancel).await.map(drop)
    }

    /// Checks a new session's token against the account, then keeps it: token in the vault,
    /// connection in the database. A sign-in cancelled meanwhile ends the session instead.
    async fn keep_token(
        &self,
        client: &ServerClient,
        token: SessionToken,
        server: ServerInfo,
        cancel: &CancellationToken,
    ) -> SyncResult<ServerConnection> {
        // Proof the token works
        let (account, entitlements) = client.me(&token).await?;

        // Cancelled while checking: end the new session rather than keep it
        if cancel.is_cancelled() {
            let _ = client.sign_out(&token).await;
            return Err(SyncError::Cancelled);
        }

        // Keep the token first: without it the connection would be useless
        if self.vault.write(&token).is_err() {
            let _ = client.sign_out(&token).await;
            return Err(SyncError::Keychain);
        }
        let connection = ServerConnection {
            url: client.address().to_string(),
            server_name: server.name.clone(),
            account_id: account.id.clone(),
            account_email: account.email.clone(),
            signed_in_at: now(),
        };
        self.record.save(&connection).await?;
        let mut live = self.live();
        live.details = Some(Box::new(AccountDetails {
            server,
            account,
            entitlements,
            checked_at: now(),
        }));
        live.problem = None;
        Ok(connection)
    }

    /// Clears the finished sign-in and tells the UI how it went.
    async fn finish_sign_in(&self, id: Id, result: SyncResult<()>) {
        // Forget it, unless a newer sign-in has already replaced it
        {
            let mut live = self.live();
            if live.sign_in.as_ref().is_some_and(|p| p.id == id) {
                live.sign_in = None;
            }
        }
        if result.is_ok()
            && let Ok(status) = self.status().await
        {
            self.events.emit(AppEvent::AccountChanged { status });
        }
        if let Err(error) = &result {
            tracing::info!(code = ?error.code(), "sign-in did not finish");
        }
        self.events.emit(AppEvent::SignInFinished {
            id,
            error: result.err().map(Into::into),
        });
    }

    // ---------- Signing out ---------- //

    /// Signs out: ends the session on the server when it can be reached, then removes the token
    /// and the connection. Notes on this computer are untouched.
    pub async fn sign_out(&self) -> SyncResult<AccountStatus> {
        self.cancel_sign_in();
        let Some(connection) = self.record.load().await? else {
            return Ok(AccountStatus::Local);
        };

        // Ask the server to end the session; the local sign-out happens either way
        let token = self.vault.read().map_err(|_| SyncError::Keychain)?;
        if let (Some(token), Ok(address)) = (token, ServerAddress::parse(&connection.url))
            && let Err(error) = async { ServerClient::new(address)?.sign_out(&token).await }.await
        {
            tracing::warn!(code = ?error.code(), "the server did not end the session; signing out here anyway");
        }

        // Only a token that is really gone counts as signed out
        self.vault.delete().map_err(|_| SyncError::Keychain)?;
        self.forget().await
    }

    /// The server ended the session (or the token went missing): sign out here and say so.
    async fn end_session(&self, connection: &ServerConnection) -> SyncResult<AccountStatus> {
        if self.vault.delete().is_err() {
            tracing::warn!("could not remove an ended session from the keychain");
        }
        let status = self.forget().await?;
        self.events.emit(AppEvent::Toast {
            toast: ToastRequest {
                kind: ToastKind::Action,
                title: format!("Signed out of {}", connection.server_name),
                description: Some("The server ended your session. Your notes are still here. Sign in again to keep using the server.".into()),
                action_label: Some("Sign in".into()),
                action: Some(ToastAction::OpenSettings { page: "account".into() }),
            },
        });
        Ok(status)
    }

    /// Removes the connection and what was learned about it, and tells the UI.
    async fn forget(&self) -> SyncResult<AccountStatus> {
        self.record.clear().await?;
        {
            let mut live = self.live();
            live.details = None;
            live.problem = None;
            live.two_factor = None;
            live.password = None;
        }
        self.events.emit(AppEvent::AccountChanged {
            status: AccountStatus::Local,
        });
        Ok(AccountStatus::Local)
    }

    // ---------- Helpers ---------- //

    /// The status for a stored connection, with what was last fetched.
    fn status_for(&self, connection: Option<ServerConnection>) -> AccountStatus {
        match connection {
            None => AccountStatus::Local,
            Some(connection) => {
                let live = self.live();
                AccountStatus::SignedIn {
                    connection,
                    details: live.details.clone(),
                    problem: live.problem.clone(),
                }
            }
        }
    }

    /// The in-memory state. A panic elsewhere never makes it unusable.
    fn live(&self) -> MutexGuard<'_, Live> {
        self.live
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
mod tests;
