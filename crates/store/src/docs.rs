//! note_docs: each note's body as a Yjs document (`cilica-notedoc`). Owner: Core agent.
//!
//! The document is what a note says; `notes.body_md` is derived from it on every write and kept
//! for search, links, the graph, export and the assistant. Every write to a body goes through
//! here, so the two never disagree:
//!
//! - the editor sends Yjs updates ([`Db::apply_note_doc_update`]) and pulls what it lacks
//!   ([`Db::note_doc_diff`]);
//! - everything else writes Markdown (`set_note_body`, imports, restores, the assistant), which
//!   lands on the document as the smallest edit (`NoteDoc::apply_markdown`), one transaction, so
//!   it merges with typing instead of replacing it.
//!
//! A note's properties (the YAML block at the top) are not part of the document: the editor never
//! shows them, so they live in `body_md` only and are put back on top of the derived text.
//!
//! Edits made here use one Yjs client ID per device, kept in settings. That is safe because every
//! edit reopens the stored state inside a write transaction, so the ID's clock always carries on
//! from the last edit; the editor, a live replica, uses its own random ID.
//!
//! Notes written before documents existed are converted once (`convert_note_docs`, after a
//! backup) with the deterministic `NoteDoc::import`, so two devices converting the same note make
//! the same items. A note that is written before the conversion reaches it is converted then.

use std::path::{Path, PathBuf};

use cilica_domain::{Author, Id, Note, NoteBodySaved, NoteKind, new_id, now, properties};
use cilica_notedoc::{IMPORT_CLIENT_ID, NoteDoc, markdown_to_node, normalize_markdown};
use sqlx::{Sqlite, SqliteExecutor, Transaction};

use crate::notes::{aliases_column, fetch_note, fts_set_text, insert_version, snippet_from_markdown, with_kept_properties};
use crate::{Db, StoreError, StoreResult, codec};

/// Settings key holding this device's Yjs client ID.
const CLIENT_ID_KEY: &str = "notes.doc_client_id";
/// Settings key holding the encryption device the client ID was made for.
const CLIENT_DEVICE_KEY: &str = "notes.doc_client_device";
/// The copy of the database taken before notes are first converted into documents.
pub const NOTE_DOCS_BACKUP: &str = "before-note-documents.db";

// ---------- Bodies ---------- //

