//! Gists: Cilica's one-line summary of a note, shown in hover previews (tab peek, graph peek).
//!
//! The small model writes a gist when you leave a note you changed, or when you ask for gists of
//! older notes in Settings › AI. A note's own `description` property always wins and costs nothing:
//! every body write copies it straight into the gist.
//!
//! A gist remembers the plain text it was written from (`gist_source`). Every body write compares
//! the new text with it, and once enough words have changed the gist is marked stale: lists stop
//! returning it (previews show the snippet instead) until a new one is written.
//!
//! Snippets live here too: [`Db::refresh_snippets`] rewrites the snippets that older rules wrote.

use std::collections::HashMap;

use cilica_domain::{Id, properties};
use sqlx::{Row, Sqlite, SqliteExecutor, Transaction};

use crate::notes::{markdown_to_plain, snippet_from_markdown};
use crate::{Db, StoreError, StoreResult, codec};

/// Notes shorter than this get no written gist: the snippet already says it all.
pub const GIST_MIN_WORDS: usize = 40;

/// The longest gist kept, in characters.
pub const GIST_MAX_CHARS: usize = 200;

/// The snippet rules in use. Snippets written by older rules are rewritten once at launch.
pub const SNIPPET_REV: i64 = 1;

/// Fewer changed words than this never make a gist stale (fixing typos, a word here and there).
const STALE_MIN_WORDS: usize = 12;
/// Share of the note's words that must change before its gist is stale.
const STALE_SHARE: f64 = 0.15;
/// This many changed words always make a gist stale, however long the note.
const STALE_MAX_WORDS: usize = 150;

/// A note that should get a gist from the small model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GistWanted {
    pub id: Id,
    pub title: String,
    pub body_md: String,
}

// ── Text ───────────────────────────────────────────────────────────────────

/// The note's `description` property, trimmed, when it has a non-empty one.
pub fn description(markdown: &str) -> Option<String> {
    let yaml = properties::split(markdown).0?;
    let text = properties::get(yaml, properties::DESCRIPTION)?;
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    (!text.is_empty()).then(|| clip(&text))
}

/// Words in a note's plain text.
pub fn word_count(markdown: &str) -> usize {
    words(&markdown_to_plain(markdown)).len()
}

/// Whether a note is long enough for the small model to write it a gist (and has no description).
pub fn wants_written_gist(markdown: &str) -> bool {
    description(markdown).is_none() && word_count(markdown) >= GIST_MIN_WORDS
}

/// Whether `new` has drifted far enough from `old` (both plain text) that a gist written from
/// `old` no longer describes it. Counts words added and removed, ignoring order and case.
pub fn gist_changed(old: &str, new: &str) -> bool {
    let (old, new) = (words(old), words(new));
    let mut counts: HashMap<&str, i64> = HashMap::new();
    for w in &old {
        *counts.entry(w.as_str()).or_default() += 1;
    }
    for w in &new {
        *counts.entry(w.as_str()).or_default() -= 1;
    }
    let changed = counts.values().map(|c| c.unsigned_abs() as usize).sum::<usize>();
    let total = old.len().max(new.len()).max(1);
    changed >= STALE_MIN_WORDS && (changed as f64 >= total as f64 * STALE_SHARE || changed >= STALE_MAX_WORDS)
}

/// A gist as stored: one line, at most [`GIST_MAX_CHARS`].
fn clip(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= GIST_MAX_CHARS {
        return line;
    }
    let cut: String = line.chars().take(GIST_MAX_CHARS - 1).collect();
    let cut = cut.rfind(' ').map_or(cut.as_str(), |i| &cut[..i]).trim_end_matches([',', ';', ':']);
    format!("{cut}…")
}

fn words(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_lowercase).collect()
}

// ── Keeping gists in step with bodies ───────────────────────────────────────

