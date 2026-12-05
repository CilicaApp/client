//! Shared notes on this computer (docs/architecture.md › Sharing): which shared spaces the
//! account is in and the note each holds, each shared body's place in its space's log, the records
//! kept for shared spaces, and the transcript as others see it (speaker names as plain text, no
//! links to Saved people or voiceprints).

use cilica_domain::{Id, Timestamp};
use serde::{Deserialize, Serialize};
use sqlx::Row;

use super::collections::Fields;
use super::safe;
use crate::{Db, StoreResult, codec};

// ---------- Types ---------- //

/// A shared space the account is in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteShare {
    pub space_id: String,
    /// The note it holds, once that has arrived here.
    pub note_id: Option<Id>,
    /// 1 viewer, 2 editor, 3 owner.
    pub role: u8,
    pub owner_id: String,
    pub owner_name: String,
    /// The owner's computer hasn't shared the key with this account yet.
    pub waiting: bool,
    pub shared_at: Timestamp,
}

/// A shared note body's place in its space's log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedDoc {
    pub note_id: Id,
    pub space_id: String,
    pub applied_seq: i64,
    pub head_seq: i64,
    /// This device sent the whole body (when it shared the note).
    pub uploaded: bool,
}

/// A record in a shared space.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedRecord {
    pub space_id: String,
    pub record_id: String,
    pub collection: String,
    pub local_id: String,
    pub change: i64,
    /// The engine's merged state (JSON).
    pub state: String,
    pub dirty: bool,
}

/// One final transcript line as people in a shared note see it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptLine {
    pub start_ms: i64,
    pub end_ms: i64,
    /// `mic` or `system`.
    pub channel: String,
    /// The speaker's name as text, or empty.
    pub speaker: String,
    pub color_index: i64,
    pub text: String,
}

/// The note fields that are the note's own and go to everyone in it. Its category, order and
/// whether it's in the Trash are each person's own; so is where it was imported from.
pub const SHARED_NOTE_FIELDS: &[&str] =
    &["title", "kind", "meeting_app", "started_at", "ended_at", "duration_ms", "created_at", "updated_at", "quotes_json", "transcript_timed", "speaker_detection", "snippet", "properties"];

/// Keeps only the shared fields of a note's record.
pub fn shared_note_fields(fields: &Fields) -> Fields {
    fields.iter().filter(|(name, _)| SHARED_NOTE_FIELDS.contains(&name.as_str())).map(|(name, value)| (name.clone(), value.clone())).collect()
}

/// Drops the shared fields of a note's record, leaving what's each person's own.
pub fn personal_note_fields(fields: &Fields) -> Fields {
    fields.iter().filter(|(name, _)| !SHARED_NOTE_FIELDS.contains(&name.as_str())).map(|(name, value)| (name.clone(), value.clone())).collect()
}

// ---------- Spaces ---------- //

/// A `note_shares` row.
fn share_from_row(row: &sqlx::sqlite::SqliteRow) -> StoreResult<NoteShare> {
    let note: Option<String> = row.try_get(1)?;
    Ok(NoteShare {
        space_id: row.try_get(0)?,
        note_id: note.map(|id| codec::parse_id(&id)).transpose()?,
        role: u8::try_from(row.try_get::<i64, _>(2)?).unwrap_or(1),
        owner_id: row.try_get(3)?,
        owner_name: row.try_get(4)?,
        waiting: row.try_get::<i64, _>(5)? != 0,
        shared_at: codec::parse_ts(&row.try_get::<String, _>(6)?)?,
    })
}

/// Columns of `note_shares`, in [`share_from_row`]'s order.
const SHARE_COLUMNS: &str = "space_id, note_id, role, owner_id, owner_name, waiting, shared_at";

impl Db {
    /// Every shared space the account is in.
    pub async fn shared_spaces(&self) -> StoreResult<Vec<NoteShare>> {
        let rows = sqlx::query(safe(format!("SELECT {SHARE_COLUMNS} FROM note_shares ORDER BY shared_at"))).fetch_all(self.pool()).await?;
        rows.iter().map(share_from_row).collect()
    }

    /// The shared space a note is in, if it's shared.
    pub async fn share_for_note(&self, note_id: Id) -> StoreResult<Option<NoteShare>> {
        let row = sqlx::query(safe(format!("SELECT {SHARE_COLUMNS} FROM note_shares WHERE note_id = ?"))).bind(codec::id(note_id)).fetch_optional(self.pool()).await?;
        row.as_ref().map(share_from_row).transpose()
    }

