//! The server's side of a remote task (docs/proposals/server-plan.md §12), for the task runner
//! process (`crates/runner`): the job the server hands it, opening the task key, and reading the
//! task's scope from the account's personal space into a database of its own.
//!
//! - **Who the runner is.** The job carries the runner's identity and the key id it was published
//!   with. A task key sealed to any other runner key doesn't open ([`Refusal::WrongRunner`]).
//! - **What it reads.** The task key opens the whole personal space, so every record is opened to
//!   find the task and the notes in its scope; everything outside the scope is dropped as soon as
//!   it is read and never reaches the database or the agent. Note bodies are fetched for notes in
//!   scope only. The task's own earlier runs and proposals come along, so a suggestion the person
//!   already dismissed isn't made again. Saved people and their voiceprints are never read into it, and speakers lose their
//!   voice embeddings and links to people.
//! - **What it trusts.** Every envelope must be signed by one of the account's devices whose
//!   certificate verifies under the account's key from the directory the job carries.
//! - **The task as the owner left it.** The task's record must still be on, still run on the
//!   server, and still have the scope the key was handed over for ([`TaskKey::scope_tag`]).

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::sync::Arc;

use cilica_crypto::{AccountPublicKeys, Kind, RunnerIdentity, SpaceKey, TaskKey};
use cilica_domain::{SERVER_RUNNER, Task, TaskScope, chrono};
use cilica_store::Db;
use cilica_store::sync::RemoteRow;
use futures_util::future::BoxFuture;
use serde::Deserialize;
use serde_json::{Map, Value};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::connection::{Bytes, Caller, KeyStatusWire, ServerAddress, ServerClient, SessionToken};
use crate::engine::{Opener, Payload, Unopened};
use crate::error::{SyncError, SyncResult};
use crate::keys::{AccountDevices, crypto_id, public_keys};
use crate::proto;
use crate::tasks::TaskResult;

/// The job format version this runner reads.
const JOB_VERSION: u32 = 1;
/// Most changes asked for per page.
const PAGE: u32 = 500;
/// Speaker fields that point at saved people or hold voice embeddings, never read into the run.
const SPEAKER_PERSONAL: &[&str] = &["person_id", "guessed_person_id", "embedding"];

// ---------- The job ---------- //

/// The runner's own identity, from the job.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunnerSecretWire {
    id: Uuid,
    /// The runner key id the server published with it (crypto.md §9), as hex.
    key_id: String,
    /// `sign_seed(32) || enc_secret(32)`.
    identity: Bytes,
}

/// One run, as the server hands it to the runner on standard input. Holds the runner's secret
/// keys, the sealed task key and the job token: `Debug` shows none of them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerJob {
    v: u32,
    /// Where the runner reaches the server (its internal address).
    server: String,
    /// Lets the runner read the job account's personal space and use the AI gateway as it, for
    /// this run only.
    token: String,
    run_id: Uuid,
    task_id: Uuid,
    account_id: Uuid,
    space_id: Uuid,
    runner: RunnerSecretWire,
    sealed_key: Bytes,
    scope_tag: Bytes,
    /// The account's key directory, as `GET /api/v1/keys` lists it.
    directory: KeyStatusWire,
    /// The gateway model to use, when the owner chose one.
    #[serde(default)]
    model: Option<String>,
}

impl fmt::Debug for RunnerJob {
    /// Ids only.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RunnerJob").field("run_id", &self.run_id).field("task_id", &self.task_id).finish_non_exhaustive()
    }
}

/// Why the runner won't run a job. Each is final for the key it was given: the server stops using
/// it, and the owner's computer hands over a new one if it should run again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The job isn't in a format this runner reads.
    Unsupported,
    /// The job is for another runner key than this runner's.
    WrongRunner,
    /// The task key doesn't open, or holds no key for the account's personal space.
    KeyRefused,
    /// The space has content under a newer key than the task key holds: it needs refreshing.
    KeyOutdated,
    /// The task was deleted.
    TaskGone,
    /// The task was turned off, or moved to a computer.
    TaskOff,
    /// The task's scope changed since its key was handed over.
    ScopeChanged,
}