/// How a write changes a note's body.
#[derive(Debug, Clone, Copy)]
pub(crate) enum BodyEdit<'a> {
    /// New Markdown (the assistant, a restore, an import, a link rename), applied as the smallest
    /// edit. A body without a property block keeps the note's properties (see
    /// `with_kept_properties`).
    Markdown(&'a str),
    /// A v1 Yjs update from the editor.
    Update(&'a [u8]),
}

/// A body write worked out inside its transaction, ready to store.
pub(crate) struct EditedBody {
    /// The document after the edit.
    pub doc: NoteDoc,
    /// The Markdown derived from it, properties on top.
    pub body_md: String,
    /// The edit as v2 Yjs updates, one per transaction; empty when the document didn't change
    /// at all (an update can also change nothing the Markdown shows).
    pub updates: Vec<Vec<u8>>,
}

impl EditedBody {
    /// Whether the document changed at all.
    pub fn changed(&self) -> bool {
        !self.updates.is_empty()
    }
}

/// What a write did to a note's document, for the sync outbox.
#[derive(Debug, Clone, Copy)]
pub(crate) enum DocWrite<'a> {
    /// A new document (a new note, an import, a conversion): all of it is new.
    Whole,
    /// An edit to the stored document, as the v2 updates it produced.
    Updates(&'a [Vec<u8>]),
    /// Updates that came from the server: nothing to send back.
    Synced,
}

/// `text` with the property block `yaml` on top; just `text` when there are no properties.
pub(crate) fn with_properties(yaml: Option<&str>, text: &str) -> String {
    match yaml {
        Some(yaml) if !yaml.trim().is_empty() => properties::join(yaml, text),
        _ => text.to_string(),
    }
}

/// A body that replaces the properties too: one without a property block clears them (a version
/// restore puts back exactly what was saved).
pub(crate) fn exact_body(markdown: &str) -> String {
    match properties::split(markdown).0 {
        Some(_) => markdown.to_string(),
        None => format!("---\n---\n{markdown}"),
    }
}

/// A new document holding `markdown` (properties included: they are split off), written as
/// `client_id`, and the body derived from it.
pub(crate) fn new_body(markdown: &str, client_id: u64) -> StoreResult<(NoteDoc, String)> {
    let (yaml, text) = properties::split(markdown);
    let doc = NoteDoc::with_client_id(client_id);
    if !text.trim().is_empty() {
        doc.set_node(&markdown_to_node(text));
    }
    let body_md = with_properties(yaml, &doc.to_markdown()?);
    Ok((doc, body_md))
}

/// Opens `note`'s document to edit as `client_id`, applies `edit` in one transaction and derives
/// the new body. A note without a document is converted first (`note.body_md` then holds the
/// converted body).
pub(crate) async fn edit_body(tx: &mut Transaction<'static, Sqlite>, note: &mut Note, edit: BodyEdit<'_>, client_id: u64) -> StoreResult<EditedBody> {
    let doc = open_doc(tx, note, client_id).await?;
    let changes = doc.track_changes()?;

    // Apply the edit, working out which properties the body keeps
    let yaml = match edit {
        BodyEdit::Markdown(markdown) => {
            let incoming = with_kept_properties(&note.body_md, markdown);
            let (yaml, text) = properties::split(&incoming);
            doc.apply_markdown(text)?;
            yaml.map(str::to_string)
        }
        BodyEdit::Update(update) => {
            doc.apply_update(update)?;
            properties::split(&note.body_md).0.map(str::to_string)
        }
    };

    // Derive the Markdown from the document, never from the input
    let body_md = with_properties(yaml.as_deref(), &doc.to_markdown()?);
    let updates = changes.take();
    drop(changes);
    Ok(EditedBody { doc, body_md, updates })
}

// ---------- Stored documents ---------- //

/// A note's stored document state (v2), if it has one.
pub(crate) async fn fetch_state<'e>(ex: impl SqliteExecutor<'e>, note_id: Id) -> StoreResult<Option<Vec<u8>>> {
    Ok(sqlx::query_scalar("SELECT state FROM note_docs WHERE note_id = ?").bind(codec::id(note_id)).fetch_optional(ex).await?)
}

/// Stores a note's document (creating or replacing its row), and queues what `write` changed for
/// sync while a server account is capturing changes (see `sync`).
pub(crate) async fn store_doc(tx: &mut Transaction<'static, Sqlite>, note_id: Id, doc: &NoteDoc, write: DocWrite<'_>) -> StoreResult<()> {
    sqlx::query(
        "INSERT INTO note_docs (note_id, state, state_vector, updated_at) VALUES (?, ?, ?, ?) \
         ON CONFLICT(note_id) DO UPDATE SET state = excluded.state, state_vector = excluded.state_vector, updated_at = excluded.updated_at",
    )
    .bind(codec::id(note_id))
    .bind(doc.encode_state_v2())
    .bind(doc.state_vector())
    .bind(codec::ts(now()))
    .execute(&mut **tx)
    .await?;
    match write {
        DocWrite::Whole => crate::sync::queue_doc_update(tx, note_id, &doc.encode_state_v2()).await,
        DocWrite::Updates(updates) => {
            for update in updates {
                crate::sync::queue_doc_update(tx, note_id, update).await?;
            }
            Ok(())
        }
        DocWrite::Synced => Ok(()),
    }
}

