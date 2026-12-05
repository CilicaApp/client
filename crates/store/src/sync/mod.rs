//! sync_*: what the sync engine (`cilica-sync`) keeps on this computer. Owner: Server agent.
//!
//! - **Capture.** While `sync_state.capturing` is on, triggers on every synced table append the
//!   rows written to `sync_changes`, and every write to a note's document queues its Yjs update in
//!   `sync_doc_outbox` (`docs::store_doc`). Changes applied from the server are written inside a
//!   transaction holding a row in `sync_applying`, which the triggers skip, so nothing echoes back.
//!   Capturing starts when the engine first runs for an account (every existing row is queued
//!   then) and stops on signing out, which empties every table here.
//! - **Records** (`sync_records`): each synced row's server id, the server change it is based on,
//!   and its fields merged with their clocks (the engine's JSON). See [`collections`] for which
//!   tables and columns sync.
//! - **Documents** (`sync_docs`): each note body's place in the server's log.
//! - **Cursors** (`sync_cursors`): where each space's changes were read up to.
//! - **Uploads** (`sync_uploads`): files on their way up, each with the blob id and key its
//!   upload uses until the file's record is saved, so a retry asks for the same blob.

mod apply;
mod collections;
mod shared;
mod uploads;

#[cfg(test)]
mod tests;

use cilica_domain::Id;
use sqlx::{Row, Sqlite, Transaction};

pub use self::apply::{Applied, ApplyReport, RemoteDoc, RemoteRow};
pub use self::collections::{Collection, Fields, LocalRow, PERSONAL_SETTINGS};
pub use self::shared::{NoteShare, SharedDoc, SharedRecord, TranscriptLine, personal_note_fields, shared_note_fields};
pub use self::uploads::PendingUpload;

use self::collections::{Source, read_row, read_settings};
use crate::{Db, StoreResult, codec};

/// Marks SQL built from this module's own constants (table and column names from the collection
/// list, never from records) as safe to run. Values are always bound.
pub(crate) fn safe(sql: String) -> sqlx::AssertSqlSafe<String> {
    sqlx::AssertSqlSafe(sql)
}

/// Queues a note-body update for sync, when capturing.
pub(crate) async fn queue_doc_update(tx: &mut Transaction<'static, Sqlite>, note_id: Id, update: &[u8]) -> StoreResult<()> {
    sqlx::query("INSERT INTO sync_doc_outbox (note_id, update_v2) SELECT ?, ? WHERE (SELECT capturing FROM sync_state) = 1")
        .bind(codec::id(note_id))
        .bind(update)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Saves a record (creating or replacing it) on a connection or inside a transaction.
pub(crate) async fn save_record(executor: impl sqlx::SqliteExecutor<'_>, record: &StoredRecord) -> StoreResult<()> {
    sqlx::query(
        "INSERT INTO sync_records (record_id, collection, local_id, change, state, dirty, pending) VALUES (?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(record_id) DO UPDATE SET change = excluded.change, state = excluded.state, dirty = excluded.dirty, pending = excluded.pending",
    )
    .bind(&record.record_id)
    .bind(&record.collection)
    .bind(&record.local_id)
    .bind(record.change)
    .bind(&record.state)
    .bind(i64::from(record.dirty))
    .bind(i64::from(record.pending))
    .execute(executor)
    .await?;
    Ok(())
}

// ---------- Types ---------- //

/// Whether changes are captured, for which account, and the newest clock.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncState {
    pub capturing: bool,
    /// `"<server address> <account id>"`, or empty.
    pub account: String,
    /// The newest hybrid logical clock issued or seen here.
    pub hlc: String,
}

/// One row written locally since the engine last looked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Change {
    pub seq: i64,
    pub collection: String,
    pub local_id: String,
}

