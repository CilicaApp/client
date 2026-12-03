-- Achievements (Settings › Achievements): one row for each one earned on this computer. Not
-- synced: each computer counts from its own copy of the notes and meetings.
CREATE TABLE achievements (
  -- The achievement's name on the wire ("night_owl").
  id         TEXT PRIMARY KEY NOT NULL,
  earned_at  TEXT NOT NULL,
  -- 1 once its toast has been shown, or when it was already earned the first time Cilica looked.
  seen       INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
