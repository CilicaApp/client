//! The account service against a mock server, an in-memory database and an in-memory vault.

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cilica_domain::{AccountStatus, AppError, AppEvent, ErrorCode, EventSink, RecordingSink, ServerFeature};
use cilica_store::Db;
use serde_json::json;

use super::*;
use crate::testing::{MockServer, Reply, capabilities, device_code, me};

// ---------- Fixtures ---------- //

/// A vault that keeps the token in memory.
#[derive(Default)]
struct MemoryVault(Mutex<Option<SessionToken>>);

impl SessionVault for MemoryVault {
    /// The token kept, if any.
    fn read(&self) -> Result<Option<SessionToken>, VaultError> {
        Ok(self.0.lock().unwrap().clone())
    }
    /// Keeps `token`.
    fn write(&self, token: &SessionToken) -> Result<(), VaultError> {
        *self.0.lock().unwrap() = Some(token.clone());
        Ok(())
    }
    /// Drops the token.
    fn delete(&self) -> Result<(), VaultError> {
        *self.0.lock().unwrap() = None;
        Ok(())
    }
}

/// An account service wired to fakes, with a fast polling clock.
struct Harness {
    account: Arc<Account>,
    vault: Arc<MemoryVault>,
    events: Arc<RecordingSink>,
}

impl Harness {
    /// A fresh service with nothing stored.
    async fn new() -> Self {
        let db = Db::open_in_memory().await.unwrap();
        let vault = Arc::new(MemoryVault::default());
        let events = Arc::new(RecordingSink::default());
        let sink: Arc<dyn EventSink> = events.clone();
        let account = Account::with_poll_second(db, vault.clone(), sink, Duration::from_millis(10));
        Self { account, vault, events }
    }

    /// Every event so far.
    fn events(&self) -> Vec<AppEvent> {
        self.events.0.lock().unwrap().clone()
    }