impl Refusal {
    /// The code the server records and the owner's computer reads.
    pub fn code(self) -> &'static str {
        match self {
            Self::Unsupported => "unsupported_job",
            Self::WrongRunner => "wrong_runner",
            Self::KeyRefused => "key_refused",
            Self::KeyOutdated => "key_outdated",
            Self::TaskGone => "task_gone",
            Self::TaskOff => "task_off",
            Self::ScopeChanged => "scope_changed",
        }
    }
}

/// What stopped reading a job's scope.
#[derive(Debug)]
pub enum ReadError {
    /// The job can't run with this key (see [`Refusal`]).
    Refused(Refusal),
    /// The server couldn't be read; worth trying again later.
    Sync(SyncError),
}

impl From<SyncError> for ReadError {
    fn from(error: SyncError) -> Self {
        Self::Sync(error)
    }
}

impl From<cilica_store::StoreError> for ReadError {
    fn from(error: cilica_store::StoreError) -> Self {
        Self::Sync(error.into())
    }
}

impl RunnerJob {
    /// Reads a job from the server's JSON.
    pub fn parse(json: &[u8]) -> Result<Self, Refusal> {
        let job: Self = serde_json::from_slice(json).map_err(|_| Refusal::Unsupported)?;
        if job.v != JOB_VERSION {
            return Err(Refusal::Unsupported);
        }
        Ok(job)
    }

    /// The run's id.
    pub fn run_id(&self) -> Uuid {
        self.run_id
    }

    /// The task's id.
    pub fn task_id(&self) -> Uuid {
        self.task_id
    }

    /// Opens the job as this runner: the identity must be the one published under the job's
    /// runner key id, and the task key must open for this task and hold the personal space.
    pub fn open(self) -> Result<OpenedJob, Refusal> {
        // The runner is who the job says
        let secret: Zeroizing<[u8; 64]> = Zeroizing::new(self.runner.identity.array().ok_or(Refusal::WrongRunner)?);
        let identity = RunnerIdentity::from_bytes(&secret);
        if hex(&identity.public().key_id()) != self.runner.key_id.to_ascii_lowercase() {
            return Err(Refusal::WrongRunner);
        }

        // The task key opens, for this task, and holds the personal space
        let task_key = identity.open_task_key(crypto_id(self.task_id), &self.sealed_key.0).map_err(|_| Refusal::KeyRefused)?;
        let space = crypto_id(self.space_id);
        let keys: BTreeMap<u32, SpaceKey> = task_key.iter().filter(|(at, _)| at.space_id == space).map(|(at, key)| (at.epoch, key.clone())).collect();
        if keys.is_empty() {
            return Err(Refusal::KeyRefused);
        }

        // Authors are the account's certified devices
        let account = self.directory.account.as_ref().and_then(|wire| public_keys(wire).ok()).ok_or(Refusal::KeyRefused)?;
        let devices = AccountDevices::from_directory(crypto_id(self.account_id), &self.directory, &account, &BTreeSet::new()).unwrap_or_default();
        let opener = Opener::new(self.space_id, keys, devices);
        Ok(OpenedJob { job: self, identity, task_key, opener, account })
    }
}

/// Lowercase hex.
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// ---------- Where the data comes from ---------- //

/// Reads the job account's personal space. The server in production; fixtures in tests.
pub trait ReplicaSource: Send + Sync {
    /// What changed after `since`, a page at a time.
    fn changes(&self, since: u64) -> BoxFuture<'_, SyncResult<proto::Changes>>;
    /// A note body's log after `after`, the snapshot first when `after` is older than it.
    fn doc_log(&self, doc: Uuid, after: u64) -> BoxFuture<'_, SyncResult<proto::DocLog>>;
}

/// The server's runner routes, with the job token.
struct ServerSource {
    client: ServerClient,
    token: SessionToken,
    runner_id: Uuid,
}

impl ReplicaSource for ServerSource {
    fn changes(&self, since: u64) -> BoxFuture<'_, SyncResult<proto::Changes>> {
        Box::pin(async move { self.client.runner_changes(Caller::device(&self.token, self.runner_id), since, PAGE).await })
    }

    fn doc_log(&self, doc: Uuid, after: u64) -> BoxFuture<'_, SyncResult<proto::DocLog>> {
        Box::pin(async move { self.client.runner_doc_log(Caller::device(&self.token, self.runner_id), doc, after).await })
    }
}

