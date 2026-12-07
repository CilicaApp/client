//! The native shell around the webview: window material, theme, tray, taskbar and Dock, global
//! hotkey, the first-run setup window, the macOS app menu, the spell checker, close and quit behaviour, haptics. Owner: Core agent.
//!
//! State lives in one managed [`Shell`]. It learns about recording and settings changes by
//! listening to backend events (see [`crate::events`]), so other areas never call into it.

pub mod haptics;
pub mod hotkey;
pub mod material;
#[cfg(target_os = "macos")]
pub mod menu;
pub mod onboarding;
pub mod spelling;
pub mod status;
pub mod taskbar;
#[cfg(target_os = "windows")]
pub mod thumbbar;
pub mod titlebar;
pub mod tray;

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use cilica_domain::{
    AppEvent, Events, RecordingPhase, RecordingState, RecordingTrigger, Settings, AppearanceSettings,
    ToastKind, ToastRequest,
};
use cilica_store::Db;
use tauri::{AppHandle, Manager, RunEvent, Theme, Window, WindowEvent};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::core::Core;

/// Label of the main window (tauri.conf.json).
pub const MAIN: &str = "main";

/// Shell state, managed by Tauri. Reach it with `app.state::<Shell>()`.
pub struct Shell {
    db: Db,
    events: Events,
    /// The settings the shell last applied.
    settings: Mutex<Settings>,
    recording: Mutex<RecordingState>,
    main_focused: AtomicBool,
    /// Toasts raised before the UI was listening; flushed by `show_main_window`.
    pending_toasts: Mutex<Option<Vec<ToastRequest>>>,
    /// Set once the user confirmed quitting, so close and exit requests go through.
    quitting: AtomicBool,
    pub(crate) material: Mutex<material::State>,
    pub(crate) hotkey: Mutex<Option<hotkey::Registered>>,
    pub(crate) tray: Mutex<Option<tray::Items>>,
    /// What the tray and taskbar show now.
    status: Mutex<status::Status>,
    /// The once-a-second refresh of the tray and taskbar is running.
    ticking: AtomicBool,
    /// Setup is closing; a second Open Cilica or close does nothing until it is done.
    pub(crate) onboarding_finishing: AtomicBool,
}

impl Shell {
    fn new(db: Db, events: Events, settings: Settings) -> Self {
        Self {
            db,
            events,
            settings: Mutex::new(settings),
            recording: Mutex::new(RecordingState::idle()),
            main_focused: AtomicBool::new(false),
            pending_toasts: Mutex::new(Some(Vec::new())),
            quitting: AtomicBool::new(false),
            material: Mutex::new(material::State::default()),
            hotkey: Mutex::new(None),
            tray: Mutex::new(None),
            status: Mutex::new(status::Status::idle()),
            ticking: AtomicBool::new(false),
            onboarding_finishing: AtomicBool::new(false),
        }
    }

    /// The settings as the shell last applied them.
    pub fn settings(&self) -> Settings {
        self.settings.lock().map(|s| s.clone()).unwrap_or_default()
    }

    pub fn recording_phase(&self) -> RecordingPhase {
        self.recording
            .lock()
            .map(|r| r.phase)
            .unwrap_or(RecordingPhase::Idle)
    }

    pub fn main_focused(&self) -> bool {
        self.main_focused.load(Ordering::Relaxed)
    }

    /// Raise a toast now, or as soon as the UI has painted.
    pub fn toast(&self, toast: ToastRequest) {
        if let Ok(mut pending) = self.pending_toasts.lock()
            && let Some(queue) = pending.as_mut()
        {
            queue.push(toast);
            return;
        }
        self.events.emit(AppEvent::Toast { toast });
    }

    /// The UI is listening: deliver queued toasts.
    pub fn ui_ready(&self) {
        let queued = self
            .pending_toasts
            .lock()
            .ok()
            .and_then(|mut p| p.take())
            .unwrap_or_default();
        for toast in queued {
            self.events.emit(AppEvent::Toast { toast });
        }
    }
}

