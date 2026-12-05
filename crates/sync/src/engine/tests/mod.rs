//! The engine against a fake server ([`server`]), with two or three simulated computers on one
//! account. Each computer has its own in-memory database, keychain and folders, and holds the
//! account's keys the way an unlocked device does (its own device keys, the account's keys and
//! the personal space's key), so everything that goes up is really sealed and everything that
//! comes down is really verified and opened.

mod server;

use std::sync::Arc;
use std::time::Duration;

use cilica_crypto::{AccountKeys, DeviceKeys, SpaceKey};
use cilica_domain::{
    AppEvent, AudioChannel, Author, EncryptionStatus, EventSink, Id, RecordingSink, Segment,
    SyncProblem, SyncStatus, TaskDraft, TaskSchedule, TaskScope, ThemeMode, new_id,
};
use cilica_store::{Db, NewNote};
use futures_util::future::BoxFuture;
use tempfile::TempDir;
use uuid::Uuid;

use self::server::{ACCOUNT, FakeSync};
use super::{Folders, SyncEngine, Timing};
use crate::account::{Account, Session};
use crate::error::{SyncError, SyncResult};
use crate::keys::{AccountDevices, Identity, KeySource, KnownDevice, PersonalKey};
use crate::testing::MemoryVault;

/// The tests' pace: fast, but with backoff long enough to measure.
const TIMING: Timing = Timing {
    poll: Duration::from_millis(20),
    debounce: Duration::from_millis(10),
    pull_every: Duration::from_secs(60),
    backoff: Duration::from_millis(50),
    max_backoff: Duration::from_millis(400),
};

// ---------- The account ---------- //

/// The account's keys and personal space, which every computer on it holds.
struct Account_ {
    account: [u8; 64],
    space: Uuid,
    space_key: [u8; 32],
    devices: Arc<std::sync::Mutex<AccountDevices>>,
}

impl Account_ {
    /// A fresh account.
    fn new() -> Self {
        Self {
            account: *AccountKeys::generate().to_bytes(),
            space: Uuid::now_v7(),
            space_key: *SpaceKey::generate().to_bytes(),
            devices: Arc::default(),
        }
    }

    /// Removes a computer from the account: the key directory lists it as removed from now on.
    fn remove(&self, computer: &Computer) {
        let mut devices = self.devices.lock().unwrap();
        let device = devices.current.remove(&computer.device_id).unwrap();
        devices.removed.insert(computer.device_id, device);
    }
}

/// Keys as an unlocked computer holds them.
struct FakeKeys {
    identity: Arc<Identity>,
    space: Uuid,
    space_key: [u8; 32],
    devices: Arc<std::sync::Mutex<AccountDevices>>,
}

impl KeySource for FakeKeys {
    fn personal<'a>(&'a self, _session: &'a Session) -> BoxFuture<'a, SyncResult<PersonalKey>> {
        Box::pin(async move {
            Ok(PersonalKey {
                identity: Arc::clone(&self.identity),
                space_id: self.space,
                epoch: 0,
                key: SpaceKey::from_bytes(&self.space_key),
            })
        })
    }

    fn devices<'a>(&'a self, _session: &'a Session) -> BoxFuture<'a, SyncResult<AccountDevices>> {
        Box::pin(async move { Ok(self.devices.lock().unwrap().clone()) })
    }
}

// ---------- Computers ---------- //

/// One computer on the account.
struct Computer {
    device_id: Uuid,
    db: Db,
    engine: Arc<SyncEngine>,
    events: Arc<RecordingSink>,
    folder: TempDir,
}

impl Computer {
    /// A computer signed in to `server` with the account's keys, with `db` as its database.
    async fn with_db(server: &FakeSync, account: &Account_, db: Db) -> Self {
        Self::named(server, account, db, "Computer").await
    }

