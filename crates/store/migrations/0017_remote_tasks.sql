-- Scheduled tasks the Cilica server runs (docs/spec.md › Scheduled tasks, server-plan §12). A
-- server-run task keeps `tasks.runs_on = 'cilica-server'`; its runs arrive from the server and are
-- written here by the first computer that collects them. `ran_on` says where a run happened:
-- 'server', or NULL for a computer. It syncs with the run.
ALTER TABLE task_runs ADD COLUMN ran_on TEXT;
