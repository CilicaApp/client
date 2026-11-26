//! tasks, task_runs. Owner: AI agent.
//!
//! Tasks sync to every computer of the account, so each one names the computer that runs it on
//! schedule (`runs_on`, a device id in the account). A task made while syncing runs where it was
//! made; one made while signed out has no runner, runs here, and is claimed by the first computer
//! that syncs it ([`Db::claim_unassigned_tasks`]). When the runner leaves the account, the computer
//! that notices first takes the task over ([`Db::take_over_tasks`]). A task the Cilica server runs
//! names [`SERVER_RUNNER`] instead: no computer runs it on schedule, nobody takes it over, and its
//! runs arrive from the server ([`Db::import_server_run`]).

use cilica_domain::{Id, Proposal, ProposalSource, ProposalStatus, SERVER_RUNNER, Task, TaskDraft, TaskRun, TaskRunStatus, TaskRunner, Timestamp};
use sqlx::Row;
use sqlx::sqlite::SqliteRow;

use crate::assistant::{enum_from, enum_str, parse_id, parse_opt_ts, parse_ts, ts};
use crate::sync::safe;
use crate::{Db, StoreError, StoreResult};

fn run_from(row: &SqliteRow) -> StoreResult<TaskRun> {
    Ok(TaskRun {
        id: parse_id(row.try_get("id")?)?,
        task_id: parse_id(row.try_get("task_id")?)?,
        started_at: parse_ts(row.try_get("started_at")?)?,
        finished_at: parse_opt_ts(row.try_get("finished_at")?)?,
        status: enum_from::<TaskRunStatus>(row.try_get("status")?)?,
        summary: row.try_get("summary")?,
        error: row.try_get("error")?,
        on_server: row.try_get::<Option<String>, _>("ran_on")?.as_deref() == Some(RAN_ON_SERVER),
    })
}

/// `task_runs.ran_on` for a run that happened on the server.
const RAN_ON_SERVER: &str = "server";

// ---------- This computer ---------- //

/// This computer's device in the account while it syncs: `(id, name)`.
type SyncDevice = Option<(String, String)>;

/// SQL for this computer's device id while it syncs, NULL otherwise.
const THIS_DEVICE: &str = "(SELECT NULLIF(device, '') FROM sync_state WHERE id = 1 AND capturing = 1)";
/// SQL for this computer's device name while it syncs, NULL otherwise.
const THIS_DEVICE_NAME: &str = "(SELECT NULLIF(device_name, '') FROM sync_state WHERE id = 1 AND capturing = 1 AND device != '')";

/// Who runs a task, as this computer sees it.
fn runner_from(row: &SqliteRow, this: &SyncDevice) -> StoreResult<TaskRunner> {
    let device_id: Option<String> = row.try_get("runs_on")?;
    let on_server = device_id.as_deref() == Some(SERVER_RUNNER);
    let here = match (&device_id, this) {
        // The server runs it, so no computer does, signed in or not
        _ if on_server => false,
        (Some(runner), Some((device, _))) => runner == device,
        // Unclaimed, or this computer isn't syncing: it runs here, as before sync
        _ => true,
    };
    Ok(TaskRunner { device_id, device_name: row.try_get("runs_on_name")?, here, on_server, moved_from: row.try_get("moved_from")? })
}

impl Db {
    /// This computer's device in the account while it syncs.
    async fn sync_device(&self) -> StoreResult<SyncDevice> {
        let row: Option<(String, String)> =
            sqlx::query_as("SELECT device, device_name FROM sync_state WHERE id = 1 AND capturing = 1 AND device != ''").fetch_optional(self.pool()).await?;
        Ok(row)
    }

