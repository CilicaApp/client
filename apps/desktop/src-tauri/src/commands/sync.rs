//! Sync and backup with the signed-in server (Settings › Account and sync, and the one quiet
//! status in the sidebar). The work lives in `cilica_sync::SyncEngine`; this module builds it
//! beside the account and the keys, has it follow both, and wires it to commands.

use std::sync::Arc;

use cilica_domain::*;
use cilica_sync::{Account, Keys, SyncEngine};
use tauri::{AppHandle, Manager, State};

use crate::commands::recording::AreaSink;
use crate::core::Core;

/// The attachments folder under the app data folder (see `commands::attachments`).
const ATTACHMENTS: &str = "attachments";

// ---------- Setup ---------- //

/// Builds the engine (call after `encryption::setup`) and has it start when this computer holds
/// the account's keys, stop when it doesn't, and forget the account's sync state on sign-out.
pub fn setup(app: &AppHandle, core: &Core) -> AppResult<()> {
    let account = Arc::clone(app.state::<Arc<Account>>().inner());
    let keys = Arc::clone(app.state::<Arc<Keys>>().inner());
    let events: Events = Arc::new(AreaSink { inner: core.events.clone(), app: app.clone() });
    let engine = SyncEngine::new(account, Arc::clone(&keys), core.db.clone(), events, core.data_dir.clone(), core.data_dir.join(ATTACHMENTS));

    // Listeners run on the emitting thread; the engine's work runs on the async runtime
    let follower = Arc::clone(&engine);
    core.on_event(move |event| {
        let engine = Arc::clone(&follower);
        match event {
            AppEvent::EncryptionChanged { status } => {
                let status = status.clone();
                tauri::async_runtime::spawn(async move { engine.encryption_changed(&status) });
            }
            AppEvent::AccountChanged { status } => {
                let status = status.clone();
                tauri::async_runtime::spawn(async move { engine.account_changed(&status) });
            }
            _ => {}
        }
    });

    // Keys may already be unlocked by the time this runs
    let starter = Arc::clone(&engine);
    tauri::async_runtime::spawn(async move { starter.encryption_changed(&keys.status()) });
    app.manage(engine);
    Ok(())
}

type Svc<'a> = State<'a, Arc<SyncEngine>>;

// ---------- Commands ---------- //

/// Where sync stands, for the quiet indicator. No network.
#[tauri::command]
#[specta::specta]
pub async fn sync_status(engine: Svc<'_>) -> AppResult<SyncStatus> {
    Ok(engine.status())
}

/// Sync in full for Settings › Account and sync: status, last synced, storage, recordings.
#[tauri::command]
#[specta::specta]
pub async fn sync_overview(engine: Svc<'_>) -> AppResult<SyncOverview> {
    Ok(engine.overview().await?)
}

/// Sync now instead of at the next look (Settings, or the indicator's Try again).
#[tauri::command]
#[specta::specta]
pub async fn sync_now(engine: Svc<'_>) -> AppResult<()> {
    engine.sync_now();
    Ok(())
}

/// The notes open in the editor, so changes to them from other devices (and, for shared notes,
/// other people) arrive live.
#[tauri::command]
#[specta::specta]
pub async fn sync_follow_notes(engine: Svc<'_>, sharing: State<'_, Arc<cilica_sync::Sharing>>, note_ids: Vec<Id>) -> AppResult<()> {
    sharing.follow_notes(note_ids.clone());
    engine.follow_notes(note_ids);
    Ok(())
}

/// Fetch an image this computer doesn't have yet from the account (`name` as in
/// `attachments/<name>`). Returns true when it was downloaded just now.
#[tauri::command]
#[specta::specta]
pub async fn sync_fetch_attachment(engine: Svc<'_>, name: String) -> AppResult<bool> {
    Ok(engine.fetch_attachment(&name).await?)
}

/// Turn "Back up recordings" on or off for this computer.
#[tauri::command]
#[specta::specta]
pub async fn sync_set_back_up_recordings(core: State<'_, Core>, engine: Svc<'_>, on: bool) -> AppResult<SyncOverview> {
    let mut settings = core.db.get_settings().await?;
    if settings.sync.back_up_recordings != on {
        settings.sync.back_up_recordings = on;
        core.db.set_settings(&settings).await?;
        core.events.emit(AppEvent::SettingsChanged { settings });
        engine.sync_now();
    }
    Ok(engine.overview().await?)
}
