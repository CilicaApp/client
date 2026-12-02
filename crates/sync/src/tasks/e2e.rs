//! End to end against a real Cilica server with the task runner and an AI model set up (see
//! docs/architecture.md › Remote tasks): signs in through the browser flow, sets up encryption,
//! syncs a Work and a Home note, hands a Work task to the server to run a couple of minutes from
//! now, stops syncing, waits for the server to run it, then collects and opens the proposals as
//! the app does when it next opens. Last, turns the task off and checks the server's key is gone.
//!
//! `CILICA_E2E_TASKS='{"url":…,"email":…,"password":…}' cargo test -p cilica-sync live_remote_task -- --ignored --nocapture`

use std::sync::Arc;
use std::time::{Duration, Instant};

use cilica_domain::chrono::{Local, Timelike};
use cilica_domain::{
    AccountStatus, EncryptionStatus, NullSink, ProposalKind, ProposalSource, ProposalStatus, RemoteTaskState, SERVER_RUNNER, SERVER_RUNNER_NAME, TaskDraft, TaskRunStatus,
    TaskSchedule, TaskScope,
};
use cilica_store::Db;
use cilica_store::NewNote;
use serde_json::{Value, json};

use crate::testing::{MemoryKeyVault, MemoryVault};
use crate::{Account, Keys, RemoteTasks, SyncEngine, ThisDevice};

/// Signs in as the person in the browser would, allows the app's sign-in on the server's page,
/// and follows the redirect back to the app's listener.
async fn approve(url: &str, email: &str, password: &str, sign_in_url: &str) {
    let http = reqwest::Client::new();
    let signed_in = http.post(format!("{url}/api/auth/sign-in/email")).header("origin", url).json(&json!({ "email": email, "password": password })).send().await.unwrap();
    let token = signed_in.headers().get("set-auth-token").expect("a session token").to_str().unwrap().to_string();

    // What the page posts: the fields of its own address, and the answer
    let page = url::Url::parse(sign_in_url).unwrap();
    let mut fields: serde_json::Map<String, Value> = page.query_pairs().filter(|(key, _)| key != "device_name").map(|(key, value)| (key.into_owned(), Value::String(value.into_owned()))).collect();
    fields.insert("answer".into(), json!("allow"));
    let allowed = http.post(format!("{url}/api/auth/desktop/authorize")).header("origin", url).bearer_auth(&token).json(&fields).send().await.unwrap();
    assert!(allowed.status().is_success(), "allowing the sign-in: {}", allowed.status());
    let redirect: Value = allowed.json().await.unwrap();
    let back = http.get(redirect["redirect"].as_str().unwrap()).send().await.unwrap();
    assert!(back.status().is_success(), "going back to the app: {}", back.status());
}