/// A record as the engine keeps it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredRecord {
    /// The id on the server (a UUID).
    pub record_id: String,
    pub collection: String,
    pub local_id: String,
    /// The server change this state is based on; 0 when the server doesn't have it.
    pub change: i64,
    /// The engine's merged state (JSON).
    pub state: String,
    /// Has local changes to send.
    pub dirty: bool,
    /// Came from the server but isn't written here yet.
    pub pending: bool,
}

/// A note body's place in the server's log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DocState {
    pub note_id: Id,
    /// Server updates applied here, up to this sequence number.
    pub applied_seq: i64,
    /// The newest update the server reported.
    pub head_seq: i64,
    /// The server's snapshot covers updates up to here.
    pub snapshot_seq: i64,
    /// The first full upload from this device is done.
    pub uploaded: bool,
    /// The server deleted the body for good.
    pub deleted: bool,
}

impl DocState {
    /// A note the server hasn't said anything about.
    pub fn new(note_id: Id) -> Self {
        Self { note_id, applied_seq: 0, head_seq: 0, snapshot_seq: 0, uploaded: false, deleted: false }
    }
}

/// A note-body update waiting to be sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxUpdate {
    pub seq: i64,
    pub note_id: Id,
    /// v2 Yjs update.
    pub update: Vec<u8>,
}

/// How much is waiting to be sent, for the sync status.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SyncBacklog {
    pub changes: i64,
    pub records: i64,
    pub doc_updates: i64,
    pub docs_to_upload: i64,
}

impl SyncBacklog {
    /// Nothing is waiting.
    pub fn is_empty(&self) -> bool {
        self.changes + self.records + self.doc_updates + self.docs_to_upload == 0
    }
}

/// Every sync table, emptied together.
const TABLES: &[&str] = &["sync_changes", "sync_doc_outbox", "sync_records", "sync_docs", "sync_cursors", "sync_applying", "sync_uploads", "note_shares", "shared_docs", "shared_records"];

/// SQL that is true for a note (`column`) held in a shared space, which the personal space's
/// queries leave to the shared rounds.
const SHARED_NOTE: &str = "EXISTS (SELECT 1 FROM note_shares ns WHERE ns.note_id = {})";

/// `SHARED_NOTE` for a column.
fn shared_note(column: &str) -> String {
    SHARED_NOTE.replace("{}", column)
}

// ---------- State ---------- //

impl Db {
    /// Whether changes are captured, and for which account.
    pub async fn sync_state(&self) -> StoreResult<SyncState> {
        let row = sqlx::query("SELECT capturing, account, hlc FROM sync_state WHERE id = 1").fetch_one(self.pool()).await?;
        Ok(SyncState { capturing: row.try_get::<i64, _>(0)? != 0, account: row.try_get(1)?, hlc: row.try_get(2)? })
    }

