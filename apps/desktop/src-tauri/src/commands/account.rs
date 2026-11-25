//! Settings › Account and sync, and the setup step "How do you want to use Cilica?": which server
//! the app is signed in to, signing in through the browser, and signing out. The work lives in
//! `cilica-sync`; this module wires it to commands, the keychain and the system browser.
//!
//! The session token is kept in the OS keychain (service `app.cilica.desktop`, account
//! `server.session`). It never crosses IPC, and is never logged or written to the database.

use std::sync::Arc;

use cilica_domain::*;
use cilica_sync::{Account, SessionToken, SessionVault, VaultError};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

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

/// Builds the account service and, when signed in, checks the account in the background so a
/// session ended elsewhere is noticed at startup (its toast waits until the UI is listening).
pub fn setup(app: &AppHandle, core: &Core) -> AppResult<()> {
    let events: Events = Arc::new(AreaSink { inner: core.events.clone(), app: app.clone() });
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

/// Start signing in to the server at `address` and open its sign-in page in the browser. The
/// result arrives as `sign_in_finished` (and `account_changed` when it worked).
#[tauri::command]
#[specta::specta]
pub async fn account_start_sign_in(app: AppHandle, account: Svc<'_>, address: String) -> AppResult<SignInCode> {
    let code = account.inner().start_sign_in(&address).await?;
    // The code stays on screen with a button to open the page, so a browser that won't open is not fatal
    if let Err(error) = app.opener().open_url(&code.verification_uri_complete, None::<&str>) {
        tracing::warn!(%error, "could not open the sign-in page");
    }
    Ok(code)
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
