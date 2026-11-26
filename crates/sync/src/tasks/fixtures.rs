//! A fixture account for remote task tests (this crate's and the task runner's): an account with
//! one device and a personal space, whose notes, categories and tasks are sealed and signed the
//! way the app writes them, served to the runner as a [`ReplicaSource`]. Built with the
//! `fixtures` feature; never in the app.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use cilica_crypto::{AccountKeys, DeviceKeys, Envelope, EnvelopeHeader, Kind, RunnerIdentity, RunnerPublicIdentity, SpaceEpoch, SpaceKey, TaskKey};
use cilica_domain::{TaskScope, Timestamp};
use cilica_notedoc::NoteDoc;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::connection::Bytes;
use crate::engine::{frame, unframe};
use crate::error::SyncResult;
use crate::keys::crypto_id;
use crate::proto;
use crate::tasks::TaskResult;
use crate::tasks::runner::ReplicaSource;

/// The clock every fixture field is written at.
const CLOCK: &str = "000000000001000000000000";

/// What the fake server holds for the space.
#[derive(Default, Clone)]
struct Stored {
    change: u64,
    records: Vec<proto::Record>,
    docs: BTreeMap<Uuid, Vec<Vec<u8>>>,
    doc_changes: BTreeMap<Uuid, u64>,
}

/// An account with one device and a personal space, and what it has written.
pub struct FixtureAccount {
    pub account_id: Uuid,
    pub device_id: Uuid,
    pub space_id: Uuid,
    account: AccountKeys,
    device: DeviceKeys,
    /// The space key per epoch; new content goes under the newest.
    keys: BTreeMap<u32, SpaceKey>,
    stored: Arc<Mutex<Stored>>,
}

impl Default for FixtureAccount {
    fn default() -> Self {
        Self::new()
    }
}

impl FixtureAccount {
    /// A fresh account at epoch 0.
    pub fn new() -> Self {
        Self {
            account_id: Uuid::now_v7(),
            device_id: Uuid::now_v7(),
            space_id: Uuid::now_v7(),
            account: AccountKeys::generate(),
            device: DeviceKeys::generate(),
            keys: BTreeMap::from([(0, SpaceKey::generate())]),
            stored: Arc::new(Mutex::new(Stored::default())),
        }
    }

    /// The newest epoch.
    pub fn epoch(&self) -> u32 {
        *self.keys.keys().next_back().expect("an account always has a key")
    }

    /// Moves the space to a new key, as removing a device does. Later writes use it.
    pub fn rotate(&mut self) {
        let next = self.epoch() + 1;
        self.keys.insert(next, SpaceKey::generate());
    }

    // ---------- Writing ---------- //

    /// Writes a category.
    pub fn category(&self, id: Uuid, name: &str) {
        self.record("category", id, json!({ "name": name, "position": 1.0 }));
    }

    /// Writes a note with its body. `trashed` puts it in the Trash.
    pub fn note(&self, id: Uuid, title: &str, category: Option<Uuid>, body: &str, updated_at: Timestamp, trashed: bool) {
        let at = updated_at.to_rfc3339();
        self.record(
            "note",
            id,
            json!({
                "title": title, "category_id": category.map(|c| c.to_string()), "kind": "manual", "position": 1.0,
                "created_at": at, "updated_at": at, "deleted_at": trashed.then(|| at.clone()), "transcript_timed": 0, "snippet": "",
            }),
        );
        let update = NoteDoc::from_markdown(body).encode_state_v2();
        let envelope = self.seal(Kind::DocumentUpdate, id, &update);
        let mut stored = self.stored.lock().unwrap();
        stored.change += 1;
        let change = stored.change;
        stored.docs.entry(id).or_default().push(envelope);
        stored.doc_changes.insert(id, change);
    }

    /// Writes a task.
    pub fn task(&self, id: Uuid, name: &str, prompt: &str, scope: &TaskScope, enabled: bool, runs_on: &str) {
        self.record(
            "task",
            id,
            json!({
                "name": name, "prompt": prompt, "scope_json": serde_json::to_string(scope).unwrap(),
                "schedule_json": r#"{"type":"daily","hour":9,"minute":0}"#, "enabled": i64::from(enabled), "is_default": 0,
                "created_at": cilica_domain::now().to_rfc3339(), "runs_on": runs_on, "runs_on_name": "Cilica server",
            }),
        );
    }

    /// Writes a record for `collection` row `id` with `fields`, replacing any earlier version.
    pub fn record(&self, collection: &str, id: Uuid, fields: Value) {
        let fields: serde_json::Map<String, Value> = fields.as_object().unwrap().iter().map(|(name, value)| (name.clone(), json!([value, CLOCK]))).collect();
        let payload = json!({ "v": 1, "collection": collection, "id": id.to_string(), "fields": fields, "deleted": null });
        let record_id = Uuid::from_bytes(*self.account.record_id(crypto_id(self.account_id), collection, &id.to_string()).as_bytes());
        let envelope = self.seal(Kind::Record, record_id, &serde_json::to_vec(&payload).unwrap());
        let mut stored = self.stored.lock().unwrap();
        stored.change += 1;
        let change = stored.change;
        stored.records.retain(|record| record.id != record_id.to_string());
        stored.records.push(proto::Record { id: record_id.to_string(), change, envelope, tombstone: false });
    }