/// Waits until `check` is true, up to `limit`.
async fn until(limit: Duration, mut check: impl AsyncFnMut() -> bool) {
    let start = Instant::now();
    while !check().await {
        assert!(start.elapsed() < limit, "timed out");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a running Cilica server with the task runner"]
async fn live_remote_task() {
    let e2e: Value = serde_json::from_str(&std::env::var("CILICA_E2E_TASKS").unwrap()).unwrap();
    let (url, email, password) = (e2e["url"].as_str().unwrap(), e2e["email"].as_str().unwrap(), e2e["password"].as_str().unwrap());
    let db = Db::open_in_memory().await.unwrap();
    let events: cilica_domain::Events = Arc::new(NullSink);

    // Sign in and set up encryption, as a first computer
    let account = Account::new(db.clone(), Arc::new(MemoryVault::default()), events.clone());
    let started = account.start_sign_in(url, "E2E Mac").await.unwrap();
    approve(url, email, password, &started.url).await;
    until(Duration::from_secs(20), async || matches!(account.status().await, Ok(AccountStatus::SignedIn { .. }))).await;
    let keys = Keys::new(Arc::clone(&account), db.clone(), Arc::new(MemoryKeyVault::default()), events.clone(), ThisDevice { name: "E2E Mac".into(), platform: "macos".into() });
    keys.refresh().await.unwrap();
    keys.set_up().await.unwrap();
    assert!(matches!(keys.status(), EncryptionStatus::Ready { .. }));

    // Notes in Work and Home, and a Work task due a couple of minutes from now
    let work = db.create_category("Work").await.unwrap();
    let home = db.create_category("Home").await.unwrap();
    let roadmap = db.create_note(NewNote { title: "Roadmap".into(), body_md: "# Roadmap\n\nShip remote tasks.".into(), category_id: Some(work.id), ..NewNote::default() }).await.unwrap();
    db.create_note(NewNote { title: "Groceries".into(), body_md: "Milk and eggs.".into(), category_id: Some(home.id), ..NewNote::default() }).await.unwrap();
    let at = Local::now() + cilica_domain::chrono::Duration::minutes(2);
    let draft = TaskDraft {
        name: "Work digest".into(),
        prompt: "Tidy my work notes.".into(),
        scope: TaskScope::Category { category_id: work.id },
        schedule: TaskSchedule::Daily { hour: at.hour() as u8, minute: at.minute() as u8 },
        enabled: true,
    };
    let data = tempfile::tempdir().unwrap();
    let engine = SyncEngine::new(Arc::clone(&account), Arc::clone(&keys), db.clone(), events.clone(), data.path().into(), data.path().join("attachments"));
    engine.round().await.unwrap();
    let task = db.insert_task(&draft, false, None).await.unwrap();

    // Hand it to the server, then sync the change and stop: no computer is online from here
    account.refresh().await.unwrap();
    let remote = RemoteTasks::new(Arc::clone(&account), Arc::clone(&keys), db.clone(), events.clone());
    let info = remote.info().await.unwrap();
    assert!(info.available, "the server offers remote tasks: {info:?}");
    remote.authorize(&task, false).await.unwrap();
    db.set_task_runner(task.id, SERVER_RUNNER, SERVER_RUNNER_NAME).await.unwrap();
    engine.round().await.unwrap();
    engine.stop();
    let info = remote.info().await.unwrap();
    let held = info.tasks.iter().find(|t| t.task_id == task.id).unwrap();
    assert_eq!(held.state, RemoteTaskState::Ready);
    println!("the server runs it at {:?}", held.next_run_at);

    // The app opens later: what the server's run proposed is collected and opened
    until(Duration::from_secs(9 * 60), async || remote.poll().await.unwrap_or(0) > 0).await;
    let run = db.latest_task_run(task.id).await.unwrap().expect("a run from the server");
    assert!(run.on_server);
    assert_eq!(run.status, TaskRunStatus::Succeeded, "{run:?}");
    let proposals = db.list_proposals_for_run(run.id).await.unwrap();
    assert_eq!(proposals.len(), 1);
    assert_eq!((proposals[0].source, proposals[0].status), (ProposalSource::Task, ProposalStatus::Pending));
    assert!(matches!(&proposals[0].kind, ProposalKind::RenameNote { note, new_title } if note.id == roadmap.id && new_title == "Roadmap 2027"));
    println!("collected run {} with {} proposal(s): {:?}", run.id, proposals.len(), run.summary);

    // Turning it off destroys the server's key, so nothing runs any more
    let mut off = draft.clone();
    off.enabled = false;
    db.update_task(task.id, &off, None).await.unwrap();
    remote.revoke(task.id).await.unwrap();
    let info = remote.info().await.unwrap();
    assert_eq!(info.tasks.iter().find(|t| t.task_id == task.id).map(|t| t.state), Some(RemoteTaskState::NeedsApproval));
    assert!(!remote.held(task.id), "the server holds no key for it");
    println!("turned off: the server's key is gone");
}
