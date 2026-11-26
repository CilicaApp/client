//! Scheduled tasks and their reports. Owner: AI agent.
//!
//! Every command here is part of the IPC contract in `src/ipc/bindings.ts`. Keep names, arguments and
//! return types as they are unless the orchestrator agrees to a change; replace the stub bodies.
//!
//! A task can also run on the Cilica server (server-plan §12, `cilica_sync::RemoteTasks`). Moving
//! it there needs the person's agreement in the UI first (`run_task_on_server`); turning it off,
//! deleting it, changing its scope or moving it to a computer destroys the server's key for it.

use std::sync::Arc;

use cilica_domain::*;
use cilica_scheduler::Scheduler;
use cilica_sync::{Account, Keys, RemoteTasks};
use tauri::{AppHandle, Manager, State};

use crate::commands::recording::AreaSink;
use crate::core::Core;

/// Managed state for this area.
pub struct TasksState {
    pub scheduler: Scheduler,
}

/// Called once at startup, after the database is open (and after `assistant::setup`, whose agent
/// the scheduler uses). Seeds the default Notes review and starts the runner.
pub fn setup(app: &AppHandle, core: &Core) -> AppResult<()> {
    let agent = super::assistant::agent(app).ok_or_else(|| AppError::internal("The assistant must be set up before scheduled tasks."))?;
    let handle = app.clone();
    let is_recording: cilica_scheduler::IsRecording = Arc::new(move || super::recording::is_recording(&handle));
    let scheduler = Scheduler::new(core.db.clone(), agent, core.events.clone(), is_recording);
    app.manage(TasksState { scheduler: scheduler.clone() });
    tauri::async_runtime::spawn(async move {
        if let Err(e) = scheduler.init().await {
            tracing::error!(error = %e.message, "scheduled tasks could not start");
        }
        scheduler.start();
    });
    Ok(())
}

/// Builds the remote tasks service (call after `sync::setup`, once the account and keys exist) and
/// starts collecting what the server's runs proposed.
pub fn setup_remote(app: &AppHandle, core: &Core) -> AppResult<()> {
    let account = Arc::clone(app.state::<Arc<Account>>().inner());
    let keys = Arc::clone(app.state::<Arc<Keys>>().inner());
    let events: Events = Arc::new(AreaSink { inner: core.events.clone(), app: app.clone() });
    let remote = RemoteTasks::new(account, keys, core.db.clone(), events);
    let starter = Arc::clone(&remote);
    tauri::async_runtime::spawn(async move { starter.start() });
    app.manage(remote);
    Ok(())
}

type Remote<'a> = State<'a, Arc<RemoteTasks>>;

/// Takes the server's key for a task back when it moves off the server. Without a connection
/// the key can't be destroyed from here; the server's runner refuses the task anyway once the
/// change syncs (it reads that the task is off, moved or has a new scope) and destroys it then.
async fn take_back(remote: &RemoteTasks, task_id: Id) {
    if let Err(error) = remote.revoke(task_id).await {
        tracing::warn!(code = ?error.code(), "could not destroy the server's task key now; the server destroys it at the next run");
    }
}

#[tauri::command]
#[specta::specta]
pub async fn list_tasks(state: State<'_, TasksState>) -> AppResult<Vec<Task>> {
    state.scheduler.list_tasks().await
}

#[tauri::command]
#[specta::specta]
pub async fn create_task(state: State<'_, TasksState>, draft: TaskDraft) -> AppResult<Task> {
    state.scheduler.create_task(draft).await
}

/// Saves a task. For one the server runs: turning it off or changing its scope destroys the
/// server's key (turning it back on goes through `run_task_on_server`, with the person's
/// agreement), and a new schedule is passed on.
#[tauri::command]
#[specta::specta]
pub async fn update_task(state: State<'_, TasksState>, remote: Remote<'_>, task_id: Id, draft: TaskDraft) -> AppResult<Task> {
    let before = state.scheduler.get_task(task_id).await?;
    let task = state.scheduler.update_task(task_id, draft).await?;
    if before.runner.on_server {
        if !task.enabled || task.scope != before.scope {
            take_back(&remote, task_id).await;
        } else if before.enabled && task.schedule != before.schedule
            && let Err(error) = remote.reschedule(&task).await
        {
            tracing::warn!(code = ?error.code(), "could not tell the server the task's new schedule");
            return Err(AppError::new(ErrorCode::Upstream, "The task was saved, but the server still has its old schedule. Check your connection, then save it again."));
        }
    }
    Ok(task)
}