/// Plain error toast.
pub fn error_toast(title: impl Into<String>, description: impl Into<String>) -> ToastRequest {
    ToastRequest {
        kind: ToastKind::Error,
        title: title.into(),
        description: Some(description.into()),
        action_label: None,
        action: None,
    }
}

// ── Setup ──────────────────────────────────────────────────────────────────

/// Build the shell: theme and material on the main window, the tray, the taskbar buttons, the
/// global hotkey, launch at login, and the event listener that keeps them in step.
pub fn setup(app: &AppHandle, core: &Core) -> cilica_domain::AppResult<()> {
    let mut settings = tauri::async_runtime::block_on(core.db.get_settings())?;
    adopt_installer_login_item(app, core, &mut settings);
    app.manage(Shell::new(
        core.db.clone(),
        core.events.clone(),
        settings.clone(),
    ));

    apply_theme(app, &settings.appearance);
    material::sync(app);
    // First launch: setup gets its own window and the main window waits until it is done.
    if !settings.onboarding_done
        && let Err(error) = onboarding::create(app)
    {
        tracing::warn!(%error, "could not create the setup window; opening Cilica instead");
    }
    if let Err(error) = tray::create(app, &settings) {
        tracing::warn!(%error, "could not create the tray icon");
    }
    #[cfg(target_os = "windows")]
    if let Some(window) = app.get_webview_window(MAIN) {
        thumbbar::install(&window);
    }
    hotkey::sync(app, &settings);
    #[cfg(target_os = "macos")]
    if settings.tabs.enabled {
        menu::sync(app, true);
    }
    // Keep the login item pointing at this copy of the app. Skipped in debug builds so a dev
    // run never registers a target/debug binary.
    if cfg!(not(debug_assertions)) {
        sync_autostart(app, settings.launch_at_login);
    }

    let handle = app.clone();
    core.on_event(move |event| on_app_event(&handle, event));
    app.on_menu_event(|app, event| {
        let id = event.id().as_ref();
        if !tray::on_menu_event(app, id) {
            #[cfg(target_os = "macos")]
            if id == menu::QUIT_ID {
                request_quit(app);
            }
            #[cfg(target_os = "macos")]
            if id == menu::RELOAD_ID {
                reload_focused_window(app);
            }
            #[cfg(target_os = "macos")]
            if id == menu::CLOSE_ID {
                close_focused_window(app);
            }
        }
    });
    Ok(())
}

/// Window > Close Window: close whichever window has focus, as the standard item does.
#[cfg(target_os = "macos")]
fn close_focused_window(app: &AppHandle) {
    let focused = app.webview_windows().into_values().find(|window| window.is_focused().unwrap_or(false));
    if let Some(window) = focused
        && let Err(error) = window.close()
    {
        tracing::warn!(%error, label = window.label(), "could not close the window");
    }
}

/// Dev-only View > Reload: reload whichever window has focus.
#[cfg(target_os = "macos")]
fn reload_focused_window(app: &AppHandle) {
    let focused = app
        .webview_windows()
        .into_values()
        .find(|window| window.is_focused().unwrap_or(false));
    if let Some(window) = focused
        && let Err(error) = window.reload()
    {
        tracing::warn!(%error, label = window.label(), "could not reload the window");
    }
}

/// React to backend events: recording state drives the tray and the taskbar; settings changes
/// apply their side effects.
fn on_app_event(app: &AppHandle, event: &AppEvent) {
    match event {
        AppEvent::RecordingStateChanged { state } => {
            let shell = app.state::<Shell>();
            if let Ok(mut current) = shell.recording.lock() {
                *current = state.clone();
            }
            refresh_status(app);
            start_ticking(app);
        }
        AppEvent::SettingsChanged { settings } => apply_settings(app, settings),
        _ => {}
    }
}

