//! The collections that sync as records (docs/proposals/server-plan.md §8): which table each one
//! lives in, which columns follow the person, and how a row reads as fields and is written back.
//!
//! A record's fields are its columns by name, as JSON: text as strings, integers and reals as
//! numbers, blobs (voiceprints, speaker embeddings) as unpadded base64url, NULL as `null`. Columns
//! that belong to this computer stay out: a recording's path, a provider's session id, the next
//! time a task runs, derived columns (search rows, the link index, aliases) and view state
//! (whether a category is collapsed).

use base64ct::{Base64UrlUnpadded, Encoding};
use cilica_domain::{DataScope, Settings, properties};
use serde_json::{Map, Value};
use sqlx::sqlite::SqliteRow;
use sqlx::{Row, Sqlite, Transaction};

use crate::settings::{SETTINGS_KEY, settings_from_value};
use super::safe;
use crate::{StoreError, StoreResult};

/// A record's fields by name.
pub type Fields = Map<String, Value>;

// ---------- Column types ---------- //

/// How a column is stored, and so how its value reads as JSON.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Col {
    Text,
    Int,
    Real,
    Blob,
}

impl Col {
    /// The column's value in `row` at `index`, as JSON.
    fn read(self, row: &SqliteRow, index: usize) -> StoreResult<Value> {
        Ok(match self {
            Col::Text => row.try_get::<Option<String>, _>(index)?.map_or(Value::Null, Value::String),
            Col::Int => row.try_get::<Option<i64>, _>(index)?.map_or(Value::Null, Value::from),
            Col::Real => row.try_get::<Option<f64>, _>(index)?.map_or(Value::Null, Value::from),
            Col::Blob => row.try_get::<Option<Vec<u8>>, _>(index)?.map_or(Value::Null, |bytes| Value::String(Base64UrlUnpadded::encode_string(&bytes))),
        })
    }

    /// Binds `value` to `query` as this column's type. A value of the wrong type is an error, so a
    /// damaged record never writes garbage.
    fn bind<'q>(self, query: sqlx::query::Query<'q, Sqlite, sqlx::sqlite::SqliteArguments>, value: &Value) -> StoreResult<sqlx::query::Query<'q, Sqlite, sqlx::sqlite::SqliteArguments>> {
        let wrong = || StoreError::Invalid("A synced record has a value of the wrong type.".into());
        Ok(match (self, value) {
            (Col::Text, Value::Null) => query.bind(None::<String>),
            (Col::Int, Value::Null) => query.bind(None::<i64>),
            (Col::Real, Value::Null) => query.bind(None::<f64>),
            (Col::Blob, Value::Null) => query.bind(None::<Vec<u8>>),
            (Col::Text, Value::String(text)) => query.bind(text.clone()),
            (Col::Int, Value::Number(n)) => query.bind(n.as_i64().ok_or_else(wrong)?),
            (Col::Int, Value::Bool(b)) => query.bind(i64::from(*b)),
            (Col::Real, Value::Number(n)) => query.bind(n.as_f64().ok_or_else(wrong)?),
            (Col::Blob, Value::String(text)) => query.bind(Base64UrlUnpadded::decode_vec(text).map_err(|_| wrong())?),
            _ => return Err(wrong()),
        })
    }
}

// ---------- Collections ---------- //

/// A table whose rows sync one record each.
pub(crate) struct TableSpec {
    pub table: &'static str,
    /// The columns that sync, besides `id`.
    pub columns: &'static [(&'static str, Col)],
    /// A column that marks the one row of its kind each device makes for itself ("You", the
    /// default task). When two devices made one each, the row with the lower id is kept on both.
    pub singleton: Option<&'static str>,
    /// A timestamp column that dates the row's last change, for the clock of a row captured for
    /// the first time.
    pub stamp: Option<&'static str>,
    /// The parent column, when the row belongs to a note.
    pub note_column: Option<&'static str>,
}

