//! The runner against a fixture account and a scripted model: it decrypts the scope, runs the
//! task propose-only, seals a signed result for the owner, keeps nothing between runs, refuses
//! keys meant for another runner, and never shows the model anything outside the scope.

use std::sync::Arc;

use base64ct::{Base64UrlUnpadded, Encoding};
use cilica_crypto::{RunnerIdentity, TaskKey};
use cilica_domain::{ProposalKind, ProposalSource, ProposalStatus, SERVER_RUNNER, TaskRunStatus, TaskScope, now};
use cilica_llm::mock::{MockProvider, MockResponse};
use cilica_sync::TaskResult;
use cilica_sync::tasks::fixtures::FixtureAccount;
use serde_json::json;
use uuid::Uuid;

use super::{Outcome, RunnerOutput, TaskRunner};

/// The server's runner as published: its identity and id.
struct Published {
    identity: RunnerIdentity,
    id: Uuid,
}

/// A library with Work and Home notes and a Work task the server runs.
struct Library {
    account: FixtureAccount,
    task: Uuid,
    scope: TaskScope,
    roadmap: Uuid,
    groceries: Uuid,
}

fn library() -> Library {
    let account = FixtureAccount::new();
    let (work, home, roadmap, groceries) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
    account.category(work, "Work");
    account.category(home, "Home");
    account.note(roadmap, "Roadmap", Some(work), "# Roadmap\n\nShip remote tasks.", now(), false);
    account.note(Uuid::now_v7(), "Untitled", Some(work), "", now(), false);
    account.note(groceries, "Groceries", Some(home), "Milk and eggs.", now(), false);
    let scope = TaskScope::Category { category_id: work };
    let task = Uuid::now_v7();
    account.task(task, "Work digest", "Tidy my work notes.", &scope, true, SERVER_RUNNER);
    Library { account, task, scope, roadmap, groceries }
}

/// The job for the library's task, sealed to `sealed_to`, for a run of `runner`.
fn job(library: &Library, runner: &Published, sealed_to: &RunnerIdentity, run_id: Uuid) -> Vec<u8> {
    let task_key: TaskKey = library.account.task_key();
    let sealed = task_key.seal(cilica_crypto::Id::from_bytes(*library.task.as_bytes()), &sealed_to.public().enc);
    let tag = FixtureAccount::scope_tag(&task_key, library.task, &library.scope);
    library.account.job(&runner.identity, runner.id, runner.identity.public().key_id(), run_id, library.task, &sealed, &tag)
}

/// Opens the runner's result as the owner's computer would.
fn open(library: &Library, runner: &Published, run_id: Uuid, output: &RunnerOutput) -> TaskResult {
    let sealed = Base64UrlUnpadded::decode_vec(output.envelope.as_deref().expect("a sealed result")).unwrap();
    library.account.open_result(&runner.identity.public(), runner.id, run_id, library.task, &sealed).expect("the result opens under the pinned runner's keys")
}

/// Everything the model was sent, as text.
fn sent(mock: &MockProvider) -> String {
    mock.requests().iter().map(|request| format!("{:?}", request.messages)).collect::<Vec<_>>().join("\n")
}

#[tokio::test]
async fn decrypts_runs_and_writes_signed_proposals_then_keeps_nothing() {
    let library = library();
    let runner = Published { identity: RunnerIdentity::generate(), id: Uuid::now_v7() };
    let run_id = Uuid::now_v7();
    let mock = Arc::new(MockProvider::new(vec![
        MockResponse::tool("rename_note", json!({"note_id": library.roadmap.to_string(), "title": "Roadmap 2027"})),
        MockResponse::text("Suggested one rename."),
    ]));
    let task_runner = TaskRunner::new().with_provider(mock.clone()).with_source(library.account.source());

    // It ran, and the owner can read the result
    let output = task_runner.run(&job(&library, &runner, &runner.identity, run_id)).await;
    assert_eq!(output.outcome, Outcome::Succeeded, "{output:?}");
    assert_eq!(output.epoch, Some(library.account.epoch()));
    let result = open(&library, &runner, run_id, &output);
    assert_eq!(result.run.status, TaskRunStatus::Succeeded);
    assert_eq!(result.run.summary, "Suggested one rename.");
    assert!(result.run.on_server);

    // Every change is a pending proposal of this run, nothing applied
    assert_eq!(result.proposals.len(), 1);
    let proposal = &result.proposals[0];
    assert_eq!((proposal.source, proposal.task_run_id, proposal.status), (ProposalSource::Task, Some(run_id), ProposalStatus::Pending));
    assert!(matches!(&proposal.kind, ProposalKind::RenameNote { new_title, .. } if new_title == "Roadmap 2027"));

    // A second run for another account starts from nothing
    let other = library_with_title("Quarterly plan");
    let mock = Arc::new(MockProvider::new(vec![MockResponse::text("Nothing to change.")]));
    let task_runner = TaskRunner::new().with_provider(mock.clone()).with_source(other.account.source());
    let output = task_runner.run(&job(&other, &runner, &runner.identity, Uuid::now_v7())).await;
    assert_eq!(output.outcome, Outcome::Succeeded);
    let seen = sent(&mock);
    assert!(seen.contains("Quarterly plan"));
    assert!(!seen.contains("Roadmap"), "nothing from the first run is kept");
}

