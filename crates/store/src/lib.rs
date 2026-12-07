//! SQLite storage for Cilica: the only crate that talks SQL.
//!
//! [`Db`] is a cheap-to-clone handle to the connection pool. Each area of the schema has its own
//! module that adds methods to `Db` (`impl Db { ... }`), so owners do not edit each other's files:
//!
//! | module        | tables                                         |
//! | ---           | ---                                            |
//! | `notes`       | notes, categories, note_versions, notes_fts    |
//! | `settings`    | settings                                       |
//! | `transcripts` | segments, speakers, people                     |
//! | `assistant`   | threads, messages, proposals, ai_actions       |
//! | `tasks`       | tasks, task_runs                               |
//! | `home`        | reads notes and segments for Home (no tables)  |
//! | `near`        | reads segments for close search matches (none) |
//! | `written`     | reads notes and versions for Home (no tables)  |
//! | `about`       | reads versions, links and segments (no tables) |
//! | `swears`      | swear_coins, swear_jar_emptied; reads segments |
//! | `achievements`| achievements; the transcription totals (a key) |
//! | `imports`     | writes imported notes (import_* on notes)      |
//! | `links`       | note_links (the link index behind the graph)   |
//! | `welcome`     | writes the welcome note after setup (none)     |
//! | `quotable`    | cuts a sentence to the line worth quoting      |
//! | `attachments` | rewrites inline images, finds image references |
//! | `image_text`  | attachment_text, image_text_fts (OCR text)     |

use std::path::{Path, PathBuf};
use std::sync::Arc;

use cilica_domain::{AppError, ErrorCode, Id, Timestamp};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};

mod about;
mod achievements;
mod assistant;
mod attachments;
pub mod gists;
mod home;
mod image_text;
mod imports;
pub mod links;
mod near;
mod quotable;
mod search;
pub mod notes;
mod settings;
mod swears;
mod tasks;
mod transcripts;
mod words;
mod welcome;
mod written;

pub use achievements::{AchievementFacts, Standing, TranscribedTotals, evaluate as evaluate_achievements};
pub use image_text::{ImageTextBacklog, image_names};
pub use imports::{ImportSegment, ImportSpeaker, ImportWrite};
pub use notes::NewNote;
pub use swears::week_start;
pub use sqlx;
pub use welcome::{ShortcutStyle, WELCOME_TITLE, welcome_body};
pub use transcripts::{NewSpeaker, OTHERS_LABEL, SELF_LABEL, Voiceprint, blob_to_vec, cosine, normalized, vec_to_blob};

/// How this crate writes ids and timestamps. The schema stores both as TEXT; other modules in this
/// crate should use these helpers so joins and comparisons match (binding a raw `Uuid` with sqlx
/// writes a BLOB, which never equals the TEXT ids in `notes`).
pub(crate) mod codec {
    use cilica_domain::chrono::{DateTime, SecondsFormat, Utc};

    use super::{Id, StoreError, StoreResult, Timestamp};

    /// Lowercase hyphenated UUID text.
    pub fn id(id: Id) -> String {
        id.hyphenated().to_string()
    }

    pub fn opt_id(id: Option<Id>) -> Option<String> {
        id.map(self::id)
    }

    pub fn parse_id(text: &str) -> StoreResult<Id> {
        Id::parse_str(text).map_err(|_| StoreError::Invalid(format!("A stored id is not valid: {text}")))
    }

    pub fn parse_opt_id(text: Option<String>) -> StoreResult<Option<Id>> {
        text.as_deref().map(parse_id).transpose()
    }

    /// Fixed-width RFC 3339 in UTC with microseconds (`2026-11-11T09:30:00.000000Z`), so TEXT
    /// comparison orders timestamps correctly.
    pub fn ts(ts: Timestamp) -> String {
        ts.to_rfc3339_opts(SecondsFormat::Micros, true)
    }

    pub fn opt_ts(ts: Option<Timestamp>) -> Option<String> {
        ts.map(self::ts)
    }

    pub fn parse_ts(text: &str) -> StoreResult<Timestamp> {
        DateTime::parse_from_rfc3339(text)
            .map(|t| t.with_timezone(&Utc))
            .map_err(|_| StoreError::Invalid(format!("A stored date is not valid: {text}")))
    }

