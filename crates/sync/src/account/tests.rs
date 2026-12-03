//! The account service against a mock server, an in-memory database and an in-memory vault.
//! The tests play the browser by going back to the app's loopback listener themselves.

use std::sync::Arc;
use std::time::Duration;

use cilica_domain::{AccountStatus, AppError, AppEvent, ErrorCode, EventSink, RecordingSink, ServerFeature};
use cilica_store::Db;
use serde_json::json;

use super::*;
use crate::testing::{MemoryVault, MockServer, Reply, allow_in_browser, answer_in_browser, capabilities, me, sign_in_token};

// ---------- Fixtures ---------- //

/// An account service wired to fakes.
struct Harness {
    account: Arc<Account>,
    vault: Arc<MemoryVault>,
    events: Arc<RecordingSink>,
}

impl Harness {
    /// A fresh service with nothing stored.
    async fn new() -> Self {
        Self::with_timeout(Duration::from_secs(10)).await
    }

    /// As [`Harness::new`], waiting at most `timeout` for the browser.
    async fn with_timeout(timeout: Duration) -> Self {
        let db = Db::open_in_memory().await.unwrap();
        let vault = Arc::new(MemoryVault::default());
        let events = Arc::new(RecordingSink::default());
        let sink: Arc<dyn EventSink> = events.clone();
        let account = Account::with_sign_in_timeout(db, vault.clone(), sink, timeout);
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

/// A server that answers capabilities and `/me`, and swaps codes with `token`.
async fn server(token: impl Fn() -> Reply + Send + Sync + 'static) -> MockServer {
    MockServer::start(move |request| match request.path.as_str() {
        "/.well-known/cilica" => Reply::json(200, capabilities(1, 1)),
        "/api/auth/desktop/token" => token(),
        "/api/v1/me" if request.header("authorization") == Some("Bearer session-token") => Reply::json(200, me()),
        "/api/v1/me" => Reply::json(401, json!({ "error": { "code": "unauthorized", "message": "Sign in to continue." } })),
        "/api/auth/sign-out" => Reply::json(200, json!({ "success": true })),
        _ => Reply::json(404, json!({})),
    })
    .await
}

/// The swap answer once allowed.
fn granted() -> Reply {
    Reply::json(200, sign_in_token())
}

/// Signs `harness` in to `server` and waits for it to finish.
async fn sign_in(harness: &Harness, server: &MockServer) {
    let started = harness.account.start_sign_in(&server.url, "Ada's Mac").await.unwrap();
    allow_in_browser(&started.url).await;
    assert_eq!(harness.finished().await, None);
}

/// One query parameter of `url`.
fn param(url: &str, name: &str) -> String {
    url::Url::parse(url).unwrap().query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned()).unwrap()
}

// ---------- Signing in ---------- //

#[tokio::test]
async fn signs_in_after_the_browser_comes_back() {
    let server = server(granted).await;
    let harness = Harness::new().await;

    // The server's page, with everything it needs to send the browser back here
    let started = harness.account.start_sign_in(&server.url, "  Ada's Mac  ").await.unwrap();
    assert!(started.url.starts_with(&format!("{}/desktop-sign-in?", server.url)), "{}", started.url);
    assert_eq!(started.server.name, "Test server");
    assert_eq!(param(&started.url, "client_id"), "cilica-desktop");
    assert_eq!(param(&started.url, "code_challenge_method"), "S256");
    assert_eq!(param(&started.url, "code_challenge").len(), 43);
    assert_eq!(param(&started.url, "device_name"), "Ada's Mac");
    let redirect = param(&started.url, "redirect_uri");
    assert!(redirect.starts_with("http://127.0.0.1:") && redirect.ends_with("/callback"), "{redirect}");

    // The browser waits until the app has the session, then lands on the server's own page
    let landed = allow_in_browser(&started.url).await;
    assert_eq!(landed, format!("{}/desktop-sign-in?result=signed-in", server.url));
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

    // The swap carried the browser's code and the verifier behind the page's challenge
    let swaps = server.requests_to("/api/auth/desktop/token");
    assert_eq!(swaps.len(), 1);
    let swap = swaps[0].json();
    assert_eq!(swap["client_id"], "cilica-desktop");
    assert_eq!(swap["code"], "browser-code");
    assert_eq!(swap["redirect_uri"], redirect.as_str());
    let verifier = swap["code_verifier"].as_str().unwrap();
    use base64ct::{Base64UrlUnpadded, Encoding};
    use sha2::{Digest, Sha256};
    assert_eq!(Base64UrlUnpadded::encode_string(&Sha256::digest(verifier.as_bytes())), param(&started.url, "code_challenge"));

    // The app said who it is, and the token went only in a header
    assert!(server.requests().iter().all(|r| { r.header("user-agent").is_some_and(|ua| ua.starts_with("Cilica/")) }));
    assert!(harness.events().iter().all(|e| !format!("{e:?}").contains("session-token") && !format!("{e:?}").contains(verifier)));
}

#[tokio::test]
async fn a_long_device_name_is_cut() {
    let server = server(granted).await;
    let harness = Harness::new().await;
    let started = harness.account.start_sign_in(&server.url, &"M".repeat(200)).await.unwrap();
    assert_eq!(param(&started.url, "device_name").len(), 60);
    harness.account.cancel_sign_in();
}

#[tokio::test]
async fn a_cancel_in_the_browser_says_so_and_keeps_nothing() {
    let server = server(granted).await;
    let harness = Harness::new().await;
    let started = harness.account.start_sign_in(&server.url, "Mac").await.unwrap();
    let landed = answer_in_browser(&started.url, Err(())).await;
    assert!(landed.ends_with("/desktop-sign-in?result=cancelled"), "{landed}");
    let error = harness.finished().await.unwrap();
    assert_eq!(error.code, ErrorCode::PermissionDenied);
    assert!(error.message.contains("cancelled in your browser"), "{}", error.message);
    assert_eq!(harness.token(), None);
    assert!(server.requests_to("/api/auth/desktop/token").is_empty());
}

#[tokio::test]
async fn the_servers_refusal_passes_on_in_its_words() {
    let server = server(|| Reply::json(400, json!({ "error": "invalid_grant", "error_description": "This sign-in has expired or was already used. Start signing in again." }))).await;
    let harness = Harness::new().await;
    let started = harness.account.start_sign_in(&server.url, "Mac").await.unwrap();
    let landed = allow_in_browser(&started.url).await;
    assert!(landed.ends_with("/desktop-sign-in?result=failed"), "{landed}");
    let error = harness.finished().await.unwrap();
    assert_eq!(error.message, "This sign-in has expired or was already used. Start signing in again.");
    assert_eq!(harness.account.status().await.unwrap(), AccountStatus::Local);
}

#[tokio::test]
async fn gives_up_when_the_browser_never_comes_back() {
    let server = server(granted).await;
    let harness = Harness::with_timeout(Duration::from_millis(100)).await;
    harness.account.start_sign_in(&server.url, "Mac").await.unwrap();
    let error = harness.finished().await.unwrap();
    assert_eq!(error.code, ErrorCode::Invalid);
    assert!(error.message.contains("ran out"), "{}", error.message);
    assert_eq!(harness.token(), None);
}

#[tokio::test]
async fn cancelling_stops_waiting_and_closes_the_listener() {
    let server = server(granted).await;
    let harness = Harness::new().await;
    let started = harness.account.start_sign_in(&server.url, "Mac").await.unwrap();
    harness.account.cancel_sign_in();
    assert_eq!(harness.finished().await.unwrap().code, ErrorCode::Cancelled);
    assert_eq!(harness.token(), None);

    // Nothing listens any more
    let redirect = param(&started.url, "redirect_uri");
    let mut closed = false;
    for _ in 0..50 {
        if reqwest::get(&redirect).await.is_err() {
            closed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(closed, "the listener closed");
}

#[tokio::test]
async fn starting_again_replaces_the_sign_in_waiting() {
    let server = server(granted).await;
    let harness = Harness::new().await;
    let first = harness.account.start_sign_in(&server.url, "Mac").await.unwrap();
    let second = harness.account.start_sign_in(&server.url, "Mac").await.unwrap();
    assert_ne!(param(&first.url, "state"), param(&second.url, "state"));
    allow_in_browser(&second.url).await;

    // Both have finished once the second one reports
    let finished = || -> Vec<_> {
        harness
            .events()
            .into_iter()
            .filter_map(|e| match e {
                AppEvent::SignInFinished { id, error } => Some((id, error.map(|e| e.code))),
                _ => None,
            })
            .collect()
    };
    for _ in 0..500 {
        if finished().iter().any(|(id, _)| *id == second.id) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let finished = finished();
    assert!(finished.contains(&(first.id, Some(ErrorCode::Cancelled))), "{finished:?}");
    assert!(finished.contains(&(second.id, None)), "{finished:?}");
}

#[tokio::test]
async fn one_server_at_a_time() {
    let server = server(granted).await;
    let harness = Harness::new().await;
    sign_in(&harness, &server).await;
    let error = harness.account.start_sign_in(&server.url, "Mac").await.unwrap_err();
    assert!(matches!(error, SyncError::AlreadySignedIn { .. }), "{error:?}");
    assert!(error.to_string().contains("Sign out first"));
}

#[tokio::test]
async fn refuses_a_server_it_cannot_speak_to_before_opening_anything() {
    let newer = MockServer::start(|_| Reply::json(200, capabilities(3, 2))).await;
    let harness = Harness::new().await;
    let error = harness.account.start_sign_in(&newer.url, "Mac").await.unwrap_err();
    assert!(matches!(error, SyncError::AppTooOld));
    assert_eq!(newer.requests().len(), 1);
}

// ---------- Refreshing ---------- //

#[tokio::test]
async fn a_session_the_server_ended_signs_out_here_and_says_so() {
    let server = server(granted).await;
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
        let server = server(granted).await;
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
    let server = server(granted).await;
    let harness = Harness::new().await;
    sign_in(&harness, &server).await;
    harness.vault.delete().unwrap();
    assert_eq!(harness.account.refresh().await.unwrap(), AccountStatus::Local);
}

// ---------- Signing out ---------- //

#[tokio::test]
async fn signing_out_ends_the_session_and_forgets_the_server() {
    let server = server(granted).await;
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
        let server = server(granted).await;
        sign_in(&harness, &server).await;
    }
    let mut connection = harness.account.record.load().await.unwrap().unwrap();
    connection.url = "http://127.0.0.1:9".into();
    harness.account.record.save(&connection).await.unwrap();
    assert_eq!(harness.account.sign_out().await.unwrap(), AccountStatus::Local);
    assert_eq!(harness.token(), None);
}
