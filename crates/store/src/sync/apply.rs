//! Writing what came from the server: records into their tables, and note-body updates into
//! their documents. Everything here runs inside a transaction holding a `sync_applying` row, so
//! the capture triggers don't send it back.

use std::collections::BTreeSet;

use cilica_domain::{Author, DataScope, Id, NoteKind, now, properties};
use cilica_notedoc::NoteDoc;
use serde_json::Value;
use sqlx::{Sqlite, Transaction};

use super::collections::{Collection, Fields, PROPERTIES, Source, TableSpec, write_row, write_settings};
use crate::docs::{DocWrite, fetch_state, store_doc, with_properties};
use crate::gists::sync_gist;
use crate::notes::{aliases_column, changed_a_lot, fetch_note, fts_set_text, insert_version, reindex_in, snippet_from_markdown};
use super::safe;
use crate::{Db, StoreError, StoreResult, codec};

// ---------- Types ---------- //

/// One record from the server, merged: the row's fields, or `None` when it was deleted.
#[derive(Debug, Clone, PartialEq)]
pub struct RemoteRow {
    pub collection: String,
    pub local_id: String,
    pub fields: Option<Fields>,
}

/// What became of one record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Applied {
    /// Written (or nothing to write here).
    Done,
    /// Waits for a row it points at (its note, person or speaker) to arrive.
    Deferred,
    /// The row has a local change the engine hasn't recorded yet; record it, then try again.
    Busy,
    /// A collection this version doesn't know, or values it can't store: kept, not written.
    Skipped,
}

/// What applying a batch did, for the UI.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ApplyReport {
    /// One per record, in order.
    pub outcomes: Vec<Applied>,
    /// Lists to refetch.
    pub scopes: Vec<DataScope>,
    /// Notes whose content changed (their transcript, title or properties).
    pub notes: Vec<Id>,
    /// The personal settings changed.
    pub settings_changed: bool,
}

/// What applying a note-body update from the server did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteDoc {
    /// The note isn't here (yet).
    MissingNote,
    /// The document already had all of it.
    Unchanged,
    /// The document and its Markdown changed; `body_md` is the new body.
    Changed { body_md: String },
}

// ---------- Records ---------- //

impl Db {
    /// Writes records from the server, parents first, each on its own so one that can't be
    /// written yet (its note hasn't arrived) doesn't hold up the rest. A row with a local change
    /// the engine hasn't recorded is left alone ([`Applied::Busy`]), so a merge never overwrites
    /// typing it hasn't seen.
    pub async fn sync_apply(&self, rows: &[RemoteRow]) -> StoreResult<ApplyReport> {
        let mut report = ApplyReport { outcomes: vec![Applied::Done; rows.len()], ..ApplyReport::default() };
        let mut order: Vec<usize> = (0..rows.len()).collect();
        order.sort_by_key(|&i| Collection::named(&rows[i].collection).map_or(u8::MAX, |c| c.rank));

        let mut tx = self.begin_write().await?;
        sqlx::query("INSERT OR IGNORE INTO sync_applying (id) VALUES (1)").execute(&mut *tx).await?;
        let mut work = Work::default();
        for i in order {
            report.outcomes[i] = apply_one(&mut tx, &rows[i], &mut work).await?;
        }

        // Search rows for every note whose title, properties or transcript changed
        for note_id in &work.reindex {
            if exists(&mut tx, "notes", &codec::id(*note_id)).await? {
                reindex_in(&mut tx, *note_id).await?;
            }
        }
        sqlx::query("DELETE FROM sync_applying").execute(&mut *tx).await?;
        tx.commit().await?;

        // Recordings of notes deleted for good go after the commit
        for path in work.recordings {
            self.remove_recording(&path).await;
        }
        report.scopes = work.scopes;
        report.notes = work.notes.into_iter().collect();
        report.settings_changed = work.settings;
        Ok(report)
    }
}