/// Apply what changed between the settings the shell last saw and `new`.
fn apply_settings(app: &AppHandle, new: &Settings) {
    let shell = app.state::<Shell>();
    let old = match shell.settings.lock() {
        Ok(mut current) => std::mem::replace(&mut *current, new.clone()),
        Err(_) => return,
    };
    if old.appearance.is_dark() != new.appearance.is_dark() {
        apply_theme(app, &new.appearance);
    }
    if old.appearance != new.appearance {
        material::sync(app);
    }
    if old.launch_at_login != new.launch_at_login {
        sync_autostart(app, new.launch_at_login);
    }
    if hotkey::accelerator(&old) != hotkey::accelerator(new) {
        hotkey::sync(app, new);
    }
    if old.recording.auto_detect != new.recording.auto_detect {
        tray::set_listening(app, new.recording.auto_detect);
    }
    #[cfg(target_os = "macos")]
    if old.tabs.enabled != new.tabs.enabled {
        menu::sync(app, new.tabs.enabled);
    }
}

/// Persist settings changed by the shell itself (the tray's Listening item) and tell everyone.
pub fn save_settings(app: &AppHandle, change: impl FnOnce(&mut Settings) + Send + 'static) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let shell = app.state::<Shell>();
        let result = async {
            let mut settings = shell.db.get_settings().await?;
            change(&mut settings);
            shell.db.set_settings(&settings).await?;
            shell.db.get_settings().await
        }
        .await;
        match result {
            Ok(settings) => shell.events.emit(AppEvent::SettingsChanged { settings }),
            Err(error) => shell.toast(error_toast(
                "Settings were not saved",
                cilica_domain::AppError::from(error).message,
            )),
        }
    });
}

/// The native window theme for a setting (`None` follows the system).
pub(crate) fn window_theme(appearance: &AppearanceSettings) -> Option<Theme> {
    appearance
        .is_dark()
        .map(|dark| if dark { Theme::Dark } else { Theme::Light })
}

/// The main and setup windows follow the theme setting.
fn apply_theme(app: &AppHandle, appearance: &AppearanceSettings) {
    let theme = window_theme(appearance);
    for label in [MAIN, onboarding::LABEL] {
        if let Some(window) = app.get_webview_window(label)
            && let Err(error) = window.set_theme(theme)
        {
            tracing::warn!(%error, label, "could not set the window theme");
        }
    }
}

/// Cilica Setup on Windows (apps/setup) can turn on "Open Cilica when you sign in" before Cilica
/// has ever run, by writing the same login item the autostart plugin writes. On first launch,
/// take that as the Open at login setting, so the sync below keeps it instead of removing it.
fn adopt_installer_login_item(app: &AppHandle, core: &Core, settings: &mut Settings) {
    if !cfg!(target_os = "windows")
        || cfg!(debug_assertions)
        || settings.onboarding_done
        || settings.launch_at_login
    {
        return;
    }
    if !app.autolaunch().is_enabled().unwrap_or(false) {
        return;
    }
    settings.launch_at_login = true;
    if let Err(error) = tauri::async_runtime::block_on(core.db.set_settings(settings)) {
        tracing::warn!(error = %cilica_domain::AppError::from(error).message, "could not keep the installer's login item");
        settings.launch_at_login = false;
    }
}

fn sync_autostart(app: &AppHandle, enabled: bool) {
    let autostart = app.autolaunch();
    let result = if enabled {
        autostart.enable()
    } else {
        autostart.disable()
    };
    if let Err(error) = result {
        tracing::warn!(%error, enabled, "could not change launch at login");
        app.state::<Shell>().toast(error_toast(
            if enabled {
                "Cilica could not turn on Open at login"
            } else {
                "Cilica could not turn off Open at login"
            },
            "Check Login Items in your system settings and try again.",
        ));
    }
}

// ── Recording status in the tray and taskbar ───────────────────────────────

/// How often the tray and taskbar re-read the clock while a recording is going. Only what changed
/// is pushed to the OS, so this mostly costs a comparison.
const TICK: Duration = Duration::from_millis(250);