    /// Starts capturing changes for `account`. When this computer was syncing another account, or
    /// none, it starts afresh: every sync table is emptied and every synced row is queued as a
    /// change, so the first sync uploads everything (note bodies go up because none is marked
    /// uploaded). Returns whether it started afresh.
    pub async fn sync_start(&self, account: &str) -> StoreResult<bool> {
        let mut tx = self.begin_write().await?;
        let current: String = sqlx::query_scalar("SELECT account FROM sync_state WHERE id = 1").fetch_one(&mut *tx).await?;
        let fresh = current != account;
        if fresh {
            // Forget the other account's sync state
            for table in TABLES {
                sqlx::query(safe(format!("DELETE FROM {table}"))).execute(&mut *tx).await?;
            }
            sqlx::query("UPDATE sync_state SET capturing = 1, account = ?, hlc = '' WHERE id = 1").bind(account).execute(&mut *tx).await?;

            // Queue every row that syncs
            for collection in Collection::all() {
                match &collection.source {
                    Source::Table(spec) => {
                        let only_final = if spec.table == "segments" { " WHERE is_final = 1" } else { "" };
                        sqlx::query(safe(format!("INSERT INTO sync_changes (collection, local_id) SELECT ?, id FROM {}{only_final} ORDER BY rowid", spec.table)))
                            .bind(collection.name)
                            .execute(&mut *tx)
                            .await?;
                    }
                    Source::Settings => {
                        sqlx::query("INSERT INTO sync_changes (collection, local_id) VALUES (?, 'settings')").bind(collection.name).execute(&mut *tx).await?;
                    }
                    Source::Files => {}
                }
            }
        } else {
            sqlx::query("UPDATE sync_state SET capturing = 1 WHERE id = 1").execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(fresh)
    }

    /// Stops capturing and forgets everything about the account's sync (signing out). Local
    /// notes stay as they are; signing in again starts a fresh first sync, which merges.
    pub async fn sync_stop(&self) -> StoreResult<()> {
        let mut tx = self.begin_write().await?;
        for table in TABLES {
            sqlx::query(safe(format!("DELETE FROM {table}"))).execute(&mut *tx).await?;
        }
        sqlx::query("UPDATE sync_state SET capturing = 0, account = '', hlc = '', device = '', device_name = '' WHERE id = 1").execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Records which of the account's devices this computer syncs as, and its name, so new
    /// scheduled tasks run here and tasks know whether they are this computer's to run.
    pub async fn sync_set_device(&self, device_id: &str, name: &str) -> StoreResult<()> {
        sqlx::query("UPDATE sync_state SET device = ?, device_name = ? WHERE id = 1").bind(device_id).bind(name).execute(self.pool()).await?;
        Ok(())
    }

    /// Keeps the newest clock.
    pub async fn sync_set_hlc(&self, hlc: &str) -> StoreResult<()> {
        sqlx::query("UPDATE sync_state SET hlc = ? WHERE id = 1 AND hlc < ?").bind(hlc).bind(hlc).execute(self.pool()).await?;
        Ok(())
    }

    /// Whether anything was written locally that sync hasn't looked at yet. Cheap: the engine
    /// asks often.
    pub async fn sync_has_local_changes(&self) -> StoreResult<bool> {
        Ok(sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM sync_changes) OR EXISTS (SELECT 1 FROM sync_doc_outbox)").fetch_one(self.pool()).await?)
    }

    /// Notes with a recording kept on this computer: (note id, path relative to the data folder).
    pub async fn notes_with_recordings(&self) -> StoreResult<Vec<(Id, String)>> {
        let rows: Vec<(String, String)> = sqlx::query_as("SELECT id, audio_path FROM notes WHERE audio_path IS NOT NULL ORDER BY created_at").fetch_all(self.pool()).await?;
        rows.into_iter().map(|(id, path)| Ok((codec::parse_id(&id)?, path))).collect()
    }

    /// How much is waiting to be sent.
    pub async fn sync_backlog(&self) -> StoreResult<SyncBacklog> {
        let row = sqlx::query(
            "SELECT (SELECT count(*) FROM sync_changes), (SELECT count(*) FROM sync_records WHERE dirty = 1), (SELECT count(*) FROM sync_doc_outbox), \
             (SELECT count(*) FROM note_docs d WHERE NOT EXISTS (SELECT 1 FROM sync_docs s WHERE s.note_id = d.note_id AND (s.uploaded = 1 OR s.deleted = 1)) \
             AND NOT EXISTS (SELECT 1 FROM note_shares ns WHERE ns.note_id = d.note_id))",
        )
        .fetch_one(self.pool())
        .await?;
        Ok(SyncBacklog { changes: row.try_get(0)?, records: row.try_get(1)?, doc_updates: row.try_get(2)?, docs_to_upload: row.try_get(3)? })
    }
}

// ---------- Changes ---------- //

impl Db {
    /// The oldest `limit` local changes.
    pub async fn sync_changes(&self, limit: u32) -> StoreResult<Vec<Change>> {
        let rows = sqlx::query("SELECT seq, collection, local_id FROM sync_changes ORDER BY seq LIMIT ?").bind(i64::from(limit)).fetch_all(self.pool()).await?;
        rows.iter().map(|row| Ok(Change { seq: row.try_get(0)?, collection: row.try_get(1)?, local_id: row.try_get(2)? })).collect()
    }

    /// Forgets changes up to and including `seq`, once the engine has recorded them.
    pub async fn sync_drop_changes(&self, seq: i64) -> StoreResult<()> {
        sqlx::query("DELETE FROM sync_changes WHERE seq <= ?").bind(seq).execute(self.pool()).await?;
        Ok(())
    }

    /// A synced row as it is now: its fields, or `None` when it's gone (or isn't a row).
    pub async fn sync_read_local(&self, collection: &str, local_id: &str) -> StoreResult<Option<LocalRow>> {
        let Some(collection) = Collection::named(collection) else { return Ok(None) };
        let mut tx = self.pool().begin().await?;
        let row = match &collection.source {
            Source::Table(spec) => read_row(&mut tx, spec, local_id).await?,
            Source::Settings => Some(read_settings(&mut tx).await?),
            Source::Files => None,
        };
        tx.commit().await?;
        Ok(row)
    }
}

// ---------- Records ---------- //

/// Columns of `sync_records`, in [`record_from_row`]'s order.
const RECORD_COLUMNS: &str = "record_id, collection, local_id, change, state, dirty, pending";

/// A `sync_records` row.
fn record_from_row(row: &sqlx::sqlite::SqliteRow) -> StoreResult<StoredRecord> {
    Ok(StoredRecord {
        record_id: row.try_get(0)?,
        collection: row.try_get(1)?,
        local_id: row.try_get(2)?,
        change: row.try_get(3)?,
        state: row.try_get(4)?,
        dirty: row.try_get::<i64, _>(5)? != 0,
        pending: row.try_get::<i64, _>(6)? != 0,
    })
}

impl Db {
    /// The record for a local row, if sync knows it.
    pub async fn sync_record(&self, collection: &str, local_id: &str) -> StoreResult<Option<StoredRecord>> {
        let row = sqlx::query(safe(format!("SELECT {RECORD_COLUMNS} FROM sync_records WHERE collection = ? AND local_id = ?")))
            .bind(collection)
            .bind(local_id)
            .fetch_optional(self.pool())
            .await?;
        row.as_ref().map(record_from_row).transpose()
    }

    /// The record with this server id, if sync knows it.
    pub async fn sync_record_by_id(&self, record_id: &str) -> StoreResult<Option<StoredRecord>> {
        let row = sqlx::query(safe(format!("SELECT {RECORD_COLUMNS} FROM sync_records WHERE record_id = ?"))).bind(record_id).fetch_optional(self.pool()).await?;
        row.as_ref().map(record_from_row).transpose()
    }

    /// Saves a record (creating or replacing it).
    pub async fn sync_save_record(&self, record: &StoredRecord) -> StoreResult<()> {
        save_record(self.pool(), record).await
    }

    /// Forgets a record (one deleted before it ever reached the server).
    pub async fn sync_forget_record(&self, record_id: &str) -> StoreResult<()> {
        sqlx::query("DELETE FROM sync_records WHERE record_id = ?").bind(record_id).execute(self.pool()).await?;
        Ok(())
    }

    /// Up to `limit` records with local changes to send, parents' collections first.
    pub async fn sync_dirty_records(&self, limit: u32) -> StoreResult<Vec<StoredRecord>> {
        let rows = sqlx::query(safe(format!("SELECT {RECORD_COLUMNS} FROM sync_records WHERE dirty = 1 ORDER BY rowid LIMIT ?")))
            .bind(i64::from(limit))
            .fetch_all(self.pool())
            .await?;
        let mut records = rows.iter().map(record_from_row).collect::<StoreResult<Vec<_>>>()?;
        records.sort_by_key(|record| Collection::named(&record.collection).map_or(u8::MAX, |c| c.rank));
        Ok(records)
    }

    /// Records from the server not written here yet.
    pub async fn sync_pending_records(&self) -> StoreResult<Vec<StoredRecord>> {
        let rows = sqlx::query(safe(format!("SELECT {RECORD_COLUMNS} FROM sync_records WHERE pending = 1 ORDER BY rowid"))).fetch_all(self.pool()).await?;
        rows.iter().map(record_from_row).collect()
    }

    /// Every record of one collection (attachments and recordings, which the engine keeps as files).
    pub async fn sync_records_in(&self, collection: &str) -> StoreResult<Vec<StoredRecord>> {
        let rows = sqlx::query(safe(format!("SELECT {RECORD_COLUMNS} FROM sync_records WHERE collection = ? ORDER BY rowid"))).bind(collection).fetch_all(self.pool()).await?;
        rows.iter().map(record_from_row).collect()
    }
}

// ---------- Documents ---------- //

/// A `sync_docs` row.
fn doc_from_row(row: &sqlx::sqlite::SqliteRow) -> StoreResult<DocState> {
    Ok(DocState {
        note_id: codec::parse_id(&row.try_get::<String, _>(0)?)?,
        applied_seq: row.try_get(1)?,
        head_seq: row.try_get(2)?,
        snapshot_seq: row.try_get(3)?,
        uploaded: row.try_get::<i64, _>(4)? != 0,
        deleted: row.try_get::<i64, _>(5)? != 0,
    })
}

impl Db {
    /// A note body's place in the server's log, if the server has said anything about it.
    pub async fn sync_doc(&self, note_id: Id) -> StoreResult<Option<DocState>> {
        let row = sqlx::query("SELECT note_id, applied_seq, head_seq, snapshot_seq, uploaded, deleted FROM sync_docs WHERE note_id = ?")
            .bind(codec::id(note_id))
            .fetch_optional(self.pool())
            .await?;
        row.as_ref().map(doc_from_row).transpose()
    }

    /// Saves a note body's place in the log.
    pub async fn sync_save_doc(&self, doc: &DocState) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO sync_docs (note_id, applied_seq, head_seq, snapshot_seq, uploaded, deleted) VALUES (?, ?, ?, ?, ?, ?) \
             ON CONFLICT(note_id) DO UPDATE SET applied_seq = excluded.applied_seq, head_seq = excluded.head_seq, snapshot_seq = excluded.snapshot_seq, \
             uploaded = excluded.uploaded, deleted = excluded.deleted",
        )
        .bind(codec::id(doc.note_id))
        .bind(doc.applied_seq)
        .bind(doc.head_seq)
        .bind(doc.snapshot_seq)
        .bind(i64::from(doc.uploaded))
        .bind(i64::from(doc.deleted))
        .execute(self.pool())
        .await?;
        Ok(())
    }