/// Opens `note`'s document to edit as `client_id`, converting its Markdown first when it has none.
async fn open_doc(tx: &mut Transaction<'static, Sqlite>, note: &mut Note, client_id: u64) -> StoreResult<NoteDoc> {
    let state = match fetch_state(&mut **tx, note.id).await? {
        Some(state) => state,
        None => convert_note(tx, note).await?.0,
    };
    Ok(NoteDoc::load(&state, client_id)?)
}

/// How a note's Markdown compares with what its new document derives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Difference {
    /// The same after `normalize_markdown`.
    None,
    /// Only spacing, blank lines or backslash escapes differ (a blank line under a heading, a
    /// list item's continuation indented): every word and character is still there.
    Layout,
    /// Characters differ: something the document could not hold as written.
    Content,
}

impl Difference {
    /// Compares an original body's text with the text its document derives.
    fn of(original: &str, derived: &str) -> Self {
        if normalize_markdown(original) == normalize_markdown(derived) {
            Difference::None
        } else if Self::characters(original) == Self::characters(derived) {
            Difference::Layout
        } else {
            Difference::Content
        }
    }

    /// The text without whitespace and without backslashes that escape punctuation.
    fn characters(markdown: &str) -> String {
        let chars: Vec<char> = markdown.chars().filter(|c| !c.is_whitespace()).collect();
        chars
            .iter()
            .enumerate()
            .filter(|(i, c)| !(**c == '\\' && chars.get(i + 1).is_some_and(char::is_ascii_punctuation)))
            .map(|(_, c)| *c)
            .collect()
    }
}

/// Converts a note's Markdown into its document with the deterministic import, stores it and
/// derives the body. When the derived Markdown reads differently from the original (after
/// `normalize_markdown`), the original is kept as a version first, so it stays in the note's
/// history. Returns the stored state and how the Markdown changed. Does not move `updated_at`.
async fn convert_note(tx: &mut Transaction<'static, Sqlite>, note: &mut Note) -> StoreResult<(Vec<u8>, Difference)> {
    let (yaml, text) = properties::split(&note.body_md);
    // An empty body is an empty document, so a note that arrives empty from sync and gets its
    // text later never gains a stray empty paragraph
    let doc = if text.trim().is_empty() { NoteDoc::new() } else { NoteDoc::from_update(&NoteDoc::import(text))? };
    let derived = doc.to_markdown()?;
    let body_md = with_properties(yaml, &derived);

    // Round trip: whatever changed, the original stays in the note's history
    let difference = Difference::of(text, &derived);
    if difference != Difference::None {
        if difference == Difference::Content {
            tracing::warn!(note = %note.id, "the note reads differently as a document; its original Markdown is kept in its history");
        }
        insert_version(tx, note, Author::User, None, now()).await?;
    }

    // Store the document and the body derived from it
    store_doc(tx, note.id, &doc, DocWrite::Whole).await?;
    if body_md != note.body_md {
        let snippet = match note.kind {
            NoteKind::Manual => snippet_from_markdown(&body_md),
            NoteKind::Meeting => note.snippet.clone(),
        };
        sqlx::query("UPDATE notes SET body_md = ?, aliases = ?, snippet = ? WHERE id = ?")
            .bind(&body_md)
            .bind(aliases_column(&body_md))
            .bind(&snippet)
            .bind(codec::id(note.id))
            .execute(&mut **tx)
            .await?;
        fts_set_text(tx, note.id, &note.title, &body_md).await?;
        note.body_md = body_md;
        note.snippet = snippet;
    }
    Ok((doc.encode_state_v2(), difference))
}

// ---------- Converting existing notes ---------- //

/// What converting notes into documents did.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NoteDocConversion {
    /// Notes converted by this run.
    pub converted: u32,
    /// Notes whose Markdown reads differently as a document. Each one's original Markdown is its
    /// newest version before the conversion, and is in the backup.
    pub changed: Vec<Id>,
    /// Of those, the ones where more than layout changed (spacing, blank lines, escapes): the
    /// ones worth a look.
    pub content_changed: Vec<Id>,
}