/// Called by every body write, inside its transaction, after the new body is stored: copies a
/// `description` into the gist, or marks a written gist stale once the body has drifted from it.
pub(crate) async fn sync_gist(tx: &mut Transaction<'_, Sqlite>, id: Id, old_body: &str, new_body: &str) -> StoreResult<()> {
    if let Some(text) = description(new_body) {
        return store_gist(&mut **tx, id, &text, new_body, Source { stale: false, by_cilica: false }).await;
    }
    let row = sqlx::query("SELECT gist, gist_source FROM notes WHERE id = ? AND gist IS NOT NULL AND gist_stale = 0")
        .bind(codec::id(id))
        .fetch_optional(&mut **tx)
        .await?;
    let Some(row) = row else { return Ok(()) };
    let gist: String = row.try_get("gist")?;
    let source: Option<String> = row.try_get("gist_source")?;
    // A gist copied from a description that is gone now, or one written from text that changed.
    let was_description = description(old_body).is_some_and(|d| d == gist);
    let drifted = source.is_none_or(|s| gist_changed(&s, &markdown_to_plain(new_body)));
    if was_description || drifted {
        sqlx::query("UPDATE notes SET gist_stale = 1 WHERE id = ?").bind(codec::id(id)).execute(&mut **tx).await?;
    }
    Ok(())
}

/// Where a gist came from, as [`store_gist`] records it.
struct Source {
    /// The note changed a lot after the gist was written from it.
    stale: bool,
    /// Cilica wrote it, rather than it being the note's `description`.
    by_cilica: bool,
}

async fn store_gist<'e>(ex: impl SqliteExecutor<'e>, id: Id, gist: &str, from_body: &str, source: Source) -> StoreResult<()> {
    sqlx::query("UPDATE notes SET gist = ?, gist_source = ?, gist_stale = ?, gist_by_cilica = ? WHERE id = ?")
        .bind(clip(gist))
        .bind(markdown_to_plain(from_body))
        .bind(i64::from(source.stale))
        .bind(i64::from(source.by_cilica))
        .bind(codec::id(id))
        .execute(ex)
        .await?;
    Ok(())
}

impl Db {
    /// Store a gist Cilica wrote from `from_body` (the body the model read). If the note has changed a
    /// lot since then, the gist is kept but marked stale straight away. Does not move `updated_at`.
    pub async fn set_note_gist(&self, id: Id, gist: &str, from_body: &str) -> StoreResult<()> {
        let gist = gist.trim();
        if gist.is_empty() {
            return Err(StoreError::Invalid("A summary needs some text.".into()));
        }
        let mut tx = self.begin_write().await?;
        let current: Option<String> = sqlx::query_scalar("SELECT body_md FROM notes WHERE id = ?")
            .bind(codec::id(id))
            .fetch_optional(&mut *tx)
            .await?;
        let Some(current) = current else { return Err(StoreError::NotFound("That note".into())) };
        let stale = current != from_body && gist_changed(&markdown_to_plain(from_body), &markdown_to_plain(&current));
        store_gist(&mut *tx, id, gist, from_body, Source { stale, by_cilica: true }).await?;
        tx.commit().await?;
        Ok(())
    }

    /// The note's gist while it still describes the note, else `None`.
    pub async fn note_gist(&self, id: Id) -> StoreResult<Option<String>> {
        let gist: Option<Option<String>> = sqlx::query_scalar("SELECT CASE WHEN gist_stale = 0 THEN gist END FROM notes WHERE id = ?")
            .bind(codec::id(id))
            .fetch_optional(self.pool())
            .await?;
        gist.ok_or_else(|| StoreError::NotFound("That note".into()))
    }

    /// Notes (not in Trash) that should get a gist from the small model: long enough, without a
    /// description, and with no gist or a stale one. Most recently edited first.
    pub async fn notes_wanting_gists(&self) -> StoreResult<Vec<GistWanted>> {
        let rows = sqlx::query(
            "SELECT id, title, body_md FROM notes WHERE deleted_at IS NULL AND (gist IS NULL OR gist_stale = 1) \
             ORDER BY updated_at DESC",
        )
        .fetch_all(self.pool())
        .await?;
        let mut out = Vec::new();
        for row in &rows {
            let body_md: String = row.try_get("body_md")?;
            if wants_written_gist(&body_md) {
                out.push(GistWanted { id: codec::parse_id(&row.try_get::<String, _>("id")?)?, title: row.try_get("title")?, body_md });
            }
        }
        Ok(out)
    }