    async fn task_from(&self, row: &SqliteRow, this: &SyncDevice) -> StoreResult<Task> {
        let id = parse_id(row.try_get("id")?)?;
        let pending: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM proposals p JOIN task_runs r ON r.id = p.task_run_id WHERE r.task_id = ? AND p.status = 'pending'",
        )
        .bind(id.to_string())
        .fetch_one(self.pool())
        .await?;
        Ok(Task {
            id,
            name: row.try_get("name")?,
            prompt: row.try_get("prompt")?,
            scope: serde_json::from_str(row.try_get("scope_json")?)?,
            schedule: serde_json::from_str(row.try_get("schedule_json")?)?,
            next_run_at: parse_opt_ts(row.try_get("next_run_at")?)?,
            enabled: row.try_get::<i64, _>("enabled")? != 0,
            is_default: row.try_get::<i64, _>("is_default")? != 0,
            last_run: self.latest_task_run(id).await?,
            pending_count: u32::try_from(pending).unwrap_or(u32::MAX),
            runner: runner_from(row, this)?,
        })
    }

    /// Adds a task. It runs on this computer: named as its runner while syncing, unclaimed
    /// otherwise.
    pub async fn insert_task(&self, draft: &TaskDraft, is_default: bool, next_run_at: Option<Timestamp>) -> StoreResult<Task> {
        let id = cilica_domain::new_id();
        sqlx::query(
            safe(format!(
                "INSERT INTO tasks (id, name, prompt, scope_json, schedule_json, next_run_at, enabled, is_default, created_at, runs_on, runs_on_name)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, {THIS_DEVICE}, {THIS_DEVICE_NAME})"
            )),
        )
        .bind(id.to_string())
        .bind(&draft.name)
        .bind(&draft.prompt)
        .bind(serde_json::to_string(&draft.scope)?)
        .bind(serde_json::to_string(&draft.schedule)?)
        .bind(next_run_at.map(ts))
        .bind(i64::from(draft.enabled))
        .bind(i64::from(is_default))
        .bind(ts(cilica_domain::now()))
        .execute(self.pool())
        .await?;
        self.get_task(id).await
    }

    pub async fn update_task(&self, id: Id, draft: &TaskDraft, next_run_at: Option<Timestamp>) -> StoreResult<Task> {
        let done = sqlx::query("UPDATE tasks SET name = ?, prompt = ?, scope_json = ?, schedule_json = ?, enabled = ?, next_run_at = ? WHERE id = ?")
            .bind(&draft.name)
            .bind(&draft.prompt)
            .bind(serde_json::to_string(&draft.scope)?)
            .bind(serde_json::to_string(&draft.schedule)?)
            .bind(i64::from(draft.enabled))
            .bind(next_run_at.map(ts))
            .bind(id.to_string())
            .execute(self.pool())
            .await?;
        if done.rows_affected() == 0 {
            return Err(StoreError::NotFound("That task".into()));
        }
        self.get_task(id).await
    }

    pub async fn set_task_next_run(&self, id: Id, next_run_at: Option<Timestamp>) -> StoreResult<()> {
        sqlx::query("UPDATE tasks SET next_run_at = ? WHERE id = ?").bind(next_run_at.map(ts)).bind(id.to_string()).execute(self.pool()).await?;
        Ok(())
    }

    /// Deletes the task, its runs and their proposals.
    pub async fn delete_task(&self, id: Id) -> StoreResult<()> {
        let done = sqlx::query("DELETE FROM tasks WHERE id = ?").bind(id.to_string()).execute(self.pool()).await?;
        if done.rows_affected() == 0 {
            return Err(StoreError::NotFound("That task".into()));
        }
        Ok(())
    }

    pub async fn get_task(&self, id: Id) -> StoreResult<Task> {
        let row = sqlx::query("SELECT * FROM tasks WHERE id = ?")
            .bind(id.to_string())
            .fetch_optional(self.pool())
            .await?
            .ok_or_else(|| StoreError::NotFound("That task".into()))?;
        self.task_from(&row, &self.sync_device().await?).await
    }

    /// The default task first, then by creation.
    pub async fn list_tasks(&self) -> StoreResult<Vec<Task>> {
        let rows = sqlx::query("SELECT * FROM tasks ORDER BY is_default DESC, created_at, rowid").fetch_all(self.pool()).await?;
        let this = self.sync_device().await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(self.task_from(row, &this).await?);
        }
        Ok(out)
    }

    pub async fn default_task_exists(&self) -> StoreResult<bool> {
        let n: i64 = sqlx::query_scalar("SELECT count(*) FROM tasks WHERE is_default = 1").fetch_one(self.pool()).await?;
        Ok(n > 0)
    }

    // ---------- Where tasks run ---------- //

    /// Makes `device_id` (named `device_name`) the computer that runs the task on schedule, and
    /// drops any note about where it moved from. The caller checks the device is one of the
    /// account's current devices.
    pub async fn set_task_runner(&self, id: Id, device_id: &str, device_name: &str) -> StoreResult<Task> {
        let done = sqlx::query("UPDATE tasks SET runs_on = ?, runs_on_name = ?, moved_from = NULL WHERE id = ?")
            .bind(device_id)
            .bind(device_name)
            .bind(id.to_string())
            .execute(self.pool())
            .await?;
        if done.rows_affected() == 0 {
            return Err(StoreError::NotFound("That task".into()));
        }
        self.get_task(id).await
    }

    /// While syncing, makes this computer the runner of every task nobody has claimed (made while
    /// signed out, or by a version that didn't name runners). The sync engine calls it after
    /// writing what came from the server, so a claim another computer already made is kept.
    /// Returns how many it claimed.
    pub async fn claim_unassigned_tasks(&self) -> StoreResult<u32> {
        let Some((device, name)) = self.sync_device().await? else { return Ok(0) };
        let done = sqlx::query("UPDATE tasks SET runs_on = ?, runs_on_name = ? WHERE runs_on IS NULL").bind(&device).bind(&name).execute(self.pool()).await?;
        Ok(u32::try_from(done.rows_affected()).unwrap_or(u32::MAX))
    }

    /// While syncing, takes over the tasks whose runner isn't one of the account's `current`
    /// devices any more (removed, or no longer listed), noting the computer each moved from:
    /// its name in `removed` when the server still lists it, otherwise the name the task kept.
    /// Does nothing unless this computer is itself one of `current`. Returns how many moved.
    pub async fn take_over_tasks(&self, current: &[String], removed: &[(String, String)]) -> StoreResult<u32> {
        let Some((device, name)) = self.sync_device().await? else { return Ok(0) };
        if !current.contains(&device) {
            return Ok(0);
        }

        // Tasks run by a device that isn't there any more (the server is never one of them)
        let rows: Vec<(String, String, Option<String>)> =
            sqlx::query_as("SELECT id, runs_on, runs_on_name FROM tasks WHERE runs_on IS NOT NULL AND runs_on != ?").bind(SERVER_RUNNER).fetch_all(self.pool()).await?;
        let mut moved = 0;
        for (id, runner, runner_name) in rows.into_iter().filter(|(_, runner, _)| !current.contains(runner)) {
            let from = removed.iter().find(|(removed_id, _)| *removed_id == runner).map(|(_, name)| name.clone()).or(runner_name);
            sqlx::query("UPDATE tasks SET runs_on = ?, runs_on_name = ?, moved_from = ? WHERE id = ? AND runs_on = ?")
                .bind(&device)
                .bind(&name)
                .bind(from.unwrap_or_else(|| "another computer".into()))
                .bind(&id)
                .bind(&runner)
                .execute(self.pool())
                .await?;
            moved += 1;
        }
        Ok(moved)
    }

    // ── Runs ─────────────────────────────────────────────────────────────

    pub async fn insert_task_run(&self, run: &TaskRun) -> StoreResult<()> {
        sqlx::query("INSERT INTO task_runs (id, task_id, started_at, finished_at, status, summary, error, ran_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
            .bind(run.id.to_string())
            .bind(run.task_id.to_string())
            .bind(ts(run.started_at))
            .bind(run.finished_at.map(ts))
            .bind(enum_str(&run.status))
            .bind(&run.summary)
            .bind(&run.error)
            .bind(run.on_server.then_some(RAN_ON_SERVER))
            .execute(self.pool())
            .await?;
        Ok(())
    }

    /// Writes a run the server finished, with its proposals, as this computer's own rows so they
    /// sync to the account's other computers like any run. Every proposal must be a pending task
    /// proposal of that run. Writing the same run twice (another computer collected it first, or
    /// the server sent it again) changes nothing. Returns whether the run was new here; a run for
    /// a task this computer doesn't have is left out.
    pub async fn import_server_run(&self, run: &TaskRun, proposals: &[Proposal]) -> StoreResult<bool> {
        // Only what a server run can make
        let foreign = proposals.iter().any(|p| p.source != ProposalSource::Task || p.task_run_id != Some(run.id) || p.thread_id.is_some() || p.status != ProposalStatus::Pending);
        if foreign || run.status == TaskRunStatus::Running {
            return Err(StoreError::Invalid("A run from the server held something a server run can't make.".into()));
        }
        let task: Option<String> = sqlx::query_scalar("SELECT id FROM tasks WHERE id = ?").bind(run.task_id.to_string()).fetch_optional(self.pool()).await?;
        let seen: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM task_runs WHERE id = ?)").bind(run.id.to_string()).fetch_one(self.pool()).await?;
        if task.is_none() || seen {
            return Ok(false);
        }

        // The run, then what it proposed
        self.insert_task_run(&TaskRun { on_server: true, ..run.clone() }).await?;
        for proposal in proposals {
            self.insert_proposal(proposal, None).await?;
        }
        Ok(true)
    }

    pub async fn finish_task_run(&self, id: Id, status: TaskRunStatus, summary: &str, error: Option<&str>) -> StoreResult<TaskRun> {
        sqlx::query("UPDATE task_runs SET status = ?, summary = ?, error = ?, finished_at = ? WHERE id = ?")
            .bind(enum_str(&status))
            .bind(summary)
            .bind(error)
            .bind(ts(cilica_domain::now()))
            .bind(id.to_string())
            .execute(self.pool())
            .await?;
        self.get_task_run(id).await
    }

    pub async fn get_task_run(&self, id: Id) -> StoreResult<TaskRun> {
        let row = sqlx::query("SELECT * FROM task_runs WHERE id = ?")
            .bind(id.to_string())
            .fetch_optional(self.pool())
            .await?
            .ok_or_else(|| StoreError::NotFound("That run".into()))?;
        run_from(&row)
    }

    /// Newest first.
    pub async fn list_task_runs(&self, task_id: Id) -> StoreResult<Vec<TaskRun>> {
        let rows = sqlx::query("SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC")
            .bind(task_id.to_string())
            .fetch_all(self.pool())
            .await?;
        rows.iter().map(run_from).collect()
    }

    pub async fn latest_task_run(&self, task_id: Id) -> StoreResult<Option<TaskRun>> {
        let row = sqlx::query("SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1")
            .bind(task_id.to_string())
            .fetch_optional(self.pool())
            .await?;
        row.as_ref().map(run_from).transpose()
    }

    /// Runs still marked running from a previous launch become failed. Returns how many.
    pub async fn fail_interrupted_task_runs(&self) -> StoreResult<u32> {
        let done = sqlx::query("UPDATE task_runs SET status = 'failed', error = ?, finished_at = ? WHERE status = 'running'")
            .bind("Cilica quit before this run finished.")
            .bind(ts(cilica_domain::now()))
            .execute(self.pool())
            .await?;
        Ok(u32::try_from(done.rows_affected()).unwrap_or(u32::MAX))
    }
}