impl Db {
    /// How many notes (Trash included) have no document yet.
    pub async fn notes_without_docs(&self) -> StoreResult<u32> {
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM notes WHERE id NOT IN (SELECT note_id FROM note_docs)").fetch_one(self.pool()).await?;
        Ok(u32::try_from(count).unwrap_or(u32::MAX))
    }

    /// Before notes are first converted into documents, copies the database into `dir` (once):
    /// every note's Markdown exactly as it was stays recoverable. Returns the backup's path when
    /// one was written; `None` when no note needs converting or the backup is already there (an
    /// interrupted conversion carrying on keeps the first, complete copy).
    pub async fn back_up_before_note_docs(&self, dir: &Path) -> StoreResult<Option<PathBuf>> {
        let target = dir.join(NOTE_DOCS_BACKUP);
        if self.notes_without_docs().await? == 0 || target.exists() {
            return Ok(None);
        }
        std::fs::create_dir_all(dir).map_err(|e| StoreError::Invalid(format!("Cilica could not create its backup folder ({e}).")))?;

        // Write under another name first, so a cut-off copy is never taken for the backup
        let partial = dir.join(format!("{NOTE_DOCS_BACKUP}.partial"));
        let _ = std::fs::remove_file(&partial);
        sqlx::query("VACUUM INTO ?").bind(partial.to_string_lossy().into_owned()).execute(self.pool()).await?;
        std::fs::rename(&partial, &target).map_err(|e| StoreError::Invalid(format!("Cilica could not finish the backup of your notes ({e}).")))?;
        Ok(Some(target))
    }

    /// Converts every note that has no document yet (Trash included), one transaction per note,
    /// so an interruption loses nothing and the next launch carries on where this one stopped.
    /// Take the backup first ([`Db::back_up_before_note_docs`]).
    pub async fn convert_note_docs(&self) -> StoreResult<NoteDocConversion> {
        let ids = sqlx::query_scalar::<_, String>("SELECT id FROM notes WHERE id NOT IN (SELECT note_id FROM note_docs) ORDER BY created_at")
            .fetch_all(self.pool())
            .await?;
        let mut report = NoteDocConversion::default();
        for id in ids {
            let id = codec::parse_id(&id)?;
            let mut tx = self.begin_write().await?;

            // Another write may have converted it since the list was read
            if fetch_state(&mut *tx, id).await?.is_some() {
                tx.commit().await?;
                continue;
            }
            let Ok(mut note) = fetch_note(&mut *tx, id).await else {
                tx.commit().await?;
                continue;
            };
            let (_, difference) = convert_note(&mut tx, &mut note).await?;
            tx.commit().await?;
            report.converted += 1;
            if difference != Difference::None {
                report.changed.push(id);
            }
            if difference == Difference::Content {
                report.content_changed.push(id);
            }
        }
        Ok(report)
    }
}

// ---------- The editor ---------- //

/// A client ID yjs accepts that isn't the import's.
fn valid_client_id(id: u64) -> bool {
    id != 0 && id <= u64::from(u32::MAX) && id != IMPORT_CLIENT_ID
}

/// A new random client ID.
fn fresh_client_id() -> u64 {
    loop {
        // The last bytes of a new id are random (the first carry the time)
        let bytes = new_id().into_bytes();
        let id = u64::from(u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]));
        if valid_client_id(id) {
            return id;
        }
    }
}

