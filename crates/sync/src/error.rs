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
    /// The browser didn't come back to the app before the sign-in ran out.
    #[error("The sign-in ran out before it was finished in your browser. Start again, then allow it in your browser.")]
    SignInExpired,
    /// The app couldn't listen on this computer for the browser to come back.
    #[error("Cilica couldn't get ready to sign in. Try again, and restart Cilica if it keeps happening.")]
    SignInListener,
    /// The person cancelled the sign-in in the browser.
    #[error("The sign-in was cancelled in your browser. Start again if that was a mistake.")]
    SignInDenied,
    /// The email and password don't match an account, or the password sign-in couldn't finish.
    #[error("That email and password don't match. Check them and try again, or reset your password.")]
    WrongPassword,
    /// The two-factor or backup code was wrong.
    #[error("That code didn't work. Check your authenticator app and try again.")]
    WrongCode,
    /// The two-factor step waited too long, or there was none to finish.
    #[error("That sign-in ran out. Enter your email and password again.")]
    TwoFactorExpired,
    /// The account's email address isn't confirmed yet, so the password can't sign in.
    #[error("Confirm your email address first: open the link the server sent you, then sign in again.")]
    EmailNotConfirmed,
    /// The password signed in, but what it unlocks doesn't open with it (it was set before a
    /// reset). The notes stay locked until a passkey or the recovery key unlocks them.
    #[error("Your password couldn't unlock your notes on this computer. Use a passkey or your recovery key instead.")]
    PasswordCannotUnlock,
    /// The server doesn't let people sign in with a password.
    #[error("{server} doesn't take passwords. Use a passkey instead.")]
    PasswordsOff { server: String },
    /// The app stopped waiting because the person cancelled.
    #[error("Sign-in cancelled.")]
    Cancelled,
    /// The app is already connected to a server; one at a time.
    #[error("You're signed in to {server}. Sign out first to use another server.")]
    AlreadySignedIn { server: String },
    /// An action that needs a server was asked for without one.
    #[error("You're not signed in to a server.")]
    NotSignedIn,
    /// The server refused the request and said why, in words for people. `status` is the HTTP
    /// status and `code` the server's machine-readable reason, when it gave one.
    #[error("{message}")]
    Server { status: u16, code: Option<String>, message: String },
    /// The server asked the app to wait before trying again (rate limits, incidents).
    #[error("{message}")]
    Busy { retry_after: std::time::Duration, message: String },
    /// The server answered with something the app doesn't understand.
    #[error("{host} sent an answer Cilica didn't understand. Try again, or check that the server is up to date.")]
    UnexpectedResponse { host: String },
    /// The OS keychain refused to read, save or remove the session.
    #[error("Cilica could not use your keychain. Check that it is unlocked, then try again.")]
    Keychain,
    /// The local database failed.
    #[error(transparent)]
    Store(#[from] StoreError),
    /// The server's public keys for the account aren't the ones this computer saw before. Either
    /// the server is misbehaving or the account was reset; nothing is encrypted to them.
    #[error("The encryption keys {server} gave for your account don't match the ones this computer saw before, so Cilica stopped using them. Ask whoever runs the server what changed.")]
    KeysChanged { server: String },
    /// Something the server relayed didn't verify: a sealed key, a certificate or a grant.
    #[error("Cilica couldn't verify the keys {host} sent, so it didn't use them. Try again, and if it keeps happening, ask whoever runs the server.")]
    Unverified { host: String },
    /// An action that needs this computer's encryption keys was asked for before it had them.
    #[error("This computer can't open your notes yet. Unlock it in Settings › Account and sync.")]
    Locked,
    /// Encryption is already set up for the account, so it can't be set up again.
    #[error("Encryption is already set up for this account. Unlock this computer with your password, a passkey or your recovery key.")]
    AlreadySetUp,
    /// A device that isn't on the account any more.
    #[error("That device isn't on this account any more.")]
    UnknownDevice,
    /// This computer can't remove itself from the account.
    #[error("To remove this computer, sign out here, then remove it from one of your other devices.")]
    ThisDevice,
    /// Another device removed this one from the account.
    #[error("This computer was removed from your account. Unlock it again with your password, a passkey or your recovery key.")]
    DeviceRemoved,
    /// The recovery key has a typo, caught before anything is sent.
    #[error("The recovery key has a typo. Check it against the one you saved, then try again.")]
    RecoveryKeyTypo,
    /// The recovery key is well formed but doesn't unlock this account.
    #[error("That recovery key doesn't unlock this account. Check it's the one you saved for this account, then try again.")]
    WrongRecoveryKey,
    /// The browser page for a passkey wasn't finished in time.
    #[error("The passkey page in your browser expired. Try again, and touch your passkey within 10 minutes.")]
    PasskeyExpired,
    /// The server doesn't serve the page that asks a browser for a passkey.
    #[error("{server} doesn't offer passkeys for unlocking. Use your password or your recovery key instead.")]
    PasskeyUnavailable { server: String },
    /// A passkey that isn't on the account any more.
    #[error("That passkey isn't on this account any more.")]
    UnknownPasskey,

    /// A sharing action on a note that isn't shared, or isn't here any more.
    #[error("This note isn't shared. Share it first, then try again.")]
    NotShared,
    /// Only the owner decides who has access.
    #[error("Only the note's owner can change who has access. Ask {owner} to do it.")]
    NotOwner { owner: String },
    /// Someone's keys changed in a way Cilica couldn't verify.
    #[error("{name}'s encryption keys changed, so Cilica didn't share anything new with them. Compare safety codes with {name}, then confirm their new keys.")]
    ContactKeysChanged { name: String },
    /// The safety code confirmed isn't the one for the keys the server lists now.
    #[error("{name}'s keys changed again since you looked. Compare the new safety code with {name}, then confirm.")]
    SafetyCodeChanged { name: String },
    /// Someone hasn't received the note's key yet, so what was asked can't be done for them.
    #[error("{name} doesn't have the note yet. Try again once it has reached them.")]
    WaitingForKey { name: String },
    /// Someone was to be added as the owner: a note has one, and it's handed over instead.
    #[error("A note has one owner. Add them as an editor, then make them the owner once the note has reached them.")]
    OneOwner,

    #[error("{server} doesn't run scheduled tasks for your account. Choose a computer to run this task instead.")]
    RemoteTasksUnavailable { server: String },

    #[error("The task runner on {server} has a new key, so Cilica didn't hand it this task. Check with whoever runs the server, then allow the new key in the task's settings.")]
    RunnerChanged { server: String },
}