#[cfg(test)]
mod tests {
    use cilica_domain::{NoteRef, ProposalKind, TaskSchedule, TaskScope, ToolTier, new_id, now};

    use super::*;

    fn draft() -> TaskDraft {
        TaskDraft {
            name: "Notes review".into(),
            prompt: "Review".into(),
            scope: TaskScope::AllNotes,
            schedule: TaskSchedule::EveryNDays { days: 3, hour: 9, minute: 0 },
            enabled: true,
        }
    }

    #[tokio::test]
    async fn tasks_runs_and_pending_counts() {
        let db = Db::open_in_memory().await.unwrap();
        assert!(!db.default_task_exists().await.unwrap());
        let t = db.insert_task(&draft(), true, Some(now())).await.unwrap();
        assert!(t.is_default && t.enabled && t.last_run.is_none());
        assert!(db.default_task_exists().await.unwrap());

        let run = TaskRun {
            id: new_id(),
            task_id: t.id,
            started_at: now(),
            finished_at: None,
            status: TaskRunStatus::Running,
            summary: String::new(),
            error: None,
            on_server: false,
        };
        db.insert_task_run(&run).await.unwrap();
        let p = Proposal {
            id: new_id(),
            source: ProposalSource::Task,
            thread_id: None,
            task_run_id: Some(run.id),
            tier: ToolTier::Destructive,
            kind: ProposalKind::TrashNotes { notes: vec![NoteRef { id: new_id(), title: "x".into() }] },
            reason: String::new(),
            status: ProposalStatus::Pending,
            created_at: now(),
            resolved_at: None,
        };
        db.insert_proposal(&p, None).await.unwrap();
        let finished = db.finish_task_run(run.id, TaskRunStatus::Succeeded, "1 suggestion", None).await.unwrap();
        assert!(finished.finished_at.is_some());
        let t = db.get_task(t.id).await.unwrap();
        assert_eq!(t.pending_count, 1);
        assert_eq!(t.last_run.unwrap().summary, "1 suggestion");
        assert_eq!(db.list_proposals_for_run(run.id).await.unwrap().len(), 1);

        let mut d = draft();
        d.enabled = false;
        let t2 = db.update_task(t.id, &d, None).await.unwrap();
        assert!(!t2.enabled && t2.next_run_at.is_none());
        db.delete_task(t.id).await.unwrap();
        assert!(db.list_tasks().await.unwrap().is_empty());
        assert!(db.get_proposal(p.id).await.is_err(), "proposals go with their run");
    }