    /// Notes whose bodies the server has newer updates for than this device applied (bodies that
    /// arrived before their note, or whose download was interrupted).
    pub async fn sync_docs_behind(&self) -> StoreResult<Vec<DocState>> {
        let rows = sqlx::query(safe(format!(
            "SELECT s.note_id, s.applied_seq, s.head_seq, s.snapshot_seq, s.uploaded, s.deleted FROM sync_docs s \
             WHERE s.deleted = 0 AND s.head_seq > s.applied_seq AND EXISTS (SELECT 1 FROM notes n WHERE n.id = s.note_id) AND NOT {} ORDER BY s.rowid",
            shared_note("s.note_id")
        )))
        .fetch_all(self.pool())
        .await?;
        rows.iter().map(doc_from_row).collect()
    }

    /// Notes whose server logs have grown `threshold` updates past their snapshot and that this
    /// computer has applied in full: ready to fold into a new snapshot.
    pub async fn sync_docs_to_compact(&self, threshold: i64) -> StoreResult<Vec<DocState>> {
        let rows = sqlx::query(safe(format!(
            "SELECT note_id, applied_seq, head_seq, snapshot_seq, uploaded, deleted FROM sync_docs \
             WHERE deleted = 0 AND uploaded = 1 AND applied_seq = head_seq AND head_seq - snapshot_seq >= ? AND NOT {} ORDER BY rowid LIMIT 50",
            shared_note("note_id")
        )))
        .bind(threshold)
        .fetch_all(self.pool())
        .await?;
        rows.iter().map(doc_from_row).collect()
    }

