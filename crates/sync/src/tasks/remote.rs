//! This computer's side of remote tasks: handing a task's key to the server's task runner once
//! the person agreed, taking it back, refreshing it after the account's key changed, and
//! collecting what the server's runs proposed.
//!
//! - **The runner's keys are pinned.** The first runner key this computer sees for a server and
//!   account is remembered; a different one is never sealed to without the person allowing it
//!   ([`SyncError::RunnerChanged`]), and results are only accepted under the pinned signing key.
//! - **One key per task, for as long as it should run.** Turning the task off, deleting it,
//!   changing its scope or moving it to a computer destroys the key on the server (the caller
//!   calls [`RemoteTasks::revoke`]); the next run needs a new one, which takes the person's
//!   agreement again. Only a refresh after the account's key changed (a device was removed)
//!   happens on its own, for the same task, scope and runner.
//! - **Results become this computer's rows.** A run's result is checked (signature, run, task,
//!   only pending task proposals), written through the store like a local run, and then the
//!   server is told it can drop it.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cilica_crypto::{RunnerPublicIdentity, RunnerPublicKey, SigningPublicKey, SpaceEpoch, TaskKey};
use cilica_domain::{
    AccountStatus, AppEvent, DataScope, EncryptionStatus, Events, Id, ProviderKind, RemoteRunState, RemoteTaskInfo, RemoteTaskState, RemoteTasksInfo, ServerFeature, Task, TaskRun,
    TaskRunStatus, TaskSchedule, ToastAction, ToastKind, ToastRequest,
};
use cilica_store::Db;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::account::{Account, Session};
use crate::connection::{Bytes, Caller, RegisterWire, RemoteRunWire, RemoteTasksWire, RunnerWire, ScheduleChangeWire, ScheduleWire};
use crate::error::{SyncError, SyncResult};
use crate::keys::{KeySource, Keys, PersonalKey, crypto_id};
use crate::tasks::TaskResult;

/// Settings key for the pinned task runners, by server and account.
const PINS_KEY: &str = "server_task_runners";
/// Settings key for the tasks this computer last saw paused by the plan, so each pause is told once.
const PAUSES_KEY: &str = "server_task_pauses";
/// How often outcomes are collected while the app runs.
const POLL_EVERY: Duration = Duration::from_secs(60);

// ---------- Pins ---------- //

/// The task runner keys first seen for each server and account.
type Pins = BTreeMap<String, RunnerWire>;

/// The pin key: the server address and the account id.
fn pin_key(session: &Session) -> String {
    format!("{} {}", session.connection.url, session.connection.account_id)
}

/// The runner's keys, checked: valid public keys whose key id is the one published with them.
fn runner_keys(runner: &RunnerWire) -> Option<RunnerPublicIdentity> {
    let enc = RunnerPublicKey::from_bytes(&runner.enc_pk.array()?).ok()?;
    let sign = SigningPublicKey::from_bytes(&runner.sign_pk.array()?).ok()?;
    let identity = RunnerPublicIdentity { enc, sign };
    let id: String = identity.key_id().iter().map(|b| format!("{b:02x}")).collect();
    (id == runner.key_id.to_ascii_lowercase()).then_some(identity)
}

// ---------- Copy ---------- //

/// What a run's error code means, for the report, when the server could only say that it failed.
fn failure_copy(code: Option<&str>) -> String {
    match code {
        Some("not_included") => "Your plan doesn't include tasks on the server any more, so this run didn't happen. Choose a computer to run the task in its settings.".into(),
        Some("key_outdated") => "Your account's key changed, so the server couldn't read your notes. Open Cilica on one of your computers and it hands the server a new key.".into(),
        Some("timed_out") => "The run took too long, so the server stopped it. It runs again at its next time.".into(),
        Some("runner_unavailable") => "The server's task runner wasn't working, so this run didn't happen. It runs again at its next time; if it keeps failing, tell whoever runs the server.".into(),
        Some("task_off" | "task_gone" | "scope_changed" | "wrong_runner" | "key_refused") => {
            "The server stopped this task because its settings changed. Turn on server runs again in the task's settings to keep it running there.".into()
        }
        _ => "The run failed on the server. It runs again at its next time; if it keeps failing, tell whoever runs the server.".into(),
    }
}

// ---------- RemoteTasks ---------- //