    #[tokio::test]
    async fn interrupted_runs_are_failed_at_launch() {
        let db = Db::open_in_memory().await.unwrap();
        let t = db.insert_task(&draft(), false, None).await.unwrap();
        let run = TaskRun {
            id: new_id(),
            task_id: t.id,
            started_at: now(),
            finished_at: None,
            status: TaskRunStatus::Running,
            summary: String::new(),
            error: None,
            on_server: false,
        };
        db.insert_task_run(&run).await.unwrap();
        assert_eq!(db.fail_interrupted_task_runs().await.unwrap(), 1);
        assert_eq!(db.get_task_run(run.id).await.unwrap().status, TaskRunStatus::Failed);
    }

    // ---------- Where tasks run ---------- //

    /// A database syncing as device `a` ("Neo's MacBook").
    async fn syncing() -> Db {
        let db = Db::open_in_memory().await.unwrap();
        db.sync_start("https://a.example acct").await.unwrap();
        db.sync_set_device("a", "Neo's MacBook").await.unwrap();
        db
    }

    #[tokio::test]
    async fn a_task_made_while_signed_out_runs_here_until_claimed() {
        let db = Db::open_in_memory().await.unwrap();
        let t = db.insert_task(&draft(), false, None).await.unwrap();
        assert_eq!(t.runner, TaskRunner { device_id: None, device_name: None, here: true, on_server: false, moved_from: None });
        assert_eq!(db.claim_unassigned_tasks().await.unwrap(), 0, "nothing to claim for while signed out");

        // Signing in and syncing claims it for this computer
        db.sync_start("https://a.example acct").await.unwrap();
        db.sync_set_device("a", "Neo's MacBook").await.unwrap();
        assert!(db.get_task(t.id).await.unwrap().runner.here, "still runs here before the claim");
        assert_eq!(db.claim_unassigned_tasks().await.unwrap(), 1);
        let runner = db.get_task(t.id).await.unwrap().runner;
        assert_eq!((runner.device_id.as_deref(), runner.device_name.as_deref(), runner.here), (Some("a"), Some("Neo's MacBook"), true));
        assert_eq!(db.claim_unassigned_tasks().await.unwrap(), 0, "claimed once");
    }