/// Where a collection's records live on this computer.
pub(crate) enum Source {
    /// One row per record.
    Table(TableSpec),
    /// The settings that follow the person, one record.
    Settings,
    /// Files (attachments, recordings): the sync engine keeps them itself, nothing to write here.
    Files,
}

/// A collection of records.
pub struct Collection {
    /// The name inside each record (`note`, `person`, …).
    pub name: &'static str,
    /// Records apply in this order, parents first, so a row's note or person is usually there.
    pub rank: u8,
    /// What the UI refetches after one changes.
    pub scope: Option<DataScope>,
    pub(crate) source: Source,
}

impl Collection {
    /// The collection called `name`, if this version knows it.
    pub fn named(name: &str) -> Option<&'static Collection> {
        COLLECTIONS.iter().find(|c| c.name == name)
    }

    /// Every collection, in the order records apply.
    pub fn all() -> &'static [Collection] {
        COLLECTIONS
    }

    /// True for collections the sync engine keeps as files rather than rows.
    pub fn is_files(&self) -> bool {
        matches!(self.source, Source::Files)
    }
}

use Col::{Blob, Int, Real, Text};

/// Every synced collection, parents before children.
static COLLECTIONS: &[Collection] = &[
    Collection {
        name: "setting",
        rank: 0,
        scope: None,
        source: Source::Settings,
    },
    Collection {
        name: "category",
        rank: 0,
        scope: Some(DataScope::Categories),
        source: Source::Table(TableSpec { table: "categories", columns: &[("name", Text), ("position", Real), ("color_index", Int), ("color_hex", Text)], singleton: None, stamp: None, note_column: None }),
    },
    Collection {
        name: "attachment",
        rank: 0,
        scope: None,
        source: Source::Files,
    },
    Collection {
        name: "note",
        rank: 1,
        scope: Some(DataScope::Notes),
        source: Source::Table(TableSpec {
            table: "notes",
            columns: &[
                ("title", Text),
                ("category_id", Text),
                ("kind", Text),
                ("meeting_app", Text),
                ("started_at", Text),
                ("ended_at", Text),
                ("position", Real),
                ("duration_ms", Int),
                ("created_at", Text),
                ("updated_at", Text),
                ("deleted_at", Text),
                ("quotes_json", Text),
                ("transcript_timed", Int),
                ("import_provider", Text),
                ("import_id", Text),
                ("speaker_detection", Text),
                ("snippet", Text),
            ],
            singleton: None,
            stamp: Some("updated_at"),
            note_column: Some("id"),
        }),
    },
    Collection {
        name: "person",
        rank: 1,
        scope: Some(DataScope::People),
        source: Source::Table(TableSpec {
            table: "people",
            columns: &[("name", Text), ("color_index", Int), ("voiceprint", Blob), ("sample_count", Int), ("created_at", Text), ("is_self", Int)],
            singleton: Some("is_self"),
            stamp: None,
            note_column: None,
        }),
    },
    Collection {
        name: "task",
        rank: 1,
        scope: Some(DataScope::Tasks),
        source: Source::Table(TableSpec {
            table: "tasks",
            columns: &[
                ("name", Text),
                ("prompt", Text),
                ("scope_json", Text),
                ("schedule_json", Text),
                ("enabled", Int),
                ("is_default", Int),
                ("created_at", Text),
                ("runs_on", Text),
                ("runs_on_name", Text),
                ("moved_from", Text),
            ],
            singleton: Some("is_default"),
            stamp: None,
            note_column: None,
        }),
    },
    Collection {
        name: "thread",
        rank: 1,
        scope: Some(DataScope::Threads),
        source: Source::Table(TableSpec { table: "threads", columns: &[("title", Text), ("created_at", Text), ("updated_at", Text)], singleton: None, stamp: Some("updated_at"), note_column: None }),
    },
    Collection {
        name: "speaker",
        rank: 2,
        scope: Some(DataScope::Transcript),
        source: Source::Table(TableSpec {
            table: "speakers",
            columns: &[
                ("note_id", Text),
                ("label", Text),
                ("person_id", Text),
                ("color_index", Int),
                ("is_self", Int),
                ("embedding", Blob),
                ("voice_confirmed", Int),
                ("person_picked", Int),
                ("voice_ms", Int),
                ("guessed_person_id", Text),
            ],
            singleton: None,
            stamp: None,
            note_column: Some("note_id"),
        }),
    },
    Collection {
        name: "task_run",
        rank: 2,
        scope: Some(DataScope::Tasks),
        source: Source::Table(TableSpec {
            table: "task_runs",
            columns: &[("task_id", Text), ("started_at", Text), ("finished_at", Text), ("status", Text), ("summary", Text), ("error", Text), ("ran_on", Text)],
            singleton: None,
            stamp: None,
            note_column: None,
        }),
    },
    Collection {
        name: "message",
        rank: 2,
        scope: Some(DataScope::Threads),
        source: Source::Table(TableSpec {
            table: "messages",
            columns: &[("thread_id", Text), ("turn_id", Text), ("role", Text), ("parts_json", Text), ("raw_json", Text), ("created_at", Text), ("kept", Int)],
            singleton: None,
            stamp: Some("created_at"),
            note_column: None,
        }),
    },
    Collection {
        name: "recording",
        rank: 2,
        scope: None,
        source: Source::Files,
    },
    Collection {
        name: "segment",
        rank: 3,
        scope: Some(DataScope::Transcript),
        source: Source::Table(TableSpec {
            table: "segments",
            columns: &[("note_id", Text), ("speaker_id", Text), ("channel", Text), ("start_ms", Int), ("end_ms", Int), ("text", Text), ("is_final", Int)],
            singleton: None,
            stamp: None,
            note_column: Some("note_id"),
        }),
    },
    Collection {
        name: "proposal",
        rank: 3,
        scope: Some(DataScope::Proposals),
        source: Source::Table(TableSpec {
            table: "proposals",
            columns: &[
                ("source", Text),
                ("thread_id", Text),
                ("task_run_id", Text),
                ("tier", Text),
                ("kind", Text),
                ("payload_json", Text),
                ("reason", Text),
                ("status", Text),
                ("fingerprint", Text),
                ("created_at", Text),
                ("resolved_at", Text),
            ],
            singleton: None,
            stamp: Some("created_at"),
            note_column: None,
        }),
    },
    Collection {
        name: "voice_sample",
        rank: 4,
        scope: Some(DataScope::People),
        source: Source::Table(TableSpec {
            table: "voice_samples",
            columns: &[("person_id", Text), ("speaker_id", Text), ("embedding", Blob), ("created_at", Text), ("speech_ms", Int), ("segment_id", Text)],
            singleton: None,
            stamp: Some("created_at"),
            note_column: None,
        }),
    },
];