    /// As [`Computer::with_db`], with the name the account's other devices see.
    async fn named(server: &FakeSync, account: &Account_, db: Db, name: &str) -> Self {
        let events = Arc::new(RecordingSink::default());
        let sink: Arc<dyn EventSink> = events.clone();
        let session = Account::new(
            db.clone(),
            Arc::new(MemoryVault::default()),
            Arc::clone(&sink),
        );
        let started = session
            .start_sign_in(&server.server.url, name)
            .await
            .unwrap();
        crate::testing::allow_in_browser(&started.url).await;
        for _ in 0..400 {
            if events
                .0
                .lock()
                .unwrap()
                .iter()
                .any(|e| matches!(e, AppEvent::SignInFinished { error: None, .. }))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        // This computer's own device keys, certified (here: trusted) by the account
        let device = DeviceKeys::generate();
        let device_id = Uuid::now_v7();
        account.devices.lock().unwrap().current.insert(
            device_id,
            KnownDevice {
                name: name.into(),
                keys: device.public_keys(),
            },
        );
        let identity = Identity {
            server: server.server.url.clone(),
            account_id: Uuid::parse_str(ACCOUNT).unwrap(),
            device_id,
            device,
            bundle: cilica_crypto::AccountBundle::first(
                cilica_crypto::Id::from_bytes(*Uuid::parse_str(ACCOUNT).unwrap().as_bytes()),
                AccountKeys::from_bytes(&account.account),
                None,
            ),
        };
        let keys = FakeKeys {
            identity: Arc::new(identity),
            space: account.space,
            space_key: account.space_key,
            devices: Arc::clone(&account.devices),
        };

        let folder = tempfile::tempdir().unwrap();
        let folders = Folders {
            data: folder.path().to_path_buf(),
            attachments: folder.path().join("attachments"),
        };
        std::fs::create_dir_all(&folders.attachments).unwrap();
        let engine =
            SyncEngine::with_source(session, Arc::new(keys), db.clone(), sink, folders, TIMING);
        Self {
            device_id,
            db,
            engine,
            events,
            folder,
        }
    }

    /// A computer with an empty database.
    async fn new(server: &FakeSync, account: &Account_) -> Self {
        Self::with_db(server, account, Db::open_in_memory().await.unwrap()).await
    }

    /// One sync round.
    async fn sync(&self) {
        self.engine.round().await.unwrap();
    }

    /// The notes here, title → body, Trash left out.
    async fn notes(&self) -> Vec<(String, String)> {
        let mut notes = Vec::new();
        for summary in self.db.list_notes().await.unwrap() {
            notes.push((
                summary.title.clone(),
                self.db.get_note(summary.id).await.unwrap().body_md,
            ));
        }
        notes.sort();
        notes
    }

    /// A new note.
    async fn write(&self, title: &str, body: &str) -> Id {
        self.db
            .create_note(NewNote {
                title: title.into(),
                body_md: body.into(),
                ..Default::default()
            })
            .await
            .unwrap()
            .id
    }

    /// The attachments folder.
    fn attachments(&self) -> std::path::PathBuf {
        self.folder.path().join("attachments")
    }
}

/// Syncs every computer in turn until nothing moves (two passes are enough for any one change
/// to reach everyone).
async fn settle(computers: &[&Computer]) {
    for _ in 0..3 {
        for computer in computers {
            computer.sync().await;
        }
    }
}

/// A server and an account.
async fn setup() -> (FakeSync, Account_) {
    let account = Account_::new();
    (FakeSync::start(account.space).await, account)
}

// ---------- First sync ---------- //

#[tokio::test]
async fn a_first_sync_uploads_everything_and_a_new_computer_restores_it() {
    let (server, account) = setup().await;

    // A computer used on its own for a while: notes, a category, a person with a voice, a meeting
    let studio = Computer::new(&server, &account).await;
    let category = studio.db.create_category("Work").await.unwrap();
    let plan = studio.write("Plan", "---\naliases: [Roadmap]\n---\n# Plan\n\n- ship\n- hire").await;
    studio.db.move_note(plan, Some(category.id), 1.0).await.unwrap();
    studio.write("Ideas", "Small things").await;
    let ada = studio.db.create_person("Ada", Some(&[0.6, 0.8, 0.0])).await.unwrap();
    let call = studio.db.create_note(NewNote { title: "Call".into(), kind: cilica_domain::NoteKind::Meeting, ..Default::default() }).await.unwrap().id;
    let segment = Segment { id: new_id(), note_id: call, speaker_id: None, channel: AudioChannel::Mic, start_ms: 0, end_ms: 1200, text: "we ship on friday".into(), is_final: true };
    studio.db.upsert_segment(&segment).await.unwrap();
    let mut settings = studio.db.get_settings().await.unwrap();
    settings.appearance.theme = ThemeMode::Ridgeline;
    studio.db.set_settings(&settings).await.unwrap();
    std::fs::write(studio.attachments().join("cafe.png"), b"\x89PNG not really an image").unwrap();

    // Its first sync sends all of it, sealed
    studio.sync().await;
    assert_eq!(studio.engine.status(), SyncStatus::Off, "rounds outside the loop don't start the engine");
    {
        let state = server.state();
        assert!(state.records.len() >= 6, "notes, category, person, segment, settings, attachment");
        assert_eq!(state.docs.len(), 3);
        assert_eq!(state.blobs.len(), 1);
        let everything: Vec<u8> = state.records.values().flat_map(|r| r.envelope.clone()).collect();
        assert!(!String::from_utf8_lossy(&everything).contains("Roadmap") && !String::from_utf8_lossy(&everything).contains("Ada"), "nothing readable on the server");
    }
    assert!(studio.db.sync_backlog().await.unwrap().is_empty());

    // A new computer gets everything back
    let laptop = Computer::new(&server, &account).await;
    laptop.sync().await;
    assert_eq!(laptop.notes().await, studio.notes().await);
    let restored = laptop.db.get_note(plan).await.unwrap();
    assert_eq!(restored.category_id, Some(category.id));
    assert!(restored.body_md.starts_with("---\naliases: [Roadmap]\n---"));
    assert_eq!(laptop.db.list_categories().await.unwrap()[0].name, "Work");
    let people = laptop.db.list_people().await.unwrap();
    let person = people.iter().find(|p| p.id == ada.id).expect("the person came across");
    assert_eq!(person.name, "Ada");
    assert_eq!(laptop.db.list_voiceprints().await.unwrap().iter().find(|v| v.person_id == ada.id).map(|v| v.similarity(&[0.6, 0.8, 0.0]) > 0.99), Some(true), "with their voice");
    assert_eq!(laptop.db.search_notes("friday", 5).await.unwrap().len(), 1, "the transcript is searchable");
    assert_eq!(laptop.db.get_settings().await.unwrap().appearance.theme, ThemeMode::Ridgeline);
    assert_eq!(std::fs::read(laptop.attachments().join("cafe.png")).unwrap(), b"\x89PNG not really an image");
    assert!(laptop.events.0.lock().unwrap().iter().any(|e| matches!(e, AppEvent::SettingsChanged { .. })));

    // And sends nothing back it got from the server
    let records = server.state().records.len();
    let changes = server.state().change;
    laptop.sync().await;
    studio.sync().await;
    assert_eq!(server.state().records.len(), records);
    assert_eq!(server.state().change, changes, "nothing echoes");
}

#[tokio::test]
async fn an_image_missing_here_is_fetched_on_demand() {
    let (server, account) = setup().await;
    let a = Computer::new(&server, &account).await;
    std::fs::write(a.attachments().join("photo.jpg"), vec![7u8; 200_000]).unwrap();
    a.sync().await;

    // The other computer learns of it, then the editor asks for it before the background download
    let b = Computer::new(&server, &account).await;
    b.sync().await;
    std::fs::remove_file(b.attachments().join("photo.jpg")).unwrap();
    assert!(b.engine.fetch_attachment("photo.jpg").await.unwrap());
    assert_eq!(
        std::fs::read(b.attachments().join("photo.jpg")).unwrap(),
        vec![7u8; 200_000]
    );
    assert!(
        !b.engine.fetch_attachment("photo.jpg").await.unwrap(),
        "already here"
    );
    assert!(!b.engine.fetch_attachment("unknown.png").await.unwrap());
    assert!(b.engine.fetch_attachment("../escape.png").await.is_err());
}

// ---------- Notes on two computers ---------- //

#[tokio::test]
async fn notes_edited_on_two_computers_at_once_converge() {
    let (server, account) = setup().await;
    let a = Computer::new(&server, &account).await;
    let note = a
        .write("Shared", "First paragraph\n\nSecond paragraph")
        .await;
    let b = Computer::new(&server, &account).await;
    settle(&[&a, &b]).await;

    // Both edit before either syncs: different paragraphs, and the title on one
    a.db.set_note_body(
        note,
        "First paragraph, from A\n\nSecond paragraph",
        Author::User,
        None,
    )
    .await
    .unwrap();
    b.db.set_note_body(
        note,
        "First paragraph\n\nSecond paragraph, from B",
        Author::User,
        None,
    )
    .await
    .unwrap();
    b.db.rename_note(note, "Shared plan").await.unwrap();
    settle(&[&a, &b]).await;

    let expected = vec![(
        "Shared plan".to_string(),
        "First paragraph, from A\n\nSecond paragraph, from B".to_string(),
    )];
    assert_eq!(a.notes().await, expected);
    assert_eq!(b.notes().await, expected);
    assert!(
        a.events
            .0
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, AppEvent::DataChanged { note_id: Some(id), .. } if *id == note)),
        "an open editor hears about it"
    );
}

