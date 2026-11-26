-- Sync with a Cilica server (docs/architecture.md › Sync). Nothing is captured until the sync
-- engine turns capturing on for a signed-in account with its keys unlocked; signing out turns it
-- off and empties every table here. Local data never depends on these tables.

-- One row: whether local changes are captured for sync, for which account, and the newest hybrid
-- logical clock this device issued or saw (records merge field by field on it).
CREATE TABLE sync_state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  capturing  INTEGER NOT NULL DEFAULT 0,
  -- "<server address> <account id>"; '' when not syncing.
  account    TEXT NOT NULL DEFAULT '',
  hlc        TEXT NOT NULL DEFAULT ''
);
INSERT INTO sync_state (id) VALUES (1);

-- Holds a row only inside a transaction that applies changes from the server, so the triggers
-- below don't take them for local changes and send them back.
CREATE TABLE sync_applying (
  id INTEGER PRIMARY KEY
);

-- The change feed: rows written locally since the engine last looked, appended by the triggers
-- below. The engine reads a batch, records what changed, then deletes up to the last seq it read.
CREATE TABLE sync_changes (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  collection  TEXT NOT NULL,
  local_id    TEXT NOT NULL
);

-- Note-body edits (v2 Yjs updates) not yet sent, queued by every write to note_docs.
CREATE TABLE sync_doc_outbox (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id    TEXT NOT NULL,
  update_v2  BLOB NOT NULL
);
CREATE INDEX sync_doc_outbox_note ON sync_doc_outbox(note_id, seq);