/// The note's properties (the YAML block on top of its body), which the note's document doesn't
/// hold, so they sync with its record.
pub(crate) const PROPERTIES: &str = "properties";

// ---------- Settings ---------- //

/// The settings that follow the person, as JSON pointers into the settings document. Everything
/// else (audio devices, the speech and voice models, the assistant's provider and models, whose
/// keys live in this computer's keychain, window and login items, updates) stays per computer.
pub const PERSONAL_SETTINGS: &[&str] = &[
    "/appearance/theme",
    "/appearance/scheme",
    "/appearance/note_font",
    "/appearance/scene_headings",
    "/appearance/home_face",
    "/recording/detect_mode",
    "/recording/meeting_apps",
    "/recording/audio_retention_days",
    "/transcription/language",
    "/transcription/recognise_voices",
    "/ai/auto_apply_edits",
    "/ai/conversation_retention_days",
    "/ai/suggestions",
    "/ai/note_summaries",
    "/sounds/enabled",
    "/sounds/recording_start_stop",
    "/sounds/notes_ready",
    "/sounds/notes_ready_sound",
    "/sounds/interface_sounds",
    "/swear_jar/enabled",
    "/swear_jar/transcripts",
    "/swear_jar/notes",
    "/swear_jar/mild",
    "/swear_jar/popup",
    "/swear_jar/price_cents",
    "/swear_jar/clink",
    "/writing/check_spelling",
    "/writing/shrink_large_images",
    "/keybinds",
    "/safe_for_work",
    "/tabs",
    "/achievements/toasts",
];

