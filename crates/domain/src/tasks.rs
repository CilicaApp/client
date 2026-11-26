use serde::{Deserialize, Serialize};
use specta::Type;

use crate::{Id, Proposal, Timestamp};

/// Which notes a scheduled task looks at.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TaskScope {
    AllNotes,
    Category { category_id: Id },
    LastDays { days: u32 },
}

/// When a scheduled task runs. Times are local wall-clock.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TaskSchedule {
    EveryNDays {
        days: u32,
        hour: u8,
        minute: u8,
    },
    /// `weekday`: 0 = Monday … 6 = Sunday.
    Weekly {
        weekday: u8,
        hour: u8,
        minute: u8,
    },
    Daily {
        hour: u8,
        minute: u8,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum TaskRunStatus {
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct Task {
    pub id: Id,
    pub name: String,
    pub prompt: String,
    pub scope: TaskScope,
    pub schedule: TaskSchedule,
    pub next_run_at: Option<Timestamp>,
    pub enabled: bool,
    /// The built-in Notes review task. It can be edited and disabled but not deleted.
    pub is_default: bool,
    pub last_run: Option<TaskRun>,
    /// Pending proposals from its runs, for the sidebar badge.
    pub pending_count: u32,
    /// Which of the account's computers runs it on schedule.
    pub runner: TaskRunner,
}

/// The marker `TaskRunner::device_id` holds for a task the Cilica server runs (server-plan §12).
pub const SERVER_RUNNER: &str = "cilica-server";

/// What "Runs on" calls the server.
pub const SERVER_RUNNER_NAME: &str = "Cilica server";

/// Which computer runs a task on schedule, so a task synced to every computer of the account runs
/// once. Synced with the task; whether it is this computer is worked out here.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
pub struct TaskRunner {
    /// The runner's device id in the account (`AccountDevice::id`), or the server's marker
    /// ([`SERVER_RUNNER`]) when the Cilica server runs it. `None` for a task no computer has
    /// claimed yet: one made while signed out, which runs here and is claimed by the first
    /// computer that syncs it.
    pub device_id: Option<String>,
    /// The runner's name as it was when chosen ("Neo's MacBook"), shown while offline.
    pub device_name: Option<String>,
    /// Whether this computer runs it: true when it is the runner, when nobody claimed the task,
    /// and whenever this computer isn't syncing, except for a task the server runs, which never
    /// runs on schedule on any computer.
    pub here: bool,
    /// The Cilica server runs it on schedule, while every computer may be off.
    pub on_server: bool,
    /// The name of the computer it ran on before that one was removed from the account, for a
    /// plain note in the task's settings. Cleared when someone picks a runner.
    pub moved_from: Option<String>,
}

/// The editable fields of a task, for create and update.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TaskDraft {
    pub name: String,
    pub prompt: String,
    pub scope: TaskScope,
    pub schedule: TaskSchedule,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TaskRun {
    pub id: Id,
    pub task_id: Id,
    pub started_at: Timestamp,
    pub finished_at: Option<Timestamp>,
    pub status: TaskRunStatus,
    /// A short plain-text summary of what the run found.
    pub summary: String,
    pub error: Option<String>,
    /// The run happened on the Cilica server rather than a computer.
    #[serde(default)]
    pub on_server: bool,
}

/// A run with everything it proposed: the report view.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TaskRunDetail {
    pub run: TaskRun,
    pub proposals: Vec<Proposal>,
}

// ---------- Tasks the server runs ---------- //

/// Whether the signed-in server can run this account's tasks, and how each one it runs stands
/// (server-plan §12).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, Type)]
pub struct RemoteTasksInfo {
    /// The server offers remote tasks and the plan includes them.
    pub available: bool,
    /// The server's name, for copy ("Cilica Cloud").
    pub server_name: Option<String>,
    /// The server's task runner shows a different key from the one this computer saw first.
    pub runner_changed: bool,
    /// How many tasks the plan lets the server run, when it has a limit.
    pub limit: Option<u32>,
    /// Every task set to run on the server, by id.
    pub tasks: Vec<RemoteTaskInfo>,
}

/// One task set to run on the server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct RemoteTaskInfo {
    pub task_id: Id,
    pub state: RemoteTaskState,
    /// When the server runs it next, if it will.
    pub next_run_at: Option<Timestamp>,
    /// A run on the server that hasn't finished: a scheduled one, or Run now.
    pub run: Option<RemoteRunState>,
}

/// A server run in progress.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum RemoteRunState {
    /// Waiting for the server's task runner.
    Queued,
    Running,
}

/// Where a server-run task stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum RemoteTaskState {
    /// The server holds a key and runs it on schedule.
    Ready,
    /// The account's key changed (a device was removed), so the server can't run it until one of
    /// the account's computers hands over a new key. Any of them does that by itself.
    WaitingForComputer,
    /// The server has no key the person approved: it was turned off, or the server's task runner
    /// changed. It runs again once the person turns server runs on again.
    NeedsApproval,
    /// The plan no longer includes server runs. The server keeps the key and runs it again by
    /// itself once the plan includes them.
    Paused,
}
