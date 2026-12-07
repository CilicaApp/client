//! Shared state every command module can reach: the database, the event sink and the data directory.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use cilica_domain::{AppError, AppEvent, AppResult, Events};
use cilica_store::Db;
use tauri::{AppHandle, Manager};

use crate::events::TauriSink;

/// Managed Tauri state. Cheap to clone; area-specific services are managed separately by each
/// `commands::*::setup`.
#[derive(Clone)]
pub struct Core {
    pub db: Db,
    pub events: Events,
    /// The app data directory (database, recordings, models).
    pub data_dir: PathBuf,
    sink: Arc<TauriSink>,
    /// Held while the app runs, so a second build can't open the same notes. See [`DataLock`].
    _lock: Arc<DataLock>,
}

impl Core {
    pub async fn init(app: &AppHandle, data_dir: PathBuf, lock: DataLock) -> AppResult<Self> {
        let db = Db::open(&data_dir.join("cilica.db")).await?.with_data_dir(&data_dir);
        let sink = Arc::new(TauriSink::new(app.clone()));
        let events: Events = sink.clone();
        let core = Self { db, events, data_dir, sink, _lock: Arc::new(lock) };
        core.allow_asset_folders(app);
        Ok(core)
    }

    /// Let the webview load recordings and attachments. `tauri.conf.json` allows them under
    /// `$APPDATA`, which follows the identifier; a development build has its own identifier but
    /// reads the installed app's folder, so allow the folders it really uses.
    fn allow_asset_folders(&self, app: &AppHandle) {
        let scope = app.asset_protocol_scope();
        for folder in [self.recordings_dir(), self.data_dir.join("attachments")] {
            if let Err(error) = scope.allow_directory(&folder, true) {
                tracing::warn!(%error, folder = %folder.display(), "could not allow an asset folder");
            }
        }
    }

    /// Where recordings live. Store `notes.audio_path` relative to [`Core::data_dir`]
    /// (`recordings/<file>`); the webview can only play files under this folder.
    pub fn recordings_dir(&self) -> PathBuf {
        self.data_dir.join("recordings")
    }

    /// Run `listener` for every event emitted through [`Core::events`], after the webview gets it.
    pub fn on_event(&self, listener: impl Fn(&AppEvent) + Send + Sync + 'static) {
        self.sink.subscribe(listener);
    }
}

/// The installed app's identifier. Its data folder holds the notes; development builds run under
/// `app.cilica.desktop.dev` (see `tauri.dev.conf.json`) but read and write the same folder.
pub const DATA_IDENTIFIER: &str = "app.cilica.desktop";

/// Find the data folder, moving Margin's over on the first launch after the rename, and create it.
pub fn data_dir(app: &AppHandle) -> AppResult<PathBuf> {
    let data_dir = app
        .path()
        .data_dir()
        .map_err(|e| AppError::internal(format!("Cilica could not find its data folder: {e}")))?
        .join(DATA_IDENTIFIER);
    move_legacy_data(&data_dir)
        .map_err(|e| AppError::internal(format!("Cilica could not move your notes over from Margin: {e}")))?;
    std::fs::create_dir_all(&data_dir)
        .map_err(|e| AppError::internal(format!("Cilica could not create its data folder: {e}")))?;
    Ok(data_dir)
}

/// An exclusive lock on `cilica.lock` in the data folder. The installed app and a development
/// build have different identifiers, so the single-instance plugin lets both run; this stops
/// the second one from opening the same notes. The OS releases it when the process exits.
pub struct DataLock(#[allow(dead_code)] std::fs::File);

impl DataLock {
    /// Take the lock, or `None` when another copy of Cilica holds it.
    pub fn acquire(data_dir: &Path) -> AppResult<Option<Self>> {
        let path = data_dir.join("cilica.lock");
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&path)
            .map_err(|e| AppError::internal(format!("Cilica could not open {}: {e}", path.display())))?;
        match file.try_lock() {
            Ok(()) => Ok(Some(Self(file))),
            Err(std::fs::TryLockError::WouldBlock) => Ok(None),
            Err(std::fs::TryLockError::Error(e)) => {
                Err(AppError::internal(format!("Cilica could not lock {}: {e}", path.display())))
            }
        }
    }
}

/// Folder name the app kept its data under while it was called Margin.
const LEGACY_DATA_FOLDER: &str = "app.margin.desktop";

/// On the first launch after the rename, moves the Margin data folder to `data_dir` and renames
/// its database. Does nothing once `data_dir` exists or when there is no Margin folder.
fn move_legacy_data(data_dir: &Path) -> std::io::Result<()> {
    let Some(legacy) = data_dir.parent().map(|p| p.join(LEGACY_DATA_FOLDER)) else { return Ok(()) };
    if data_dir.exists() || !legacy.is_dir() {
        return Ok(());
    }
    std::fs::rename(&legacy, data_dir)?;
    for suffix in ["", "-wal", "-shm"] {
        let old = data_dir.join(format!("margin.db{suffix}"));
        if old.exists() {
            std::fs::rename(old, data_dir.join(format!("cilica.db{suffix}")))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_one_copy_holds_the_data_folder() {
        let dir = std::env::temp_dir().join(format!("cilica-lock-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = DataLock::acquire(&dir).unwrap();
        assert!(first.is_some());
        assert!(DataLock::acquire(&dir).unwrap().is_none());
        drop(first);
        assert!(DataLock::acquire(&dir).unwrap().is_some());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn moves_the_margin_folder_once() {
        let root = std::env::temp_dir().join(format!("cilica-core-test-{}", std::process::id()));
        let legacy = root.join(LEGACY_DATA_FOLDER);
        std::fs::create_dir_all(legacy.join("recordings")).unwrap();
        std::fs::write(legacy.join("margin.db"), b"db").unwrap();
        std::fs::write(legacy.join("margin.db-wal"), b"wal").unwrap();

        let data_dir = root.join("app.cilica.desktop");
        move_legacy_data(&data_dir).unwrap();
        assert!(!legacy.exists());
        assert_eq!(std::fs::read(data_dir.join("cilica.db")).unwrap(), b"db");
        assert_eq!(std::fs::read(data_dir.join("cilica.db-wal")).unwrap(), b"wal");
        assert!(data_dir.join("recordings").is_dir());

        // A second Margin folder appearing later is left alone.
        std::fs::create_dir_all(&legacy).unwrap();
        move_legacy_data(&data_dir).unwrap();
        assert!(legacy.exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}