    /// Seals `plaintext` as this account's device, under the newest key.
    fn seal(&self, kind: Kind, object: Uuid, plaintext: &[u8]) -> Vec<u8> {
        let epoch = self.epoch();
        let header = EnvelopeHeader { kind, space_id: crypto_id(self.space_id), epoch, object_id: crypto_id(object), author_device_id: crypto_id(self.device_id) };
        self.device.seal_envelope(&header, &self.keys[&epoch], &frame(plaintext))
    }

    // ---------- Handing over ---------- //

    /// The task key this account's device would hand over: every epoch of the personal space.
    pub fn task_key(&self) -> TaskKey {
        let mut task_key = TaskKey::default();
        for (epoch, key) in &self.keys {
            task_key.insert(SpaceEpoch::new(crypto_id(self.space_id), *epoch), key.clone());
        }
        task_key
    }

    /// The scope tag for `task_id` with `scope`, under `task_key`.
    pub fn scope_tag(task_key: &TaskKey, task_id: Uuid, scope: &TaskScope) -> Vec<u8> {
        task_key.scope_tag(crypto_id(task_id), serde_json::to_string(scope).unwrap().as_bytes()).unwrap().to_vec()
    }

    /// The job the server would hand the runner `runner` (published as `runner_id`, with
    /// `key_id`) for `run_id` of `task_id`, with the sealed task key and scope tag given.
    pub fn job(&self, runner: &RunnerIdentity, runner_id: Uuid, key_id: [u8; 8], run_id: Uuid, task_id: Uuid, sealed_key: &[u8], scope_tag: &[u8]) -> Vec<u8> {
        let now = cilica_domain::now();
        let public = self.account.public_keys();
        let certificate = self.account.certify_device(crypto_id(self.account_id), crypto_id(self.device_id), &self.device.public_keys(), 1_700_000_000_000);
        let b64 = |bytes: &[u8]| serde_json::to_value(Bytes(bytes.to_vec())).unwrap();
        serde_json::to_vec(&json!({
            "v": 1,
            "server": "http://127.0.0.1:9",
            "token": "job-token",
            "runId": run_id, "taskId": task_id, "accountId": self.account_id, "spaceId": self.space_id,
            "runner": { "id": runner_id, "keyId": key_id.iter().map(|b| format!("{b:02x}")).collect::<String>(), "identity": b64(&*runner.to_bytes()) },
            "sealedKey": b64(sealed_key),
            "scopeTag": b64(scope_tag),
            "directory": {
                "account": { "signPk": b64(&public.sign.to_bytes()), "encPk": b64(&public.enc.to_bytes()) },
                "hasRecovery": true,
                "devices": [{
                    "id": self.device_id, "name": "Neo's MacBook", "platform": "macos",
                    "signPk": b64(&self.device.public_keys().sign.to_bytes()), "encPk": b64(&self.device.public_keys().enc.to_bytes()),
                    "certificate": b64(&certificate.signature()), "certifiedAtMs": 1_700_000_000_000u64,
                    "createdAt": now, "lastSeenAt": now,
                }],
                "removedDevices": [],
            },
            "model": "cilica-test",
        }))
        .unwrap()
    }

    /// The account's space as the server serves it to the runner.
    pub fn source(&self) -> Arc<dyn ReplicaSource> {
        Arc::new(FixtureSource { stored: Arc::clone(&self.stored), space_id: self.space_id })
    }

    /// Opens a result the runner wrote, as the owner's computer does.
    pub fn open_result(&self, runner: &RunnerPublicIdentity, runner_id: Uuid, run_id: Uuid, task_id: Uuid, sealed: &[u8]) -> Option<TaskResult> {
        TaskResult::open(sealed, runner, runner_id, self.space_id, run_id, task_id, &self.keys)
    }

    /// The epoch a sealed envelope says it is under.
    pub fn epoch_of(sealed: &[u8]) -> Option<u32> {
        Envelope::parse(sealed).ok().map(|envelope| envelope.header().epoch)
    }

    /// Opens a framed plaintext, for tests that look inside.
    pub fn unframe(framed: &[u8]) -> Option<Vec<u8>> {
        unframe(framed)
    }
}

// ---------- Serving ---------- //

/// The fixture's space, paged like the server pages it.
struct FixtureSource {
    stored: Arc<Mutex<Stored>>,
    space_id: Uuid,
}

impl ReplicaSource for FixtureSource {
    fn changes(&self, since: u64) -> BoxFuture<'_, SyncResult<proto::Changes>> {
        Box::pin(async move {
            let stored = self.stored.lock().unwrap().clone();
            let records = stored.records.into_iter().filter(|record| record.change > since).collect();
            let docs = stored
                .doc_changes
                .iter()
                .filter(|(_, change)| **change > since)
                .map(|(doc, change)| proto::DocHead { doc_id: doc.to_string(), seq: stored.docs[doc].len() as u64, snapshot_seq: 0, change: *change, deleted: false })
                .collect();
            Ok(proto::Changes { space_id: self.space_id.to_string(), records, docs, cursor: stored.change, more: false })
        })
    }

    fn doc_log(&self, doc: Uuid, after: u64) -> BoxFuture<'_, SyncResult<proto::DocLog>> {
        Box::pin(async move {
            let stored = self.stored.lock().unwrap();
            let updates = stored
                .docs
                .get(&doc)
                .map(|envelopes| envelopes.iter().enumerate().map(|(i, envelope)| proto::DocUpdate { seq: i as u64 + 1, envelope: envelope.clone() }).filter(|u| u.seq > after).collect())
                .unwrap_or_default();
            Ok(proto::DocLog { doc_id: doc.to_string(), snapshot: None, updates, more: false })
        })
    }
}
