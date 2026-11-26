//! The Cilica server's task runner (docs/proposals/server-plan.md §12): runs one of a person's
//! scheduled tasks while all their computers may be off.
//!
//! The server starts one `cilica-task-runner run` process per job and writes the job to its
//! standard input ([`cilica_sync::tasks::runner::RunnerJob`]): the runner's own identity, the
//! task key the owner sealed to it, and a token for this run. The runner opens the task key,
//! reads the task's scope from the server into an in-memory database, runs the agent through the
//! server's AI gateway with the task's prompt and the same tools as on a computer (propose-only),
//! and writes one [`RunnerOutput`] line to standard output: the run's result sealed for the owner
//! and signed by the runner, or why it couldn't run. Then the process exits, and everything it
//! read goes with it.
//!
//! Nothing here logs content, keys or the token; standard error carries codes only.

use std::sync::Arc;
use std::time::Duration;

use base64ct::{Base64UrlUnpadded, Encoding};
use cilica_agent::{Agent, DbNoteStore, StaticProviders};
use cilica_domain::{AiSettings, NullSink, ProviderKind, TaskRun, TaskRunStatus, new_id, now};
use cilica_llm::cilica::{AccessLoader, CilicaProvider, GatewayAccess};
use cilica_llm::{CancellationToken, Provider};
use cilica_store::Db;
use cilica_sync::TaskResult;
use cilica_sync::tasks::runner::{OpenedJob, ReadError, ReplicaSource, RunnerJob};
use serde::Serialize;

/// The job protocol this runner speaks, for `version`.
pub const PROTOCOL: u32 = 1;

// ---------- Output ---------- //

/// How a job ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// The task ran; the result holds its report and proposals.
    Succeeded,
    /// The task ran into a problem; the result holds what went wrong, for the owner.
    Failed,
    /// The job can't run with this key; `code` says why. Final for this key.
    Refused,
    /// The server couldn't be reached or read; worth trying again.
    Retry,
}

/// The one line the runner writes to standard output.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerOutput {
    pub outcome: Outcome,
    /// Why it was refused or should be retried. Never content.
    pub code: Option<String>,
    /// The sealed result, as unpadded base64url, when the task ran.
    pub envelope: Option<String>,
    /// The personal space epoch the result is sealed under.
    pub epoch: Option<u32>,
}

impl RunnerOutput {
    /// An outcome with only a code.
    fn bare(outcome: Outcome, code: &str) -> Self {
        Self { outcome, code: Some(code.into()), envelope: None, epoch: None }
    }
}

// ---------- TaskRunner ---------- //

/// Runs jobs. In production the model is the server's AI gateway and the data its runner routes;
/// tests hand in a mock model and a fixture account.
#[derive(Default)]
pub struct TaskRunner {
    provider: Option<Arc<dyn Provider>>,
    source: Option<Arc<dyn ReplicaSource>>,
    /// Longest a run may take before it is cancelled.
    deadline: Option<Duration>,
}

/// How long a run may take unless the server says otherwise.
const DEFAULT_DEADLINE: Duration = Duration::from_secs(9 * 60);

impl TaskRunner {
    /// A runner that reaches the server the job names.
    pub fn new() -> Self {
        Self::default()
    }

    /// Uses `provider` for the model instead of the server's gateway (tests).
    pub fn with_provider(mut self, provider: Arc<dyn Provider>) -> Self {
        self.provider = Some(provider);
        self
    }

    /// Reads from `source` instead of the server (tests).
    pub fn with_source(mut self, source: Arc<dyn ReplicaSource>) -> Self {
        self.source = Some(source);
        self
    }

    /// Cancels a run after `deadline`.
    pub fn with_deadline(mut self, deadline: Duration) -> Self {
        self.deadline = Some(deadline);
        self
    }

    /// Runs one job from its JSON, and says how it ended.
    pub async fn run(&self, job: &[u8]) -> RunnerOutput {
        // The job, opened as this runner
        let opened = match RunnerJob::parse(job).and_then(RunnerJob::open) {
            Ok(opened) => opened,
            Err(refusal) => return RunnerOutput::bare(Outcome::Refused, refusal.code()),
        };
        let source = match &self.source {
            Some(source) => Arc::clone(source),
            None => match opened.server_source() {
                Ok(source) => source,
                Err(_) => return RunnerOutput::bare(Outcome::Retry, "server_unreachable"),
            },
        };

        // The scope, in a database that lives only as long as this run
        let db = match Db::open_in_memory().await {
            Ok(db) => db,
            Err(_) => return RunnerOutput::bare(Outcome::Retry, "runner_unavailable"),
        };
        let output = self.run_opened(&opened, source.as_ref(), &db).await;
        db.close().await;
        output
    }

