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
//! - `append <title>|<text>`: adds a paragraph at the end of its body
//! - `show <title>`: prints `BODY <body as JSON>`
//! - `wait <title>|<text>|<seconds>`: waits for a note with that title whose body contains the text
//! - `sync`: syncs now
//! - `share <title>|<email>|<viewer or editor>`: adds someone to a note (sharing it first); prints `SHARED`
//! - `link <title>|<off, view or edit>`: sets general access; prints `LINK <url or none>`
//! - `remove <title>|<email>`: removes someone from a note; prints `REMOVED`
//! - `sharing <title>`: prints `SHARING <the share dialog as JSON>`
//! - `shared`: prints `SHARED_WITH_ME <Shared with me as JSON>`
//! - `follow <title>`: follows a note live, as the editor does when it's open
//! - `presence <title>|<base64>`: sends presence in a shared note; others' arrive as `PRESENCE <note> <author> <base64>`
//! - `devices`: prints `DEVICES <the account's devices as JSON>`; `removedevice <name>` removes one
//! - `passkeyunlock`: starts unlocking with a passkey; prints `PASSKEY_PAGE <url>` for the browser,
//!   then `UNLOCKED` once the browser relayed the keys
//! - `addpasskey`: prints `PASSKEY_PAGE <url>` for the browser to add a passkey
//! - `passkeys`: prints `PASSKEYS <the account's passkeys as JSON>`; `removepasskey <id>` removes one
//! - `people <query>`: prints `PEOPLE <people in this person's organisations matching it, as JSON>`
//! - `servertask <name>|<prompt>|<HH:MM>`: creates a daily task over all notes and hands it to the
//!   server to run; prints `SERVER_TASK <id>`
//! - `runnow <name>`: asks the server to run the task now; prints `RUN <run id>`
//! - `collect <seconds>`: collects the server's runs until one is new here; prints `COLLECTED <count>` or `TIMEOUT`
//! - `runs <name>`: prints `RUNS <the task's latest run and its proposals, as JSON>`
//! - `remotetasks`: prints `REMOTE_TASKS <what the server holds, as JSON>`
//!
//! Toasts the app would show print as `TOAST <title> | <description>`.
//!
//! In bodies, `\n` stands for a line break. Replies start with a word in capitals; failures with
//! `ERROR`.

use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use cilica_domain::{AppEvent, EncryptionStatus, EventSink, LinkAccess, NoteKind, SERVER_RUNNER, SERVER_RUNNER_NAME, ShareRole, TaskDraft, TaskSchedule, TaskScope, now};
use cilica_store::Db;
use cilica_store::notes::NewNote;
use cilica_sync::{Account, KeyEntry, KeyVault, Keys, RemoteTasks, SessionToken, SessionVault, Sharing, SyncEngine, ThisDevice, VaultError};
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
    sharing: OnceLock<Arc<Sharing>>,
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
                    let status = status.clone();
                    tokio::spawn(async move { engine.account_changed(&status) });
                }
                if let Some(sharing) = self.sharing.get() {
                    let sharing = Arc::clone(sharing);
                    tokio::spawn(async move { sharing.account_changed(&status) });
                }
            }
            AppEvent::EncryptionChanged { status } => {
                println!("ENCRYPTION {}", serde_json::to_string(&status).unwrap_or_default());
                if let Some(engine) = self.engine.get() {
                    let engine = Arc::clone(engine);
                    let status = status.clone();
                    tokio::spawn(async move { engine.encryption_changed(&status) });
                }
                if let Some(sharing) = self.sharing.get() {
                    let sharing = Arc::clone(sharing);
                    tokio::spawn(async move { sharing.encryption_changed(&status) });
                }
            }
            AppEvent::Presence { note_id, author, update } => println!("PRESENCE {note_id} {author} {update}"),
            AppEvent::SharingChanged { .. } => println!("SHARING_CHANGED"),
            AppEvent::Toast { toast } => println!("TOAST {} | {}", toast.title, toast.description.unwrap_or_default()),
            AppEvent::SyncChanged { status } => println!("SYNC {}", serde_json::to_string(&status).unwrap_or_default()),
            _ => {}
        }
    }
}

