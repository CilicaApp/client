-- Which computer runs each scheduled task (docs/spec.md › Scheduled tasks). Tasks sync, so without
-- this every signed-in computer would run each one and make the same suggestions twice.

-- The runner's device id in the account, its name when chosen, and the name of the computer the
-- task moved from when that one was removed from the account. NULL `runs_on`: nobody has claimed
-- the task yet (made while signed out); it runs here, and the first computer that syncs it claims it.
ALTER TABLE tasks ADD COLUMN runs_on TEXT;
ALTER TABLE tasks ADD COLUMN runs_on_name TEXT;
ALTER TABLE tasks ADD COLUMN moved_from TEXT;

-- This computer's device id and name in the account while it syncs; '' otherwise.
ALTER TABLE sync_state ADD COLUMN device TEXT NOT NULL DEFAULT '';
ALTER TABLE sync_state ADD COLUMN device_name TEXT NOT NULL DEFAULT '';