/// What a batch touched, gathered as it goes.
#[derive(Default)]
struct Work {
    scopes: Vec<DataScope>,
    notes: BTreeSet<Id>,
    reindex: BTreeSet<Id>,
    recordings: Vec<String>,
    settings: bool,
}

impl Work {
    /// Adds a list to refetch, once.
    fn add_scope(&mut self, scope: DataScope) {
        if !self.scopes.contains(&scope) {
            self.scopes.push(scope);
        }
    }
}

/// Applies one record inside a savepoint, so a failure undoes only it.
async fn apply_one(tx: &mut Transaction<'static, Sqlite>, row: &RemoteRow, work: &mut Work) -> StoreResult<Applied> {
    let Some(collection) = Collection::named(&row.collection) else { return Ok(Applied::Skipped) };
    let spec = match &collection.source {
        Source::Files => return Ok(Applied::Done),
        Source::Settings => {
            if let Some(fields) = &row.fields {
                work.settings |= write_settings(tx, fields).await?;
            }
            return Ok(Applied::Done);
        }
        Source::Table(spec) => spec,
    };

    // A local change not yet recorded wins the race: the engine records it, merges, comes back
    let busy: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM sync_changes WHERE collection = ? AND local_id = ?)")
        .bind(collection.name)
        .bind(&row.local_id)
        .fetch_one(&mut **tx)
        .await?;
    if busy {
        return Ok(Applied::Busy);
    }

    sqlx::query("SAVEPOINT sync_row").execute(&mut **tx).await?;
    let note = note_of(tx, spec, &row.local_id).await?;
    let result = match &row.fields {
        Some(fields) => upsert(tx, collection, spec, &row.local_id, fields).await,
        None => remove(tx, spec, &row.local_id, work).await,
    };
    let outcome = match result {
        Ok(()) => Applied::Done,
        Err(StoreError::Sql(sqlx::Error::Database(error))) if error.message().contains("FOREIGN KEY") => Applied::Deferred,
        Err(StoreError::Sql(sqlx::Error::Database(error))) if error.message().contains("NOT NULL") || error.message().contains("CHECK") => {
            tracing::warn!(collection = collection.name, "a synced record is missing values this version needs; kept, not written");
            Applied::Skipped
        }
        Err(StoreError::Invalid(_)) => Applied::Skipped,
        Err(error) => return Err(error),
    };
    if outcome == Applied::Done {
        sqlx::query("RELEASE sync_row").execute(&mut **tx).await?;
    } else {
        sqlx::query("ROLLBACK TO sync_row").execute(&mut **tx).await?;
        sqlx::query("RELEASE sync_row").execute(&mut **tx).await?;
        return Ok(outcome);
    }

    // Note what changed for the UI and the search rows
    if let Some(scope) = collection.scope {
        work.add_scope(scope);
    }
    let note = note.or(match (&row.fields, spec.note_column) {
        (Some(fields), Some(column)) if column != "id" => fields.get(column).and_then(Value::as_str).and_then(|id| Id::parse_str(id).ok()),
        _ => None,
    });
    if let Some(note) = note {
        work.notes.insert(note);
        work.reindex.insert(note);
    }
    if spec.table == "notes" {
        work.add_scope(DataScope::Trash);
    }
    Ok(Applied::Done)
}

/// The note a row belongs to, read before it changes (a deleted segment still names its note).
async fn note_of(tx: &mut Transaction<'static, Sqlite>, spec: &TableSpec, local_id: &str) -> StoreResult<Option<Id>> {
    let Some(column) = spec.note_column else { return Ok(None) };
    if column == "id" {
        return Ok(Id::parse_str(local_id).ok());
    }
    let id: Option<Option<String>> =
        sqlx::query_scalar(safe(format!("SELECT {column} FROM {} WHERE id = ?", spec.table))).bind(local_id).fetch_optional(&mut **tx).await?;
    Ok(id.flatten().and_then(|id| Id::parse_str(&id).ok()))
}

