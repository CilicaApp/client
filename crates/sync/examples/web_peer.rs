//! A desktop peer for testing the web editor end to end against a real server: the app's own
//! account, keys and sync engine on an in-memory database, driven by lines on stdin.
//!
//! ```text
//! cargo run -p cilica-sync --example web_peer -- http://localhost:8091 ada@example.com 'password'
//! ```
//!
//! It signs in through device authorization, approving the code itself with the account's
//! password (as a person would in the browser), then reads commands:
//!
//! - `setup`: set up encryption as the account's first device; prints `RECOVERY <key>`
//! - `join`: asks the account's devices to approve this one; prints `PAIRING <code>`, then `JOINED`
//! - `recover <key>`: unlocks with the recovery key; prints `RECOVERED`
//! - `status`: prints `STATUS <encryption status as JSON>`
//! - `approve`: approves every device waiting; prints `APPROVED <name> <pairing code>`
//! - `note <title>|<body>`: creates a note; `edit <title>|<body>` replaces its body
//! - `show <title>`: prints `BODY <body as JSON>`
//! - `wait <title>|<text>|<seconds>`: waits for a note with that title whose body contains the text
//! - `sync`: syncs now
//!
//! In bodies, `\n` stands for a line break. Replies start with a word in capitals; failures with
//! `ERROR`.

use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use cilica_domain::{AppEvent, EncryptionStatus, EventSink, NoteKind, now};
use cilica_store::Db;
use cilica_store::notes::NewNote;
use cilica_sync::{Account, KeyEntry, KeyVault, Keys, SessionToken, SessionVault, SyncEngine, ThisDevice, VaultError};
use tokio::io::{AsyncBufReadExt, BufReader};
use zeroize::Zeroizing;

/// Keeps the session token in memory.
#[derive(Default)]
struct TokenVault(Mutex<Option<SessionToken>>);

impl SessionVault for TokenVault {
    fn read(&self) -> Result<Option<SessionToken>, VaultError> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn write(&self, token: &SessionToken) -> Result<(), VaultError> {
        *self.0.lock().unwrap() = Some(token.clone());
        Ok(())
    }
    fn delete(&self) -> Result<(), VaultError> {
        *self.0.lock().unwrap() = None;
        Ok(())
    }
}

/// Keeps the encryption keys in memory.
#[derive(Default)]
struct SecretVault(Mutex<std::collections::HashMap<KeyEntry, String>>);

impl KeyVault for SecretVault {
    fn read(&self, entry: KeyEntry) -> Result<Option<Zeroizing<String>>, VaultError> {
        Ok(self.0.lock().unwrap().get(&entry).cloned().map(Zeroizing::new))
    }
    fn write(&self, entry: KeyEntry, value: &str) -> Result<(), VaultError> {
        self.0.lock().unwrap().insert(entry, value.to_string());
        Ok(())
    }
    fn delete(&self, entry: KeyEntry) -> Result<(), VaultError> {
        self.0.lock().unwrap().remove(&entry);
        Ok(())
    }
}

/// Passes account and encryption changes on, as the app's shell does.
#[derive(Default)]
struct Wiring {
    keys: OnceLock<Arc<Keys>>,
    engine: OnceLock<Arc<SyncEngine>>,
}

impl EventSink for Wiring {
    fn emit(&self, event: AppEvent) {
        match event {
            AppEvent::AccountChanged { status } => {
                if let Some(keys) = self.keys.get() {
                    keys.account_changed(&status);
                }
                if let Some(engine) = self.engine.get() {
                    let engine = Arc::clone(engine);
                    tokio::spawn(async move { engine.account_changed(&status) });
                }
            }
            AppEvent::EncryptionChanged { status } => {
                println!("ENCRYPTION {}", serde_json::to_string(&status).unwrap_or_default());
                if let Some(engine) = self.engine.get() {
                    let engine = Arc::clone(engine);
                    tokio::spawn(async move { engine.encryption_changed(&status) });
                }
            }
            AppEvent::SyncChanged { status } => println!("SYNC {}", serde_json::to_string(&status).unwrap_or_default()),
            _ => {}
        }
    }
}

