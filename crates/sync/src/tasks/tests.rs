//! The runner's side of remote tasks against a fixture account: opening jobs, reading only the
//! scope, refusing what the owner didn't hand over, and results that only the pinned runner can
//! have written.

use cilica_crypto::{RunnerIdentity, TaskKey};
use cilica_domain::{Id, SERVER_RUNNER, TaskRun, TaskRunStatus, TaskScope, now};
use cilica_store::Db;
use uuid::Uuid;

use super::fixtures::FixtureAccount;
use super::runner::{ReadError, Refusal, RunnerJob};
use super::TaskResult;

/// A runner with its published id and key id.
struct Runner {
    identity: RunnerIdentity,
    id: Uuid,
}

impl Runner {
    fn new() -> Self {
        Self { identity: RunnerIdentity::generate(), id: Uuid::now_v7() }
    }

    /// The job for `task_id`, with the task key sealed to `sealed_to` and the scope tag for `scope`.
    fn job(&self, account: &FixtureAccount, task_id: Uuid, scope: &TaskScope, sealed_to: &RunnerIdentity, task_key: &TaskKey) -> RunnerJob {
        let sealed = task_key.seal(crate::keys::crypto_id(task_id), &sealed_to.public().enc);
        let tag = FixtureAccount::scope_tag(task_key, task_id, scope);
        let json = account.job(&self.identity, self.id, self.identity.public().key_id(), Uuid::now_v7(), task_id, &sealed, &tag);
        RunnerJob::parse(&json).unwrap()
    }
}

/// An account with Work and Home notes, one in the Trash, and a Work task run by the server.
fn library() -> (FixtureAccount, Uuid, Uuid, TaskScope) {
    let account = FixtureAccount::new();
    let (work, home) = (Uuid::now_v7(), Uuid::now_v7());
    account.category(work, "Work");
    account.category(home, "Home");
    account.note(Uuid::now_v7(), "Roadmap", Some(work), "# Roadmap\n\nShip remote tasks.", now(), false);
    account.note(Uuid::now_v7(), "Old plan", Some(work), "Binned.", now(), true);
    account.note(Uuid::now_v7(), "Groceries", Some(home), "Milk and eggs.", now(), false);
    let scope = TaskScope::Category { category_id: work };
    let task = Uuid::now_v7();
    account.task(task, "Work digest", "Summarise my work notes.", &scope, true, SERVER_RUNNER);
    account.task(Uuid::now_v7(), "Private task", "Something else entirely.", &TaskScope::AllNotes, true, SERVER_RUNNER);
    (account, task, work, scope)
}

#[tokio::test]
async fn reads_only_the_tasks_scope_into_its_database() {
    let (account, task_id, work, scope) = library();
    let runner = Runner::new();
    let job = runner.job(&account, task_id, &scope, &runner.identity, &account.task_key()).open().unwrap();

    let db = Db::open_in_memory().await.unwrap();
    let loaded = job.load(account.source().as_ref(), &db).await.unwrap();
    assert_eq!(loaded.task.prompt, "Summarise my work notes.");
    assert_eq!(loaded.notes, 1, "the Work note, not the trashed one or Home's");

    // Only Work, its note with its body, and this task are there
    let notes = db.list_notes().await.unwrap();
    assert_eq!(notes.iter().map(|n| n.title.as_str()).collect::<Vec<_>>(), ["Roadmap"]);
    let body = db.get_note(notes[0].id).await.unwrap().body_md;
    assert!(body.contains("Ship remote tasks."));
    let categories = db.list_categories().await.unwrap();
    assert_eq!(categories.iter().map(|c| c.id).collect::<Vec<_>>(), [work]);
    let tasks = db.list_tasks().await.unwrap();
    assert_eq!(tasks.iter().map(|t| t.id).collect::<Vec<Id>>(), [task_id], "no other task's prompt is read in");
}

#[tokio::test]
async fn refuses_a_key_for_another_runner() {
    let (account, task_id, _, scope) = library();
    let runner = Runner::new();

    // Sealed to a different runner key
    let other = RunnerIdentity::generate();
    assert_eq!(runner.job(&account, task_id, &scope, &other, &account.task_key()).open().err(), Some(Refusal::KeyRefused));

    // A job naming another runner key id than this runner's own
    let sealed = account.task_key().seal(crate::keys::crypto_id(task_id), &runner.identity.public().enc);
    let tag = FixtureAccount::scope_tag(&account.task_key(), task_id, &scope);
    let json = account.job(&runner.identity, runner.id, other.public().key_id(), Uuid::now_v7(), task_id, &sealed, &tag);
    assert_eq!(RunnerJob::parse(&json).unwrap().open().err(), Some(Refusal::WrongRunner));

    // A key sealed for another task
    let elsewhere = account.task_key().seal(crate::keys::crypto_id(Uuid::now_v7()), &runner.identity.public().enc);
    let json = account.job(&runner.identity, runner.id, runner.identity.public().key_id(), Uuid::now_v7(), task_id, &elsewhere, &tag);
    assert_eq!(RunnerJob::parse(&json).unwrap().open().err(), Some(Refusal::KeyRefused));
}