    #[tokio::test]
    async fn a_task_made_while_syncing_runs_where_it_was_made() {
        let db = syncing().await;
        let t = db.insert_task(&draft(), false, None).await.unwrap();
        assert_eq!(t.runner.device_id.as_deref(), Some("a"));
        assert!(t.runner.here);

        // Another computer's task is skipped here, and runs here again once signed out
        let theirs = db.set_task_runner(t.id, "b", "Neo's iMac").await.unwrap();
        assert!(!theirs.runner.here);
        assert_eq!(theirs.runner.device_name.as_deref(), Some("Neo's iMac"));
        db.sync_stop().await.unwrap();
        assert!(db.get_task(t.id).await.unwrap().runner.here, "a signed-out computer runs every task, as before sync");
    }

    #[tokio::test]
    async fn tasks_of_a_removed_computer_move_to_the_one_that_notices() {
        let db = syncing().await;
        let mine = db.insert_task(&draft(), false, None).await.unwrap();
        let gone = db.insert_task(&draft(), false, None).await.unwrap();
        let unlisted = db.insert_task(&draft(), false, None).await.unwrap();
        let kept = db.insert_task(&draft(), false, None).await.unwrap();
        db.set_task_runner(gone.id, "b", "Neo's iMac (old name)").await.unwrap();
        db.set_task_runner(unlisted.id, "c", "Work laptop").await.unwrap();
        db.set_task_runner(kept.id, "d", "Neo's Mac mini").await.unwrap();

        // Only while this computer is one of the account's devices
        let current = vec!["a".to_string(), "d".to_string()];
        let removed = vec![("b".to_string(), "Neo's iMac".to_string())];
        assert_eq!(db.take_over_tasks(&["d".to_string()], &removed).await.unwrap(), 0);
        assert_eq!(db.take_over_tasks(&current, &removed).await.unwrap(), 2);

        let gone = db.get_task(gone.id).await.unwrap().runner;
        assert_eq!((gone.device_id.as_deref(), gone.here, gone.moved_from.as_deref()), (Some("a"), true, Some("Neo's iMac")));
        let unlisted = db.get_task(unlisted.id).await.unwrap().runner;
        assert_eq!(unlisted.moved_from.as_deref(), Some("Work laptop"), "named as the task last knew it");
        assert!(!db.get_task(kept.id).await.unwrap().runner.here, "a current device keeps its task");
        assert_eq!(db.get_task(mine.id).await.unwrap().runner.moved_from, None);

        // Picking a runner again drops the note
        let picked = db.set_task_runner(gone_id(&db, "Neo's iMac").await, "d", "Neo's Mac mini").await.unwrap();
        assert_eq!(picked.runner.moved_from, None);
        assert_eq!(db.take_over_tasks(&current, &removed).await.unwrap(), 0, "nothing left to move");
    }

