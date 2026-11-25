//! Everything that can go wrong between the app and a server, with the words people see.

use cilica_domain::{AppError, ErrorCode};
use cilica_store::StoreError;

/// A failure talking to a server, signing in or keeping the connection. Each maps to an
/// [`AppError`] whose message says what went wrong and what to do next.
#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    /// The address the person typed can't be used. The message says why.
    #[error("{0}")]
    InvalidAddress(String),
    /// Nothing answered at the address (DNS, refused connection, TLS failure).
    #[error("Cilica could not reach {host}. Check the address and your internet connection, then try again.")]
    Unreachable { host: String },
    /// The server took longer than the request timeout.
    #[error("{host} took too long to answer. Try again in a moment.")]
    TimedOut { host: String },
    /// Something answered, but not with a capabilities document.
    #[error("{host} doesn't look like a Cilica server. Check the address with whoever runs it.")]
    NotACilicaServer { host: String },
    /// The server sent the app elsewhere. Redirects are never followed, so a token can't leak.
    #[error("That address sends Cilica to {to}. Use that address instead.")]
    Redirected { to: String },
    /// The server's oldest supported protocol is newer than this app.
    #[error("This server needs a newer version of Cilica. Update Cilica, then try again.")]
    AppTooOld,
    /// The server's protocol is older than this app supports.
    #[error("This server is too old for this version of Cilica. Ask whoever runs it to update it.")]
    ServerTooOld,
    /// The server no longer accepts the session (signed out elsewhere, suspended, expired).
    #[error("The server ended your session. Sign in again to keep using it.")]
    SessionEnded,
    /// The browser approval did not come before the code ran out.
    #[error("The sign-in code ran out before it was approved. Start again, then approve it in your browser.")]
    SignInExpired,
    /// The person (or the server) turned the sign-in down in the browser.
    #[error("The sign-in was declined in your browser. Start again if that was a mistake.")]
    SignInDenied,
    /// The app stopped waiting because the person cancelled.
    #[error("Sign-in cancelled.")]
    Cancelled,
    /// The app is already connected to a server; one at a time.
    #[error("You're signed in to {server}. Sign out first to use another server.")]
    AlreadySignedIn { server: String },
    /// An action that needs a server was asked for without one.
    #[error("You're not signed in to a server.")]
    NotSignedIn,
    /// The server refused the request and said why, in words for people.
    #[error("{message}")]
    Server { message: String },
    /// The server answered with something the app doesn't understand.
    #[error("{host} sent an answer Cilica didn't understand. Try again, or check that the server is up to date.")]
    UnexpectedResponse { host: String },
    /// The OS keychain refused to read, save or remove the session.
    #[error("Cilica could not use your keychain. Check that it is unlocked, then try again.")]
    Keychain,
    /// The local database failed.
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// Result type for everything in this crate.
pub type SyncResult<T> = Result<T, SyncError>;

impl SyncError {
    /// The machine-readable class the UI switches on.
    pub fn code(&self) -> ErrorCode {
        match self {
            Self::InvalidAddress(_) | Self::NotACilicaServer { .. } | Self::Redirected { .. } | Self::AppTooOld | Self::ServerTooOld | Self::SignInExpired | Self::NotSignedIn => ErrorCode::Invalid,
            Self::Unreachable { .. } | Self::TimedOut { .. } | Self::Server { .. } | Self::UnexpectedResponse { .. } => ErrorCode::Upstream,
            Self::SessionEnded | Self::SignInDenied => ErrorCode::PermissionDenied,
            Self::Cancelled => ErrorCode::Cancelled,
            Self::AlreadySignedIn { .. } => ErrorCode::Conflict,
            Self::Keychain => ErrorCode::Unavailable,
            Self::Store(_) => ErrorCode::Internal,
        }
    }

    /// True for failures that may pass on their own (network blips), worth retrying while polling.
    pub fn is_transient(&self) -> bool {
        matches!(self, Self::Unreachable { .. } | Self::TimedOut { .. })
    }
}

impl From<SyncError> for AppError {
    fn from(error: SyncError) -> Self {
        match error {
            // The store already words its own errors
            SyncError::Store(store) => store.into(),
            other => AppError::new(other.code(), other.to_string()),
        }
    }
}