#[tokio::test]
async fn refuses_a_task_its_owner_changed() {
    let (account, task_id, _, scope) = library();
    let runner = Runner::new();
    let load = |job: RunnerJob| async {
        let db = Db::open_in_memory().await.unwrap();
        match job.open().unwrap().load(account.source().as_ref(), &db).await {
            Err(ReadError::Refused(refusal)) => Some(refusal),
            _ => None,
        }
    };

    // The scope moved on from the one the key was handed over for
    account.task(task_id, "Work digest", "Summarise my work notes.", &TaskScope::AllNotes, true, SERVER_RUNNER);
    assert_eq!(load(runner.job(&account, task_id, &scope, &runner.identity, &account.task_key())).await, Some(Refusal::ScopeChanged));

    // Turned off, or moved to a computer
    account.task(task_id, "Work digest", "Summarise my work notes.", &scope, false, SERVER_RUNNER);
    assert_eq!(load(runner.job(&account, task_id, &scope, &runner.identity, &account.task_key())).await, Some(Refusal::TaskOff));
    account.task(task_id, "Work digest", "Summarise my work notes.", &scope, true, "0193a1b2-0000-7000-8000-000000000001");
    assert_eq!(load(runner.job(&account, task_id, &scope, &runner.identity, &account.task_key())).await, Some(Refusal::TaskOff));

    // Deleted
    let gone = Uuid::now_v7();
    assert_eq!(load(runner.job(&account, gone, &scope, &runner.identity, &account.task_key())).await, Some(Refusal::TaskGone));
}

#[tokio::test]
async fn a_key_from_before_the_accounts_key_changed_needs_refreshing() {
    let (mut account, task_id, work, scope) = library();
    let runner = Runner::new();
    let old_key = account.task_key();

    // A device was removed: new content is under a key the old task key lacks
    account.rotate();
    account.note(Uuid::now_v7(), "After", Some(work), "New.", now(), false);
    let db = Db::open_in_memory().await.unwrap();
    let job = runner.job(&account, task_id, &scope, &runner.identity, &old_key).open().unwrap();
    assert!(matches!(job.load(account.source().as_ref(), &db).await, Err(ReadError::Refused(Refusal::KeyOutdated))));

    // With every epoch it reads everything again
    let db = Db::open_in_memory().await.unwrap();
    let job = runner.job(&account, task_id, &scope, &runner.identity, &account.task_key()).open().unwrap();
    assert_eq!(job.load(account.source().as_ref(), &db).await.unwrap().notes, 2);
}

#[tokio::test]
async fn results_open_only_as_the_pinned_runner_wrote_them() {
    let (account, task_id, _, scope) = library();
    let runner = Runner::new();
    let job = runner.job(&account, task_id, &scope, &runner.identity, &account.task_key()).open().unwrap();
    let run = TaskRun { id: job.run_id(), task_id, started_at: now(), finished_at: Some(now()), status: TaskRunStatus::Succeeded, summary: "Done.".into(), error: None, on_server: true };
    let result = TaskResult::new(task_id, run, Vec::new());
    let (sealed, epoch) = job.seal(&result);
    assert_eq!(epoch, account.epoch());
    assert_eq!(FixtureAccount::epoch_of(&sealed), Some(epoch));

    // The owner opens it with the pinned runner's keys
    let public = runner.identity.public();
    assert_eq!(account.open_result(&public, runner.id, job.run_id(), task_id, &sealed), Some(result));

    // Not as another runner, another run or another task
    assert_eq!(account.open_result(&RunnerIdentity::generate().public(), runner.id, job.run_id(), task_id, &sealed), None);
    assert_eq!(account.open_result(&public, Uuid::now_v7(), job.run_id(), task_id, &sealed), None);
    assert_eq!(account.open_result(&public, runner.id, Uuid::now_v7(), task_id, &sealed), None);
    assert_eq!(account.open_result(&public, runner.id, job.run_id(), Uuid::now_v7(), &sealed), None);
}