    /// Reads the scope, runs the agent and seals the result.
    async fn run_opened(&self, opened: &OpenedJob, source: &dyn ReplicaSource, db: &Db) -> RunnerOutput {
        let scope = match opened.load(source, db).await {
            Ok(scope) => scope,
            Err(ReadError::Refused(refusal)) => return RunnerOutput::bare(Outcome::Refused, refusal.code()),
            Err(ReadError::Sync(error)) => {
                tracing::warn!(code = ?error.code(), "could not read the task's notes");
                return RunnerOutput::bare(Outcome::Retry, "server_unreachable");
            }
        };

        // The run, as a computer would record it
        let run = TaskRun { id: opened.run_id(), task_id: scope.task.id, started_at: now(), finished_at: None, status: TaskRunStatus::Running, summary: String::new(), error: None, on_server: true };
        if db.insert_task_run(&run).await.is_err() {
            return RunnerOutput::bare(Outcome::Retry, "runner_unavailable");
        }

        // The agent, propose-only, through the gateway
        let (status, summary, error) = match self.agent(opened, db).await {
            Ok(agent) => {
                let cancel = CancellationToken::new();
                let deadline = self.deadline.unwrap_or(DEFAULT_DEADLINE);
                let timer = {
                    let cancel = cancel.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(deadline).await;
                        cancel.cancel();
                    })
                };
                let outcome = agent.run_task(&scope.task, run.id, cancel).await;
                timer.abort();
                settle(outcome)
            }
            Err(message) => (TaskRunStatus::Failed, String::new(), Some(message)),
        };

        // What it proposed, sealed for the owner
        let finished = TaskRun { status, summary, error, finished_at: Some(now()), ..run };
        let proposals = db.list_proposals_for_run(finished.id).await.unwrap_or_default();
        let result = TaskResult::new(scope.task.id, finished, proposals);
        let (envelope, epoch) = opened.seal(&result);
        RunnerOutput {
            outcome: if result.run.status == TaskRunStatus::Succeeded { Outcome::Succeeded } else { Outcome::Failed },
            code: None,
            envelope: Some(Base64UrlUnpadded::encode_string(&envelope)),
            epoch: Some(epoch),
        }
    }

    /// The agent over the run's database, with the gateway's model (the owner's choice, or the
    /// first one the server offers). Fails with copy for the owner's report.
    async fn agent(&self, opened: &OpenedJob, db: &Db) -> Result<Agent, String> {
        let provider: Arc<dyn Provider> = match &self.provider {
            Some(provider) => Arc::clone(provider),
            None => Arc::new(CilicaProvider::new(gateway(opened))),
        };
        let model = match opened.model() {
            Some(model) => model.to_string(),
            None => match &self.provider {
                Some(_) => "mock".into(),
                None => CilicaProvider::new(gateway(opened))
                    .models()
                    .await
                    .map_err(|error| error.to_string())?
                    .into_iter()
                    .next()
                    .map(|model| model.id)
                    .ok_or_else(|| "The server doesn't offer any AI models right now, so the task couldn't run. Tell whoever runs the server.".to_string())?,
            },
        };
        let providers = StaticProviders::new(provider);
        *providers.settings.lock().unwrap_or_else(|p| p.into_inner()) = AiSettings { provider: ProviderKind::Cilica, model: model.clone(), fast_model: model, ..AiSettings::default() };
        Ok(Agent::new(db.clone(), Arc::new(DbNoteStore(db.clone())), Arc::new(NullSink), Arc::new(providers)))
    }
}

/// The gateway, reached as this run with its token.
fn gateway(opened: &OpenedJob) -> AccessLoader {
    let (server_url, token, runner_id) = opened.gateway();
    let access = GatewayAccess { server_url, token, device_id: runner_id.to_string() };
    Arc::new(move || {
        let access = access.clone();
        Box::pin(async move { Ok(access) })
    })
}

/// The run's status, summary and error, as a run on a computer words them.
fn settle(outcome: cilica_domain::AppResult<cilica_agent::TaskOutcome>) -> (TaskRunStatus, String, Option<String>) {
    match outcome {
        Ok(outcome) if outcome.cancelled => (TaskRunStatus::Failed, outcome.summary, Some("The run took too long, so the server stopped it. It runs again at its next time.".into())),
        Ok(outcome) => match outcome.error {
            Some(error) => (TaskRunStatus::Failed, outcome.summary, Some(error)),
            None if outcome.summary.is_empty() => {
                let summary = if outcome.proposals == 0 { "Nothing to change this time.".to_string() } else { format!("{} suggestions to review.", outcome.proposals) };
                (TaskRunStatus::Succeeded, summary, None)
            }
            None => (TaskRunStatus::Succeeded, outcome.summary, None),
        },
        Err(error) => (TaskRunStatus::Failed, String::new(), Some(error.message)),
    }
}

/// A new runner identity for `keygen`: the secret (to be sealed by the server at once) and the
/// public keys and key id it is published with.
pub fn keygen() -> serde_json::Value {
    let identity = cilica_crypto::RunnerIdentity::generate();
    let public = identity.public();
    serde_json::json!({
        "id": new_id(),
        "identity": Base64UrlUnpadded::encode_string(&*identity.to_bytes()),
        "encPk": Base64UrlUnpadded::encode_string(&public.enc.to_bytes()),
        "signPk": Base64UrlUnpadded::encode_string(&public.sign.to_bytes()),
        "keyId": public.key_id().iter().map(|b| format!("{b:02x}")).collect::<String>(),
    })
}

#[cfg(test)]
mod tests;