#[tokio::test]
async fn offline_edits_are_kept_and_merge_when_the_server_is_back() {
    let (server, account) = setup().await;
    let a = Computer::new(&server, &account).await;
    let note = a.write("Trip", "Pack").await;
    let b = Computer::new(&server, &account).await;
    settle(&[&a, &b]).await;

    // The server goes away; both keep writing
    server.state().down = true;
    a.db.set_note_body(note, "Pack\n\nBook the train", Author::User, None)
        .await
        .unwrap();
    let new_on_b = b.write("Packing list", "Socks").await;
    assert!(a.engine.round().await.is_err());
    assert!(
        !a.db.sync_backlog().await.unwrap().is_empty(),
        "the edit waits here"
    );

    // Back: everything merges
    server.state().down = false;
    settle(&[&a, &b]).await;
    assert_eq!(a.notes().await, b.notes().await);
    assert_eq!(
        b.db.get_note(note).await.unwrap().body_md,
        "Pack\n\nBook the train"
    );
    assert!(a.db.get_note(new_on_b).await.is_ok());
}

#[tokio::test]
async fn the_same_note_converted_on_two_computers_is_not_doubled() {
    let (server, account) = setup().await;

    // Two computers that each had the same note before note documents existed
    let body = "# Same\n\nOn both computers";
    let id = new_id();
    let folder = tempfile::tempdir().unwrap();
    let mut dbs = Vec::new();
    for name in ["a.db", "b.db"] {
        let db = legacy_database(&folder.path().join(name), id, body).await;
        assert_eq!(db.convert_note_docs().await.unwrap().converted, 1);
        dbs.push(db);
    }
    let (db_a, db_b) = (dbs.remove(0), dbs.remove(0));
    let a = Computer::with_db(&server, &account, db_a).await;
    let b = Computer::with_db(&server, &account, db_b).await;
    settle(&[&a, &b]).await;

    // One copy everywhere; B found the server's copy already had everything
    assert_eq!(a.db.get_note(id).await.unwrap().body_md, body);
    assert_eq!(b.db.get_note(id).await.unwrap().body_md, body);
    assert_eq!(
        server.state().docs[&id.to_string()].updates.len(),
        1,
        "B sent nothing for it"
    );
}

