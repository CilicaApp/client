//! End-to-end encryption and devices for the signed-in account (Settings › Account and sync, and
//! the setup step right after signing in). The work lives in `cilica_sync::Keys`; this module
//! wires it to commands, the keychain and the account's events.
//!
//! Secret keys are kept in the OS keychain (service `app.cilica.desktop`, accounts
//! `server.device-keys`, `server.account-keys` and `server.space-keys`). They never cross IPC and
//! are never logged or written to the database. The one exception by design is a recovery key,
//! which goes to the window that asked for it once, to be shown and saved by the person.

use std::sync::Arc;

use cilica_domain::*;
use cilica_sync::{Account, KeyEntry, KeyVault, Keys, SyncEngine, ThisDevice, VaultError};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;
use zeroize::Zeroizing;

use crate::commands::recording::AreaSink;
use crate::core::Core;

// ---------- Keychain ---------- //

/// Encryption keys in the OS keychain.
struct Keychain;

impl KeyVault for Keychain {
    /// The saved entry, if any.
    fn read(&self, entry: KeyEntry) -> Result<Option<Zeroizing<String>>, VaultError> {
        crate::keychain::read(entry.name()).map(|value| value.map(Zeroizing::new)).map_err(|_| VaultError)
    }

    /// Saves the entry, replacing what was there.
    fn write(&self, entry: KeyEntry, value: &str) -> Result<(), VaultError> {
        crate::keychain::write(entry.name(), value).map_err(|_| VaultError)
    }

    /// Removes the entry.
    fn delete(&self, entry: KeyEntry) -> Result<(), VaultError> {
        crate::keychain::delete(entry.name()).map_err(|_| VaultError)
    }
}

// ---------- Setup ---------- //

/// Builds the keys service beside the account service (call after `account::setup`) and has it
/// follow sign-in and sign-out through `account_changed`.
pub fn setup(app: &AppHandle, core: &Core) -> AppResult<()> {
    let account = Arc::clone(app.state::<Arc<Account>>().inner());
    let events: Events = Arc::new(AreaSink { inner: core.events.clone(), app: app.clone() });
    let keys = Keys::new(account, core.db.clone(), Arc::new(Keychain), events, this_device());

    // Listeners run on the emitting thread; the check runs on the async runtime
    let follower = Arc::clone(&keys);
    core.on_event(move |event| {
        if let AppEvent::AccountChanged { status } = event {
            let (keys, status) = (Arc::clone(&follower), status.clone());
            tauri::async_runtime::spawn(async move { keys.account_changed(&status) });
        }
    });
    app.manage(keys);
    Ok(())
}

/// This computer as the account's other devices see it: its name and platform.
fn this_device() -> ThisDevice {
    ThisDevice { name: computer_name(), platform: std::env::consts::OS.into() }
}