    /// Rewrite snippets that older rules wrote ([`SNIPPET_REV`]) and copy descriptions into gists.
    /// Runs at launch; one cheap lookup when there is nothing to do. Meeting snippets are written
    /// by the small model and are left alone. Returns how many notes were rewritten.
    pub async fn refresh_snippets(&self) -> StoreResult<u32> {
        let rows = sqlx::query("SELECT id, kind, body_md FROM notes WHERE snippet_rev < ?")
            .bind(SNIPPET_REV)
            .fetch_all(self.pool())
            .await?;
        if rows.is_empty() {
            return Ok(0);
        }
        let mut tx = self.begin_write().await?;
        for row in &rows {
            let id: String = row.try_get("id")?;
            let body: String = row.try_get("body_md")?;
            let manual = row.try_get::<String, _>("kind")? != "meeting";
            if manual {
                sqlx::query("UPDATE notes SET snippet = ? WHERE id = ? AND body_md = ?")
                    .bind(snippet_from_markdown(&body))
                    .bind(&id)
                    .bind(&body)
                    .execute(&mut *tx)
                    .await?;
            }
            if let Some(text) = description(&body) {
                store_gist(&mut *tx, codec::parse_id(&id)?, &text, &body, Source { stale: false, by_cilica: false }).await?;
            }
            sqlx::query("UPDATE notes SET snippet_rev = ? WHERE id = ?").bind(SNIPPET_REV).bind(&id).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(rows.len() as u32)
    }
}

#[cfg(test)]
mod tests {
    use cilica_domain::Author;

    use super::*;
    use crate::notes::NewNote;