    /// Saves a shared space as the server lists it, keeping the note it holds once known.
    pub async fn save_share(&self, share: &NoteShare) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO note_shares (space_id, note_id, role, owner_id, owner_name, waiting, shared_at) VALUES (?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT(space_id) DO UPDATE SET note_id = coalesce(excluded.note_id, note_shares.note_id), role = excluded.role, owner_id = excluded.owner_id, \
             owner_name = excluded.owner_name, waiting = excluded.waiting, shared_at = excluded.shared_at",
        )
        .bind(&share.space_id)
        .bind(share.note_id.map(codec::id))
        .bind(i64::from(share.role))
        .bind(&share.owner_id)
        .bind(&share.owner_name)
        .bind(i64::from(share.waiting))
        .bind(codec::ts(share.shared_at))
        .execute(self.pool())
        .await?;
        Ok(())
    }

    /// Forgets a shared space and what sync kept for it. The note itself is left to the caller.
    pub async fn forget_share(&self, space_id: &str) -> StoreResult<()> {
        let mut tx = self.begin_write().await?;
        sqlx::query("DELETE FROM shared_records WHERE space_id = ?").bind(space_id).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM shared_docs WHERE space_id = ?").bind(space_id).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM note_shares WHERE space_id = ?").bind(space_id).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Takes a shared note off this computer once access to it ended (removed, or the owner
    /// stopped sharing): the note with everything kept for it (body, title and details, versions,
    /// transcript, links, search entries and any recording), its queued edits, then what sync kept
    /// for its space. Returns the note's title when it was here. Done in that order, so a step
    /// that fails runs again on the next round. Capture stays on: this account's other devices
    /// drop their own fields for the note too.
    pub async fn remove_shared_note(&self, space_id: &str, note_id: Option<Id>) -> StoreResult<Option<String>> {
        let mut title = None;
        if let Some(note) = note_id {
            title = sqlx::query_scalar::<_, String>("SELECT title FROM notes WHERE id = ?").bind(codec::id(note)).fetch_optional(self.pool()).await?;
            self.delete_notes(&[note]).await?;
            sqlx::query("DELETE FROM sync_doc_outbox WHERE note_id = ?").bind(codec::id(note)).execute(self.pool()).await?;
        }
        self.forget_share(space_id).await?;
        Ok(title)
    }

    // ---------- Bodies ---------- //

    /// A shared note body's place in its space's log.
    pub async fn shared_doc(&self, note_id: Id) -> StoreResult<Option<SharedDoc>> {
        let row = sqlx::query("SELECT note_id, space_id, applied_seq, head_seq, uploaded FROM shared_docs WHERE note_id = ?").bind(codec::id(note_id)).fetch_optional(self.pool()).await?;
        row.map(|row| {
            Ok(SharedDoc {
                note_id: codec::parse_id(&row.try_get::<String, _>(0)?)?,
                space_id: row.try_get(1)?,
                applied_seq: row.try_get(2)?,
                head_seq: row.try_get(3)?,
                uploaded: row.try_get::<i64, _>(4)? != 0,
            })
        })
        .transpose()
    }

    /// Saves a shared note body's place in the log.
    pub async fn save_shared_doc(&self, doc: &SharedDoc) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO shared_docs (note_id, space_id, applied_seq, head_seq, uploaded) VALUES (?, ?, ?, ?, ?) \
             ON CONFLICT(note_id) DO UPDATE SET space_id = excluded.space_id, applied_seq = excluded.applied_seq, head_seq = excluded.head_seq, uploaded = excluded.uploaded",
        )
        .bind(codec::id(doc.note_id))
        .bind(&doc.space_id)
        .bind(doc.applied_seq)
        .bind(doc.head_seq)
        .bind(i64::from(doc.uploaded))
        .execute(self.pool())
        .await?;
        Ok(())
    }

    /// Queued updates for one note, oldest first: (seq, v2 update).
    pub async fn note_outbox(&self, note_id: Id) -> StoreResult<Vec<(i64, Vec<u8>)>> {
        let rows = sqlx::query("SELECT seq, update_v2 FROM sync_doc_outbox WHERE note_id = ? ORDER BY seq LIMIT 500").bind(codec::id(note_id)).fetch_all(self.pool()).await?;
        rows.iter().map(|row| Ok((row.try_get(0)?, row.try_get(1)?))).collect()
    }

    // ---------- Records ---------- //

    /// A record in a shared space by its local name.
    pub async fn shared_record(&self, space_id: &str, collection: &str, local_id: &str) -> StoreResult<Option<SharedRecord>> {
        let row = sqlx::query("SELECT space_id, record_id, collection, local_id, change, state, dirty FROM shared_records WHERE space_id = ? AND collection = ? AND local_id = ?")
            .bind(space_id)
            .bind(collection)
            .bind(local_id)
            .fetch_optional(self.pool())
            .await?;
        row.map(|row| {
            Ok(SharedRecord {
                space_id: row.try_get(0)?,
                record_id: row.try_get(1)?,
                collection: row.try_get(2)?,
                local_id: row.try_get(3)?,
                change: row.try_get(4)?,
                state: row.try_get(5)?,
                dirty: row.try_get::<i64, _>(6)? != 0,
            })
        })
        .transpose()
    }

    /// The change a shared space's record was last taken in at, by its server id.
    pub async fn shared_record_change(&self, space_id: &str, record_id: &str) -> StoreResult<Option<i64>> {
        Ok(sqlx::query_scalar("SELECT change FROM shared_records WHERE space_id = ? AND record_id = ?").bind(space_id).bind(record_id).fetch_optional(self.pool()).await?)
    }

    /// Saves a record in a shared space.
    pub async fn save_shared_record(&self, record: &SharedRecord) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO shared_records (space_id, record_id, collection, local_id, change, state, dirty) VALUES (?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT(space_id, record_id) DO UPDATE SET change = excluded.change, state = excluded.state, dirty = excluded.dirty",
        )
        .bind(&record.space_id)
        .bind(&record.record_id)
        .bind(&record.collection)
        .bind(&record.local_id)
        .bind(record.change)
        .bind(&record.state)
        .bind(i64::from(record.dirty))
        .execute(self.pool())
        .await?;
        Ok(())
    }

    // ---------- Transcripts ---------- //

    /// A meeting note's final transcript as others see it: each line with its speaker's name as
    /// text (the Saved person's name when the speaker is linked to one), nothing about voices.
    pub async fn shared_transcript(&self, note_id: Id) -> StoreResult<Vec<TranscriptLine>> {
        let rows = sqlx::query(
            "SELECT s.start_ms, s.end_ms, s.channel, coalesce(p.name, sp.label, ''), coalesce(sp.color_index, 1), s.text FROM segments s \
             LEFT JOIN speakers sp ON sp.id = s.speaker_id LEFT JOIN people p ON p.id = sp.person_id \
             WHERE s.note_id = ? AND s.is_final = 1 ORDER BY s.start_ms, s.rowid",
        )
        .bind(codec::id(note_id))
        .fetch_all(self.pool())
        .await?;
        rows.iter()
            .map(|row| Ok(TranscriptLine { start_ms: row.try_get(0)?, end_ms: row.try_get(1)?, channel: row.try_get(2)?, speaker: row.try_get(3)?, color_index: row.try_get(4)?, text: row.try_get(5)? }))
            .collect()
    }

    /// Replaces a shared note's transcript here with what its owner shared: speakers by name only,
    /// linked to nobody. Not captured for the personal space (a shared note's transcript is its
    /// owner's to share). Returns whether anything changed.
    pub async fn write_shared_transcript(&self, note_id: Id, lines: &[TranscriptLine]) -> StoreResult<bool> {
        if self.shared_transcript(note_id).await? == lines {
            return Ok(false);
        }
        let note = codec::id(note_id);
        let mut tx = self.begin_write().await?;
        sqlx::query("INSERT OR IGNORE INTO sync_applying (id) VALUES (1)").execute(&mut *tx).await?;
        sqlx::query("DELETE FROM segments WHERE note_id = ?").bind(&note).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM speakers WHERE note_id = ?").bind(&note).execute(&mut *tx).await?;
        let mut speakers: Vec<(String, String)> = Vec::new();
        for line in lines {
            let speaker = if line.speaker.is_empty() {
                None
            } else if let Some((_, id)) = speakers.iter().find(|(name, _)| *name == line.speaker) {
                Some(id.clone())
            } else {
                let id = codec::id(cilica_domain::new_id());
                sqlx::query("INSERT INTO speakers (id, note_id, label, color_index) VALUES (?, ?, ?, ?)").bind(&id).bind(&note).bind(&line.speaker).bind(line.color_index.clamp(1, 8)).execute(&mut *tx).await?;
                speakers.push((line.speaker.clone(), id.clone()));
                Some(id)
            };
            let channel = if line.channel == "mic" { "mic" } else { "system" };
            sqlx::query("INSERT INTO segments (id, note_id, speaker_id, channel, start_ms, end_ms, text, is_final) VALUES (?, ?, ?, ?, ?, ?, ?, 1)")
                .bind(codec::id(cilica_domain::new_id()))
                .bind(&note)
                .bind(speaker)
                .bind(channel)
                .bind(line.start_ms)
                .bind(line.end_ms)
                .bind(&line.text)
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query("DELETE FROM sync_applying").execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(true)
    }

    /// Takes a shared note out of the personal space's sync: drops its personal-space transcript
    /// records, which only the shared space carries from now on.
    pub async fn note_left_personal(&self, note_id: Id) -> StoreResult<()> {
        let note = codec::id(note_id);
        sqlx::query("DELETE FROM sync_changes WHERE collection IN ('segment', 'speaker') AND local_id IN (SELECT id FROM segments WHERE note_id = ?1 UNION SELECT id FROM speakers WHERE note_id = ?1)")
            .bind(&note)
            .execute(self.pool())
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_and_personal_fields_split_a_note() {
        let mut fields = Fields::new();
        for name in ["title", "category_id", "position", "deleted_at", "properties", "import_id"] {
            fields.insert(name.to_string(), serde_json::Value::from(name));
        }
        let shared = shared_note_fields(&fields);
        let personal = personal_note_fields(&fields);
        assert_eq!(shared.keys().collect::<Vec<_>>(), vec!["properties", "title"]);
        assert_eq!(personal.keys().collect::<Vec<_>>(), vec!["category_id", "deleted_at", "import_id", "position"]);
    }
}
