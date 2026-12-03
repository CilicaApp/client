//! Remote scheduled tasks (docs/sync/server-api.md, "Remote tasks"): the server's task runner and
//! its published keys, handing a task key over with the task's schedule, taking it back, and the
//! outcomes of server runs waiting for this account. The task key is sealed to the runner and
//! each result to the account's own space key, so nothing here is readable by the server's API.

use reqwest::{Method, StatusCode};
use serde::de::IgnoredAny;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::client::ServerClient;
use super::keys::{Bytes, Caller};
use crate::error::SyncResult;

// ---------- Wire types ---------- //

/// `GET /api/v1/tasks/runner`.
#[derive(Debug, Deserialize)]
struct RunnerResponseWire {
    runner: Option<RunnerWire>,
}

/// The server's task runner as it publishes itself: its id, the runner key id of crypto.md §9 (hex),
/// the X25519 key task keys are sealed to and the Ed25519 key its results are signed with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunnerWire {
    pub id: Uuid,
    pub key_id: String,
    pub enc_pk: Bytes,
    pub sign_pk: Bytes,
}

/// When a server-run task runs. The server can't read the task, so the owner tells it this much.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum ScheduleWire {
    EveryNDays { days: u32, hour: u8, minute: u8 },
    Weekly { weekday: u8, hour: u8, minute: u8 },
    Daily { hour: u8, minute: u8 },
}

/// `PUT /api/v1/tasks/remote/{task}`: the task key, sealed to the runner, with what the server
/// may know about the task.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RegisterWire {
    pub runner_id: Uuid,
    pub runner_key_id: String,
    pub sealed_key: Bytes,
    /// The newest personal space epoch inside the key.
    pub key_epoch: u32,
    pub scope_tag: Bytes,
    pub schedule: ScheduleWire,
    /// IANA time zone the schedule's wall-clock times are in.
    pub time_zone: String,
    /// The gateway model to run with, when the person chose one of the server's.
    pub model: Option<String>,
}

/// `PATCH /api/v1/tasks/remote/{task}`: a new schedule for a task the server already runs.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScheduleChangeWire {
    pub schedule: ScheduleWire,
    pub time_zone: String,
}

/// `GET /api/v1/tasks/remote`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteTasksWire {
    #[serde(default)]
    pub tasks: Vec<RemoteTaskWire>,
    #[serde(default)]
    pub runs: Vec<RemoteRunWire>,
}

/// One task the server holds a key for.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteTaskWire {
    pub task_id: Uuid,
    /// `active`, `needs_key` when the key can't be used any more, or `paused` while the plan
    /// doesn't include server runs.
    pub status: String,
    /// Why it doesn't run: `space_key_rotated`, `runner_key_changed`, `refused`, `plan_lapsed`.
    pub reason: Option<String>,
    pub key_epoch: u32,
    pub next_run_at: Option<cilica_domain::Timestamp>,
    /// A run that hasn't finished.
    #[serde(default)]
    pub active_run: Option<ActiveRunWire>,
}

/// A run queued or running on the server; also what `POST /api/v1/tasks/remote/{task}/run` answers.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActiveRunWire {
    pub run_id: Uuid,
    /// `queued` or `running`.
    pub status: String,
}

/// A run's outcome waiting for the account: the sealed result, or, when the runner couldn't write
/// one, only that it failed and the error code.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteRunWire {
    pub run_id: Uuid,
    pub task_id: Uuid,
    pub started_at: Option<cilica_domain::Timestamp>,
    pub finished_at: Option<cilica_domain::Timestamp>,
    pub error_code: Option<String>,
    pub envelope: Option<Bytes>,
}

// ---------- Requests ---------- //

impl ServerClient {
    /// The server's task runner, or `None` when it offers no remote tasks.
    pub(crate) async fn task_runner(&self, caller: Caller<'_>) -> SyncResult<Option<RunnerWire>> {
        let wire: RunnerResponseWire = self.call(Method::GET, "/api/v1/tasks/runner", caller, None::<&()>).await?;
        Ok(wire.runner)
    }

    /// Hands a task's key to the runner, replacing any key it had.
    pub(crate) async fn register_remote_task(&self, caller: Caller<'_>, task: Uuid, body: &RegisterWire) -> SyncResult<()> {
        self.call::<IgnoredAny>(Method::PUT, &format!("/api/v1/tasks/remote/{task}"), caller, Some(body)).await.map(drop)
    }

    /// Tells the server a server-run task's new schedule.
    pub(crate) async fn reschedule_remote_task(&self, caller: Caller<'_>, task: Uuid, body: &ScheduleChangeWire) -> SyncResult<()> {
        self.call::<IgnoredAny>(Method::PATCH, &format!("/api/v1/tasks/remote/{task}"), caller, Some(body)).await.map(drop)
    }

    /// Destroys a task's key on the server. A task the server doesn't hold counts as done.
    pub(crate) async fn delete_remote_task(&self, caller: Caller<'_>, task: Uuid) -> SyncResult<()> {
        match self.call::<IgnoredAny>(Method::DELETE, &format!("/api/v1/tasks/remote/{task}"), caller, None::<&()>).await {
            Err(error) if error.has_status(StatusCode::NOT_FOUND.as_u16()) => Ok(()),
            other => other.map(drop),
        }
    }

    /// The account's server-run tasks and the outcomes waiting to be collected.
    pub(crate) async fn remote_tasks(&self, caller: Caller<'_>) -> SyncResult<RemoteTasksWire> {
        self.call(Method::GET, "/api/v1/tasks/remote", caller, None::<&()>).await
    }

    /// Asks the server to run a task now, as if it were due.
    pub(crate) async fn run_remote_task(&self, caller: Caller<'_>, task: Uuid) -> SyncResult<ActiveRunWire> {
        self.call(Method::POST, &format!("/api/v1/tasks/remote/{task}/run"), caller, Some(&serde_json::json!({}))).await
    }

    /// Says a run's outcome was collected, so the server drops it.
    pub(crate) async fn ack_remote_run(&self, caller: Caller<'_>, run: Uuid) -> SyncResult<()> {
        match self.call::<IgnoredAny>(Method::POST, &format!("/api/v1/tasks/remote/runs/{run}/ack"), caller, Some(&serde_json::json!({}))).await {
            Err(error) if error.has_status(StatusCode::NOT_FOUND.as_u16()) => Ok(()),
            other => other.map(drop),
        }
    }
}