/// Picks which of the account's computers runs the task on schedule: `device_id` is one of the
/// current devices from `devices_list` (this computer included). A removed or unverified device
/// is refused, so a task never waits on a computer that can't run it.
#[tauri::command]
#[specta::specta]
pub async fn set_task_runner(state: State<'_, TasksState>, keys: State<'_, Arc<Keys>>, remote: Remote<'_>, task_id: Id, device_id: String) -> AppResult<Task> {
    let devices = keys.devices().await?;
    let device = devices
        .iter()
        .find(|device| device.id == device_id && device.verified)
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "That computer isn't on your account any more. Pick another one."))?;
    let before = state.scheduler.get_task(task_id).await?;
    let task = state.scheduler.set_runner(task_id, &device.id, &device.name).await?;
    if before.runner.on_server {
        take_back(&remote, task_id).await;
    }
    Ok(task)
}

/// Whether the signed-in server can run tasks, and how each task set to run there stands (with
/// any run in progress), after collecting finished runs. Signed out, locked or offline reads as
/// not available.
#[tauri::command]
#[specta::specta]
pub async fn remote_tasks_info(remote: Remote<'_>) -> AppResult<RemoteTasksInfo> {
    // Collect finished runs first, so a run the person is watching arrives as soon as it ends
    if let Err(error) = remote.poll().await {
        tracing::debug!(code = ?error.code(), "could not collect remote task runs now");
    }
    match remote.info().await {
        Ok(info) => Ok(info),
        Err(error) => {
            tracing::debug!(code = ?error.code(), "could not ask the server about remote tasks");
            Ok(RemoteTasksInfo::default())
        }
    }
}

/// Has the Cilica server run the task on schedule, after the person agreed to it reading their
/// notes while it runs: hands the server's task runner a key for it, then names the server as
/// its runner. `allow_new_runner` is the person's go-ahead when the runner's key changed since
/// this computer first saw it. Also turns server runs back on for a task already set to run
/// there.
#[tauri::command]
#[specta::specta]
pub async fn run_task_on_server(state: State<'_, TasksState>, remote: Remote<'_>, task_id: Id, allow_new_runner: bool) -> AppResult<Task> {
    let task = state.scheduler.get_task(task_id).await?;
    if !task.enabled {
        return Err(AppError::invalid("Turn the task on first, then choose the Cilica server to run it."));
    }
    remote.authorize(&task, allow_new_runner).await?;
    match state.scheduler.set_runner(task_id, SERVER_RUNNER, SERVER_RUNNER_NAME).await {
        Ok(task) => Ok(task),
        Err(error) => {
            take_back(&remote, task_id).await;
            Err(error)
        }
    }
}

/// Deletes a task, and the server's key for it when the server ran it.
#[tauri::command]
#[specta::specta]
pub async fn delete_task(state: State<'_, TasksState>, remote: Remote<'_>, task_id: Id) -> AppResult<()> {
    let task = state.scheduler.get_task(task_id).await?;
    state.scheduler.delete_task(task_id).await?;
    if task.runner.on_server {
        take_back(&remote, task_id).await;
    }
    Ok(())
}

/// Starts a run in the background; TaskRunFinished arrives when it is done. A task the server
/// runs is run there, like a scheduled run: the returned run is the server's, running, and its
/// report arrives when this computer collects it.
#[tauri::command]
#[specta::specta]
pub async fn run_task_now(state: State<'_, TasksState>, remote: Remote<'_>, task_id: Id) -> AppResult<TaskRun> {
    let task = state.scheduler.get_task(task_id).await?;
    if !task.runner.on_server {
        return state.scheduler.run_now(task_id).await;
    }
    let run_id = remote.run_now(task_id).await?;
    Ok(TaskRun { id: run_id, task_id, started_at: now(), finished_at: None, status: TaskRunStatus::Running, summary: String::new(), error: None, on_server: true })
}

/// Newest first.
#[tauri::command]
#[specta::specta]
pub async fn list_task_runs(state: State<'_, TasksState>, task_id: Id) -> AppResult<Vec<TaskRun>> {
    state.scheduler.list_task_runs(task_id).await
}

/// The report view: the run and everything it proposed.
#[tauri::command]
#[specta::specta]
pub async fn get_task_run(state: State<'_, TasksState>, task_run_id: Id) -> AppResult<TaskRunDetail> {
    state.scheduler.get_task_run(task_run_id).await
}