/// Whether `table` has a row with this id.
async fn exists(tx: &mut Transaction<'static, Sqlite>, table: &str, id: &str) -> StoreResult<bool> {
    Ok(sqlx::query_scalar(safe(format!("SELECT EXISTS (SELECT 1 FROM {table} WHERE id = ?)"))).bind(id).fetch_one(&mut **tx).await?)
}

/// Writes a row from its fields, settling which device's "You" or default task is kept first.
async fn upsert(tx: &mut Transaction<'static, Sqlite>, collection: &Collection, spec: &TableSpec, local_id: &str, fields: &Fields) -> StoreResult<()> {
    let mut fields = fields.clone();
    if let Some(column) = spec.singleton
        && fields.get(column).and_then(Value::as_i64) == Some(1)
    {
        settle_singleton(tx, collection, spec, column, local_id, &mut fields).await?;
    }
    write_row(tx, spec, local_id, &fields).await?;
    if spec.table == "notes" {
        write_note_properties(tx, local_id, &fields).await?;
    }
    Ok(())
}

/// Two devices each made their own "You" (or default task) before they first synced. Both keep
/// the one with the lower id: when that is the incoming one, the local one's speakers, samples
/// and runs move over to it and it goes (the change is sent like any local edit); otherwise the
/// incoming one is written as an ordinary row until its own device does the same.
async fn settle_singleton(tx: &mut Transaction<'static, Sqlite>, collection: &Collection, spec: &TableSpec, column: &str, incoming: &str, fields: &mut Fields) -> StoreResult<()> {
    let local: Option<String> =
        sqlx::query_scalar(safe(format!("SELECT id FROM {} WHERE {column} = 1 AND id != ?", spec.table))).bind(incoming).fetch_optional(&mut **tx).await?;
    let Some(local) = local else { return Ok(()) };
    if local.as_str() < incoming {
        fields.insert(column.to_string(), Value::from(0));
        return Ok(());
    }

    // Make room for the incoming one, then move everything that points at the local one
    sqlx::query(safe(format!("UPDATE {} SET {column} = 0 WHERE id = ?", spec.table))).bind(&local).execute(&mut **tx).await?;
    write_row(tx, spec, incoming, fields).await?;
    let references: &[(&str, &str, &str)] = match collection.name {
        "person" => &[("speakers", "person_id", "speaker"), ("speakers", "guessed_person_id", "speaker"), ("voice_samples", "person_id", "voice_sample")],
        "task" => &[("task_runs", "task_id", "task_run")],
        _ => &[],
    };
    for (table, column, child) in references {
        // These are local edits: record them for sync by hand, as the triggers are off here
        sqlx::query(safe(format!("INSERT INTO sync_changes (collection, local_id) SELECT ?, id FROM {table} WHERE {column} = ?")))
            .bind(child)
            .bind(&local)
            .execute(&mut **tx)
            .await?;
        sqlx::query(safe(format!("UPDATE {table} SET {column} = ? WHERE {column} = ?"))).bind(incoming).bind(&local).execute(&mut **tx).await?;
    }
    sqlx::query(safe(format!("DELETE FROM {} WHERE id = ?", spec.table))).bind(&local).execute(&mut **tx).await?;
    sqlx::query("INSERT INTO sync_changes (collection, local_id) VALUES (?, ?)").bind(collection.name).bind(&local).execute(&mut **tx).await?;
    tracing::info!(collection = collection.name, "kept the account's existing one of a row each device makes for itself");
    Ok(())
}

/// Puts a note's synced properties on top of its body, when they changed.
async fn write_note_properties(tx: &mut Transaction<'static, Sqlite>, local_id: &str, fields: &Fields) -> StoreResult<()> {
    let Some(wanted) = fields.get(PROPERTIES) else { return Ok(()) };
    let wanted = wanted.as_str().filter(|yaml| !yaml.trim().is_empty());
    let body: String = sqlx::query_scalar("SELECT body_md FROM notes WHERE id = ?").bind(local_id).fetch_one(&mut **tx).await?;
    let (current, text) = properties::split(&body);
    if current == wanted {
        return Ok(());
    }
    let body_md = with_properties(wanted, text);
    sqlx::query("UPDATE notes SET body_md = ?, aliases = ? WHERE id = ?").bind(&body_md).bind(aliases_column(&body_md)).bind(local_id).execute(&mut **tx).await?;
    // A `description` property is the note's gist
    if let Ok(id) = Id::parse_str(local_id) {
        sync_gist(tx, id, &body, &body_md).await?;
    }
    Ok(())
}