/// A database at `path` holding one note as stored before documents existed: Markdown only.
async fn legacy_database(path: &std::path::Path, id: Id, body: &str) -> Db {
    let db = Db::open(path).await.unwrap();
    let raw = cilica_store::sqlx::SqlitePool::connect(&format!("sqlite://{}", path.display()))
        .await
        .unwrap();
    cilica_store::sqlx::query("INSERT INTO notes (id, title, body_md, kind, created_at, updated_at) VALUES (?, 'Old', ?, 'manual', '2026-01-01T00:00:00.000000Z', '2026-01-01T00:00:00.000000Z')")
        .bind(id.to_string())
        .bind(body)
        .execute(&raw)
        .await
        .unwrap();
    raw.close().await;
    db
}

// ---------- Records ---------- //

#[tokio::test]
async fn a_record_written_on_two_computers_merges_and_retries() {
    let (server, account) = setup().await;
    let a = Computer::new(&server, &account).await;
    let category = a.db.create_category("Inbox").await.unwrap();
    let note = a.write("Note", "").await;
    let b = Computer::new(&server, &account).await;
    settle(&[&a, &b]).await;

    // A renames the note; B moves it into the category, from the same version
    a.db.rename_note(note, "Renamed on A").await.unwrap();
    b.db.move_note(note, Some(category.id), 5.0).await.unwrap();
    a.sync().await;
    b.sync().await; // B's write is refused (A wrote first), merged, retried
    a.sync().await;

    for computer in [&a, &b] {
        let summary = computer.db.get_note_summary(note).await.unwrap();
        assert_eq!(summary.title, "Renamed on A");
        assert_eq!(summary.category_id, Some(category.id));
    }
}

