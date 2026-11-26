-- Shared notes (docs/architecture.md › Sharing). Each shared note is a space of its own on the
-- server; the personal sync tables keep everything else, and these keep the shared notes.

-- The shared spaces this account is in, with the note each holds once it has arrived here.
-- `role` is 1 viewer, 2 editor, 3 owner. `waiting` means the owner's computer hasn't shared the
-- key with this account yet.
CREATE TABLE note_shares (
  space_id    TEXT PRIMARY KEY NOT NULL,
  note_id     TEXT UNIQUE,
  role        INTEGER NOT NULL,
  owner_id    TEXT NOT NULL,
  owner_name  TEXT NOT NULL DEFAULT '',
  waiting     INTEGER NOT NULL DEFAULT 0,
  shared_at   TEXT NOT NULL
);

-- Each shared note body's place in its space's log: what this device applied, the newest update
-- the server reported, and whether this device sent it in full (the owner, when it was shared).
CREATE TABLE shared_docs (
  note_id      TEXT PRIMARY KEY NOT NULL,
  space_id     TEXT NOT NULL,
  applied_seq  INTEGER NOT NULL DEFAULT 0,
  head_seq     INTEGER NOT NULL DEFAULT 0,
  uploaded     INTEGER NOT NULL DEFAULT 0
);

-- Records in shared spaces (the note's title and details, its transcript): the server change each
-- is based on and its merged fields with their clocks, like sync_records. `dirty` has changes to send.
CREATE TABLE shared_records (
  space_id    TEXT NOT NULL,
  record_id   TEXT NOT NULL,
  collection  TEXT NOT NULL,
  local_id    TEXT NOT NULL,
  change      INTEGER NOT NULL DEFAULT 0,
  state       TEXT NOT NULL,
  dirty       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (space_id, record_id)
);