/// Work out what the tray and taskbar should say now and push whatever changed.
fn refresh_status(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let Some(recording) = shell.recording.lock().ok().map(|r| r.clone()) else {
        return;
    };
    let next = status::status(&recording, cilica_domain::now());
    let Some(prev) = shell
        .status
        .lock()
        .ok()
        .map(|mut current| std::mem::replace(&mut *current, next.clone()))
    else {
        return;
    };
    if next == prev {
        return;
    }
    tray::refresh(app, &next, &prev);
    taskbar::refresh(app, &next, &prev);
}

/// Keep the timer moving while a recording is going; stops by itself once it is idle.
fn start_ticking(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if shell.recording_phase() == RecordingPhase::Idle || shell.ticking.swap(true, Ordering::SeqCst)
    {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(TICK).await;
            refresh_status(&app);
            let shell = app.state::<Shell>();
            if shell.recording_phase() == RecordingPhase::Idle {
                shell.ticking.store(false, Ordering::SeqCst);
                // A recording may have started between the check and the store.
                if shell.recording_phase() == RecordingPhase::Idle
                    || shell.ticking.swap(true, Ordering::SeqCst)
                {
                    return;
                }
            }
        }
    });
}

/// Open the recording's note in the main window (tray, taskbar), or just the window if it has none.
pub fn open_recording_note(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let note_id = shell.recording.lock().ok().and_then(|r| r.note_id);
    show_main(app);
    if let Some(note_id) = note_id {
        shell.events.emit(AppEvent::OpenNote { note_id });
    }
}

/// Stop capture and write the notes (tray, taskbar). Unlike [`toggle_recording`] it never starts one.
pub fn stop_recording(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = crate::commands::recording::stop(&app).await {
            app.state::<Shell>()
                .toast(error_toast("Recording did not stop", error.message));
        }
    });
}

/// Pause, or resume a paused recording (tray, taskbar).
pub fn toggle_pause(app: &AppHandle) {
    let paused = app
        .state::<Shell>()
        .recording
        .lock()
        .is_ok_and(|r| r.paused_at.is_some());
    if let Err(error) = crate::commands::recording::toggle_pause(app) {
        let title = if paused {
            "Recording did not resume"
        } else {
            "Recording did not pause"
        };
        app.state::<Shell>()
            .toast(error_toast(title, error.message));
    }
}

/// Cancel the auto-stop after a detected meeting ended (tray, taskbar).
pub fn keep_recording(app: &AppHandle) {
    if let Err(error) = crate::commands::recording::keep(app) {
        app.state::<Shell>()
            .toast(error_toast("Recording will still stop", error.message));
    }
}

// ── Windows, close and quit ────────────────────────────────────────────────

/// Show, unminimise and focus the main window. While setup is open, bring setup forward instead.
pub fn show_main(app: &AppHandle) {
    if onboarding::is_open(app) {
        if let Err(error) = onboarding::show(app) {
            tracing::warn!(message = %error.message, "could not show the setup window");
        }
        return;
    }
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// True while something must not be cut short: capture, or the transcription and summary after it.
pub fn is_busy(app: &AppHandle) -> bool {
    app.state::<Shell>().recording_phase() != RecordingPhase::Idle
        || crate::commands::recording::is_recording(app)
}

/// True while audio is being captured.
pub fn is_capturing(app: &AppHandle) -> bool {
    matches!(
        app.state::<Shell>().recording_phase(),
        RecordingPhase::Starting | RecordingPhase::Recording
    )
}

/// `Builder::on_window_event` handler.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    // Closing setup early opens Cilica with whatever was set up.
    if window.label() == onboarding::LABEL {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let app = window.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = onboarding::finish(&app).await {
                    app.state::<Shell>()
                        .toast(error_toast("Setup was not saved", error.message));
                }
            });
        }
        return;
    }
    if window.label() != MAIN {
        return;
    }
    let app = window.app_handle();
    let Some(shell) = app.try_state::<Shell>() else {
        return;
    };
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            if shell.quitting.load(Ordering::SeqCst) {
                return;
            }
            api.prevent_close();
            // Stay in the tray while recording or listening for meetings; otherwise quit.
            if is_busy(app) || shell.settings().recording.auto_detect {
                let _ = window.hide();
            } else {
                request_quit(app);
            }
        }
        WindowEvent::Focused(focused) => {
            shell.main_focused.store(*focused, Ordering::Relaxed);
            if *focused {
                // Picks up a Reduce transparency change made while Cilica was in the background.
                material::sync(app);
            }
        }
        WindowEvent::ThemeChanged(_) => material::sync(app),
        _ => {}
    }
}