    /// The task that moved from `name`.
    async fn gone_id(db: &Db, name: &str) -> Id {
        db.list_tasks().await.unwrap().into_iter().find(|t| t.runner.moved_from.as_deref() == Some(name)).unwrap().id
    }

    #[tokio::test]
    async fn a_server_task_runs_on_no_computer_and_is_never_taken_over() {
        let db = syncing().await;
        let t = db.insert_task(&draft(), false, None).await.unwrap();
        let on_server = db.set_task_runner(t.id, SERVER_RUNNER, "Cilica server").await.unwrap();
        assert!(on_server.runner.on_server && !on_server.runner.here);

        // Not one of the account's devices, but nobody takes it over
        assert_eq!(db.take_over_tasks(&["a".to_string()], &[]).await.unwrap(), 0);
        assert!(db.get_task(t.id).await.unwrap().runner.on_server);

        // And a signed-out computer doesn't run it either
        db.sync_stop().await.unwrap();
        assert!(!db.get_task(t.id).await.unwrap().runner.here);
    }

    #[tokio::test]
    async fn server_runs_are_written_once_with_their_proposals() {
        let db = syncing().await;
        let t = db.insert_task(&draft(), false, None).await.unwrap();
        let run = TaskRun {
            id: new_id(),
            task_id: t.id,
            started_at: now(),
            finished_at: Some(now()),
            status: TaskRunStatus::Succeeded,
            summary: "1 suggestion".into(),
            error: None,
            on_server: false,
        };
        let proposal = Proposal {
            id: new_id(),
            source: ProposalSource::Task,
            thread_id: None,
            task_run_id: Some(run.id),
            tier: ToolTier::Destructive,
            kind: ProposalKind::TrashNotes { notes: vec![NoteRef { id: new_id(), title: "x".into() }] },
            reason: String::new(),
            status: ProposalStatus::Pending,
            created_at: now(),
            resolved_at: None,
        };

        // Written once, marked as a server run, and its proposal waits
        assert!(db.import_server_run(&run, std::slice::from_ref(&proposal)).await.unwrap());
        assert!(!db.import_server_run(&run, std::slice::from_ref(&proposal)).await.unwrap(), "a second copy changes nothing");
        let stored = db.get_task_run(run.id).await.unwrap();
        assert!(stored.on_server);
        assert_eq!(db.get_task(t.id).await.unwrap().pending_count, 1);

        // Nothing a server run can't make, and nothing for a task that isn't here
        let applied = Proposal { id: new_id(), status: ProposalStatus::Applied, ..proposal.clone() };
        assert!(db.import_server_run(&TaskRun { id: new_id(), ..run.clone() }, &[applied]).await.is_err());
        let chat = Proposal { id: new_id(), source: ProposalSource::Chat, ..proposal.clone() };
        assert!(db.import_server_run(&TaskRun { id: new_id(), ..run.clone() }, &[chat]).await.is_err());
        assert!(!db.import_server_run(&TaskRun { id: new_id(), task_id: new_id(), ..run.clone() }, &[]).await.unwrap());
    }
}
