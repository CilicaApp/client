//! Notes, categories, versions, trash, search. Owner: Core agent.
//!
//! Every command here is part of the IPC contract in `src/ipc/bindings.ts`. Keep names, arguments and
//! return types as they are unless the orchestrator agrees to a change.
//!
//! UI-initiated writes do not emit `data_changed` (the UI updates its own cache). The exceptions are
//! side effects the UI did not ask for: the Trash purge, and renumbering siblings after a move.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use cilica_attachments::{FOLDER, NoteImages, externalize_inline_images, referenced_names};
use cilica_domain::*;
use cilica_store::NewNote;
use tauri::{AppHandle, State};

use crate::core::Core;

/// Trash keeps notes this long.
const TRASH_DAYS: u32 = 30;

/// Called once at startup, after the database is open: purge old Trash now and about daily, and
/// repair any search rows a crash left behind.
pub fn setup(app: &AppHandle, core: &Core) -> AppResult<()> {
    let _ = app;
    let db = core.db.clone();
    let events = core.events.clone();
    tauri::async_runtime::spawn(async move {
        // Notes written before documents existed get theirs, once (`Core::init` backed up first)
        match db.convert_note_docs().await {
            Ok(report) if report.converted == 0 => {}
            Ok(report) => {
                tracing::info!(
                    notes = report.converted,
                    changed = report.changed.len(),
                    content_changed = report.content_changed.len(),
                    "converted notes into documents"
                );
                // Ids only, never content: each one's original Markdown is its newest version and in the backup
                for id in &report.content_changed {
                    tracing::warn!(note = %id, "this note reads differently as a document; its original is in its history");
                }
                events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Notes, DataScope::Versions], note_id: None });
            }
            Err(error) => tracing::warn!(%error, "could not convert every note into a document; the rest convert when next opened or written"),
        }
        match db.repair_search_index().await {
            Ok(0) => {}
            Ok(n) => tracing::info!(notes = n, "rebuilt missing search rows"),
            Err(error) => tracing::warn!(%error, "could not check the search index"),
        }
        // Read links from notes written before the link index existed (once), so the first graph opens fast.
        match db.refresh_link_index().await {
            Ok(0) => {}
            Ok(n) => tracing::info!(notes = n, "indexed links"),
            Err(error) => tracing::warn!(%error, "could not index links"),
        }
        // Snippets written by older rules catch up once, and descriptions become preview summaries.
        match db.refresh_snippets().await {
            Ok(0) => {}
            Ok(n) => tracing::info!(notes = n, "refreshed snippets"),
            Err(error) => tracing::warn!(%error, "could not refresh snippets"),
        }
        // Wall-clock check every hour, so a laptop that sleeps through the night still purges.
        let mut last_purge: Option<Timestamp> = None;
        loop {
            if last_purge.is_none_or(|t| now() - t >= chrono::TimeDelta::hours(24)) {
                match db.purge_trash_older_than(TRASH_DAYS).await {
                    Ok(0) => {}
                    Ok(n) => {
                        tracing::info!(notes = n, "purged old Trash");
                        events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Trash], note_id: None });
                    }
                    Err(error) => tracing::warn!(%error, "could not purge old Trash"),
                }
                last_purge = Some(now());
            }
            tokio::time::sleep(Duration::from_secs(60 * 60)).await;
        }
    });
    Ok(())
}

/// Facts for Home from the last seven days of meetings: the word said most and lines worth
/// hearing again. Counted locally; nothing leaves the machine.
#[tauri::command]
#[specta::specta]
pub async fn get_home_glance(core: State<'_, Core>) -> AppResult<HomeGlance> {
    Ok(core.db.home_glance(now() - chrono::TimeDelta::days(7)).await?)
}

/// What a note's own history says about it, for About this note: how it grew and when it was
/// written (from its saved versions), its links, and for a meeting who spoke when. Counted
/// locally, in this computer's time zone.
#[tauri::command]
#[specta::specta]
pub async fn note_about(core: State<'_, Core>, note_id: Id) -> AppResult<NoteAbout> {
    Ok(core.db.note_about(note_id).await?)
}

/// Every note that is not in Trash, newest first within its category.
#[tauri::command]
#[specta::specta]
pub async fn list_notes(core: State<'_, Core>) -> AppResult<Vec<NoteSummary>> {
    Ok(core.db.list_notes().await?)
}

/// Notes in Trash, most recently deleted first.
#[tauri::command]
#[specta::specta]
pub async fn list_trash(core: State<'_, Core>) -> AppResult<Vec<NoteSummary>> {
    Ok(core.db.list_trash().await?)
}