// ---------- The opened job ---------- //

/// A job this runner can run: its keys are open and the authors it trusts are known.
pub struct OpenedJob {
    job: RunnerJob,
    identity: RunnerIdentity,
    task_key: TaskKey,
    opener: Opener,
    account: AccountPublicKeys,
}

/// What reading the scope found.
#[derive(Debug, Clone)]
pub struct LoadedScope {
    /// The task, as written into the run's database.
    pub task: Task,
    /// Notes in scope.
    pub notes: usize,
}

impl OpenedJob {
    /// Reads from the server the job came from, with its token.
    pub fn server_source(&self) -> SyncResult<Arc<dyn ReplicaSource>> {
        let client = ServerClient::new(ServerAddress::parse(&self.job.server)?)?;
        Ok(Arc::new(ServerSource { client, token: SessionToken::new(self.job.token.clone()), runner_id: self.job.runner.id }))
    }

    /// The address, token and runner id the AI gateway is reached with for this run.
    pub fn gateway(&self) -> (String, String, Uuid) {
        (self.job.server.clone(), self.job.token.clone(), self.job.runner.id)
    }

    /// The gateway model the owner chose, if any.
    pub fn model(&self) -> Option<&str> {
        self.job.model.as_deref()
    }

    /// The run's id.
    pub fn run_id(&self) -> Uuid {
        self.job.run_id
    }

    /// The account's published keys, for tests and checks.
    pub fn account(&self) -> &AccountPublicKeys {
        &self.account
    }

    /// Seals the run's result for the owner, under the newest personal space key the task key
    /// holds.
    pub fn seal(&self, result: &TaskResult) -> (Vec<u8>, u32) {
        let (at, key) = self.task_key.newest(crypto_id(self.job.space_id)).expect("an opened job holds the personal space");
        (result.seal(&self.identity, self.job.runner.id, at, key), at.epoch)
    }

    /// Reads the task's scope from `source` into `db` (a fresh in-memory database): the task,
    /// the categories it needs, the notes in scope with their bodies and transcripts.
    pub async fn load(&self, source: &dyn ReplicaSource, db: &Db) -> Result<LoadedScope, ReadError> {
        // Every record in the space, opened and kept only while it may be needed
        let mut rows = Rows::default();
        let mut heads = BTreeSet::new();
        let mut since = 0;
        loop {
            let page = source.changes(since).await?;
            for record in &page.records {
                if let Some(payload) = self.open_record(record)? {
                    rows.take(payload);
                }
            }
            heads.extend(page.docs.iter().filter(|head| !head.deleted).filter_map(|head| Uuid::parse_str(&head.doc_id).ok()));
            since = page.cursor;
            if !page.more {
                break;
            }
        }

        // The task as its owner left it
        let task = rows.task(self.job.task_id)?;
        let scope_json = serde_json::to_string(&task.scope).map_err(|_| ReadError::Refused(Refusal::ScopeChanged))?;
        let tag = self.task_key.scope_tag(crypto_id(self.job.task_id), scope_json.as_bytes());
        if tag.map(|tag| tag.to_vec()) != Some(self.job.scope_tag.0.clone()) {
            return Err(ReadError::Refused(Refusal::ScopeChanged));
        }

        // Only the scope goes into the run's database
        let selected = rows.select(self.job.task_id, &task.scope);
        let notes = selected.notes.len();
        db.sync_apply(&selected.rows).await?;
        for note in &selected.notes {
            if heads.contains(note) {
                self.load_body(source, db, *note).await?;
            }
        }
        let stored = db.get_task(self.job.task_id).await?;
        Ok(LoadedScope { task: stored, notes })
    }

