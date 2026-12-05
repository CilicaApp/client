-- Files on their way to the server: the blob id and key a file's upload uses, kept until the
-- upload is confirmed and the file's record saved, so a retry (after a failed attempt or a
-- restart) asks the server for the same blob and never holds the account's room twice. Signing
-- out empties it with the other sync tables.
CREATE TABLE sync_uploads (
  collection  TEXT NOT NULL,
  local_id    TEXT NOT NULL,
  -- The space the blob was started in; an upload from another space starts again.
  space_id    TEXT NOT NULL,
  blob_id     TEXT NOT NULL,
  blob_key    BLOB NOT NULL,
  -- The sealed size the server reserved; a file whose size changed starts again.
  sealed_len  INTEGER NOT NULL,
  PRIMARY KEY (collection, local_id)
);
