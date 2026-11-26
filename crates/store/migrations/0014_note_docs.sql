-- Each note's body as a Yjs document (crates/notedoc), the source of truth for what the note says.
-- `notes.body_md` is derived from it on every write and kept for search, links, export and the
-- assistant. `state` is the whole document as a v2 Yjs update; `state_vector` (v1) is what a sync
-- peer compares against. Notes written before this table existed get their document from their
-- Markdown on first launch (`Db::convert_note_docs`), or on their first write, whichever is first.
CREATE TABLE note_docs (
  note_id       TEXT PRIMARY KEY NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  state         BLOB NOT NULL,
  state_vector  BLOB NOT NULL,
  updated_at    TEXT NOT NULL
);
