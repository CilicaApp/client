-- An answer you kept (the bookmark under it). A conversation holding one is never cleared by
-- the retention setting.
ALTER TABLE messages ADD COLUMN kept INTEGER NOT NULL DEFAULT 0;