/// A library like [`library`] whose Work note is called `title`.
fn library_with_title(title: &str) -> Library {
    let account = FixtureAccount::new();
    let work = Uuid::now_v7();
    account.category(work, "Work");
    let note = Uuid::now_v7();
    account.note(note, title, Some(work), "Plans.", now(), false);
    let scope = TaskScope::Category { category_id: work };
    let task = Uuid::now_v7();
    account.task(task, "Work digest", "Tidy my work notes.", &scope, true, SERVER_RUNNER);
    Library { account, task, scope, roadmap: note, groceries: Uuid::now_v7() }
}

#[tokio::test]
async fn refuses_a_key_for_another_runner_without_asking_the_model() {
    let library = library();
    let runner = Published { identity: RunnerIdentity::generate(), id: Uuid::now_v7() };
    let mock = Arc::new(MockProvider::new(vec![]));
    let task_runner = TaskRunner::new().with_provider(mock.clone()).with_source(library.account.source());

    // Sealed to someone else's runner key
    let output = task_runner.run(&job(&library, &runner, &RunnerIdentity::generate(), Uuid::now_v7())).await;
    assert_eq!((output.outcome, output.code.as_deref()), (Outcome::Refused, Some("key_refused")));
    assert!(output.envelope.is_none());

    // A job naming another runner key id than this runner's
    let impostor = Published { identity: RunnerIdentity::generate(), id: runner.id };
    let task_key = library.account.task_key();
    let sealed = task_key.seal(cilica_crypto::Id::from_bytes(*library.task.as_bytes()), &runner.identity.public().enc);
    let tag = FixtureAccount::scope_tag(&task_key, library.task, &library.scope);
    let json = library.account.job(&impostor.identity, runner.id, runner.identity.public().key_id(), Uuid::now_v7(), library.task, &sealed, &tag);
    let output = task_runner.run(&json).await;
    assert_eq!((output.outcome, output.code.as_deref()), (Outcome::Refused, Some("wrong_runner")));
    assert!(mock.requests().is_empty(), "the model never saw anything");
}

#[tokio::test]
async fn the_model_sees_only_the_scope_and_cant_reach_past_it() {
    let library = library();
    let runner = Published { identity: RunnerIdentity::generate(), id: Uuid::now_v7() };
    let run_id = Uuid::now_v7();
    let mock = Arc::new(MockProvider::new(vec![
        // A note outside the scope, asked for by id: not there to read or change
        MockResponse::tools(vec![
            ("get_note", json!({"note_id": library.groceries.to_string()})),
            ("trash_note", json!({"note_ids": [library.groceries.to_string()], "reason": "Old."})),
        ]),
        MockResponse::text("Done."),
    ]));
    let task_runner = TaskRunner::new().with_provider(mock.clone()).with_source(library.account.source());
    let output = task_runner.run(&job(&library, &runner, &runner.identity, run_id)).await;
    assert_eq!(output.outcome, Outcome::Succeeded);

    // The prompt lists the Work notes only, and Home's note never reached the model
    let seen = sent(&mock);
    assert!(seen.contains("Roadmap"));
    assert!(!seen.contains("Groceries") && !seen.contains("Milk and eggs"));
    let result = open(&library, &runner, run_id, &output);
    assert!(result.proposals.is_empty(), "nothing outside the scope can be proposed");
}