    pub fn parse_opt_ts(text: Option<String>) -> StoreResult<Option<Timestamp>> {
        text.as_deref().map(parse_ts).transpose()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("{0} was not found.")]
    NotFound(String),
    #[error("{0}")]
    Invalid(String),
    #[error("database error: {0}")]
    Sql(#[from] sqlx::Error),
    #[error("migration error: {0}")]
    Migrate(#[from] sqlx::migrate::MigrateError),
    #[error("stored data could not be read: {0}")]
    Decode(#[from] serde_json::Error),
}

pub type StoreResult<T> = Result<T, StoreError>;

/// Copy the database to `backups/before-migration-<version>-<time>.db` when `migrator` has
/// migrations it hasn't applied yet. Does nothing for a new database.
async fn back_up_before_migrating(
    pool: &sqlx::SqlitePool,
    migrator: &sqlx::migrate::Migrator,
    backups: &Path,
) -> StoreResult<Option<PathBuf>> {
    let has_history: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_sqlx_migrations')",
    )
    .fetch_one(pool)
    .await?;
    if !has_history {
        return Ok(None);
    }
    let applied: Vec<i64> = sqlx::query_scalar("SELECT version FROM _sqlx_migrations").fetch_all(pool).await?;
    let Some(first) = migrator
        .iter()
        .filter(|m| !m.migration_type.is_down_migration() && !applied.contains(&m.version))
        .map(|m| m.version)
        .min()
    else {
        return Ok(None);
    };
    std::fs::create_dir_all(backups).map_err(sqlx::Error::Io)?;
    let stamp = chrono::Local::now().format("%Y-%m-%d-%H%M%S");
    let file = backups.join(format!("before-migration-{first:04}-{stamp}.db"));
    sqlx::query("VACUUM INTO ?").bind(file.to_string_lossy().into_owned()).execute(pool).await?;
    tracing::info!(file = %file.display(), "backed up the database before migrating");
    Ok(Some(file))
}

impl From<StoreError> for AppError {
    fn from(e: StoreError) -> Self {
        let code = match &e {
            StoreError::NotFound(_) => ErrorCode::NotFound,
            StoreError::Invalid(_) => ErrorCode::Invalid,
            _ => ErrorCode::Internal,
        };
        AppError::new(code, e.to_string())
    }
}

/// Handle to the database. Clone freely.
#[derive(Clone)]
pub struct Db {
    pool: sqlx::SqlitePool,
    /// The app data directory. Recording paths stored in `notes.audio_path` are relative to it, so
    /// purging a note can remove its audio. `None` in tests that do not care about files.
    data_dir: Option<Arc<PathBuf>>,
    /// Speakers merged away while the app runs → the speaker their lines went to. Live recording
    /// keeps speaker ids in memory, so a line it writes for a merged speaker lands on the one
    /// that is left instead of failing on a speaker that is gone.
    merged_speakers: Arc<std::sync::Mutex<std::collections::HashMap<Id, Id>>>,
}

impl Db {
    /// Open (creating if needed) the database at `path` and run pending migrations.
    pub async fn open(path: &Path) -> StoreResult<Self> {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal);
        let pool = SqlitePoolOptions::new().max_connections(4).connect_with(options).await?;
        // A development build shares the installed app's database, so keep a copy before it adds
        // migrations from a branch.
        let backups = cfg!(debug_assertions).then(|| path.with_file_name("backups"));
        Self::migrate(pool, backups.as_deref()).await
    }

    /// A private in-memory database, for tests.
    pub async fn open_in_memory() -> StoreResult<Self> {
        let options = SqliteConnectOptions::new().in_memory(true).foreign_keys(true);
        // One connection: every connection to `:memory:` is its own database.
        let pool = SqlitePoolOptions::new().max_connections(1).connect_with(options).await?;
        Self::migrate(pool, None).await
    }

    /// Run pending migrations, first copying the database into `backups` when there are any.
    async fn migrate(pool: sqlx::SqlitePool, backups: Option<&Path>) -> StoreResult<Self> {
        let mut migrator = sqlx::migrate!("./migrations");
        // Development builds and worktrees share the installed app's database, so it may hold
        // migrations from a branch this build doesn't have. They only ever add tables and columns,
        // so skip them rather than refusing to open the notes.
        migrator.set_ignore_missing(true);
        if let Some(backups) = backups {
            back_up_before_migrating(&pool, &migrator, backups).await?;
        }
        migrator.run(&pool).await?;
        Ok(Self { pool, data_dir: None, merged_speakers: Arc::default() })
    }

    /// Tell the store where the app data directory is, so deleting a note for good also deletes
    /// its recording.
    pub fn with_data_dir(mut self, data_dir: impl Into<PathBuf>) -> Self {
        self.data_dir = Some(Arc::new(data_dir.into()));
        self
    }

    /// The app data directory, when known.
    pub fn data_dir(&self) -> Option<&Path> {
        self.data_dir.as_deref().map(PathBuf::as_path)
    }

    /// The pool, for the modules in this crate.
    pub(crate) fn pool(&self) -> &sqlx::SqlitePool {
        &self.pool
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn backs_up_before_new_migrations_and_skips_unknown_ones() {
        let root = std::env::temp_dir().join(format!("cilica-store-backup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("cilica.db");
        let backups = root.join("backups");
        let migrator = sqlx::migrate!("./migrations");
        let latest = migrator.iter().map(|m| m.version).max().unwrap();

        // A new database has nothing to keep.
        let db = Db::open(&path).await.unwrap();
        assert!(back_up_before_migrating(db.pool(), &migrator, &backups).await.unwrap().is_none());

        // Pretend the newest migration hasn't run: it is pending, so a copy is kept.
        sqlx::query("DELETE FROM _sqlx_migrations WHERE version = ?").bind(latest).execute(db.pool()).await.unwrap();
        let copy = back_up_before_migrating(db.pool(), &migrator, &backups).await.unwrap().unwrap();
        assert!(copy.file_name().unwrap().to_string_lossy().starts_with(&format!("before-migration-{latest:04}-")));
        assert!(copy.metadata().unwrap().len() > 0);

        db.pool().close().await;

        // A migration from another branch that this build doesn't have doesn't stop it opening.
        let other = root.join("other.db");
        let db = Db::open(&other).await.unwrap();
        sqlx::query(
            "INSERT INTO _sqlx_migrations (version, description, installed_on, success, checksum, execution_time) VALUES (9999, 'from a branch', CURRENT_TIMESTAMP, 1, X'00', 0)",
        )
        .execute(db.pool())
        .await
        .unwrap();
        db.pool().close().await;
        let db = Db::open(&other).await.unwrap();
        db.pool().close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn migrations_apply() {
        let db = Db::open_in_memory().await.unwrap();
        let (count,): (i64,) =
            sqlx::query_as("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'notes'").fetch_one(db.pool()).await.unwrap();
        assert_eq!(count, 1);
    }
}
