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

/// Which computer runs a task on schedule, so a task synced to every computer of the account runs
/// once. Synced with the task; whether it is this computer is worked out here.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
pub struct TaskRunner {
    /// The runner's device id in the account (`AccountDevice::id`). `None` for a task no computer
    /// has claimed yet: one made while signed out, which runs here and is claimed by the first
    /// computer that syncs it. A later phase adds the server as a runner.
    pub device_id: Option<String>,
    /// The runner's name as it was when chosen ("Neo's MacBook"), shown while offline.
    pub device_name: Option<String>,
    /// Whether this computer runs it: true when it is the runner, when nobody claimed the task,
    /// and whenever this computer isn't syncing.
    pub here: bool,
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
}

/// A run with everything it proposed: the report view.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TaskRunDetail {
    pub run: TaskRun,
    pub proposals: Vec<Proposal>,
}