#[tauri::command]
#[specta::specta]
pub async fn get_note(core: State<'_, Core>, note_id: Id) -> AppResult<Note> {
    Ok(core.db.get_note(note_id).await?)
}

/// A new empty manual note at the top of the category (or of Notes).
#[tauri::command]
#[specta::specta]
pub async fn create_note(core: State<'_, Core>, category_id: Option<Id>) -> AppResult<Note> {
    Ok(core.db.create_note(NewNote { category_id, ..Default::default() }).await?)
}

#[tauri::command]
#[specta::specta]
pub async fn rename_note(core: State<'_, Core>, note_id: Id, title: String) -> AppResult<NoteSummary> {
    let before = core.db.get_note_summary(note_id).await?.title;
    let summary = core.db.rename_note(note_id, &title).await?;
    // Links to the old title follow the note, as in Obsidian. Those notes changed without the UI asking.
    let relinked = core.db.relink_after_rename(note_id, &before, &summary.title).await?;
    if !relinked.is_empty() {
        core.events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Notes], note_id: None });
    }
    Ok(summary)
}

/// The link graph: every note, plus the people, tags and notes not created yet they link to.
/// With `focus`, only what is within `depth` links (1–3) of that note: the local graph.
#[tauri::command]
#[specta::specta]
pub async fn get_link_graph(core: State<'_, Core>, focus: Option<Id>, depth: u32) -> AppResult<LinkGraph> {
    Ok(core.db.link_graph(focus, depth).await?)
}

/// Notes that link to this one, and notes that mention its title without a link.
#[tauri::command]
#[specta::specta]
pub async fn get_backlinks(core: State<'_, Core>, note_id: Id) -> AppResult<Backlinks> {
    Ok(core.db.backlinks(note_id).await?)
}

/// Turn the first unlinked mention of `target_note_id`'s title in `source_note_id` into a `[[link]]`.
#[tauri::command]
#[specta::specta]
pub async fn link_mention(core: State<'_, Core>, source_note_id: Id, target_note_id: Id) -> AppResult<NoteSummary> {
    Ok(core.db.link_mention(source_note_id, target_note_id).await?)
}

/// Notes this one could link to, best first (at most 3). Worked out when asked, not in the background.
#[tauri::command]
#[specta::specta]
pub async fn get_link_suggestions(core: State<'_, Core>, note_id: Id) -> AppResult<Vec<LinkSuggestion>> {
    Ok(core.db.link_suggestions(note_id).await?)
}

/// Approve a suggested link: it goes in the note's hidden `related` property, not its text.
#[tauri::command]
#[specta::specta]
pub async fn accept_link_suggestion(core: State<'_, Core>, note_id: Id, target_note_id: Id) -> AppResult<NoteSummary> {
    Ok(core.db.accept_link_suggestion(note_id, target_note_id).await?)
}

/// Turn a suggested link down, so it is not suggested again.
#[tauri::command]
#[specta::specta]
pub async fn dismiss_link_suggestion(core: State<'_, Core>, note_id: Id, target_note_id: Id) -> AppResult<NoteSummary> {
    Ok(core.db.dismiss_link_suggestion(note_id, target_note_id).await?)
}

/// Take an added link off a note (one in its hidden `related` property, not its text), so it is
/// not suggested again. `target` is the title or name the link points at.
#[tauri::command]
#[specta::specta]
pub async fn remove_related_link(core: State<'_, Core>, note_id: Id, target: String) -> AppResult<NoteSummary> {
    Ok(core.db.remove_related_link(note_id, &target).await?)
}

/// Write a note's body as Markdown (History's undo of a restore). It lands on the note's document
/// as one edit, so it merges with typing elsewhere; the editor itself saves through
/// `apply_note_doc_update`. The store decides when to snapshot a version.
///
/// Inline `data:` images are saved as attachments first, so the body that is stored points at
/// files; the note then gets `data_changed` so the editor picks that up.
#[tauri::command]
#[specta::specta]
pub async fn update_note_body(app: AppHandle, core: State<'_, Core>, images: State<'_, NoteImages>, note_id: Id, body_md: String) -> AppResult<NoteSummary> {
    // Cheap check first; only bodies with inline images are rewritten
    let externalized = if body_md.contains("data:image/") { Some(externalize_inline_images(&body_md, images.store()).await) } else { None };
    let body_md = match &externalized {
        Some(done) if done.converted > 0 => done.markdown.as_str(),
        _ => body_md.as_str(),
    };
    let summary = core.db.set_note_body(note_id, body_md, Author::User, None).await?;

    // Images in the note may need their text read
    if body_md.contains(FOLDER) {
        crate::commands::image_text::wake(&app);
    }

    // Tell the editor its images moved to files
    if externalized.is_some_and(|done| done.converted > 0) {
        core.events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Notes], note_id: Some(note_id) });
    }
    Ok(summary)
}