    /// Up to `limit` notes whose bodies this device hasn't uploaded in full yet.
    pub async fn sync_docs_to_upload(&self, limit: u32) -> StoreResult<Vec<Id>> {
        let ids: Vec<String> = sqlx::query_scalar(safe(format!(
            "SELECT d.note_id FROM note_docs d WHERE NOT EXISTS (SELECT 1 FROM sync_docs s WHERE s.note_id = d.note_id AND (s.uploaded = 1 OR s.deleted = 1)) \
             AND NOT {} ORDER BY d.rowid LIMIT ?",
            shared_note("d.note_id")
        )))
        .bind(i64::from(limit))
        .fetch_all(self.pool())
        .await?;
        ids.iter().map(|id| codec::parse_id(id)).collect()
    }

    /// Up to `limit` queued note-body updates of personal notes, oldest first.
    pub async fn sync_outbox(&self, limit: u32) -> StoreResult<Vec<OutboxUpdate>> {
        let sql = format!("SELECT seq, note_id, update_v2 FROM sync_doc_outbox o WHERE NOT {} ORDER BY seq LIMIT ?", shared_note("o.note_id"));
        let rows = sqlx::query(safe(sql)).bind(i64::from(limit)).fetch_all(self.pool()).await?;
        rows.iter().map(|row| Ok(OutboxUpdate { seq: row.try_get(0)?, note_id: codec::parse_id(&row.try_get::<String, _>(1)?)?, update: row.try_get(2)? })).collect()
    }