    /// Opens one record, or `None` for one that is deleted, isn't a record this runner reads, or
    /// doesn't verify. A key too old for the record means the task key needs refreshing.
    fn open_record(&self, record: &proto::Record) -> Result<Option<Payload>, ReadError> {
        if record.tombstone || record.envelope.is_empty() {
            return Ok(None);
        }
        let Ok(id) = Uuid::parse_str(&record.id) else { return Ok(None) };
        match self.opener.open(&record.envelope, Kind::Record, id) {
            Ok(plaintext) => Ok(serde_json::from_slice::<Payload>(&plaintext).ok().filter(|payload| payload.is_supported() && payload.deleted.is_none())),
            Err(Unopened::UnknownEpoch) => Err(ReadError::Refused(Refusal::KeyOutdated)),
            Err(_) => {
                tracing::warn!("a record didn't verify as written by one of the account's devices; left out");
                Ok(None)
            }
        }
    }

    /// Fetches, opens and applies one note body.
    async fn load_body(&self, source: &dyn ReplicaSource, db: &Db, note: Uuid) -> Result<(), ReadError> {
        let mut updates = Vec::new();
        let mut after = 0;
        loop {
            let log = source.doc_log(note, after).await?;
            if let Some(snapshot) = &log.snapshot {
                updates.extend(self.open_doc(&snapshot.envelope, Kind::DocumentSnapshot, note)?);
                after = after.max(snapshot.seq);
            }
            for update in &log.updates {
                updates.extend(self.open_doc(&update.envelope, Kind::DocumentUpdate, note)?);
                after = after.max(update.seq);
            }
            if !log.more {
                break;
            }
        }
        if !updates.is_empty() {
            db.apply_remote_doc(note, &updates).await?;
        }
        Ok(())
    }

    /// Opens one note-body envelope, or `None` when it doesn't verify.
    fn open_doc(&self, envelope: &[u8], kind: Kind, note: Uuid) -> Result<Option<Vec<u8>>, ReadError> {
        match self.opener.open(envelope, kind, note) {
            Ok(update) => Ok(Some(update)),
            Err(Unopened::UnknownEpoch) => Err(ReadError::Refused(Refusal::KeyOutdated)),
            Err(_) => {
                tracing::warn!("a note update didn't verify as written by one of the account's devices; left out");
                Ok(None)
            }
        }
    }
}

// ---------- Choosing the scope ---------- //

/// The records a run may need, by collection, until the scope is known.
#[derive(Default)]
struct Rows {
    categories: BTreeMap<String, Map<String, Value>>,
    notes: BTreeMap<String, Map<String, Value>>,
    tasks: BTreeMap<String, Map<String, Value>>,
    /// Speakers and transcript lines, with the note they belong to.
    transcript: Vec<(String, String, String, Map<String, Value>)>,
    /// Earlier runs and their proposals, so a suggestion the person already answered isn't made
    /// again.
    runs: Vec<(String, Map<String, Value>)>,
    proposals: Vec<(String, Map<String, Value>)>,
}

/// What goes into the run's database.
struct Selected {
    rows: Vec<RemoteRow>,
    notes: Vec<Uuid>,
}

impl Rows {
    /// Keeps a record a run may need; everything else is dropped here.
    fn take(&mut self, payload: Payload) {
        let fields: Map<String, Value> = payload.fields.into_iter().map(|(name, (value, _))| (name, value)).collect();
        match payload.collection.as_str() {
            "category" => {
                self.categories.insert(payload.id, fields);
            }
            "note" if fields.get("deleted_at").is_none_or(Value::is_null) => {
                self.notes.insert(payload.id, fields);
            }
            "task" => {
                self.tasks.insert(payload.id, fields);
            }
            "task_run" => self.runs.push((payload.id, fields)),
            "proposal" => self.proposals.push((payload.id, fields)),
            "speaker" | "segment" => {
                let Some(note) = fields.get("note_id").and_then(Value::as_str).map(str::to_string) else { return };
                self.transcript.push((payload.collection, payload.id, note, fields));
            }
            _ => {}
        }
    }