impl Db {
    /// This device's Yjs client ID for edits made in Rust: random, 32-bit (as yjs), made once
    /// and kept in settings, never the import's ID.
    pub(crate) async fn doc_client_id(&self) -> StoreResult<u64> {
        if let Some(id) = *self.doc_client.lock().unwrap_or_else(|p| p.into_inner()) {
            return Ok(id);
        }
        let id = match self.get_json::<u64>(CLIENT_ID_KEY).await? {
            Some(id) if valid_client_id(id) => id,
            _ => {
                // Another process (the assistant's tool server) may have made one meanwhile: keep the first
                let fresh = fresh_client_id();
                sqlx::query("INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO NOTHING")
                    .bind(CLIENT_ID_KEY)
                    .bind(fresh.to_string())
                    .execute(self.pool())
                    .await?;
                self.get_json::<u64>(CLIENT_ID_KEY).await?.filter(|id| valid_client_id(*id)).unwrap_or(fresh)
            }
        };
        *self.doc_client.lock().unwrap_or_else(|p| p.into_inner()) = Some(id);
        Ok(id)
    }

    /// Gives this device a fresh Yjs client ID the first time it syncs as `device` (an
    /// encryption device id), so a database copied to another computer never edits documents
    /// under the same ID as the original. Returns whether the ID changed.
    pub async fn bind_doc_client_to_device(&self, device: &str) -> StoreResult<bool> {
        if self.get_json::<String>(CLIENT_DEVICE_KEY).await?.as_deref() == Some(device) {
            return Ok(false);
        }
        let fresh = fresh_client_id();
        self.set_json(CLIENT_ID_KEY, &fresh).await?;
        self.set_json(CLIENT_DEVICE_KEY, &device).await?;
        *self.doc_client.lock().unwrap_or_else(|p| p.into_inner()) = Some(fresh);
        Ok(true)
    }

    /// What a replica holding `state_vector` (v1) lacks of a note's document, as a v1 update; the
    /// whole document without one. This is how the editor opens a note and catches up with
    /// writes made elsewhere. Converts the note's Markdown first if it has no document yet.
    pub async fn note_doc_diff(&self, id: Id, state_vector: Option<&[u8]>) -> StoreResult<Vec<u8>> {
        let client_id = self.doc_client_id().await?;
        let state = match fetch_state(self.pool(), id).await? {
            Some(state) => state,
            None => {
                let mut tx = self.begin_write().await?;
                let mut note = fetch_note(&mut *tx, id).await?;
                let doc = open_doc(&mut tx, &mut note, client_id).await?;
                tx.commit().await?;
                doc.encode_state_v2()
            }
        };
        let doc = NoteDoc::load(&state, client_id)?;
        Ok(match state_vector {
            Some(vector) => doc.encode_diff(vector)?,
            None => doc.encode_state_as_update(),
        })
    }

    /// Applies a Yjs update (v1) from the editor to a note's document, stores it and derives the
    /// body, with the same versions, snippet and search row as a typed save
    /// (`set_note_body` as the user).
    pub async fn apply_note_doc_update(&self, id: Id, update: &[u8]) -> StoreResult<NoteBodySaved> {
        let (summary, body_md) = self.write_body(id, BodyEdit::Update(update), Author::User, None).await?;
        Ok(NoteBodySaved { summary, body_md })
    }
}

#[cfg(test)]
mod tests {
    use cilica_domain::{Author, new_id};
    use cilica_notedoc::NoteDoc;

    use super::*;
    use crate::NewNote;

    /// Client ID of the editor replica in these tests.
    const EDITOR: u64 = 0x00ed_1702;

    async fn db() -> Db {
        Db::open_in_memory().await.unwrap()
    }

    async fn note(db: &Db, body: &str) -> Id {
        db.create_note(NewNote { title: "Plan".into(), body_md: body.into(), ..Default::default() }).await.unwrap().id
    }

    /// The editor opening a note: a replica of its own, from the whole document.
    async fn open_editor(db: &Db, id: Id) -> NoteDoc {
        let editor = NoteDoc::with_client_id(EDITOR);
        editor.apply_update(&db.note_doc_diff(id, None).await.unwrap()).unwrap();
        editor
    }