/// `App::run` handler.
pub fn on_run_event(app: &AppHandle, event: RunEvent) {
    match event {
        RunEvent::ExitRequested {
            code: None, api, ..
        } => {
            if let Some(shell) = app.try_state::<Shell>()
                && !shell.quitting.load(Ordering::SeqCst)
                && is_busy(app)
            {
                api.prevent_exit();
                request_quit(app);
            }
        }
        RunEvent::Ready if app.try_state::<AlreadyOpen>().is_some() => show_already_open(app),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } if app.try_state::<AlreadyOpen>().is_none() => show_main(app),
        _ => {}
    }
}

/// Managed instead of the rest of setup when another copy of Cilica (the installed app or a
/// development build) has the notes open. The main window stays hidden; once the app has
/// finished launching, [`on_run_event`] says so and exits. (A dialog shown during setup, before
/// launch finishes, closes on its own on macOS.)
pub struct AlreadyOpen;

/// Tell the person another copy has the notes open, then exit once they dismiss it.
fn show_already_open(app: &AppHandle) {
    let app = app.clone();
    app.dialog()
        .message("Another copy of Cilica is using your notes, and two copies can't edit them at once. Quit the other one, then open this one again.")
        .title("Cilica is already open")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCustom("Quit".into()))
        .show({
            let app = app.clone();
            move |_| app.exit(0)
        });
}

/// Quit, asking first while a recording is running (Cmd+Q, tray Quit, closing the window).
pub fn request_quit(app: &AppHandle) {
    if !is_busy(app) {
        quit_now(app);
        return;
    }
    let app = app.clone();
    app.dialog()
        .message("Cilica is still recording or writing up this meeting. Quitting stops it now; the audio captured so far stays on this computer.")
        .title("Stop recording and quit?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Quit".into(), "Keep recording".into()))
        .show({
            let app = app.clone();
            move |quit| {
                if quit {
                    quit_now(&app);
                }
            }
        });
}

/// Stop capture if it is running (giving it a few seconds to flush), then exit.
fn quit_now(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if shell.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    // Let the UI flush unsaved edits before the process goes away.
    if let Some(core) = app.try_state::<Core>() {
        core.events.emit(AppEvent::WillQuit);
    }
    let capturing = is_capturing(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(400)).await;
        if !capturing {
            app.exit(0);
            return;
        }
        let stop = crate::commands::recording::toggle_recording(&app, RecordingTrigger::Manual);
        if let Err(error) = tokio::time::timeout(Duration::from_secs(5), stop)
            .await
            .unwrap_or(Ok(RecordingState::idle()))
            .map(|_| ())
        {
            tracing::warn!(message = %error.message, "could not stop the recording before quitting");
        }
        app.exit(0);
    });
}

/// Start or stop recording from the shell (tray, hotkey). Failures become a toast.
pub fn toggle_recording(app: &AppHandle, trigger: RecordingTrigger) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let was_capturing = is_capturing(&app);
        if let Err(error) = crate::commands::recording::toggle_recording(&app, trigger).await {
            let title = if was_capturing {
                "Recording did not stop"
            } else {
                "Recording did not start"
            };
            app.state::<Shell>()
                .toast(error_toast(title, error.message));
        }
    });
}