    /// The task, if it is still on and still runs on the server.
    fn task(&self, task_id: Uuid) -> Result<Task, ReadError> {
        let fields = self.tasks.get(&task_id.to_string()).ok_or(ReadError::Refused(Refusal::TaskGone))?;
        let text = |name: &str| fields.get(name).and_then(Value::as_str);
        let enabled = fields.get("enabled").and_then(Value::as_i64).unwrap_or(0) != 0;
        if !enabled || text("runs_on") != Some(SERVER_RUNNER) {
            return Err(ReadError::Refused(Refusal::TaskOff));
        }
        let scope: TaskScope = text("scope_json").and_then(|json| serde_json::from_str(json).ok()).ok_or(ReadError::Refused(Refusal::ScopeChanged))?;
        Ok(Task {
            id: task_id,
            name: text("name").unwrap_or_default().to_string(),
            prompt: text("prompt").unwrap_or_default().to_string(),
            scope,
            schedule: text("schedule_json").and_then(|json| serde_json::from_str(json).ok()).unwrap_or(cilica_domain::TaskSchedule::Daily { hour: 9, minute: 0 }),
            next_run_at: None,
            enabled,
            is_default: false,
            last_run: None,
            pending_count: 0,
            runner: cilica_domain::TaskRunner::default(),
        })
    }

    /// The task, the notes in its scope, the categories they need and their transcripts, as rows
    /// for the run's database. Speakers keep no voice embeddings and point at no saved people.
    fn select(self, task_id: Uuid, scope: &TaskScope) -> Selected {
        // The notes in scope
        let cutoff = match scope {
            TaskScope::LastDays { days } => Some(cilica_domain::now() - chrono::Duration::days(i64::from(*days))),
            _ => None,
        };
        let in_scope = |fields: &Map<String, Value>| match scope {
            TaskScope::AllNotes => true,
            TaskScope::Category { category_id } => fields.get("category_id").and_then(Value::as_str) == Some(category_id.to_string().as_str()),
            TaskScope::LastDays { .. } => fields
                .get("updated_at")
                .and_then(Value::as_str)
                .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
                .is_some_and(|at| cutoff.is_some_and(|cutoff| at >= cutoff)),
        };
        let notes: BTreeMap<String, Map<String, Value>> = self.notes.into_iter().filter(|(_, fields)| in_scope(fields)).collect();

        // The categories those notes are in (all of them for the whole library)
        let used: BTreeSet<&str> = notes.values().filter_map(|fields| fields.get("category_id").and_then(Value::as_str)).collect();
        let categories: Vec<(String, Map<String, Value>)> = self
            .categories
            .into_iter()
            .filter(|(id, _)| matches!(scope, TaskScope::AllNotes) || used.contains(id.as_str()))
            .collect();

        // Rows for the database (which writes parents first): categories, notes, their
        // transcripts, and the task itself (no other task)
        let row = |collection: &str, id: String, fields: Map<String, Value>| RemoteRow { collection: collection.into(), local_id: id, fields: Some(fields) };
        let note_ids: Vec<Uuid> = notes.keys().filter_map(|id| Uuid::parse_str(id).ok()).collect();
        let mut rows: Vec<RemoteRow> = categories.into_iter().map(|(id, fields)| row("category", id, fields)).collect();
        for (collection, id, note, mut fields) in self.transcript {
            if !notes.contains_key(&note) {
                continue;
            }
            if collection == "speaker" {
                for name in SPEAKER_PERSONAL {
                    fields.insert((*name).to_string(), Value::Null);
                }
            }
            rows.push(row(&collection, id, fields));
        }
        rows.extend(notes.into_iter().map(|(id, fields)| row("note", id, fields)));

        // This task's earlier runs and what they proposed
        let task = task_id.to_string();
        let runs: Vec<(String, Map<String, Value>)> = self.runs.into_iter().filter(|(_, fields)| fields.get("task_id").and_then(Value::as_str) == Some(task.as_str())).collect();
        let run_ids: BTreeSet<&str> = runs.iter().map(|(id, _)| id.as_str()).collect();
        let proposals: Vec<RemoteRow> = self
            .proposals
            .into_iter()
            .filter(|(_, fields)| fields.get("task_run_id").and_then(Value::as_str).is_some_and(|run| run_ids.contains(run)))
            .map(|(id, fields)| row("proposal", id, fields))
            .collect();
        rows.extend(runs.into_iter().map(|(id, fields)| row("task_run", id, fields)));
        rows.extend(proposals);
        if let Some(fields) = self.tasks.into_iter().find(|(id, _)| *id == task_id.to_string()).map(|(_, fields)| fields) {
            rows.push(row("task", task_id.to_string(), fields));
        }
        Selected { rows, notes: note_ids }
    }
}