// ── The note's document (the editor's side) ─────────────────────────────

/// What the editor lacks of a note's Yjs document, as a base64 Yjs update (v1). Without
/// `state_vector` it is the whole document (opening the note); with the editor's base64 state
/// vector it is only what was written elsewhere since (the assistant, an import, a restore).
#[tauri::command]
#[specta::specta]
pub async fn get_note_doc_update(core: State<'_, Core>, note_id: Id, state_vector: Option<String>) -> AppResult<String> {
    let vector = state_vector.as_deref().map(from_base64).transpose()?;
    let update = core.db.note_doc_diff(note_id, vector.as_deref()).await?;
    Ok(BASE64.encode(update))
}

/// Save the editor's changes: a base64 Yjs update (v1) to the note's document. Called debounced
/// while typing. The store applies it, derives the Markdown and decides when to snapshot a version.
///
/// Inline `data:` images (pasted HTML can carry them) are saved as attachments, then swapped into
/// the document; the returned body says so, and the editor catches up with that change.
#[tauri::command]
#[specta::specta]
pub async fn apply_note_doc_update(app: AppHandle, core: State<'_, Core>, images: State<'_, NoteImages>, note_id: Id, update: String) -> AppResult<NoteBodySaved> {
    let mut saved = core.db.apply_note_doc_update(note_id, &from_base64(&update)?).await?;

    // Inline images become files, without a version: the note reads the same
    if saved.body_md.contains("data:image/") {
        let done = externalize_inline_images(&saved.body_md, images.store()).await;
        if done.converted > 0 && core.db.replace_note_body_in_place(note_id, &saved.body_md, &done.markdown).await? {
            let note = core.db.get_note(note_id).await?;
            saved = NoteBodySaved { summary: core.db.get_note_summary(note_id).await?, body_md: note.body_md };
        }
    }

    // Images in the note may need their text read
    if saved.body_md.contains(FOLDER) {
        crate::commands::image_text::wake(&app);
    }
    Ok(saved)
}

/// Bytes the editor sent as base64.
fn from_base64(text: &str) -> AppResult<Vec<u8>> {
    BASE64.decode(text).map_err(|_| AppError::invalid("The editor sent a change Cilica could not read. Reopen the note and try again."))
}

/// Move a note into a category (or out, with `None`) at a fractional position, or to the top when
/// `position` is `None`.
#[tauri::command]
#[specta::specta]
pub async fn move_note(core: State<'_, Core>, note_id: Id, category_id: Option<Id>, position: Option<f64>) -> AppResult<NoteSummary> {
    let (note, renumbered) = match position {
        Some(position) => core.db.move_note_rebalanced(note_id, category_id, position).await?,
        None => {
            let (notes, renumbered) = core.db.move_notes(&[note_id], category_id, None).await?;
            let note = notes.into_iter().next().ok_or_else(|| AppError::not_found("That note is in Trash or no longer exists. Restore it first, then move it."))?;
            (note, renumbered)
        }
    };
    if renumbered {
        core.events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Notes], note_id: None });
    }
    Ok(note)
}

/// Soft delete. Trash keeps notes for 30 days.
#[tauri::command]
#[specta::specta]
pub async fn trash_note(core: State<'_, Core>, note_id: Id) -> AppResult<()> {
    Ok(core.db.trash_note(note_id).await?)
}