#[tokio::test]
async fn a_note_deleted_for_good_goes_everywhere_and_its_body_is_deleted() {
    let (server, account) = setup().await;
    let a = Computer::new(&server, &account).await;
    let note = a.write("Old", "Text").await;
    let speaker =
        a.db.create_speaker(
            note,
            cilica_store::NewSpeaker {
                label: "Person 1".into(),
                color_index: 2,
                is_self: false,
                embedding: None,
            },
        )
        .await
        .unwrap();
    let b = Computer::new(&server, &account).await;
    settle(&[&a, &b]).await;
    assert!(b.db.get_speaker(speaker.id).await.is_ok());

    a.db.delete_note_forever(note).await.unwrap();
    settle(&[&a, &b]).await;
    assert!(b.db.get_note(note).await.is_err());
    assert!(b.db.get_speaker(speaker.id).await.is_err());
    let state = server.state();
    assert!(
        state.docs[&note.to_string()].deleted,
        "its body is gone from the server"
    );
    assert!(state.records.values().any(|r| r.tombstone));
}

#[tokio::test]
async fn two_yous_become_one_across_computers() {
    let (server, account) = setup().await;
    let a = Computer::new(&server, &account).await;
    let b = Computer::new(&server, &account).await;
    let (you_a, you_b) = (
        a.db.ensure_self_person().await.unwrap().id,
        b.db.ensure_self_person().await.unwrap().id,
    );
    settle(&[&a, &b]).await;
    let kept = you_a.min(you_b);
    for computer in [&a, &b] {
        let selves: Vec<Id> = computer
            .db
            .list_people()
            .await
            .unwrap()
            .into_iter()
            .filter(|p| p.is_self)
            .map(|p| p.id)
            .collect();
        assert_eq!(selves, vec![kept]);
        assert_eq!(computer.db.list_people().await.unwrap().len(), 1);
    }
}

// ---------- The server pushing back ---------- //

#[tokio::test]
async fn a_full_account_pauses_files_and_text_keeps_syncing() {
    let (server, account) = setup().await;
    server.state().storage_full = true;
    let a = Computer::new(&server, &account).await;
    std::fs::write(a.attachments().join("big.png"), vec![1u8; 1000]).unwrap();
    a.write("Words", "still sync").await;
    a.sync().await;
    assert!(server.state().blobs.is_empty());
    assert_eq!(server.state().docs.len(), 1);
    assert!(
        matches!(a.engine.shared.health().status(), SyncStatus::Off),
        "status needs the engine running"
    );
    assert!(a.engine.shared.health().storage_full);

    // Room again (the plan changed): the file goes up
    server.state().storage_full = false;
    a.engine.shared.update(|health| health.storage_full = false);
    a.sync().await;
    assert_eq!(server.state().blobs.len(), 1);
}

#[tokio::test]
async fn a_failed_upload_is_retried_as_the_same_blob() {
    let (server, account) = setup().await;
    let a = Computer::new(&server, &account).await;
    std::fs::write(a.attachments().join("cafe.png"), vec![1u8; 1000]).unwrap();

    // The upload fails; the next round asks for the same blob, so the server holds room once
    server.state().failed_puts = 1;
    assert!(a.engine.round().await.is_err());
    assert!(a.db.sync_upload("attachment", "cafe.png").await.unwrap().is_some(), "kept for the retry");
    a.sync().await;
    {
        let state = server.state();
        assert_eq!(state.blob_starts.len(), 2);
        assert_eq!(state.blob_starts[0], state.blob_starts[1]);
        assert_eq!(state.blobs.len(), 1);
        assert!(state.blobs.values().all(|blob| blob.stored));
    }
    assert!(a.db.sync_record("attachment", "cafe.png").await.unwrap().is_some());
    assert!(a.db.sync_upload("attachment", "cafe.png").await.unwrap().is_none(), "forgotten once recorded");
}