    /// A note as stored before documents existed: Markdown only.
    async fn legacy_note(db: &Db, body: &str) -> Id {
        let id = new_id();
        let at = codec::ts(now());
        sqlx::query("INSERT INTO notes (id, title, body_md, kind, created_at, updated_at) VALUES (?, 'Old', ?, 'manual', ?, ?)")
            .bind(codec::id(id))
            .bind(body)
            .bind(&at)
            .bind(&at)
            .execute(db.pool())
            .await
            .unwrap();
        id
    }

    async fn has_doc(db: &Db, id: Id) -> bool {
        fetch_state(db.pool(), id).await.unwrap().is_some()
    }

    // ---------- Storage and derivation ---------- //

    #[tokio::test]
    async fn a_new_note_has_a_document_its_body_is_derived_from() {
        let db = db().await;
        let id = note(&db, "# Plan\n\n* ship\n* hire").await;
        assert!(has_doc(&db, id).await);
        // The body is the editor's Markdown for the document, not the input as typed
        assert_eq!(db.get_note(id).await.unwrap().body_md, "# Plan\n\n- ship\n- hire");
        assert_eq!(open_editor(&db, id).await.to_markdown().unwrap(), "# Plan\n\n- ship\n- hire");
    }

    #[tokio::test]
    async fn the_device_client_id_is_made_once_and_kept() {
        let db = db().await;
        let first = db.doc_client_id().await.unwrap();
        assert!(first > 0 && first <= u64::from(u32::MAX) && first != IMPORT_CLIENT_ID);
        let stored: Option<u64> = db.get_json(CLIENT_ID_KEY).await.unwrap();
        assert_eq!(stored, Some(first));
        // A fresh handle (another process) reads the same one
        assert_eq!(Db { doc_client: Default::default(), ..db.clone() }.doc_client_id().await.unwrap(), first);

        // Syncing as a device for the first time gives a new one, once per device
        assert!(db.bind_doc_client_to_device("device-a").await.unwrap());
        let bound = db.doc_client_id().await.unwrap();
        assert_ne!(bound, first);
        assert!(!db.bind_doc_client_to_device("device-a").await.unwrap());
        assert_eq!(db.doc_client_id().await.unwrap(), bound);
        assert!(db.bind_doc_client_to_device("device-b").await.unwrap(), "a copied database on another computer");
        assert_ne!(db.doc_client_id().await.unwrap(), bound);
    }

    #[tokio::test]
    async fn editor_updates_are_stored_and_derive_the_body() {
        let db = db().await;
        let id = note(&db, "---\naliases: [Roadmap]\n---\nFirst line").await;
        let editor = open_editor(&db, id).await;
        assert_eq!(editor.to_markdown().unwrap(), "First line", "properties stay out of the document");

        // Type, then send what the store lacks
        let stored = NoteDoc::load(&fetch_state(db.pool(), id).await.unwrap().unwrap(), 1).unwrap();
        editor.apply_markdown("First line, typed").unwrap();
        let saved = db.apply_note_doc_update(id, &editor.encode_diff(&stored.state_vector()).unwrap()).await.unwrap();
        assert_eq!(saved.body_md, "---\naliases: [Roadmap]\n---\n\nFirst line, typed");
        assert_eq!(saved.summary.aliases, vec!["Roadmap".to_string()]);
        assert_eq!(db.get_note(id).await.unwrap().body_md, saved.body_md);

        // The same update again changes nothing
        let before = db.get_note(id).await.unwrap();
        db.apply_note_doc_update(id, &editor.encode_state_as_update()).await.unwrap();
        assert_eq!(db.get_note(id).await.unwrap(), before);
    }