/// Result type for everything in this crate.
pub type SyncResult<T> = Result<T, SyncError>;

impl SyncError {
    /// The machine-readable class the UI switches on.
    pub fn code(&self) -> ErrorCode {
        match self {
            Self::InvalidAddress(_)
            | Self::NotACilicaServer { .. }
            | Self::Redirected { .. }
            | Self::AppTooOld
            | Self::ServerTooOld
            | Self::SignInExpired
            | Self::NotSignedIn
            | Self::Locked
            | Self::RecoveryKeyTypo
            | Self::WrongRecoveryKey
            | Self::PasskeyExpired
            | Self::TwoFactorExpired
            | Self::EmailNotConfirmed
            | Self::PasswordCannotUnlock
            | Self::PasswordsOff { .. }
            | Self::PasskeyUnavailable { .. }
            | Self::ThisDevice => ErrorCode::Invalid,
            Self::RemoteTasksUnavailable { .. } => ErrorCode::Unavailable,
            Self::NotShared => ErrorCode::NotFound,
            Self::OneOwner => ErrorCode::Invalid,
            Self::NotOwner { .. } => ErrorCode::PermissionDenied,
            Self::ContactKeysChanged { .. } | Self::SafetyCodeChanged { .. } | Self::WaitingForKey { .. } => ErrorCode::Conflict,
            Self::RunnerChanged { .. } => ErrorCode::Conflict,
            Self::UnknownDevice | Self::UnknownPasskey => ErrorCode::NotFound,
            Self::Unreachable { .. } | Self::TimedOut { .. } | Self::Busy { .. } | Self::Server { .. } | Self::UnexpectedResponse { .. } | Self::Unverified { .. } => ErrorCode::Upstream,
            Self::SessionEnded | Self::SignInDenied | Self::DeviceRemoved | Self::WrongPassword | Self::WrongCode => ErrorCode::PermissionDenied,
            Self::KeysChanged { .. } | Self::AlreadySetUp => ErrorCode::Conflict,
            Self::Cancelled => ErrorCode::Cancelled,
            Self::AlreadySignedIn { .. } => ErrorCode::Conflict,
            Self::Keychain | Self::SignInListener => ErrorCode::Unavailable,
            Self::Store(_) => ErrorCode::Internal,
        }
    }

    /// True for failures that may pass on their own (network blips), worth retrying.
    pub fn is_transient(&self) -> bool {
        matches!(self, Self::Unreachable { .. } | Self::TimedOut { .. })
    }

    /// True when the server refused with this machine-readable reason (`storage_full`, …).
    pub(crate) fn has_code(&self, wanted: &str) -> bool {
        matches!(self, Self::Server { code: Some(code), .. } if code == wanted)
    }

    /// True when the server refused with this HTTP status.
    pub(crate) fn has_status(&self, wanted: u16) -> bool {
        matches!(self, Self::Server { status, .. } if *status == wanted)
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