/// Signs in as the person in the browser would, allows the app's sign-in on the server's page,
/// and follows the redirect back to the app's listener.
async fn approve_sign_in(server: &str, email: &str, password: &str, sign_in_url: &str) -> Result<(), String> {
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

    // What the page posts: the fields of its own address, and the answer
    let page = url::Url::parse(sign_in_url).map_err(|e| e.to_string())?;
    let mut fields: serde_json::Map<String, serde_json::Value> =
        page.query_pairs().filter(|(key, _)| key != "device_name").map(|(key, value)| (key.into_owned(), serde_json::Value::String(value.into_owned()))).collect();
    fields.insert("answer".into(), serde_json::json!("allow"));
    let allowed = http.post(format!("{server}/api/auth/desktop/authorize")).header("cookie", &cookie).header("origin", server).json(&fields).send().await.map_err(|e| e.to_string())?;
    if !allowed.status().is_success() {
        return Err(format!("allowing the sign-in failed: {}", allowed.text().await.unwrap_or_default()));
    }
    let redirect: serde_json::Value = allowed.json().await.map_err(|e| e.to_string())?;
    let back = http.get(redirect["redirect"].as_str().unwrap_or_default()).send().await.map_err(|e| e.to_string())?;
    if !back.status().is_redirection() {
        return Err(format!("going back to the app failed: {}", back.status()));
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
    let (server, email, password, name) = match args.as_slice() {
        [_, server, email, password] => (server, email, password, "Test desktop".to_string()),
        [_, server, email, password, name] => (server, email, password, name.clone()),
        _ => {
            eprintln!("usage: web_peer <server> <email> <password> [device name]");
            std::process::exit(2);
        }
    };

    // The app's services on an in-memory database
    let db = Db::open_in_memory().await.expect("in-memory database");
    let wiring = Arc::new(Wiring::default());
    let account = Account::new(db.clone(), Arc::new(TokenVault::default()), wiring.clone());
    let device = ThisDevice { name: name.clone(), platform: "macos".into() };
    let keys = Keys::new(Arc::clone(&account), db.clone(), Arc::new(SecretVault::default()), wiring.clone(), device);
    let data = std::env::temp_dir().join(format!("cilica-web-peer-{}", std::process::id()));
    let engine = SyncEngine::new(Arc::clone(&account), Arc::clone(&keys), db.clone(), wiring.clone(), data.clone(), data.join("attachments"));
    let _ = wiring.keys.set(Arc::clone(&keys));
    let _ = wiring.engine.set(Arc::clone(&engine));
    let sharing = Sharing::new(Arc::clone(&account), Arc::clone(&keys), db.clone(), wiring.clone());
    let _ = wiring.sharing.set(Arc::clone(&sharing));
    let remote = RemoteTasks::new(Arc::clone(&account), Arc::clone(&keys), db.clone(), wiring.clone());

    // Sign in through the browser flow, playing the browser
    let started = account.start_sign_in(server, &name).await.expect("start sign-in");
    // The server limits sign-ins; a busy test run waits its turn
    let mut attempt = 0;
    while let Err(error) = approve_sign_in(server, email, password, &started.url).await {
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
            "append" => match find_note(&db, parts[0]).await {
                Some(note) => {
                    let body = db.get_note(note.id).await.map(|n| n.body_md).unwrap_or_default();
                    let next = format!("{}\n\n{}", body.trim_end(), parts.get(1).copied().unwrap_or(""));
                    match db.set_note_body(note.id, &next, cilica_domain::Author::User, None).await {
                        Ok(_) => {
                            engine.sync_now();
                            println!("APPENDED");
                        }
                        Err(error) => println!("ERROR {error}"),
                    }
                }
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
            "share" => match find_note(&db, parts[0]).await {
                Some(note) => {
                    let role = if parts.get(2) == Some(&"viewer") { ShareRole::Viewer } else { ShareRole::Editor };
                    match sharing.add_person(note.id, parts.get(1).copied().unwrap_or(""), role, false).await {
                        Ok(added) if added.no_account.is_some() => {
                            println!("ERROR no account with that email")
                        }
                        Ok(_) => println!("SHARED"),
                        Err(error) => println!("ERROR {error}"),
                    }
                }
                None => println!("ERROR no note called {}", parts[0]),
            },
            "link" => match find_note(&db, parts[0]).await {
                Some(note) => {
                    let access = match parts.get(1).copied() {
                        Some("edit") => LinkAccess::Edit,
                        Some("view") => LinkAccess::View,
                        _ => LinkAccess::Off,
                    };
                    match sharing.set_link(note.id, access).await {
                        Ok(dialog) => {
                            println!("LINK {}", dialog.link_url.unwrap_or_else(|| "none".into()))
                        }
                        Err(error) => println!("ERROR {error}"),
                    }
                }
                None => println!("ERROR no note called {}", parts[0]),
            },
            "remove" => match find_note(&db, parts[0]).await {
                Some(note) => {
                    let email = parts.get(1).copied().unwrap_or("");
                    let person = sharing.get(note.id).await.ok().and_then(|dialog| dialog.people.into_iter().find(|p| p.email.as_deref() == Some(email)));
                    match person {
                        Some(person) => match sharing.remove_person(note.id, &person.user_id).await {
                            Ok(_) => println!("REMOVED"),
                            Err(error) => println!("ERROR {error}"),
                        },
                        None => println!("ERROR nobody with that email in the note"),
                    }
                }
                None => println!("ERROR no note called {}", parts[0]),
            },
            "sharing" => match find_note(&db, parts[0]).await {
                Some(note) => match sharing.get(note.id).await {
                    Ok(dialog) => println!("SHARING {}", serde_json::to_string(&dialog).unwrap_or_default()),
                    Err(error) => println!("ERROR {error}"),
                },
                None => println!("ERROR no note called {}", parts[0]),
            },
            "shared" => match sharing.shared_with_me().await {
                Ok(notes) => println!("SHARED_WITH_ME {}", serde_json::to_string(&notes).unwrap_or_default()),
                Err(error) => println!("ERROR {error}"),
            },
            "follow" => match find_note(&db, parts[0]).await {
                Some(note) => {
                    sharing.follow_notes(vec![note.id]);
                    engine.follow_notes(vec![note.id]);
                    println!("FOLLOWING {}", note.id);
                }
                None => println!("ERROR no note called {}", parts[0]),
            },
            "presence" => match find_note(&db, parts[0]).await {
                Some(note) => match sharing.presence(note.id, parts.get(1).copied().unwrap_or("")).await {
                    Ok(()) => println!("SENT"),
                    Err(error) => println!("ERROR {error}"),
                },
                None => println!("ERROR no note called {}", parts[0]),
            },
            "devices" => match keys.devices().await {
                Ok(devices) => println!("DEVICES {}", serde_json::to_string(&devices).unwrap_or_default()),
                Err(error) => println!("ERROR {error}"),
            },
            "removedevice" => {
                let devices = keys.devices().await.unwrap_or_default();
                match devices.iter().find(|d| d.name == rest.trim()) {
                    Some(device) => match keys.remove_device(&device.id).await {
                        Ok(_) => println!("REMOVED_DEVICE"),
                        Err(error) => println!("ERROR {error}"),
                    },
                    None => println!("ERROR no device called {}", rest.trim()),
                }
            }
            "passkeyunlock" => {
                let _ = keys.refresh().await;
                match keys.unlock_with_passkey().await {
                    Ok(url) => {
                        println!("PASSKEY_PAGE {}", url.as_str());
                        let mut unlocked = false;
                        for _ in 0..240 {
                            if matches!(keys.status(), EncryptionStatus::Ready { .. }) {
                                unlocked = true;
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(500)).await;
                        }
                        println!("{}", if unlocked { "UNLOCKED" } else { "ERROR the passkey never unlocked this device" });
                    }
                    Err(error) => println!("ERROR {error}"),
                }
            }
            "addpasskey" => match keys.add_passkey().await {
                Ok(url) => println!("PASSKEY_PAGE {}", url.as_str()),
                Err(error) => println!("ERROR {error}"),
            },
            "passkeys" => match keys.passkeys().await {
                Ok(passkeys) => println!("PASSKEYS {}", serde_json::to_string(&passkeys).unwrap_or_default()),
                Err(error) => println!("ERROR {error}"),
            },
            "removepasskey" => match keys.remove_passkey(rest.trim()).await {
                Ok(_) => println!("REMOVED_PASSKEY"),
                Err(error) => println!("ERROR {error}"),
            },
            "people" => match sharing.search_people(rest.trim()).await {
                Ok(people) => println!("PEOPLE {}", serde_json::to_string(&people).unwrap_or_default()),
                Err(error) => println!("ERROR {error}"),
            },
            "servertask" => {
                let (hour, minute) = parts.get(2).and_then(|at| at.split_once(':')).and_then(|(h, m)| Some((h.parse().ok()?, m.parse().ok()?))).unwrap_or((9, 0));
                let draft = TaskDraft {
                    name: parts[0].into(),
                    prompt: parts.get(1).copied().unwrap_or("").into(),
                    scope: TaskScope::AllNotes,
                    schedule: TaskSchedule::Daily { hour, minute },
                    enabled: true,
                };
                let _ = account.refresh().await;
                // Hand it over, then sync the task so the server's runner reads it
                let handed = async {
                    let task = db.insert_task(&draft, false, None).await.map_err(|e| e.to_string())?;
                    remote.authorize(&task, false).await.map_err(|e| e.to_string())?;
                    db.set_task_runner(task.id, SERVER_RUNNER, SERVER_RUNNER_NAME).await.map_err(|e| e.to_string())?;
                    engine.sync_now();
                    Ok::<_, String>(task.id)
                };
                match handed.await {
                    Ok(id) => println!("SERVER_TASK {id}"),
                    Err(error) => println!("ERROR {error}"),
                }
            }
            "runnow" => match find_task(&db, parts[0]).await {
                Some(task) => match remote.run_now(task.id).await {
                    Ok(run) => println!("RUN {run}"),
                    Err(error) => println!("ERROR {error}"),
                },
                None => println!("ERROR no task called {}", parts[0]),
            },
            "collect" => {
                let seconds: u64 = rest.trim().parse().unwrap_or(120);
                let until = now() + chrono_seconds(seconds);
                let mut collected = 0;
                while collected == 0 && now() < until {
                    match remote.poll().await {
                        Ok(n) => collected = n,
                        Err(error) => println!("COLLECT_ERROR {error}"),
                    }
                    if collected == 0 {
                        tokio::time::sleep(Duration::from_secs(2)).await;
                    }
                }
                println!("{}", if collected > 0 { format!("COLLECTED {collected}") } else { "TIMEOUT".into() });
            }
            "runs" => match find_task(&db, parts[0]).await {
                Some(task) => {
                    let run = db.latest_task_run(task.id).await.ok().flatten();
                    let proposals = match &run {
                        Some(run) => db.list_proposals_for_run(run.id).await.unwrap_or_default(),
                        None => Vec::new(),
                    };
                    println!("RUNS {}", serde_json::json!({ "run": run, "proposals": proposals }));
                }
                None => println!("ERROR no task called {}", parts[0]),
            },
            "remotetasks" => match remote.info().await {
                Ok(info) => println!("REMOTE_TASKS {}", serde_json::to_string(&info).unwrap_or_default()),
                Err(error) => println!("ERROR {error}"),
            },
            "" => {}
            other => println!("ERROR unknown command {other}"),
        }
    }
    engine.stop();
}

/// The task with this name.
async fn find_task(db: &Db, name: &str) -> Option<cilica_domain::Task> {
    db.list_tasks().await.ok()?.into_iter().find(|task| task.name == name)
}

/// `seconds` as a time span.
fn chrono_seconds(seconds: u64) -> cilica_domain::chrono::TimeDelta {
    cilica_domain::chrono::TimeDelta::seconds(i64::try_from(seconds).unwrap_or(60))
}
