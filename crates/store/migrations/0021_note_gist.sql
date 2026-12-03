-- A note's gist: Cilica's one-line summary for hover previews, written by the small model.
-- `gist_source` is the plain text it was written from; when the body drifts far enough from it,
-- `gist_stale` is set and previews fall back to the snippet until a new gist is written.
ALTER TABLE notes ADD COLUMN gist TEXT;
ALTER TABLE notes ADD COLUMN gist_source TEXT;
ALTER TABLE notes ADD COLUMN gist_stale INTEGER NOT NULL DEFAULT 0;

-- Which version of the snippet rules wrote a note's snippet. Older ones are rewritten once at
-- launch (`Db::refresh_snippets`), so a better rule reaches notes nobody has edited since.
ALTER TABLE notes ADD COLUMN snippet_rev INTEGER NOT NULL DEFAULT 0;