/// The remote tasks service. One per app, beside the [`Account`] and [`Keys`]; share it behind an
/// `Arc`.
pub struct RemoteTasks {
    account: Arc<Account>,
    keys: Arc<Keys>,
    db: Db,
    events: Events,
    /// The server's view, from the last time this computer asked.
    seen: Mutex<HashMap<Uuid, crate::connection::RemoteTaskWire>>,
    /// Serialises hand-overs and collection, so two can't race for the same task.
    op: tokio::sync::Mutex<()>,
    /// Stops the collection loop.
    stop: CancellationToken,
}

impl RemoteTasks {
    /// The service for `account`, with keys from `keys`, writing runs into `db`.
    pub fn new(account: Arc<Account>, keys: Arc<Keys>, db: Db, events: Events) -> Arc<Self> {
        Arc::new(Self { account, keys, db, events, seen: Mutex::new(HashMap::new()), op: tokio::sync::Mutex::new(()), stop: CancellationToken::new() })
    }

    /// Collects outcomes every minute while the app runs (and right away), whenever this computer
    /// is signed in and unlocked.
    pub fn start(self: &Arc<Self>) {
        let this = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                if matches!(this.keys.status(), EncryptionStatus::Ready { .. })
                    && let Err(error) = this.poll().await
                {
                    tracing::debug!(code = ?error.code(), "could not collect remote task runs this time");
                }
                tokio::select! {
                    _ = this.stop.cancelled() => break,
                    _ = tokio::time::sleep(POLL_EVERY) => {}
                }
            }
        });
    }

    /// Stops collecting (app quit).
    pub fn shutdown(&self) {
        self.stop.cancel();
    }

    // ---------- Reading ---------- //

    /// Whether the server can run tasks, and how each task set to run there stands. No network
    /// beyond one request; signed out or locked reads as unavailable.
    pub async fn info(&self) -> SyncResult<RemoteTasksInfo> {
        // A server that runs tasks still reports tasks paused by the plan
        let Some(server_name) = self.offered().await? else { return Ok(RemoteTasksInfo::default()) };
        let session = self.account.session().await?;
        let caller = self.caller(&session).await?;
        let published = session.client.task_runner(caller).await?;
        let pinned = self.pinned(&session).await?;
        let wire = session.client.remote_tasks(caller).await?;
        self.remember(&wire);

        // Each local task the server should run, as the server sees it
        let limit = self.limit().await;
        let tasks = self.db.list_tasks().await?.into_iter().filter(|task| task.runner.on_server).map(|task| self.state_of(&task, &wire)).collect();
        Ok(RemoteTasksInfo {
            available: published.is_some() && self.entitled().await,
            server_name: Some(server_name),
            runner_changed: matches!((&published, &pinned), (Some(published), Some(pinned)) if published != pinned),
            limit,
            tasks,
        })
    }

    /// How one server-run task stands, given what the server said.
    fn state_of(&self, task: &Task, wire: &RemoteTasksWire) -> RemoteTaskInfo {
        let held = wire.tasks.iter().find(|held| held.task_id == task.id);
        let state = match held {
            Some(held) if held.status == "active" => RemoteTaskState::Ready,
            Some(held) if held.status == "paused" => RemoteTaskState::Paused,
            Some(held) if held.reason.as_deref() == Some("space_key_rotated") => RemoteTaskState::WaitingForComputer,
            _ => RemoteTaskState::NeedsApproval,
        };
        let run = held.and_then(|held| held.active_run.as_ref()).map(|run| if run.status == "running" { RemoteRunState::Running } else { RemoteRunState::Queued });
        RemoteTaskInfo { task_id: task.id, state, next_run_at: held.filter(|_| state == RemoteTaskState::Ready).and_then(|held| held.next_run_at), run }
    }

    /// The server's name when it runs scheduled tasks, as `/me` last said; `None` otherwise.
    async fn offered(&self) -> SyncResult<Option<String>> {
        let AccountStatus::SignedIn { connection, details: Some(details), .. } = self.account.status().await? else { return Ok(None) };
        Ok(details.server.features.contains(&ServerFeature::RemoteTasks).then_some(connection.server_name))
    }

    /// Whether the plan includes server runs, as `/me` last said.
    async fn entitled(&self) -> bool {
        matches!(self.account.status().await, Ok(AccountStatus::SignedIn { details: Some(details), .. }) if details.entitlements.features.contains(&ServerFeature::RemoteTasks))
    }

    /// The plan's limit on server-run tasks, if any.
    async fn limit(&self) -> Option<u32> {
        match self.account.status().await {
            Ok(AccountStatus::SignedIn { details: Some(details), .. }) => details.entitlements.quotas.remote_tasks.filter(|n| n.is_finite() && *n >= 0.0).map(|n| n.min(f64::from(u32::MAX)) as u32),
            _ => None,
        }
    }

    // ---------- Handing over ---------- //

    /// Hands the server's runner a key for `task`, after the person agreed to it reading their
    /// notes while it runs. `allow_new_runner` is the person's go-ahead when the runner's key
    /// changed since it was pinned. Replaces any key the server held for the task.
    pub async fn authorize(&self, task: &Task, allow_new_runner: bool) -> SyncResult<()> {
        let _op = self.op.lock().await;
        let session = self.account.session().await?;
        self.hand_over(&session, task, allow_new_runner).await
    }

    /// Seals and registers the task key (see [`RemoteTasks::authorize`]).
    async fn hand_over(&self, session: &Session, task: &Task, allow_new_runner: bool) -> SyncResult<()> {
        // The runner, checked against the one pinned for this server and account
        let caller = self.caller(session).await?;
        let unavailable = || SyncError::RemoteTasksUnavailable { server: session.connection.server_name.clone() };
        let published = session.client.task_runner(caller).await?.ok_or_else(unavailable)?;
        let runner = runner_keys(&published).ok_or_else(|| SyncError::Unverified { host: session.client.address().host() })?;
        match self.pinned(session).await? {
            Some(pinned) if pinned == published => {}
            Some(_) if !allow_new_runner => return Err(SyncError::RunnerChanged { server: session.connection.server_name.clone() }),
            _ => self.pin(session, &published).await?,
        }

        // Every personal space key, sealed to the runner for this task alone
        let personal = self.keys.personal(session).await?;
        let task_key = task_key(&personal, session).await?;
        let scope = serde_json::to_string(&task.scope).map_err(|_| SyncError::UnexpectedResponse { host: session.client.address().host() })?;
        let tag = task_key.scope_tag(crypto_id(task.id), scope.as_bytes()).expect("the task key holds the personal space");
        let body = RegisterWire {
            runner_id: published.id,
            runner_key_id: published.key_id.clone(),
            sealed_key: task_key.seal(crypto_id(task.id), &runner.enc).into(),
            key_epoch: personal.epoch,
            scope_tag: Bytes(tag.to_vec()),
            schedule: schedule_wire(&task.schedule),
            time_zone: time_zone(),
            model: self.model().await,
        };
        session.client.register_remote_task(caller, task.id, &body).await?;
        tracing::info!("handed a task key to the server's task runner");
        Ok(())
    }

    /// Destroys the server's key for a task: it was turned off, deleted, given a new scope or
    /// moved to a computer. Signed out, there is nothing to take back from here.
    pub async fn revoke(&self, task_id: Id) -> SyncResult<()> {
        let _op = self.op.lock().await;
        let session = match self.account.session().await {
            Ok(session) => session,
            Err(SyncError::NotSignedIn) => return Ok(()),
            Err(error) => return Err(error),
        };
        let caller = self.caller(&session).await?;
        session.client.delete_remote_task(caller, task_id).await?;
        tracing::info!("destroyed a task key on the server");
        Ok(())
    }

    /// Tells the server a server-run task's new schedule. Nothing else changes.
    pub async fn reschedule(&self, task: &Task) -> SyncResult<()> {
        let session = self.account.session().await?;
        let caller = self.caller(&session).await?;
        let body = ScheduleChangeWire { schedule: schedule_wire(&task.schedule), time_zone: time_zone() };
        session.client.reschedule_remote_task(caller, task.id, &body).await
    }

    // ---------- Run now ---------- //

    /// Asks the server to run a task now, like a scheduled run. Returns the run's id; its result
    /// is collected like any other. Refused while a run of the task is in progress.
    pub async fn run_now(&self, task_id: Id) -> SyncResult<Id> {
        let session = self.account.session().await?;
        let caller = self.caller(&session).await?;
        let run = session.client.run_remote_task(caller, task_id).await?;
        tracing::info!("asked the server to run a task now");
        Ok(run.run_id)
    }

    // ---------- Collecting ---------- //

    /// Collects every run outcome waiting on the server, then hands over new keys for tasks whose
    /// key the account's key change made too old. Returns how many runs were new here.
    pub async fn poll(&self) -> SyncResult<u32> {
        // Collected whenever the server runs tasks, even while the plan pauses them
        if self.offered().await?.is_none() {
            return Ok(0);
        }
        let _op = self.op.lock().await;
        let session = self.account.session().await?;
        let caller = self.caller(&session).await?;
        let wire = session.client.remote_tasks(caller).await?;
        self.remember(&wire);

        // Each run's outcome, then tell the server it can drop it
        let pinned = self.pinned(&session).await?;
        let personal = self.keys.personal(&session).await?;
        let keys = personal.with_history(&session).await?;
        let mut collected = 0;
        for run in &wire.runs {
            let Some(outcome) = self.outcome(run, pinned.as_ref(), personal.space_id, &keys) else { continue };
            match self.db.import_server_run(&outcome.run, &outcome.proposals).await {
                Ok(true) => {
                    collected += 1;
                    self.announce(&outcome).await;
                }
                Ok(false) => {}
                Err(error) => tracing::warn!(%error, "a run from the server held something it shouldn't; left out"),
            }
            session.client.ack_remote_run(caller, run.run_id).await?;
        }

        // Tasks the plan paused: say so once per pause
        self.announce_pauses(&wire).await?;

        // Keys too old after the account's key changed: a new one for the same task and scope
        for held in wire.tasks.iter().filter(|held| held.status != "active" && held.reason.as_deref() == Some("space_key_rotated")) {
            let Ok(task) = self.db.get_task(held.task_id).await else { continue };
            if !(task.enabled && task.runner.on_server) || held.key_epoch >= personal.epoch {
                continue;
            }
            match self.hand_over(&session, &task, false).await {
                Ok(()) => tracing::info!("refreshed a task key after the account's key changed"),
                Err(error) => tracing::info!(code = ?error.code(), "a task key waits for the person before it is refreshed"),
            }
        }
        Ok(collected)
    }

    /// A run's outcome, checked: the result the pinned runner signed, or a failure in words when
    /// the server could only say it failed. `None` for anything that doesn't verify, which stays
    /// on the server until a computer that can read it collects it.
    fn outcome(&self, run: &RemoteRunWire, pinned: Option<&RunnerWire>, space_id: Uuid, keys: &BTreeMap<u32, cilica_crypto::SpaceKey>) -> Option<TaskResult> {
        if let Some(envelope) = &run.envelope {
            let pinned = pinned?;
            let runner = runner_keys(pinned)?;
            let result = TaskResult::open(&envelope.0, &runner, pinned.id, space_id, run.run_id, run.task_id, keys);
            if result.is_none() {
                tracing::warn!("a task result didn't verify as written by the pinned task runner; left out");
            }
            return result;
        }
        let at = run.finished_at.or(run.started_at).unwrap_or_else(cilica_domain::now);
        let failed = TaskRun {
            id: run.run_id,
            task_id: run.task_id,
            started_at: run.started_at.unwrap_or(at),
            finished_at: Some(at),
            status: TaskRunStatus::Failed,
            summary: String::new(),
            error: Some(failure_copy(run.error_code.as_deref())),
            on_server: true,
        };
        Some(TaskResult::new(run.task_id, failed, Vec::new()))
    }

    /// Tells the person, once per pause, that a task stopped running on the server because the
    /// plan no longer includes server runs. A task that resumes and pauses again is told again.
    async fn announce_pauses(&self, wire: &RemoteTasksWire) -> SyncResult<()> {
        let seen: BTreeSet<Uuid> = self.db.get_json(PAUSES_KEY).await?.unwrap_or_default();
        let paused: BTreeSet<Uuid> = wire.tasks.iter().filter(|held| held.status == "paused").map(|held| held.task_id).collect();
        for task_id in fresh_pauses(&seen, &paused) {
            let Ok(task) = self.db.get_task(task_id).await else { continue };
            self.events.emit(AppEvent::Toast {
                toast: ToastRequest {
                    kind: ToastKind::Info,
                    title: format!("{} is paused", task.name),
                    description: Some("Paused because your plan no longer includes server runs. It runs again by itself once your plan includes them.".into()),
                    action_label: None,
                    action: None,
                },
            });
        }
        if paused != seen {
            self.db.set_json(PAUSES_KEY, &paused).await?;
            self.events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Tasks], note_id: None });
        }
        Ok(())
    }

    /// Tells the UI a server run arrived, the way a run on this computer does.
    async fn announce(&self, outcome: &TaskResult) {
        let run = TaskRun { on_server: true, ..outcome.run.clone() };
        let name = self.db.get_task(run.task_id).await.map(|task| task.name).unwrap_or_else(|_| "A task".into());
        self.events.emit(AppEvent::TaskRunFinished { run: run.clone() });
        self.events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Tasks, DataScope::Proposals], note_id: None });
        let pending = outcome.proposals.len();
        let toast = match run.status {
            TaskRunStatus::Succeeded => ToastRequest {
                kind: ToastKind::Action,
                title: match pending {
                    0 => format!("{name} found nothing to change"),
                    1 => format!("{name} found 1 suggestion"),
                    n => format!("{name} found {n} suggestions"),
                },
                description: Some("It ran on the Cilica server.".into()),
                action_label: Some("Open report".into()),
                action: Some(ToastAction::OpenTaskRun { task_run_id: run.id }),
            },
            _ => ToastRequest {
                kind: ToastKind::Error,
                title: format!("{name} could not finish on the server"),
                description: run.error.clone(),
                action_label: Some("Open report".into()),
                action: Some(ToastAction::OpenTaskRun { task_run_id: run.id }),
            },
        };
        self.events.emit(AppEvent::Toast { toast });
    }

    // ---------- Helpers ---------- //

    /// The session as this computer, once it is unlocked for the account.
    async fn caller<'a>(&self, session: &'a Session) -> SyncResult<Caller<'a>> {
        let access = self.keys.service_access().await?;
        Ok(Caller::device(&session.token, access.device_id))
    }

    /// The runner pinned for this server and account.
    async fn pinned(&self, session: &Session) -> SyncResult<Option<RunnerWire>> {
        let pins: Pins = self.db.get_json(PINS_KEY).await?.unwrap_or_default();
        Ok(pins.get(&pin_key(session)).cloned())
    }

    /// Pins `runner` for this server and account.
    async fn pin(&self, session: &Session, runner: &RunnerWire) -> SyncResult<()> {
        let mut pins: Pins = self.db.get_json(PINS_KEY).await?.unwrap_or_default();
        pins.insert(pin_key(session), runner.clone());
        Ok(self.db.set_json(PINS_KEY, &pins).await?)
    }

    /// Keeps the server's view for quick reads.
    fn remember(&self, wire: &RemoteTasksWire) {
        let mut seen = self.seen.lock().unwrap_or_else(|p| p.into_inner());
        *seen = wire.tasks.iter().map(|task| (task.task_id, task.clone())).collect();
    }

    /// Whether the server held a key for the task when this computer last asked.
    pub fn held(&self, task_id: Id) -> bool {
        self.seen.lock().unwrap_or_else(|p| p.into_inner()).contains_key(&task_id)
    }

    /// The gateway model to run with: the person's Cilica model when they use Cilica's own.
    async fn model(&self) -> Option<String> {
        let settings = self.db.get_settings().await.ok()?;
        let model = settings.ai.standard().filter(|m| m.provider == ProviderKind::Cilica)?;
        (!model.model.trim().is_empty()).then(|| model.model.clone())
    }
}