#[tokio::test]
async fn a_retry_after_the_server_swept_the_upload_starts_afresh() {
    let (server, account) = setup().await;
    let a = Computer::new(&server, &account).await;
    std::fs::write(a.attachments().join("cafe.png"), vec![1u8; 1000]).unwrap();
    server.state().failed_puts = 1;
    assert!(a.engine.round().await.is_err());

    // The server sweeps the unfinished upload; the same blob id is started again and lands
    server.state().blobs.clear();
    a.sync().await;
    let state = server.state();
    assert_eq!(state.blob_starts[0], state.blob_starts[1]);
    assert!(state.blobs.get(&state.blob_starts[0]).is_some_and(|blob| blob.stored));
}

#[tokio::test]
async fn bytes_that_arrived_are_confirmed_rather_than_sent_again() {
    let (server, account) = setup().await;
    let a = Computer::new(&server, &account).await;
    std::fs::write(a.attachments().join("cafe.png"), vec![1u8; 1000]).unwrap();

    // The bytes arrived but the confirmation failed: the retry's upload is refused as a
    // duplicate, and the bytes already there are confirmed
    server.state().failed_confirmations = 1;
    assert!(a.engine.round().await.is_err());
    a.sync().await;
    {
        let state = server.state();
        assert_eq!(state.blob_puts, 1);
        assert!(state.blobs.values().all(|blob| blob.stored));
    }

    // A confirmation whose answer was lost: the retry finds the blob stored and only records it
    std::fs::write(a.attachments().join("tea.png"), vec![2u8; 1000]).unwrap();
    server.state().lost_confirmations = 1;
    assert!(a.engine.round().await.is_err());
    a.sync().await;
    assert_eq!(server.state().blob_puts, 2);
    assert!(a.db.sync_record("attachment", "tea.png").await.unwrap().is_some());

    // Another computer opens both
    let b = Computer::new(&server, &account).await;
    b.sync().await;
    assert_eq!(std::fs::read(b.attachments().join("cafe.png")).unwrap(), vec![1u8; 1000]);
    assert_eq!(std::fs::read(b.attachments().join("tea.png")).unwrap(), vec![2u8; 1000]);
}

#[tokio::test]
async fn a_plan_without_sync_reads_but_does_not_write() {
    let (server, account) = setup().await;
    let a = Computer::new(&server, &account).await;
    a.write("Before", "uploaded").await;
    a.sync().await;
    server.state().sync_unavailable = true;
    a.engine.shared.account.refresh().await.unwrap();

    let b = Computer::new(&server, &account).await;
    b.write("Only here", "stays").await;
    b.sync().await;
    assert_eq!(b.notes().await.len(), 2, "it still downloads");
    assert_eq!(server.state().docs.len(), 1, "but sends nothing");
    assert!(b.engine.shared.health().read_only);
    let health = super::Health {
        running: true,
        read_only: true,
        ..Default::default()
    };
    assert!(matches!(
        health.status(),
        SyncStatus::Problem {
            problem: SyncProblem::PlanWithoutSync,
            ..
        }
    ));
}