/// The personal settings as fields, defaults filled in, with the defaults themselves.
pub(crate) async fn read_settings(tx: &mut Transaction<'static, Sqlite>) -> StoreResult<LocalRow> {
    let personal = |settings: Value| -> Fields { PERSONAL_SETTINGS.iter().filter_map(|pointer| settings.pointer(pointer).map(|value| ((*pointer).to_string(), value.clone()))).collect() };
    let fields = personal(serde_json::to_value(stored_settings(tx).await?.1)?);
    Ok(LocalRow { fields, stamp: None, defaults: Some(personal(serde_json::to_value(Settings::default())?)) })
}

/// Writes personal settings from `fields`, keeping everything else (and fields a newer version
/// stored) as it is. A value that doesn't fit is dropped, leaving that setting's current value.
/// Returns whether anything changed.
pub(crate) async fn write_settings(tx: &mut Transaction<'static, Sqlite>, fields: &Fields) -> StoreResult<bool> {
    let (mut stored, current) = stored_settings(tx).await?;
    for (pointer, value) in fields {
        if !PERSONAL_SETTINGS.contains(&pointer.as_str()) {
            continue;
        }
        // Try each value on its own, so one bad value can't reset the others
        let mut candidate = stored.clone();
        set_pointer(&mut candidate, pointer, value.clone());
        if serde_json::to_value(settings_from_value(&candidate))?.pointer(pointer) == Some(value) {
            stored = candidate;
        }
    }
    if settings_from_value(&stored) == current {
        return Ok(false);
    }
    sqlx::query("INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json")
        .bind(SETTINGS_KEY)
        .bind(serde_json::to_string(&stored)?)
        .execute(&mut **tx)
        .await?;
    Ok(true)
}

/// The stored settings document as written (or an empty object), and the settings it reads as.
async fn stored_settings(tx: &mut Transaction<'static, Sqlite>) -> StoreResult<(Value, Settings)> {
    let text: Option<String> = sqlx::query_scalar("SELECT value_json FROM settings WHERE key = ?").bind(SETTINGS_KEY).fetch_optional(&mut **tx).await?;
    let stored = text.and_then(|text| serde_json::from_str::<Value>(&text).ok()).filter(Value::is_object).unwrap_or_else(|| Value::Object(Map::new()));
    let settings = settings_from_value(&stored);
    Ok((stored, settings))
}

/// Sets the value at a JSON pointer, creating objects on the way.
fn set_pointer(target: &mut Value, pointer: &str, value: Value) {
    let mut node = target;
    let parts: Vec<&str> = pointer.trim_start_matches('/').split('/').collect();
    for (i, part) in parts.iter().enumerate() {
        if !node.is_object() {
            *node = Value::Object(Map::new());
        }
        let object = node.as_object_mut().expect("made an object above");
        if i == parts.len() - 1 {
            object.insert((*part).to_string(), value);
            return;
        }
        node = object.entry((*part).to_string()).or_insert_with(|| Value::Object(Map::new()));
    }
}

// ---------- Rows ---------- //

/// A row as fields, with the time it last changed when the table says.
pub struct LocalRow {
    pub fields: Fields,
    /// RFC 3339, from the table's stamp column.
    pub stamp: Option<String>,
    /// The values a fresh install has (settings), to tell a choice from a default.
    pub defaults: Option<Fields>,
}