#[tauri::command]
#[specta::specta]
pub async fn restore_note(core: State<'_, Core>, note_id: Id) -> AppResult<NoteSummary> {
    Ok(core.db.restore_note(note_id).await?)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_note_forever(core: State<'_, Core>, note_id: Id) -> AppResult<()> {
    Ok(core.db.delete_note_forever(note_id).await?)
}

/// Move several notes to Trash at once. Returns how many were moved.
#[tauri::command]
#[specta::specta]
pub async fn trash_notes(core: State<'_, Core>, note_ids: Vec<Id>) -> AppResult<u32> {
    Ok(core.db.trash_notes(&note_ids).await?)
}

/// Bring several notes back from Trash, as a block on top of their categories in the order given.
#[tauri::command]
#[specta::specta]
pub async fn restore_notes(core: State<'_, Core>, note_ids: Vec<Id>) -> AppResult<Vec<NoteSummary>> {
    Ok(core.db.restore_notes(&note_ids).await?)
}

/// Delete several notes from Trash for good. Notes not in Trash are left alone. Returns how many.
#[tauri::command]
#[specta::specta]
pub async fn delete_notes_forever(core: State<'_, Core>, note_ids: Vec<Id>) -> AppResult<u32> {
    Ok(core.db.delete_notes_forever(&note_ids).await?)
}

/// Move several notes into a category (or out, with `None`) as one block in the order given:
/// from `position` up to the next note, or to the top when `position` is `None`.
#[tauri::command]
#[specta::specta]
pub async fn move_notes(core: State<'_, Core>, note_ids: Vec<Id>, category_id: Option<Id>, position: Option<f64>) -> AppResult<Vec<NoteSummary>> {
    let (notes, renumbered) = core.db.move_notes(&note_ids, category_id, position).await?;
    if renumbered {
        core.events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Notes], note_id: None });
    }
    Ok(notes)
}

/// Drop a note that has nothing in it (no title, body, recording or transcript). Returns whether
/// it was removed.
#[tauri::command]
#[specta::specta]
pub async fn discard_empty_note(core: State<'_, Core>, note_id: Id) -> AppResult<bool> {
    Ok(core.db.discard_empty_note(note_id).await?)
}

/// Returns how many notes were removed.
#[tauri::command]
#[specta::specta]
pub async fn empty_trash(core: State<'_, Core>) -> AppResult<u32> {
    Ok(core.db.empty_trash().await?)
}

#[tauri::command]
#[specta::specta]
pub async fn list_categories(core: State<'_, Core>) -> AppResult<Vec<Category>> {
    Ok(core.db.list_categories().await?)
}

#[tauri::command]
#[specta::specta]
pub async fn create_category(core: State<'_, Core>, name: String) -> AppResult<Category> {
    Ok(core.db.create_category(&name).await?)
}

#[tauri::command]
#[specta::specta]
pub async fn rename_category(core: State<'_, Core>, category_id: Id, name: String) -> AppResult<Category> {
    Ok(core.db.rename_category(category_id, &name).await?)
}

#[tauri::command]
#[specta::specta]
pub async fn reorder_category(core: State<'_, Core>, category_id: Id, position: f64) -> AppResult<Category> {
    let (category, renumbered) = core.db.reorder_category_rebalanced(category_id, position).await?;
    if renumbered {
        core.events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Categories], note_id: None });
    }
    Ok(category)
}

#[tauri::command]
#[specta::specta]
pub async fn set_category_collapsed(core: State<'_, Core>, category_id: Id, collapsed: bool) -> AppResult<Category> {
    Ok(core.db.set_category_collapsed(category_id, collapsed).await?)
}

/// Give the category a palette colour (1..=16) or a custom hex one, or take it away with `None`.
#[tauri::command]
#[specta::specta]
pub async fn set_category_color(core: State<'_, Core>, category_id: Id, color: Option<CategoryColor>) -> AppResult<Category> {
    Ok(core.db.set_category_color(category_id, color).await?)
}

/// Deletes the category; its notes move to uncategorised.
#[tauri::command]
#[specta::specta]
pub async fn delete_category(core: State<'_, Core>, category_id: Id) -> AppResult<()> {
    Ok(core.db.delete_category(category_id).await?)
}

/// Full-text search over titles, bodies and transcripts.
#[tauri::command]
#[specta::specta]
pub async fn search_notes(core: State<'_, Core>, query: String, limit: u32) -> AppResult<Vec<SearchHit>> {
    Ok(core.db.search_notes(&query, limit).await?)
}

/// Notes matching words and details: dates, times, people, tags, links, meeting details, import
/// source, Trash. The command palette parses what was typed into a `NoteQuery`.
#[tauri::command]
#[specta::specta]
pub async fn find_notes(core: State<'_, Core>, query: NoteQuery, limit: u32) -> AppResult<Vec<SearchHit>> {
    Ok(core.db.find_notes(&query, limit).await?)
}

/// The tags, meeting apps and import sources a search can recognise.
#[tauri::command]
#[specta::specta]
pub async fn search_facets(core: State<'_, Core>) -> AppResult<SearchFacets> {
    Ok(core.db.search_facets().await?)
}