    /// Waits for the sign-in to finish and returns its error, if any.
    async fn finished(&self) -> Option<AppError> {
        for _ in 0..500 {
            if let Some(error) = self.events().into_iter().find_map(|e| match e {
                AppEvent::SignInFinished { error, .. } => Some(error),
                _ => None,
            }) {
                return error;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the sign-in never finished");
    }

    /// The token in the vault, as text.
    fn token(&self) -> Option<String> {
        self.vault.read().unwrap().map(|t| t.expose().to_string())
    }
}

/// A server that answers capabilities, the device code and `/me`, and polls with `poll`.
async fn server(poll: impl Fn(u32) -> Reply + Send + Sync + 'static) -> MockServer {
    let polls = AtomicU32::new(0);
    let base = Arc::new(Mutex::new(String::new()));
    let base_in = Arc::clone(&base);
    let server = MockServer::start(move |request| match request.path.as_str() {
        "/.well-known/cilica" => Reply::json(200, capabilities(1, 1)),
        "/api/auth/device/code" => Reply::json(200, device_code(&base_in.lock().unwrap())),
        "/api/auth/device/token" => poll(polls.fetch_add(1, Ordering::SeqCst)),
        "/api/v1/me" if request.header("authorization") == Some("Bearer session-token") => Reply::json(200, me()),
        "/api/v1/me" => Reply::json(401, json!({ "error": { "code": "unauthorized", "message": "Sign in to continue." } })),
        "/api/auth/sign-out" => Reply::json(200, json!({ "success": true })),
        _ => Reply::json(404, json!({})),
    })
    .await;
    *base.lock().unwrap() = server.url.clone();
    server
}

/// The OAuth error a poll answers with while waiting.
fn oauth(error: &str) -> Reply {
    Reply::json(400, json!({ "error": error, "error_description": format!("{error}.") }))
}

/// The poll answer once approved.
fn granted() -> Reply {
    Reply::json(200, json!({ "access_token": "session-token", "token_type": "Bearer", "expires_in": 2592000, "scope": "" }))
}

/// Signs `harness` in to `server` and waits for it to finish.
async fn sign_in(harness: &Harness, server: &MockServer) {
    harness.account.start_sign_in(&server.url).await.unwrap();
    assert_eq!(harness.finished().await, None);
}

// ---------- Signing in ---------- //

#[tokio::test]
async fn signs_in_after_the_browser_approves() {
    let server = server(|n| match n {
        0 => oauth("authorization_pending"),
        1 => oauth("slow_down"),
        _ => granted(),
    })
    .await;
    let harness = Harness::new().await;

    // The code to show, and the page with it filled in
    let code = harness.account.start_sign_in(&server.url).await.unwrap();
    assert_eq!(code.user_code, "ABCD-EFGH");
    assert_eq!(code.verification_uri_complete, format!("{}/device?user_code=ABCD-EFGH", server.url));
    assert_eq!(code.server.name, "Test server");
    assert_eq!(harness.finished().await, None);

    // The token is in the vault, the connection in the database, the details in memory
    assert_eq!(harness.token().as_deref(), Some("session-token"));
    let AccountStatus::SignedIn { connection, details, problem } = harness.account.status().await.unwrap() else { panic!("not signed in") };
    assert_eq!((connection.url.as_str(), connection.account_email.as_str()), (server.url.as_str(), "ada@example.com"));
    let details = details.unwrap();
    assert_eq!(details.entitlements.plan.name, "Free");
    assert_eq!(details.entitlements.features, vec![ServerFeature::Sync]);
    assert_eq!(problem, None);
    assert!(harness.events().iter().any(|e| matches!(e, AppEvent::AccountChanged { status: AccountStatus::SignedIn { .. } })));

    // Polls named the device, the app said who it is, and the token went only in a header
    let polls = server.requests_to("/api/auth/device/token");
    assert_eq!(polls.len(), 3);
    assert_eq!(polls[0].json()["device_code"], "device-secret");
    assert_eq!(polls[0].json()["client_id"], "cilica-desktop");
    assert!(server.requests().iter().all(|r| r.header("user-agent").is_some_and(|ua| ua.starts_with("Cilica/"))));
    assert!(harness.events().iter().all(|e| !format!("{e:?}").contains("session-token")));
}

#[tokio::test]
async fn an_expired_code_stops_waiting_and_keeps_nothing() {
    let server = server(|_| oauth("expired_token")).await;
    let harness = Harness::new().await;
    harness.account.start_sign_in(&server.url).await.unwrap();
    let error = harness.finished().await.unwrap();
    assert_eq!(error.code, ErrorCode::Invalid);
    assert!(error.message.contains("ran out"), "{}", error.message);
    assert_eq!(harness.token(), None);
    assert_eq!(harness.account.status().await.unwrap(), AccountStatus::Local);
}

#[tokio::test]
async fn a_declined_sign_in_says_so() {
    let server = server(|_| oauth("access_denied")).await;
    let harness = Harness::new().await;
    harness.account.start_sign_in(&server.url).await.unwrap();
    let error = harness.finished().await.unwrap();
    assert_eq!(error.code, ErrorCode::PermissionDenied);
    assert!(error.message.contains("declined"), "{}", error.message);
}

#[tokio::test]
async fn gives_up_when_the_code_runs_out_while_still_pending() {
    // Every poll says pending; the 600-second code lasts 6 seconds at this clock, so shorten it
    let polls = AtomicU32::new(0);
    let server = MockServer::start(move |request| match request.path.as_str() {
        "/.well-known/cilica" => Reply::json(200, capabilities(1, 1)),
        "/api/auth/device/code" => Reply::json(200, json!({ "device_code": "d", "user_code": "U", "verification_uri": "https://example.com/device", "expires_in": 3, "interval": 1 })),
        _ => {
            polls.fetch_add(1, Ordering::SeqCst);
            oauth("authorization_pending")
        }
    })
    .await;
    let harness = Harness::new().await;
    let code = harness.account.start_sign_in(&server.url).await.unwrap();
    assert_eq!(code.verification_uri_complete, "https://example.com/device?user_code=U");
    let error = harness.finished().await.unwrap();
    assert!(error.message.contains("ran out"), "{}", error.message);
}

#[tokio::test]
async fn cancelling_stops_waiting() {
    let server = server(|_| oauth("authorization_pending")).await;
    let harness = Harness::new().await;
    harness.account.start_sign_in(&server.url).await.unwrap();
    harness.account.cancel_sign_in();
    assert_eq!(harness.finished().await.unwrap().code, ErrorCode::Cancelled);
    assert_eq!(harness.token(), None);
}

#[tokio::test]
async fn one_server_at_a_time() {
    let server = server(|_| granted()).await;
    let harness = Harness::new().await;
    sign_in(&harness, &server).await;
    let error = harness.account.start_sign_in(&server.url).await.unwrap_err();
    assert!(matches!(error, SyncError::AlreadySignedIn { .. }), "{error:?}");
    assert!(error.to_string().contains("Sign out first"));
}

#[tokio::test]
async fn refuses_a_server_it_cannot_speak_to_before_asking_for_a_code() {
    let newer = MockServer::start(|_| Reply::json(200, capabilities(3, 2))).await;
    let harness = Harness::new().await;
    let error = harness.account.start_sign_in(&newer.url).await.unwrap_err();
    assert!(matches!(error, SyncError::AppTooOld));
    assert!(newer.requests_to("/api/auth/device/code").is_empty());
}

// ---------- Refreshing ---------- //

#[tokio::test]
async fn a_session_the_server_ended_signs_out_here_and_says_so() {
    let server = server(|_| granted()).await;
    let harness = Harness::new().await;
    sign_in(&harness, &server).await;

    // Someone signed this device out elsewhere: the server no longer knows the token
    harness.vault.write(&SessionToken::new("revoked")).unwrap();
    assert_eq!(harness.account.refresh().await.unwrap(), AccountStatus::Local);
    assert_eq!(harness.token(), None);
    assert_eq!(harness.account.status().await.unwrap(), AccountStatus::Local);
    let toast = harness.events().into_iter().find_map(|e| match e {
        AppEvent::Toast { toast } => Some(toast),
        _ => None,
    });
    assert_eq!(toast.unwrap().title, "Signed out of Test server");
}

#[tokio::test]
async fn an_unreachable_server_keeps_the_account_and_explains() {
    let harness = Harness::new().await;
    {
        let server = server(|_| granted()).await;
        sign_in(&harness, &server).await;
        // Point the connection at a port nothing listens on
        let mut connection = harness.account.record.load().await.unwrap().unwrap();
        connection.url = "http://127.0.0.1:9".into();
        harness.account.record.save(&connection).await.unwrap();
    }
    let AccountStatus::SignedIn { details, problem, .. } = harness.account.refresh().await.unwrap() else { panic!("signed out") };
    assert!(details.is_some(), "the last details stay");
    assert!(problem.unwrap().contains("could not reach 127.0.0.1:9"));
    assert_eq!(harness.token().as_deref(), Some("session-token"));
}

#[tokio::test]
async fn a_missing_token_counts_as_signed_out() {
    let server = server(|_| granted()).await;
    let harness = Harness::new().await;
    sign_in(&harness, &server).await;
    harness.vault.delete().unwrap();
    assert_eq!(harness.account.refresh().await.unwrap(), AccountStatus::Local);
}

// ---------- Signing out ---------- //

#[tokio::test]
async fn signing_out_ends_the_session_and_forgets_the_server() {
    let server = server(|_| granted()).await;
    let harness = Harness::new().await;
    sign_in(&harness, &server).await;

    assert_eq!(harness.account.sign_out().await.unwrap(), AccountStatus::Local);
    let sign_outs = server.requests_to("/api/auth/sign-out");
    assert_eq!(sign_outs.len(), 1);
    assert_eq!(sign_outs[0].method, "POST");
    assert_eq!(sign_outs[0].header("authorization"), Some("Bearer session-token"));
    assert_eq!(harness.token(), None);
    assert_eq!(harness.account.status().await.unwrap(), AccountStatus::Local);
    assert!(matches!(harness.events().last(), Some(AppEvent::AccountChanged { status: AccountStatus::Local })));
}

#[tokio::test]
async fn signing_out_works_offline() {
    let harness = Harness::new().await;
    {
        let server = server(|_| granted()).await;
        sign_in(&harness, &server).await;
    }
    let mut connection = harness.account.record.load().await.unwrap().unwrap();
    connection.url = "http://127.0.0.1:9".into();
    harness.account.record.save(&connection).await.unwrap();
    assert_eq!(harness.account.sign_out().await.unwrap(), AccountStatus::Local);
    assert_eq!(harness.token(), None);
}