/// Reads one row of `spec` as fields, or `None` when it isn't there.
pub(crate) async fn read_row(tx: &mut Transaction<'static, Sqlite>, spec: &TableSpec, local_id: &str) -> StoreResult<Option<LocalRow>> {
    // The synced columns, plus the body for a note's properties
    let mut names: Vec<&str> = spec.columns.iter().map(|(name, _)| *name).collect();
    let is_note = spec.table == "notes";
    if is_note {
        names.push("body_md");
    }
    let sql = format!("SELECT {} FROM {} WHERE id = ?", names.join(", "), spec.table);
    let Some(row) = sqlx::query(safe(sql)).bind(local_id).fetch_optional(&mut **tx).await? else { return Ok(None) };

    // Each column as JSON
    let mut fields = Fields::new();
    for (index, (name, col)) in spec.columns.iter().enumerate() {
        fields.insert((*name).to_string(), col.read(&row, index)?);
    }
    if is_note {
        let body: String = row.try_get(spec.columns.len())?;
        fields.insert(PROPERTIES.into(), properties::split(&body).0.map_or(Value::Null, |yaml| Value::String(yaml.to_string())));
    }
    let stamp = spec.stamp.and_then(|name| fields.get(name)).and_then(Value::as_str).map(str::to_string);
    Ok(Some(LocalRow { fields, stamp, defaults: None }))
}

/// Inserts or updates one row from `fields`. Fields this table doesn't sync are ignored; a new
/// row takes the table's defaults for columns the record doesn't carry.
pub(crate) async fn write_row(tx: &mut Transaction<'static, Sqlite>, spec: &TableSpec, local_id: &str, fields: &Fields) -> StoreResult<()> {
    let present: Vec<(&str, Col, &Value)> = spec.columns.iter().filter_map(|(name, col)| fields.get(*name).map(|value| (*name, *col, value))).collect();
    let exists: bool = sqlx::query_scalar(safe(format!("SELECT EXISTS (SELECT 1 FROM {} WHERE id = ?)", spec.table))).bind(local_id).fetch_one(&mut **tx).await?;

    // Update what the record carries, or insert it
    let sql = if exists {
        if present.is_empty() {
            return Ok(());
        }
        let sets: Vec<String> = present.iter().map(|(name, _, _)| format!("{name} = ?")).collect();
        format!("UPDATE {} SET {} WHERE id = ?", spec.table, sets.join(", "))
    } else {
        let names: Vec<&str> = present.iter().map(|(name, _, _)| *name).collect();
        let marks = vec!["?"; names.len() + 1].join(", ");
        format!("INSERT INTO {} (id{}{}) VALUES ({marks})", spec.table, if names.is_empty() { "" } else { ", " }, names.join(", "))
    };
    let mut query = sqlx::query(safe(sql));
    if !exists {
        query = query.bind(local_id.to_string());
    }
    for (_, col, value) in &present {
        query = col.bind(query, value)?;
    }
    if exists {
        query = query.bind(local_id.to_string());
    }
    query.execute(&mut **tx).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collections_are_listed_parents_first() {
        let ranks: Vec<u8> = Collection::all().iter().map(|c| c.rank).collect();
        assert!(ranks.windows(2).all(|w| w[0] <= w[1]));
        assert!(Collection::named("note").is_some_and(|c| matches!(c.source, Source::Table(_))));
        assert!(Collection::named("attachment").is_some_and(Collection::is_files));
        assert!(Collection::named("unknown").is_none());
    }

    #[test]
    fn personal_settings_exist_in_the_settings_document() {
        let settings = serde_json::to_value(Settings::default()).unwrap();
        for pointer in PERSONAL_SETTINGS {
            assert!(settings.pointer(pointer).is_some(), "{pointer} isn't a setting");
        }
    }

    #[test]
    fn pointers_are_set_creating_objects() {
        let mut value = serde_json::json!({ "appearance": { "theme": "dark" } });
        set_pointer(&mut value, "/appearance/note_font", Value::from("serif"));
        set_pointer(&mut value, "/sounds/enabled", Value::from(false));
        assert_eq!(value, serde_json::json!({ "appearance": { "theme": "dark", "note_font": "serif" }, "sounds": { "enabled": false } }));
    }
}