/// Conversations with Cilica whose title or messages contain every word.
#[tauri::command]
#[specta::specta]
pub async fn search_threads(core: State<'_, Core>, query: String, limit: u32) -> AppResult<Vec<ThreadHit>> {
    Ok(core.db.search_threads(&query, limit).await?)
}

/// Things said in meetings that are close to a search with no results.
#[tauri::command]
#[specta::specta]
pub async fn near_words(core: State<'_, Core>, query: String) -> AppResult<Vec<NearWord>> {
    Ok(core.db.near_words(&query).await?)
}

/// Newest first.
#[tauri::command]
#[specta::specta]
pub async fn list_note_versions(core: State<'_, Core>, note_id: Id) -> AppResult<Vec<NoteVersion>> {
    Ok(core.db.list_note_versions(note_id).await?)
}

/// Snapshots the current body first, then restores.
#[tauri::command]
#[specta::specta]
pub async fn restore_note_version(core: State<'_, Core>, version_id: Id) -> AppResult<Note> {
    Ok(core.db.restore_note_version(version_id, Author::User).await?)
}

/// Write the note as a .md file to `path`: the title as an H1, then the body. Its images are copied
/// into an `attachments/` folder next to the file.
#[tauri::command]
#[specta::specta]
pub async fn export_note_markdown(core: State<'_, Core>, images: State<'_, NoteImages>, note_id: Id, path: String) -> AppResult<()> {
    let note = core.db.get_note(note_id).await?;
    if path.trim().is_empty() {
        return Err(AppError::invalid("Choose where to save the file."));
    }
    let mut path = PathBuf::from(path);
    if path.extension().is_none() {
        path.set_extension("md");
    }
    tokio::fs::write(&path, note_markdown(&note)).await.map_err(|e| {
        AppError::internal(format!("Cilica could not save {}: {e}. Check that the folder exists and you can write to it.", path.display()))
    })?;

    // Copy the note's images into attachments/ beside the file, so its links work in other apps
    let names: BTreeSet<String> = referenced_names(&note.body_md).collect();
    if let (false, Some(folder)) = (names.is_empty(), path.parent()) {
        let folder = folder.join(FOLDER);
        for name in names {
            let Ok(source) = images.store().absolute(&format!("{FOLDER}/{name}")) else { continue };
            if !tokio::fs::try_exists(&source).await.unwrap_or(false) {
                continue;
            }
            // A missing or unwritable image is skipped; the note itself is already saved
            if tokio::fs::create_dir_all(&folder).await.is_ok() && let Err(error) = tokio::fs::copy(&source, folder.join(&name)).await {
                tracing::warn!(%error, "could not copy an image next to an exported note");
            }
        }
    }
    Ok(())
}

/// The properties (kept on top, where Obsidian reads them), `# Title`, then the body, unless the
/// body already opens with that heading.
fn note_markdown(note: &Note) -> String {
    let title = if note.title.trim().is_empty() { "Untitled" } else { note.title.trim() };
    let heading = format!("# {title}");
    let (yaml, body) = properties::split(&note.body_md);
    let body = body.trim_matches('\n');
    let starts_with_heading = body.lines().find(|l| !l.trim().is_empty()).is_some_and(|l| l.trim() == heading);
    let mut out = match yaml {
        Some(yaml) if !yaml.trim().is_empty() => format!("---\n{}\n---\n\n", yaml.trim_matches('\n')),
        _ => String::new(),
    };
    if !starts_with_heading {
        out.push_str(&format!("{heading}\n\n"));
    }
    if !body.trim().is_empty() {
        out.push_str(body);
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(title: &str, body: &str) -> Note {
        Note {
            id: new_id(),
            title: title.into(),
            body_md: body.into(),
            snippet: String::new(),
            category_id: None,
            kind: NoteKind::Manual,
            meeting_app: None,
            started_at: None,
            ended_at: None,
            position: 0.0,
            created_at: now(),
            updated_at: now(),
            deleted_at: None,
        }
    }

    #[test]
    fn markdown_export() {
        assert_eq!(note_markdown(&note("Plan", "- one\n- two\n")), "# Plan\n\n- one\n- two\n");
        assert_eq!(note_markdown(&note("", "")), "# Untitled\n\n");
        assert_eq!(note_markdown(&note("Plan", "# Plan\n\nBody")), "# Plan\n\nBody\n");
        assert_eq!(note_markdown(&note("Plan", "---\nrelated:\n  - \"[[A]]\"\n---\n\nBody")), "---\nrelated:\n  - \"[[A]]\"\n---\n\n# Plan\n\nBody\n");
    }
}