    #[tokio::test]
    async fn a_markdown_write_merges_with_typing_not_yet_saved() {
        let db = db().await;
        let id = note(&db, "Para one\n\nPara two").await;
        let editor = open_editor(&db, id).await;
        let editor_vector = editor.state_vector();

        // The person types in the first paragraph; meanwhile Cilica rewrites the second
        editor.apply_markdown("Para one, typed\n\nPara two").unwrap();
        let typed = editor.encode_diff(&editor_vector).unwrap();
        db.set_note_body(id, "Para one\n\nPara two, **edited**", Author::Ai, None).await.unwrap();

        // Both land, whichever way round they reach each other
        let saved = db.apply_note_doc_update(id, &typed).await.unwrap();
        assert_eq!(saved.body_md, "Para one, typed\n\nPara two, **edited**");
        editor.apply_update(&db.note_doc_diff(id, Some(&editor.state_vector())).await.unwrap()).unwrap();
        assert_eq!(editor.to_markdown().unwrap(), saved.body_md);
    }

    #[tokio::test]
    async fn a_diff_carries_only_what_the_replica_lacks() {
        let db = db().await;
        let id = note(&db, "One").await;
        let editor = open_editor(&db, id).await;
        let nothing = db.note_doc_diff(id, Some(&editor.state_vector())).await.unwrap();
        let everything = db.note_doc_diff(id, None).await.unwrap();
        assert!(nothing.len() < everything.len());
        db.set_note_body(id, "One two", Author::User, None).await.unwrap();
        editor.apply_update(&db.note_doc_diff(id, Some(&editor.state_vector())).await.unwrap()).unwrap();
        assert_eq!(editor.to_markdown().unwrap(), "One two");
    }

    #[tokio::test]
    async fn restoring_a_version_puts_back_its_properties_exactly() {
        let db = db().await;
        let id = note(&db, "Plain body").await;
        db.set_note_body(id, "---\nrelated: [\"[[B]]\"]\n---\nPlain body, then more", Author::Ai, None).await.unwrap();
        let version = db.list_note_versions(id).await.unwrap().pop().unwrap();
        assert_eq!(version.body_md, "Plain body");
        let restored = db.restore_note_version(version.id, Author::User).await.unwrap();
        assert_eq!(restored.body_md, "Plain body");
        assert_eq!(open_editor(&db, id).await.to_markdown().unwrap(), "Plain body");
    }

    #[tokio::test]
    async fn an_import_keeps_the_markdown_as_it_came_in_its_first_version() {
        let db = db().await;
        let raw = "Text with ![chart](x.png) inside";
        let w = crate::ImportWrite {
            provider: "test".into(),
            external_id: "1".into(),
            title: "Imported".into(),
            body_md: raw.into(),
            kind: NoteKind::Manual,
            meeting_app: None,
            started_at: None,
            ended_at: None,
            duration_ms: None,
            created_at: now(),
            updated_at: now(),
            category_id: None,
            timed: true,
            speakers: Vec::new(),
            segments: Vec::new(),
        };
        let id = db.insert_imported_note(&w).await.unwrap();
        assert!(has_doc(&db, id).await);
        assert_eq!(db.get_note(id).await.unwrap().body_md, "Text with\n\n![chart](x.png)\n\ninside");
        assert_eq!(db.list_note_versions(id).await.unwrap()[0].body_md, raw);
    }

    // ---------- Converting existing notes ---------- //