    fn prose(words: usize, seed: &str) -> String {
        (0..words).map(|i| format!("{seed}{i}")).collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn small_edits_keep_a_gist_and_rewrites_do_not() {
        let base = prose(200, "w");
        assert!(!gist_changed(&base, &base));
        // A few words changed: still the same note.
        let tweaked = base.replacen("w1 ", "x1 ", 1).replacen("w2 ", "x2 ", 1);
        assert!(!gist_changed(&base, &tweaked));
        // A new paragraph of 40 words in a 200-word note.
        assert!(gist_changed(&base, &format!("{base} {}", prose(40, "new"))));
        // Short notes need at least a dozen changed words.
        assert!(!gist_changed("one two three", "one two four five"));
        // Long notes: 150 changed words is always enough.
        let long = prose(3000, "w");
        assert!(gist_changed(&long, &format!("{long} {}", prose(150, "n"))));
        assert!(!gist_changed(&long, &format!("{long} {}", prose(100, "n"))));
        // Order and case do not count.
        assert!(!gist_changed("Alpha beta gamma", "gamma ALPHA beta"));
    }

    #[test]
    fn descriptions_are_read_from_properties() {
        assert_eq!(description("---\ndescription: Plans for the  Q3 launch\n---\nBody").as_deref(), Some("Plans for the Q3 launch"));
        assert_eq!(description("---\ndescription: \n---\nBody"), None);
        assert_eq!(description("No properties"), None);
        assert!(!wants_written_gist(&format!("---\ndescription: Set\n---\n{}", prose(100, "w"))));
        assert!(wants_written_gist(&prose(GIST_MIN_WORDS, "w")));
        assert!(!wants_written_gist(&prose(GIST_MIN_WORDS - 1, "w")));
    }

    #[test]
    fn gists_are_one_short_line() {
        assert_eq!(clip("  Two\nlines  "), "Two lines");
        let long = clip(&prose(100, "word"));
        assert!(long.chars().count() <= GIST_MAX_CHARS);
        assert!(long.ends_with('…'));
    }

    async fn note_with(db: &Db, body: &str) -> Id {
        let n = db.create_note(NewNote { title: "Plan".into(), ..Default::default() }).await.unwrap();
        db.set_note_body(n.id, body, Author::User, None).await.unwrap();
        n.id
    }

    async fn listed_gist(db: &Db, id: Id) -> Option<String> {
        db.list_notes().await.unwrap().into_iter().find(|n| n.id == id).unwrap().gist
    }

    async fn listed_by_cilica(db: &Db, id: Id) -> bool {
        db.list_notes().await.unwrap().into_iter().find(|n| n.id == id).unwrap().gist_by_cilica
    }

    #[tokio::test]
    async fn a_gist_shows_until_the_note_drifts_from_it() {
        let db = Db::open_in_memory().await.unwrap();
        let body = prose(100, "w");
        let id = note_with(&db, &body).await;
        assert_eq!(db.notes_wanting_gists().await.unwrap().len(), 1);

        db.set_note_gist(id, "Plans for the launch.", &body).await.unwrap();
        assert_eq!(listed_gist(&db, id).await.as_deref(), Some("Plans for the launch."));
        assert_eq!(db.note_gist(id).await.unwrap().as_deref(), Some("Plans for the launch."));
        assert!(listed_by_cilica(&db, id).await, "previews mark a summary Cilica wrote");
        assert!(db.notes_wanting_gists().await.unwrap().is_empty());

        // A small edit keeps it.
        let edited = body.replacen("w5 ", "five ", 1);
        db.set_note_body(id, &edited, Author::User, None).await.unwrap();
        assert!(listed_gist(&db, id).await.is_some());

        // Rewriting the note hides it and asks for a new one.
        db.set_note_body(id, &prose(100, "other"), Author::User, None).await.unwrap();
        assert_eq!(listed_gist(&db, id).await, None);
        assert_eq!(db.note_gist(id).await.unwrap(), None);
        assert_eq!(db.notes_wanting_gists().await.unwrap()[0].id, id);

        // A gist written from an old body is stale at once.
        db.set_note_gist(id, "Old news.", &body).await.unwrap();
        assert_eq!(listed_gist(&db, id).await, None);
        db.set_note_gist(id, "Fresh.", &prose(100, "other")).await.unwrap();
        assert_eq!(listed_gist(&db, id).await.as_deref(), Some("Fresh."));
    }

    #[tokio::test]
    async fn a_description_is_the_gist_for_free() {
        let db = Db::open_in_memory().await.unwrap();
        let id = note_with(&db, &format!("---\ndescription: Hiring plan for Q3\n---\n{}", prose(100, "w"))).await;
        assert_eq!(listed_gist(&db, id).await.as_deref(), Some("Hiring plan for Q3"));
        assert!(!listed_by_cilica(&db, id).await, "the note's own words are not Cilica's");
        assert!(db.notes_wanting_gists().await.unwrap().is_empty(), "no model call for a described note");

        // A save of the text alone keeps the properties, and so the gist.
        db.set_note_body(id, &prose(101, "w"), Author::User, None).await.unwrap();
        assert_eq!(listed_gist(&db, id).await.as_deref(), Some("Hiring plan for Q3"));

        // Taking the description away (empty properties) takes its gist with it.
        db.set_note_body(id, &format!("---\n---\n{}", prose(100, "w")), Author::User, None).await.unwrap();
        assert_eq!(listed_gist(&db, id).await, None);
        assert_eq!(db.notes_wanting_gists().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn short_and_deleted_notes_want_no_gist() {
        let db = Db::open_in_memory().await.unwrap();
        note_with(&db, "Milk, eggs").await;
        let gone = note_with(&db, &prose(100, "w")).await;
        db.trash_note(gone).await.unwrap();
        assert!(db.notes_wanting_gists().await.unwrap().is_empty());
        assert!(matches!(db.set_note_gist(cilica_domain::new_id(), "x", "").await, Err(StoreError::NotFound(_))));
    }

    #[tokio::test]
    async fn old_snippets_are_rewritten_once() {
        let db = Db::open_in_memory().await.unwrap();
        let id = note_with(&db, "# Plan\n\nShip the beta in May.\n").await;
        let described = note_with(&db, "---\ndescription: Notes from the offsite\n---\nText").await;
        sqlx::query("UPDATE notes SET snippet = 'Plan', snippet_rev = 0, gist = NULL").execute(db.pool()).await.unwrap();

        assert_eq!(db.refresh_snippets().await.unwrap(), 2);
        let notes = db.list_notes().await.unwrap();
        assert_eq!(notes.iter().find(|n| n.id == id).unwrap().snippet, "Ship the beta in May.");
        assert_eq!(notes.iter().find(|n| n.id == described).unwrap().gist.as_deref(), Some("Notes from the offsite"));
        assert_eq!(db.refresh_snippets().await.unwrap(), 0, "nothing left to do");
    }
}