/// Deletes a row that was deleted on another device. A note's search row goes with it, and its
/// recording after the commit.
async fn remove(tx: &mut Transaction<'static, Sqlite>, spec: &TableSpec, local_id: &str, work: &mut Work) -> StoreResult<()> {
    if spec.table == "notes" {
        let audio: Option<Option<String>> = sqlx::query_scalar("SELECT audio_path FROM notes WHERE id = ?").bind(local_id).fetch_optional(&mut **tx).await?;
        work.recordings.extend(audio.flatten());
        sqlx::query("DELETE FROM notes_fts WHERE note_id = ?").bind(local_id).execute(&mut **tx).await?;
    }
    sqlx::query(safe(format!("DELETE FROM {} WHERE id = ?", spec.table))).bind(local_id).execute(&mut **tx).await?;
    Ok(())
}

// ---------- Note bodies ---------- //

impl Db {
    /// Applies note-body updates (v2) from the server to the note's document and derives its
    /// body, keeping the note's properties, snippet rules and search rows as a typed save would.
    /// It doesn't move `updated_at` (the note's record carries that) and isn't queued to send back.
    /// A body that changed a lot in one go keeps what it said before as a version.
    pub async fn apply_remote_doc(&self, note_id: Id, updates: &[Vec<u8>]) -> StoreResult<RemoteDoc> {
        let client_id = self.doc_client_id().await?;
        let mut tx = self.begin_write().await?;
        let Ok(note) = fetch_note(&mut *tx, note_id).await else {
            tx.commit().await?;
            return Ok(RemoteDoc::MissingNote);
        };
        sqlx::query("INSERT OR IGNORE INTO sync_applying (id) VALUES (1)").execute(&mut *tx).await?;

        // Merge the updates into the document; a note that arrived without one starts empty
        let doc = match fetch_state(&mut *tx, note_id).await? {
            Some(state) => NoteDoc::load(&state, client_id)?,
            None => NoteDoc::with_client_id(client_id),
        };
        let changed = {
            let changes = doc.track_changes()?;
            for update in updates {
                doc.apply_update_v2(update)?;
            }
            changes.any()
        };
        if !changed {
            sqlx::query("DELETE FROM sync_applying").execute(&mut *tx).await?;
            tx.commit().await?;
            return Ok(RemoteDoc::Unchanged);
        }

        // Derive the body, properties on top
        let body_md = with_properties(properties::split(&note.body_md).0, &doc.to_markdown()?);
        if body_md != note.body_md {
            if !note.body_md.trim().is_empty() && changed_a_lot(&note.body_md, &body_md) {
                insert_version(&mut tx, &note, Author::User, None, now()).await?;
            }
            let snippet = match note.kind {
                NoteKind::Manual => snippet_from_markdown(&body_md),
                NoteKind::Meeting if note.snippet.trim().is_empty() => snippet_from_markdown(&body_md),
                NoteKind::Meeting => note.snippet.clone(),
            };
            sqlx::query("UPDATE notes SET body_md = ?, aliases = ?, snippet = ? WHERE id = ?")
                .bind(&body_md)
                .bind(aliases_column(&body_md))
                .bind(&snippet)
                .bind(codec::id(note_id))
                .execute(&mut *tx)
                .await?;
            fts_set_text(&mut tx, note_id, &note.title, &body_md).await?;
            sync_gist(&mut tx, note_id, &note.body_md, &body_md).await?;
        }
        store_doc(&mut tx, note_id, &doc, DocWrite::Synced).await?;
        sqlx::query("DELETE FROM sync_applying").execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(RemoteDoc::Changed { body_md })
    }
}
