-- Whether a note's gist was written by Cilica (the small model) rather than copied from the
-- note's own `description` property. Previews mark Cilica's summaries.
ALTER TABLE notes ADD COLUMN gist_by_cilica INTEGER NOT NULL DEFAULT 0;

-- Gists written before this column: any that is not a description was Cilica's.
UPDATE notes SET gist_by_cilica = 1 WHERE gist IS NOT NULL AND body_md NOT LIKE '%description:%';