/// Approves the device sign-in code the way a person does in the browser: signs in with the
/// password, claims the code and approves it.
async fn approve_sign_in(server: &str, email: &str, password: &str, user_code: &str) -> Result<(), String> {
    let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().map_err(|e| e.to_string())?;
    let signed_in = http
        .post(format!("{server}/api/auth/sign-in/email"))
        .header("origin", server)
        .json(&serde_json::json!({ "email": email, "password": password }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !signed_in.status().is_success() {
        return Err(format!("sign-in failed: {}", signed_in.text().await.unwrap_or_default()));
    }
    let cookie: String = signed_in.headers().get_all("set-cookie").iter().filter_map(|v| v.to_str().ok()).filter_map(|v| v.split(';').next()).collect::<Vec<_>>().join("; ");
    let claimed = http.get(format!("{server}/api/auth/device?user_code={user_code}")).header("cookie", &cookie).header("origin", server).send().await.map_err(|e| e.to_string())?;
    if !claimed.status().is_success() {
        return Err(format!("claiming the code failed: {}", claimed.text().await.unwrap_or_default()));
    }
    let approved = http
        .post(format!("{server}/api/auth/device/approve"))
        .header("cookie", &cookie)
        .header("origin", server)
        .json(&serde_json::json!({ "userCode": user_code }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !approved.status().is_success() {
        return Err(format!("approving the code failed: {}", approved.text().await.unwrap_or_default()));
    }
    Ok(())
}

/// The live note with this title.
async fn find_note(db: &Db, title: &str) -> Option<cilica_domain::NoteSummary> {
    db.list_notes().await.ok()?.into_iter().find(|note| note.title == title)
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let [_, server, email, password] = args.as_slice() else {
        eprintln!("usage: web_peer <server> <email> <password>");
        std::process::exit(2);
    };

    // The app's services on an in-memory database
    let db = Db::open_in_memory().await.expect("in-memory database");
    let wiring = Arc::new(Wiring::default());
    let account = Account::new(db.clone(), Arc::new(TokenVault::default()), wiring.clone());
    let device = ThisDevice { name: "Test desktop".into(), platform: "macos".into() };
    let keys = Keys::new(Arc::clone(&account), db.clone(), Arc::new(SecretVault::default()), wiring.clone(), device);
    let data = std::env::temp_dir().join(format!("cilica-web-peer-{}", std::process::id()));
    let engine = SyncEngine::new(Arc::clone(&account), Arc::clone(&keys), db.clone(), wiring.clone(), data.clone(), data.join("attachments"));
    let _ = wiring.keys.set(Arc::clone(&keys));
    let _ = wiring.engine.set(Arc::clone(&engine));

    // Sign in through device authorization
    let code = account.start_sign_in(server).await.expect("start sign-in");
    // The server limits sign-ins; a busy test run waits its turn
    let mut attempt = 0;
    while let Err(error) = approve_sign_in(server, email, password, &code.user_code).await {
        attempt += 1;
        if attempt >= 6 || !error.contains("Too many requests") {
            println!("ERROR {error}");
            std::process::exit(1);
        }
        tokio::time::sleep(Duration::from_secs(20)).await;
    }
    for _ in 0..60 {
        if matches!(account.status().await, Ok(cilica_domain::AccountStatus::SignedIn { .. })) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    println!("SIGNED_IN");

    // Commands
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let (command, rest) = line.split_once(' ').unwrap_or((line.as_str(), ""));
        let rest = rest.replace("\\n", "\n");
        let parts: Vec<&str> = rest.split('|').collect();
        match command {
            "setup" => match keys.set_up().await {
                Ok(key) => println!("RECOVERY {}", key.code),
                Err(error) => println!("ERROR {error}"),
            },
            "join" => {
                let _ = keys.refresh().await;
                match keys.request_approval().await {
                    Ok(EncryptionStatus::AwaitingApproval { pairing_code, .. }) => {
                        println!("PAIRING {pairing_code}");
                        let mut joined = false;
                        for _ in 0..240 {
                            if matches!(keys.status(), EncryptionStatus::Ready { .. }) {
                                joined = true;
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(500)).await;
                        }
                        println!("{}", if joined { "JOINED" } else { "ERROR nobody approved this device" });
                    }
                    Ok(other) => println!("ERROR not waiting for approval: {}", serde_json::to_string(&other).unwrap_or_default()),
                    Err(error) => println!("ERROR {error}"),
                }
            }
            "recover" => {
                let _ = keys.refresh().await;
                match keys.recover(rest.trim()).await {
                    Ok(_) => println!("RECOVERED"),
                    Err(error) => println!("ERROR {error}"),
                }
            }
            "status" => println!("STATUS {}", serde_json::to_string(&keys.status()).unwrap_or_default()),
            "approve" => {
                let _ = keys.refresh().await;
                let waiting = keys.approvals();
                for request in waiting {
                    match keys.approve(&request.id).await {
                        Ok(_) => println!("APPROVED {} {}", request.name, request.pairing_code),
                        Err(error) => println!("ERROR {error}"),
                    }
                }
                println!("APPROVE_DONE");
            }
            "note" => {
                let new = NewNote { title: parts[0].into(), body_md: parts.get(1).copied().unwrap_or("").into(), kind: NoteKind::Manual, ..NewNote::default() };
                match db.create_note(new).await {
                    Ok(note) => {
                        engine.sync_now();
                        println!("CREATED {}", note.id);
                    }
                    Err(error) => println!("ERROR {error}"),
                }
            }
            "edit" => match find_note(&db, parts[0]).await {
                Some(note) => match db.set_note_body(note.id, parts.get(1).copied().unwrap_or(""), cilica_domain::Author::User, None).await {
                    Ok(_) => {
                        engine.sync_now();
                        println!("EDITED {}", note.id);
                    }
                    Err(error) => println!("ERROR {error}"),
                },
                None => println!("ERROR no note called {}", parts[0]),
            },
            "show" => match find_note(&db, parts[0]).await {
                Some(note) => println!("BODY {}", serde_json::to_string(&db.get_note(note.id).await.map(|n| n.body_md).unwrap_or_default()).unwrap_or_default()),
                None => println!("ERROR no note called {}", parts[0]),
            },
            "wait" => {
                let (title, text) = (parts[0], parts.get(1).copied().unwrap_or(""));
                let seconds: u64 = parts.get(2).and_then(|s| s.parse().ok()).unwrap_or(30);
                let until = now() + chrono_seconds(seconds);
                let mut found = false;
                while now() < until {
                    engine.sync_now();
                    if let Some(note) = find_note(&db, title).await
                        && db.get_note(note.id).await.is_ok_and(|n| n.body_md.contains(text))
                    {
                        found = true;
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                println!("{}", if found { "FOUND" } else { "TIMEOUT" });
            }
            "sync" => {
                engine.sync_now();
                println!("OK");
            }
            "" => {}
            other => println!("ERROR unknown command {other}"),
        }
    }
    engine.stop();
}

/// `seconds` as a time span.
fn chrono_seconds(seconds: u64) -> cilica_domain::chrono::TimeDelta {
    cilica_domain::chrono::TimeDelta::seconds(i64::try_from(seconds).unwrap_or(60))
}