-- Every record known to sync: its id on the server, the server change its state is based on
-- (0 when the server doesn't have it yet), and its fields merged with their clocks (JSON). `dirty`
-- means it has local changes to send; `pending` that it came from the server but couldn't be
-- written here yet (its note or person hasn't arrived).
CREATE TABLE sync_records (
  record_id   TEXT PRIMARY KEY NOT NULL,
  collection  TEXT NOT NULL,
  local_id    TEXT NOT NULL,
  change      INTEGER NOT NULL DEFAULT 0,
  state       TEXT NOT NULL,
  dirty       INTEGER NOT NULL DEFAULT 0,
  pending     INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX sync_records_local ON sync_records(collection, local_id);
CREATE INDEX sync_records_dirty ON sync_records(dirty) WHERE dirty = 1;
CREATE INDEX sync_records_pending ON sync_records(pending) WHERE pending = 1;

-- Each note body's place in the server's log: what this device applied, the newest update and
-- snapshot the server reported, and whether its first upload is done.
CREATE TABLE sync_docs (
  note_id       TEXT PRIMARY KEY NOT NULL,
  applied_seq   INTEGER NOT NULL DEFAULT 0,
  head_seq      INTEGER NOT NULL DEFAULT 0,
  snapshot_seq  INTEGER NOT NULL DEFAULT 0,
  uploaded      INTEGER NOT NULL DEFAULT 0,
  deleted       INTEGER NOT NULL DEFAULT 0
);

-- Where each space's changes were read up to.
CREATE TABLE sync_cursors (
  space_id  TEXT PRIMARY KEY NOT NULL,
  cursor    INTEGER NOT NULL
);

-- Capture: each synced table appends its writes to the change feed while capturing, except
-- inside a transaction applying the server's changes. Final transcript lines only: live partial
-- lines change many times a second and are replaced by final ones.

CREATE TRIGGER sync_categories_insert AFTER INSERT ON categories
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('category', NEW.id);
END;

CREATE TRIGGER sync_categories_update AFTER UPDATE ON categories
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('category', NEW.id);
END;

CREATE TRIGGER sync_categories_delete AFTER DELETE ON categories
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('category', OLD.id);
END;

CREATE TRIGGER sync_notes_insert AFTER INSERT ON notes
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('note', NEW.id);
END;

CREATE TRIGGER sync_notes_update AFTER UPDATE ON notes
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('note', NEW.id);
END;

CREATE TRIGGER sync_notes_delete AFTER DELETE ON notes
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('note', OLD.id);
END;

CREATE TRIGGER sync_people_insert AFTER INSERT ON people
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('person', NEW.id);
END;

CREATE TRIGGER sync_people_update AFTER UPDATE ON people
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('person', NEW.id);
END;

CREATE TRIGGER sync_people_delete AFTER DELETE ON people
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('person', OLD.id);
END;

CREATE TRIGGER sync_voice_samples_insert AFTER INSERT ON voice_samples
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('voice_sample', NEW.id);
END;

CREATE TRIGGER sync_voice_samples_update AFTER UPDATE ON voice_samples
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('voice_sample', NEW.id);
END;

CREATE TRIGGER sync_voice_samples_delete AFTER DELETE ON voice_samples
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('voice_sample', OLD.id);
END;

CREATE TRIGGER sync_speakers_insert AFTER INSERT ON speakers
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('speaker', NEW.id);
END;

CREATE TRIGGER sync_speakers_update AFTER UPDATE ON speakers
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('speaker', NEW.id);
END;

CREATE TRIGGER sync_speakers_delete AFTER DELETE ON speakers
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('speaker', OLD.id);
END;

CREATE TRIGGER sync_segments_insert AFTER INSERT ON segments
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying) AND NEW.is_final = 1
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('segment', NEW.id);
END;

CREATE TRIGGER sync_segments_update AFTER UPDATE ON segments
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying) AND NEW.is_final = 1
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('segment', NEW.id);
END;

CREATE TRIGGER sync_segments_delete AFTER DELETE ON segments
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('segment', OLD.id);
END;

CREATE TRIGGER sync_tasks_insert AFTER INSERT ON tasks
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('task', NEW.id);
END;

CREATE TRIGGER sync_tasks_update AFTER UPDATE ON tasks
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('task', NEW.id);
END;

CREATE TRIGGER sync_tasks_delete AFTER DELETE ON tasks
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('task', OLD.id);
END;

CREATE TRIGGER sync_task_runs_insert AFTER INSERT ON task_runs
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('task_run', NEW.id);
END;

CREATE TRIGGER sync_task_runs_update AFTER UPDATE ON task_runs
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('task_run', NEW.id);
END;

CREATE TRIGGER sync_task_runs_delete AFTER DELETE ON task_runs
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('task_run', OLD.id);
END;

CREATE TRIGGER sync_threads_insert AFTER INSERT ON threads
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('thread', NEW.id);
END;

CREATE TRIGGER sync_threads_update AFTER UPDATE ON threads
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('thread', NEW.id);
END;

CREATE TRIGGER sync_threads_delete AFTER DELETE ON threads
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('thread', OLD.id);
END;

CREATE TRIGGER sync_messages_insert AFTER INSERT ON messages
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('message', NEW.id);
END;

CREATE TRIGGER sync_messages_update AFTER UPDATE ON messages
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('message', NEW.id);
END;

CREATE TRIGGER sync_messages_delete AFTER DELETE ON messages
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('message', OLD.id);
END;

CREATE TRIGGER sync_proposals_insert AFTER INSERT ON proposals
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('proposal', NEW.id);
END;

CREATE TRIGGER sync_proposals_update AFTER UPDATE ON proposals
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('proposal', NEW.id);
END;

CREATE TRIGGER sync_proposals_delete AFTER DELETE ON proposals
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying)
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('proposal', OLD.id);
END;

CREATE TRIGGER sync_settings_insert AFTER INSERT ON settings
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying) AND NEW.key = 'settings'
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('setting', 'settings');
END;

CREATE TRIGGER sync_settings_update AFTER UPDATE ON settings
WHEN (SELECT capturing FROM sync_state) = 1 AND NOT EXISTS (SELECT 1 FROM sync_applying) AND NEW.key = 'settings'
BEGIN
  INSERT INTO sync_changes (collection, local_id) VALUES ('setting', 'settings');
END;