    #[tokio::test]
    async fn conversion_backs_up_first_then_converts_and_reports_changes() {
        // On disk: the backup is a copy of the database file
        let dir = std::env::temp_dir().join(format!("cilica-docs-{}", new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Db::open(&dir.join("cilica.db")).await.unwrap();
        let same = legacy_note(&db, "# Title\n\n- one\n- two\n").await;
        let props = legacy_note(&db, "---\naliases: [X]\n---\n\nKept *as is*").await;
        let image = legacy_note(&db, "Text ![a](a.png) text").await;
        let layout = legacy_note(&db, "## Plan\n- one\n\nSee [14:02] and \\frac").await;
        let lossy = legacy_note(&db, "<span class=\"red\">Red</span> words").await;
        let empty = legacy_note(&db, "").await;
        let before = db.get_note(image).await.unwrap();

        // The backup comes first, once
        let backups = dir.join("backups");
        let backup = db.back_up_before_note_docs(&backups).await.unwrap().expect("a backup is written");
        assert!(backup.ends_with(NOTE_DOCS_BACKUP) && backup.exists());
        assert!(!backups.join(format!("{NOTE_DOCS_BACKUP}.partial")).exists());
        assert_eq!(db.back_up_before_note_docs(&backups).await.unwrap(), None, "an existing backup is kept");
        let copy = Db::open(&backup).await.unwrap();
        assert_eq!(copy.get_note(image).await.unwrap().body_md, "Text ![a](a.png) text");

        // Every note converts; only the one that reads differently is reported
        let report = db.convert_note_docs().await.unwrap();
        assert_eq!(report.converted, 6);
        assert_eq!(report.changed, vec![image, layout, lossy]);
        assert_eq!(report.content_changed, vec![lossy], "an image split out of its line, a blank line and escapes are layout");
        assert_eq!(db.get_note(layout).await.unwrap().body_md, "## Plan\n\n- one\n\nSee \\[14:02\\] and \\\\frac");
        for id in [same, props, image, layout, lossy, empty] {
            assert!(has_doc(&db, id).await);
        }
        assert_eq!(db.notes_without_docs().await.unwrap(), 0);

        // Bodies are what the documents derive; nothing looks edited
        assert_eq!(db.get_note(same).await.unwrap().body_md, "# Title\n\n- one\n- two");
        assert_eq!(db.get_note(props).await.unwrap().body_md, "---\naliases: [X]\n---\n\nKept *as is*");
        let after = db.get_note(image).await.unwrap();
        assert_eq!(after.body_md, "Text\n\n![a](a.png)\n\ntext");
        assert_eq!(after.updated_at, before.updated_at);

        // The original of each changed note is in its history
        let versions = db.list_note_versions(image).await.unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0].body_md, "Text ![a](a.png) text");
        assert_eq!(db.list_note_versions(lossy).await.unwrap()[0].body_md, "<span class=\"red\">Red</span> words");
        assert!(db.list_note_versions(same).await.unwrap().is_empty());

        // Nothing is left for a second run, and no second backup
        assert_eq!(db.convert_note_docs().await.unwrap(), NoteDocConversion::default());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn an_interrupted_conversion_carries_on() {
        let db = db().await;
        let ids = [legacy_note(&db, "One").await, legacy_note(&db, "Two").await, legacy_note(&db, "Three").await];

        // Opened in the editor and written to before the conversion reached them
        db.note_doc_diff(ids[0], None).await.unwrap();
        db.set_note_body(ids[1], "Two, edited", Author::User, None).await.unwrap();
        assert_eq!(db.notes_without_docs().await.unwrap(), 1);

        let report = db.convert_note_docs().await.unwrap();
        assert_eq!(report.converted, 1);
        assert_eq!(db.get_note(ids[1]).await.unwrap().body_md, "Two, edited");
        assert_eq!(open_editor(&db, ids[2]).await.to_markdown().unwrap(), "Three");
    }

    #[tokio::test]
    async fn two_devices_converting_the_same_note_merge_into_one() {
        let (a, b) = (db().await, db().await);
        let body = "# Same\n\nOn both computers";
        let (ida, idb) = (legacy_note(&a, body).await, legacy_note(&b, body).await);
        a.convert_note_docs().await.unwrap();
        b.convert_note_docs().await.unwrap();
        let merged = open_editor(&a, ida).await;
        merged.apply_update(&b.note_doc_diff(idb, None).await.unwrap()).unwrap();
        assert_eq!(merged.to_markdown().unwrap(), "# Same\n\nOn both computers");
        assert!(merged.is_pristine_import());
    }
}
