//! Finding text in note images (Settings › Writing › Find text in images). The queue lives in
//! `cilica-attachments` ([`ImageTextQueue`]); this module gives it the OS's recognizer
//! ([`crate::text_recognition`]), keeps it in step with the setting and with recordings, wakes it
//! when images or notes change, and answers `image_text_status`.

use std::time::Duration;

use cilica_attachments::{ImageTextQueue, NoteImages};
use cilica_domain::*;
use tauri::{AppHandle, Manager, State};

use crate::commands::recording::RecordingArea;
use crate::core::Core;
use crate::text_recognition;

/// Wait this long after launch before the first look, so startup stays quick.
const STARTUP_DELAY: Duration = Duration::from_secs(5);

/// Build the queue, manage it, follow settings, recordings, imports and assistant writes, and start
/// it. Runs after the attachments and recording setups.
pub fn setup(app: &AppHandle, core: &Core) -> AppResult<()> {
    // The queue, with the setting and the recording state as they are now
    let store = app.state::<NoteImages>().store().clone();
    let enabled = tauri::async_runtime::block_on(core.db.get_settings())?.writing.find_text_in_images;
    let queue = ImageTextQueue::new(core.db.clone(), store, text_recognition::recognizer(), core.events.clone(), enabled);
    if let Some(area) = app.try_state::<RecordingArea>() {
        queue.set_recording(area.service.state().phase != RecordingPhase::Idle);
    }
    app.manage(queue.clone());

    // Follow what happens elsewhere in the app
    let listener = queue.clone();
    core.on_event(move |event| match event {
        AppEvent::SettingsChanged { settings } => listener.set_enabled(settings.writing.find_text_in_images),
        AppEvent::RecordingStateChanged { state } => listener.set_recording(state.phase != RecordingPhase::Idle),
        AppEvent::ImportProgress { progress } if progress.phase == ImportPhase::Done => listener.wake(),
        AppEvent::DataChanged { scopes, .. } if scopes.contains(&DataScope::Notes) => listener.wake(),
        _ => {}
    });

    // Start after launch has settled
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(STARTUP_DELAY).await;
        queue.run().await;
    });
    Ok(())
}

/// Look for unread images soon. Commands that save images or note bodies call this; does nothing
/// before setup.
pub fn wake(app: &AppHandle) {
    if let Some(queue) = app.try_state::<ImageTextQueue>() {
        queue.wake();
    }
}

// ---------- Commands ---------- //

/// Where finding text in images stands: supported here, on, how many images are read, and whether
/// it is reading now or waiting for a recording to end.
#[tauri::command]
#[specta::specta]
pub async fn image_text_status(queue: State<'_, ImageTextQueue>) -> AppResult<ImageTextStatus> {
    queue.status().await
}