/// The name people gave this Mac ("Neo's MacBook Pro"), or the host name.
#[cfg(target_os = "macos")]
pub(crate) fn computer_name() -> String {
    std::process::Command::new("scutil")
        .args(["--get", "ComputerName"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(tauri_plugin_os::hostname)
}

/// The computer's host name.
#[cfg(not(target_os = "macos"))]
pub(crate) fn computer_name() -> String {
    tauri_plugin_os::hostname()
}

type Svc<'a> = State<'a, Arc<Keys>>;

// ---------- Encryption ---------- //

/// Where end-to-end encryption stands on this computer. No network.
#[tauri::command]
#[specta::specta]
pub async fn encryption_status(keys: Svc<'_>) -> AppResult<EncryptionStatus> {
    Ok(keys.status())
}

/// Check the account's keys with the server again.
#[tauri::command]
#[specta::specta]
pub async fn encryption_refresh(keys: Svc<'_>) -> AppResult<EncryptionStatus> {
    Ok(keys.inner().refresh().await?)
}

/// After the account started over: forget the keys this computer saw before, and check again.
#[tauri::command]
#[specta::specta]
pub async fn encryption_start_fresh(keys: Svc<'_>) -> AppResult<EncryptionStatus> {
    Ok(keys.inner().start_fresh().await?)
}

/// Set up encryption on the account's first device. Returns the recovery key to show once.
#[tauri::command]
#[specta::specta]
pub async fn encryption_set_up(keys: Svc<'_>) -> AppResult<RecoveryKey> {
    Ok(keys.inner().set_up().await?)
}

/// Ask the account's other devices to approve this one. The answer arrives as `encryption_changed`.
#[tauri::command]
#[specta::specta]
pub async fn encryption_request_approval(keys: Svc<'_>) -> AppResult<EncryptionStatus> {
    Ok(keys.inner().request_approval().await?)
}

/// Stop waiting for another device to approve this one.
#[tauri::command]
#[specta::specta]
pub async fn encryption_cancel_approval(keys: Svc<'_>) -> AppResult<EncryptionStatus> {
    Ok(keys.cancel_approval().await?)
}

/// Unlock this computer with the account's recovery key.
#[tauri::command]
#[specta::specta]
pub async fn encryption_recover(keys: Svc<'_>, recovery_key: String) -> AppResult<EncryptionStatus> {
    let recovery_key = Zeroizing::new(recovery_key);
    Ok(keys.inner().recover(&recovery_key).await?)
}

/// Make a new recovery key; the old one stops working. Returns the new key to show once.
#[tauri::command]
#[specta::specta]
pub async fn encryption_new_recovery_key(keys: Svc<'_>) -> AppResult<RecoveryKey> {
    Ok(keys.new_recovery_key().await?)
}

/// The person confirmed they saved the recovery key shown to them.
#[tauri::command]
#[specta::specta]
pub async fn encryption_confirm_recovery_key(keys: Svc<'_>) -> AppResult<EncryptionStatus> {
    Ok(keys.confirm_recovery_key().await?)
}

/// Save a recovery key to a text file the person chose, readable only by them.
#[tauri::command]
#[specta::specta]
pub async fn encryption_save_recovery_key(keys: Svc<'_>, recovery_key: String, path: String) -> AppResult<()> {
    let recovery_key = Zeroizing::new(recovery_key);
    if path.trim().is_empty() {
        return Err(AppError::invalid("Choose where to save the recovery key."));
    }
    let text = keys.recovery_key_file(&recovery_key).await?;
    write_private(std::path::Path::new(&path), &text).map_err(|e| AppError::internal(format!("Cilica could not save the recovery key there ({e}). Choose another folder and try again.")))
}

/// Writes `text` to `path`, readable and writable only by this user where the system allows.
fn write_private(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path)?;
    // The mode above only applies to a new file; saving over one keeps its permissions otherwise
    #[cfg(unix)]
    file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    file.write_all(text.as_bytes())
}

// ---------- Passkeys ---------- //

/// Unlock this computer with a passkey: opens the server's passkey page in the browser and waits
/// for the keys it relays. The answer arrives as `encryption_changed`.
#[tauri::command]
#[specta::specta]
pub async fn encryption_unlock_with_passkey(app: AppHandle, keys: Svc<'_>) -> AppResult<EncryptionStatus> {
    let page = keys.inner().unlock_with_passkey().await?;
    open_page(&app, &page)?;
    Ok(keys.status())
}

/// Open the passkey page again, for someone who closed it.
#[tauri::command]
#[specta::specta]
pub async fn encryption_open_passkey_page(app: AppHandle, keys: Svc<'_>) -> AppResult<()> {
    let page = keys.passkey_page().ok_or_else(|| AppError::invalid("Cilica isn't waiting for a passkey. Choose Use a passkey again."))?;
    open_page(&app, &page)
}

/// The account's passkeys, newest first.
#[tauri::command]
#[specta::specta]
pub async fn passkeys_list(keys: Svc<'_>) -> AppResult<Vec<AccountPasskey>> {
    Ok(keys.passkeys().await?)
}

/// Add a passkey: opens the server's passkey page in the browser, which finishes it. The list
/// shows it once done.
#[tauri::command]
#[specta::specta]
pub async fn passkeys_add(app: AppHandle, keys: Svc<'_>) -> AppResult<PasskeyAdding> {
    let page = keys.add_passkey().await?;
    open_page(&app, &page)?;
    Ok(PasskeyAdding::InBrowser)
}

/// Remove a passkey; one that unlocked changes the account's keys. Returns the passkeys left.
#[tauri::command]
#[specta::specta]
pub async fn passkeys_remove(keys: Svc<'_>, id: String) -> AppResult<Vec<AccountPasskey>> {
    Ok(keys.remove_passkey(&id).await?)
}

/// Opens a passkey page. Its link carries a relay secret, so it goes straight to the browser and
/// nowhere else: not to the window, not to a log.
fn open_page(app: &AppHandle, page: &str) -> AppResult<()> {
    app.opener().open_url(page, None::<&str>).map_err(|_| AppError::internal("Cilica couldn't open your browser. Check a default browser is set, then try again."))
}

// ---------- Devices ---------- //

/// The account's devices, this one first.
#[tauri::command]
#[specta::specta]
pub async fn devices_list(keys: Svc<'_>) -> AppResult<Vec<AccountDevice>> {
    Ok(keys.devices().await?)
}

/// Remove another device from the account, then change the personal space key. Returns the
/// devices left.
#[tauri::command]
#[specta::specta]
pub async fn devices_remove(keys: Svc<'_>, engine: State<'_, Arc<SyncEngine>>, id: String) -> AppResult<Vec<AccountDevice>> {
    let devices = keys.remove_device(&id).await?;
    // Its scheduled tasks move to this computer on the next round
    engine.devices_changed();
    Ok(devices)
}

/// New devices waiting for this one to approve them.
#[tauri::command]
#[specta::specta]
pub async fn devices_approvals(keys: Svc<'_>) -> AppResult<Vec<DeviceApprovalRequest>> {
    Ok(keys.approvals())
}

/// Approve a new device after the person confirmed its pairing code matches.
#[tauri::command]
#[specta::specta]
pub async fn devices_approve(keys: Svc<'_>, id: String) -> AppResult<Vec<DeviceApprovalRequest>> {
    Ok(keys.approve(&id).await?)
}

/// Turn a new device down.
#[tauri::command]
#[specta::specta]
pub async fn devices_deny(keys: Svc<'_>, id: String) -> AppResult<Vec<DeviceApprovalRequest>> {
    Ok(keys.deny(&id).await?)
}