/// The paused tasks the person hasn't been told about: paused now, not paused when last seen.
fn fresh_pauses(seen: &BTreeSet<Uuid>, paused: &BTreeSet<Uuid>) -> Vec<Uuid> {
    paused.difference(seen).copied().collect()
}

/// The personal space's keys for every epoch, as one task key.
async fn task_key(personal: &PersonalKey, session: &Session) -> SyncResult<TaskKey> {
    let mut task_key = TaskKey::default();
    for (epoch, key) in personal.with_history(session).await? {
        task_key.insert(SpaceEpoch::new(crypto_id(personal.space_id), epoch), key);
    }
    Ok(task_key)
}

/// The schedule as the server reads it.
fn schedule_wire(schedule: &TaskSchedule) -> ScheduleWire {
    match *schedule {
        TaskSchedule::EveryNDays { days, hour, minute } => ScheduleWire::EveryNDays { days, hour, minute },
        TaskSchedule::Weekly { weekday, hour, minute } => ScheduleWire::Weekly { weekday, hour, minute },
        TaskSchedule::Daily { hour, minute } => ScheduleWire::Daily { hour, minute },
    }
}

/// This computer's IANA time zone, which the schedule's wall-clock times are in.
fn time_zone() -> String {
    iana_time_zone::get_timezone().unwrap_or_else(|_| "UTC".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_pause_is_told_once() {
        let (a, b) = (Uuid::now_v7(), Uuid::now_v7());
        let none = BTreeSet::new();
        assert_eq!(fresh_pauses(&none, &BTreeSet::from([a])), vec![a]);
        // Still paused: nothing new; another one pauses: only that one
        assert!(fresh_pauses(&BTreeSet::from([a]), &BTreeSet::from([a])).is_empty());
        assert_eq!(fresh_pauses(&BTreeSet::from([a]), &BTreeSet::from([a, b])), vec![b]);
        // Resumed, then paused again: told again
        assert_eq!(fresh_pauses(&none, &BTreeSet::from([a])), vec![a]);
    }
}