#[tokio::test]
async fn the_engine_runs_on_its_own_and_honours_retry_after() {
    let (server, account) = setup().await;
    let a = Computer::new(&server, &account).await;
    server.state().busy_pushes = 1;
    a.write("Hello", "world").await;
    a.engine.encryption_changed(&EncryptionStatus::Ready {
        recovery_key_saved: true,
        password_unlock: false,
    });

    // It syncs by itself, waiting at least the second the server asked for
    for _ in 0..300 {
        if a.engine.status() == SyncStatus::Synced && server.state().docs.len() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(a.engine.status(), SyncStatus::Synced);
    let pushes = server.state().pushes.clone();
    assert!(pushes.len() >= 2);
    assert!(
        pushes[1] - pushes[0] >= Duration::from_secs(1),
        "waited {:?}",
        pushes[1] - pushes[0]
    );
    assert!(a.engine.overview().await.unwrap().last_synced_at.is_some());

    // A local edit goes up by itself too
    let note = a.write("Later", "typed").await;
    for _ in 0..200 {
        if server.state().docs.contains_key(&note.to_string()) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(server.state().docs.contains_key(&note.to_string()));
    a.engine.encryption_changed(&EncryptionStatus::Off);
    assert_eq!(a.engine.status(), SyncStatus::Off);
}

#[tokio::test]
async fn long_logs_become_snapshots_that_new_computers_start_from() {
    let (server, account) = setup().await;
    let a = Computer::new(&server, &account).await;
    let note = a.write("Diary", "Day 0").await;
    a.sync().await;
    let mut body = String::from("Day 0");
    for day in 1..=70 {
        body.push_str(&format!("\n\nDay {day}"));
        a.db.set_note_body(note, &body, Author::User, None)
            .await
            .unwrap();
        a.sync().await;
    }
    a.sync().await;
    {
        let state = server.state();
        assert!(state.snapshots >= 1);
        assert!(
            state.docs[&note.to_string()].updates.len() < 64,
            "the log was folded"
        );
    }
    let b = Computer::new(&server, &account).await;
    b.sync().await;
    assert_eq!(b.db.get_note(note).await.unwrap().body_md, body);
}

#[tokio::test]
async fn signing_out_forgets_the_accounts_sync_state() {
    let (server, account) = setup().await;
    let a = Computer::new(&server, &account).await;
    a.write("Kept", "here").await;
    a.sync().await;
    a.engine
        .account_changed(&cilica_domain::AccountStatus::Local);
    for _ in 0..100 {
        if !a.db.sync_state().await.unwrap().capturing {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(!a.db.sync_state().await.unwrap().capturing);
    assert_eq!(a.notes().await.len(), 1, "notes stay");
}

#[tokio::test]
async fn after_starting_over_a_computer_signs_in_again_and_uploads_its_notes() {
    let (server, before) = setup().await;
    let studio = Computer::new(&server, &before).await;
    studio.write("Plan", "ship").await;
    studio.write("Ideas", "small things").await;
    settle(&[&studio]).await;
    assert!(!server.state().records.is_empty());

    // The account starts over: the server deletes everything, and new keys make a new space
    let after = Account_::new();
    {
        let mut state = server.state();
        state.space = after.space;
        state.records.clear();
        state.docs.clear();
        state.blobs.clear();
    }
    // Starting over ends every other session, which signs this computer out (forgetting the old
    // space's sync state, as `Account::end_session` and the engine do); it signs in again
    studio.engine.account_changed(&cilica_domain::AccountStatus::Local);
    studio.db.delete_value("server_connection").await.unwrap();
    for _ in 0..100 {
        if !studio.db.sync_state().await.unwrap().capturing {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let db = studio.db.clone();
    drop(studio);
    let studio = Computer::with_db(&server, &after, db).await;
    settle(&[&studio]).await;

    // Another computer on the new keys finds every note
    let laptop = Computer::new(&server, &after).await;
    settle(&[&studio, &laptop]).await;
    assert_eq!(
        laptop.notes().await,
        vec![
            ("Ideas".to_string(), "small things".to_string()),
            ("Plan".to_string(), "ship".to_string())
        ]
    );
}

#[test]
fn rounds_back_off_with_jitter() {
    let base = Duration::from_millis(100);
    for failures in 1..10 {
        let wait = super::worker::backoff_for_test(base, Duration::from_secs(1), failures);
        let full = (base * (1 << (failures - 1))).min(Duration::from_secs(1));
        assert!(wait >= full / 2 && wait <= full, "{failures}: {wait:?}");
    }
    let _ = SyncError::Locked;
}

// ---------- Removed computers ---------- //

#[tokio::test]
async fn what_a_removed_computer_wrote_still_opens() {
    let (server, account) = setup().await;
    let old = Computer::new(&server, &account).await;

    // Records, note-body updates and a snapshot, all signed by the old computer
    let note = old.write("Diary", "Day 0").await;
    old.write("Plan", "Ship it").await;
    old.sync().await;
    let mut body = String::from("Day 0");
    for day in 1..=70 {
        body.push_str(&format!("\n\nDay {day}"));
        old.db
            .set_note_body(note, &body, Author::User, None)
            .await
            .unwrap();
        old.sync().await;
    }
    assert!(server.state().snapshots >= 1);

    // Removed from the account: a new computer still opens everything it wrote before
    account.remove(&old);
    let laptop = Computer::new(&server, &account).await;
    laptop.sync().await;
    assert_eq!(laptop.notes().await, old.notes().await);

    // A device the account doesn't list at all is never trusted
    account
        .devices
        .lock()
        .unwrap()
        .removed
        .remove(&old.device_id);
    let stranger = Computer::new(&server, &account).await;
    stranger.sync().await;
    assert!(
        stranger.notes().await.is_empty(),
        "nothing from an unknown device is applied"
    );
}

// ---------- Scheduled tasks ---------- //

/// A task named `name`.
fn task(name: &str) -> TaskDraft {
    TaskDraft {
        name: name.into(),
        prompt: "Review".into(),
        scope: TaskScope::AllNotes,
        schedule: TaskSchedule::Daily { hour: 9, minute: 0 },
        enabled: true,
    }
}

#[tokio::test]
async fn each_task_runs_on_one_computer_and_moves_when_that_one_leaves() {
    let (server, account) = setup().await;

    // A task made while signed out is claimed by the first computer that syncs it
    let db = Db::open_in_memory().await.unwrap();
    let early = db.insert_task(&task("Early"), false, None).await.unwrap();
    assert_eq!(early.runner.device_id, None);
    let studio = Computer::named(&server, &account, db, "Studio").await;
    studio.sync().await;
    let claimed = studio.db.get_task(early.id).await.unwrap().runner;
    assert_eq!(
        (
            claimed.device_id,
            claimed.device_name.as_deref(),
            claimed.here
        ),
        (Some(studio.device_id.to_string()), Some("Studio"), true)
    );
    let digest = studio
        .db
        .insert_task(&task("Digest"), false, None)
        .await
        .unwrap();
    assert_eq!(
        digest.runner.device_id,
        Some(studio.device_id.to_string()),
        "made while syncing: runs where it was made"
    );

    // Another computer sees both and runs neither; picking it for one moves that one everywhere
    let laptop = Computer::named(
        &server,
        &account,
        Db::open_in_memory().await.unwrap(),
        "Laptop",
    )
    .await;
    settle(&[&studio, &laptop]).await;
    let seen = laptop.db.get_task(early.id).await.unwrap().runner;
    assert_eq!(
        (seen.here, seen.device_name.as_deref()),
        (false, Some("Studio"))
    );
    laptop
        .db
        .set_task_runner(digest.id, &laptop.device_id.to_string(), "Laptop")
        .await
        .unwrap();
    settle(&[&studio, &laptop]).await;
    assert!(!studio.db.get_task(digest.id).await.unwrap().runner.here);
    assert!(laptop.db.get_task(digest.id).await.unwrap().runner.here);

    // The studio leaves the account: the computer that notices takes its task over, with a note
    account.remove(&studio);
    laptop.sync().await;
    let moved = laptop.db.get_task(early.id).await.unwrap().runner;
    assert_eq!(
        (
            moved.here,
            moved.device_name.as_deref(),
            moved.moved_from.as_deref()
        ),
        (true, Some("Laptop"), Some("Studio"))
    );

    // And everyone else learns where it runs now
    let mini = Computer::named(
        &server,
        &account,
        Db::open_in_memory().await.unwrap(),
        "Mac mini",
    )
    .await;
    mini.sync().await;
    let elsewhere = mini.db.get_task(early.id).await.unwrap().runner;
    assert_eq!(
        (
            elsewhere.here,
            elsewhere.device_id,
            elsewhere.moved_from.as_deref()
        ),
        (false, Some(laptop.device_id.to_string()), Some("Studio"))
    );
    assert_eq!(
        mini.db
            .take_over_tasks(
                &[mini.device_id.to_string(), laptop.device_id.to_string()],
                &[]
            )
            .await
            .unwrap(),
        0,
        "nothing left to move"
    );
}