    /// The newest queued update for a note, if any.
    pub async fn sync_outbox_last(&self, note_id: Id) -> StoreResult<Option<i64>> {
        Ok(sqlx::query_scalar("SELECT max(seq) FROM sync_doc_outbox WHERE note_id = ?").bind(codec::id(note_id)).fetch_one(self.pool()).await?)
    }

    /// Drops a note's queued updates up to and including `seq` (sent, or covered by a full upload).
    pub async fn sync_drop_outbox(&self, note_id: Id, seq: i64) -> StoreResult<()> {
        sqlx::query("DELETE FROM sync_doc_outbox WHERE note_id = ? AND seq <= ?").bind(codec::id(note_id)).bind(seq).execute(self.pool()).await?;
        Ok(())
    }

    /// A note's whole document as a v2 update, if it has one.
    pub async fn note_doc_state(&self, note_id: Id) -> StoreResult<Option<Vec<u8>>> {
        crate::docs::fetch_state(self.pool(), note_id).await
    }
}

// ---------- Cursors ---------- //

impl Db {
    /// Where a space's changes were read up to (0 before the first pull).
    pub async fn sync_cursor(&self, space_id: &str) -> StoreResult<i64> {
        Ok(sqlx::query_scalar::<_, i64>("SELECT cursor FROM sync_cursors WHERE space_id = ?").bind(space_id).fetch_optional(self.pool()).await?.unwrap_or(0))
    }

    /// Moves a space's cursor.
    pub async fn sync_set_cursor(&self, space_id: &str, cursor: i64) -> StoreResult<()> {
        sqlx::query("INSERT INTO sync_cursors (space_id, cursor) VALUES (?, ?) ON CONFLICT(space_id) DO UPDATE SET cursor = excluded.cursor")
            .bind(space_id)
            .bind(cursor)
            .execute(self.pool())
            .await?;
        Ok(())
    }
}
