//! Settings › Account and sync, and the setup step "How do you want to use Cilica?": which server
//! the app is signed in to, signing in (with a password in the app, or a passkey through the
//! browser), and signing out. Passwords cross IPC once, into the sign-in, and are never kept. The work lives in
//! `cilica-sync`; this module wires it to commands, the keychain, the system browser and the
//! window that comes back to the front when the browser is done.
//!
//! The session token is kept in the OS keychain (service `app.cilica.desktop`, account
//! `server.session`). It never crosses IPC, and is never logged or written to the database.

use std::sync::{Arc, Mutex};

use cilica_domain::*;
use cilica_sync::{Account, SessionToken, SessionVault, VaultError};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_opener::OpenerExt;
use zeroize::Zeroizing;

use crate::commands::recording::AreaSink;
use crate::core::Core;

/// The keychain account the session token is saved under.
const SESSION_ACCOUNT: &str = "server.session";

/// The session token in the OS keychain.
struct Keychain;

impl SessionVault for Keychain {
    /// The saved token, if any.
    fn read(&self) -> Result<Option<SessionToken>, VaultError> {
        crate::keychain::read(SESSION_ACCOUNT).map(|t| t.filter(|t| !t.trim().is_empty()).map(SessionToken::new)).map_err(|_| VaultError)
    }

    /// Saves the token, replacing any other.
    fn write(&self, token: &SessionToken) -> Result<(), VaultError> {
        crate::keychain::write(SESSION_ACCOUNT, token.expose()).map_err(|_| VaultError)
    }

    /// Removes the token.
    fn delete(&self) -> Result<(), VaultError> {
        crate::keychain::delete(SESSION_ACCOUNT).map_err(|_| VaultError)
    }
}

/// The window that started the browser sign-in waiting now, by sign-in id and window label.
#[derive(Default)]
struct SignInWindow(Mutex<Option<(Id, String)>>);

/// Passes events on, and brings the window that started a sign-in back to the front once the
/// browser has finished it, so the person lands back in Cilica.
struct SignInSink {
    inner: Events,
    app: AppHandle,
}

impl EventSink for SignInSink {
    fn emit(&self, event: AppEvent) {
        if let AppEvent::SignInFinished { id, error } = &event
            && let Some(started) = self.app.try_state::<SignInWindow>()
        {
            let label = {
                let mut waiting = started.0.lock().unwrap_or_else(|e| e.into_inner());
                match waiting.as_ref() {
                    Some((waiting_id, _)) if waiting_id == id => waiting.take().map(|(_, label)| label),
                    _ => None,
                }
            };
            // Only a sign-in that worked pulls the window forward; a cancel happened in the app
            if error.is_none()
                && let Some(window) = label.and_then(|label| self.app.get_webview_window(&label))
            {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
        self.inner.emit(event);
    }
}

/// Builds the account service and, when signed in, checks the account in the background so a
/// session ended elsewhere is noticed at startup (its toast waits until the UI is listening).
pub fn setup(app: &AppHandle, core: &Core) -> AppResult<()> {
    app.manage(SignInWindow::default());
    let area: Events = Arc::new(AreaSink { inner: core.events.clone(), app: app.clone() });
    let events: Events = Arc::new(SignInSink { inner: area, app: app.clone() });
    let account = Account::new(core.db.clone(), Arc::new(Keychain), events);
    let startup = Arc::clone(&account);
    tauri::async_runtime::spawn(async move {
        if let Err(error) = startup.refresh().await {
            tracing::info!(code = ?error.code(), "could not check the account at startup");
        }
    });
    app.manage(account);
    Ok(())
}

type Svc<'a> = State<'a, Arc<Account>>;

/// How Cilica is used right now: just this computer, or signed in to a server with what it last
/// said about the account. No network.
#[tauri::command]
#[specta::specta]
pub async fn account_status(account: Svc<'_>) -> AppResult<AccountStatus> {
    Ok(account.status().await?)
}

/// Ask the server about the account and its plan again. A session the server ended signs out.
#[tauri::command]
#[specta::specta]
pub async fn account_refresh(account: Svc<'_>) -> AppResult<AccountStatus> {
    Ok(account.refresh().await?)
}

/// Look up the server at an address the person typed: its name and what it offers. Nothing is kept.
#[tauri::command]
#[specta::specta]
pub async fn account_inspect_server(account: Svc<'_>, address: String) -> AppResult<ServerInfo> {
    Ok(account.inspect(&address).await?)
}

/// Start signing in to the server at `address` and open its sign-in page in the browser, which
/// comes back to the app when the person is done. The result arrives as `sign_in_finished` (and
/// `account_changed` when it worked), and the calling window comes back to the front.
#[tauri::command]
#[specta::specta]
pub async fn account_start_sign_in(app: AppHandle, window: WebviewWindow, account: Svc<'_>, address: String) -> AppResult<BrowserSignIn> {
    // The page calls this computer by the name people gave it
    let device_name = tauri::async_runtime::spawn_blocking(super::encryption::computer_name).await.unwrap_or_default();
    let started = account.inner().start_sign_in(&address, &device_name).await?;
    if let Some(waiting) = app.try_state::<SignInWindow>() {
        *waiting.0.lock().unwrap_or_else(|e| e.into_inner()) = Some((started.id, window.label().to_string()));
    }

    // The app offers to open the page again, so a browser that won't open is not fatal
    if let Err(error) = app.opener().open_url(&started.url, None::<&str>) {
        tracing::warn!(%error, "could not open the sign-in page");
    }
    Ok(started)
}

/// Sign in to the server at `address` with an email and password, in the app. The password never
/// leaves this computer. Either signs in (and, when the account allows it, unlocks its notes), or
/// asks for a two-factor code next.
#[tauri::command]
#[specta::specta]
pub async fn account_sign_in_with_password(account: Svc<'_>, address: String, email: String, password: String) -> AppResult<PasswordSignIn> {
    let password = Zeroizing::new(password);
    Ok(account.sign_in_with_password(&address, &email, &password).await?)
}

/// Finish a password sign-in with a code from the authenticator app, or a backup code.
#[tauri::command]
#[specta::specta]
pub async fn account_verify_code(account: Svc<'_>, code: String, backup: bool) -> AppResult<AccountStatus> {
    Ok(account.verify_code(&code, backup).await?)
}

/// Drop a password sign-in waiting for its code.
#[tauri::command]
#[specta::specta]
pub async fn account_cancel_code(account: Svc<'_>) -> AppResult<()> {
    account.cancel_code();
    Ok(())
}

/// Stop waiting for a browser sign-in.
#[tauri::command]
#[specta::specta]
pub async fn account_cancel_sign_in(account: Svc<'_>) -> AppResult<()> {
    account.cancel_sign_in();
    Ok(())
}

/// Sign out: end the session on the server, remove the token from the keychain and forget the
/// server. Notes on this computer stay.
#[tauri::command]
#[specta::specta]
pub async fn account_sign_out(account: Svc<'_>) -> AppResult<AccountStatus> {
    Ok(account.sign_out().await?)
}
