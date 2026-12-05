//! A fake Cilica server for the engine's tests: browser sign-in, `/me`, and the sync API with
//! the real server's rules (cilica-server `src/sync/sync.ts`): records compare-and-set on
//! `base_change`, append-only note logs with snapshots, change counters and paged changes, blob
//! uploads with confirmation, envelope headers checked against the request. It can be told to
//! refuse writes (402), run out of storage (507), ask for a pause (429 with `retry-after`) or be
//! down (503).

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use cilica_crypto::{Envelope, Kind};
use prost::Message;
use serde_json::json;
use uuid::Uuid;

use crate::proto;
use crate::testing::{MockServer, Reply, Request, capabilities, me};

/// The account every device signs in to.
pub const ACCOUNT: &str = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

/// One record as the server keeps it.
#[derive(Clone)]
pub struct StoredRecord {
    pub change: u64,
    pub envelope: Vec<u8>,
    pub tombstone: bool,
}

/// One note body's log.
#[derive(Default, Clone)]
pub struct StoredDoc {
    pub seq: u64,
    pub snapshot_seq: u64,
    pub snapshot: Option<Vec<u8>>,
    pub updates: Vec<(u64, Vec<u8>)>,
    pub change: u64,
    pub deleted: bool,
}

/// One blob.
pub struct StoredBlob {
    pub size: u64,
    pub bytes: Option<Vec<u8>>,
    pub stored: bool,
}

/// Everything the fake server keeps, and how it should misbehave.
#[derive(Default)]
pub struct State {
    pub url: String,
    pub space: Uuid,
    issued: u32,
    pub change: u64,
    pub records: BTreeMap<String, StoredRecord>,
    pub docs: BTreeMap<String, StoredDoc>,
    pub blobs: BTreeMap<String, StoredBlob>,
    /// Refuse writes: the plan doesn't include sync.
    pub sync_unavailable: bool,
    /// Refuse new blobs: storage is full.
    pub storage_full: bool,
    /// Every blob id an upload was started for, in order (retries included).
    pub blob_starts: Vec<String>,
    /// How many blob uploads arrived whole.
    pub blob_puts: u32,
    /// Answer this many blob uploads with 503, keeping nothing.
    pub failed_puts: u32,
    /// Answer this many confirmations with 503 without confirming.
    pub failed_confirmations: u32,
    /// Confirm this many blobs but answer 503, as if the answer was lost.
    pub lost_confirmations: u32,
    /// Answer this many pushes with 429 and `retry-after: 1`.
    pub busy_pushes: u32,
    /// Answer everything with 503.
    pub down: bool,
    /// When each push arrived.
    pub pushes: Vec<Instant>,
    /// Snapshots accepted.
    pub snapshots: u32,
}

/// The running fake server.
pub struct FakeSync {
    pub server: MockServer,
    state: Arc<Mutex<State>>,
}

impl FakeSync {
    /// Starts a server whose personal space is `space`.
    pub async fn start(space: Uuid) -> Self {
        let state = Arc::new(Mutex::new(State { space, ..State::default() }));
        let handler = Arc::clone(&state);
        let server = MockServer::start(move |request| handler.lock().unwrap().handle(request)).await;
        state.lock().unwrap().url = server.url.clone();
        Self { server, state }
    }

    /// The state, to inspect or change.
    pub fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }
}

impl State {
    /// Answers one request.
    fn handle(&mut self, request: &Request) -> Reply {
        let path = request.path.split('?').next().unwrap_or_default().to_string();
        let query = request.path.split_once('?').map(|(_, q)| q.to_string()).unwrap_or_default();
        let segments: Vec<&str> = path.trim_start_matches('/').split('/').collect();
        let method = request.method.as_str();
        if self.down {
            return error(503, "unavailable", "The server is restarting.");
        }

        // Signing in, and blob links (which carry their own signature)
        match (method, segments.as_slice()) {
            ("GET", [".well-known", "cilica"]) => return Reply::json(200, capabilities(1, 1)),
            ("POST", ["api", "auth", "desktop", "token"]) => {
                self.issued += 1;
                return Reply::json(200, json!({ "access_token": format!("token-{}", self.issued), "token_type": "Bearer" }));
            }
            ("PUT", ["blob-data", blob]) => return self.receive_blob(blob, &request.raw),
            ("GET", ["blob-data", blob]) => {
                return match self.blobs.get(*blob).and_then(|b| b.bytes.clone()) {
                    Some(bytes) => Reply::bytes(200, "application/octet-stream", bytes),
                    None => error(404, "not_found", "Not found."),
                };
            }
            _ => {}
        }
        if request.header("authorization").is_none_or(|h| !h.starts_with("Bearer token-")) {
            return error(401, "unauthorized", "Sign in to continue.");
        }
        if method == "GET" && segments == ["api", "v1", "me"] {
            let mut me = me();
            me["account"]["id"] = json!(ACCOUNT);
            me["entitlements"]["usage"] = json!({ "periodStart": "2026-11-01T00:00:00.000Z", "periodEnd": "2026-12-01T00:00:00.000Z", "aiCredits": 0, "transcriptionSeconds": 0, "storageBytes": 1234 });
            if self.sync_unavailable {
                me["entitlements"]["features"] = json!({ "sync": false });
            }
            return Reply::json(200, me);
        }

        // The sync API, as a registered device
        let Some(device) = request.header("x-cilica-device").and_then(|d| Uuid::parse_str(d).ok()) else {
            return error(403, "forbidden", "This device isn't set up for this account.");
        };
        match (method, segments.as_slice()) {
            ("POST", ["api", "v1", "realtime", "ticket"]) => error(503, "unavailable", "No live updates here."),
            ("POST", ["api", "v1", "sync", "push"]) => self.push(device, &request.raw),
            ("GET", ["api", "v1", "sync", "spaces", space, "changes"]) => self.changes(space, &query),
            ("GET", ["api", "v1", "sync", "docs", doc]) => self.doc_log(doc, &query),
            ("POST", ["api", "v1", "sync", "docs", doc, "snapshot"]) => self.snapshot(device, doc, &request.raw),
            ("DELETE", ["api", "v1", "sync", "docs", doc]) => self.delete_doc(doc),
            ("POST", ["api", "v1", "sync", "blobs"]) => self.start_blob(&request.raw),
            ("POST", ["api", "v1", "sync", "blobs", blob, "complete"]) => self.finish_blob(blob),
            ("GET", ["api", "v1", "sync", "blobs", blob]) => self.blob_ticket(blob),
            _ => error(404, "not_found", "Not found."),
        }
    }

    // ---------- Push ---------- //

    /// `POST /push`: records compare-and-set, document appends.
    fn push(&mut self, device: Uuid, body: &[u8]) -> Reply {
        self.pushes.push(Instant::now());
        if self.busy_pushes > 0 {
            self.busy_pushes -= 1;
            let mut reply = error(429, "rate_limited", "Too many requests. Wait a moment and try again.");
            reply.headers.push(("retry-after".into(), "1".into()));
            return reply;
        }
        if self.sync_unavailable {
            return error(402, "sync_unavailable", "Sync isn't included in this plan, so changes stay on your devices. You can still download everything.");
        }
        let Ok(request) = proto::PushRequest::decode(body) else {
            return error(400, "bad_request", "The request couldn't be read.");
        };
        if request.space_id != self.space.to_string() {
            return error(404, "not_found", "Not found.");
        }

        // Check every envelope first, as the server does
        for record in &request.records {
            if !self.envelope_ok(&record.envelope, Kind::Record, &record.id, device) {
                return error(400, "bad_envelope", "An encrypted item doesn't match.");
            }
        }
        for doc in &request.docs {
            if doc.envelopes.iter().any(|e| !self.envelope_ok(e, Kind::DocumentUpdate, &doc.doc_id, device)) {
                return error(400, "bad_envelope", "An encrypted item doesn't match.");
            }
            if self.docs.get(&doc.doc_id).is_some_and(|d| d.deleted) {
                return error(409, "doc_moved", "This note belongs to another space or was deleted. Sync and try again.");
            }
        }

        // Records: compare-and-set
        let mut records = Vec::new();
        for write in request.records {
            self.change += 1;
            let current = self.records.get(&write.id).cloned();
            if current.as_ref().map_or(0, |r| r.change) != write.base_change {
                let current = current.map_or(proto::Record { id: write.id.clone(), change: 0, envelope: Vec::new(), tombstone: true }, |r| proto::Record {
                    id: write.id.clone(),
                    change: r.change,
                    envelope: r.envelope,
                    tombstone: r.tombstone,
                });
                records.push(proto::RecordResult { id: write.id, outcome: Some(proto::record_result::Outcome::Current(current)) });
                continue;
            }
            self.records.insert(write.id.clone(), StoredRecord { change: self.change, envelope: write.envelope, tombstone: write.tombstone });
            records.push(proto::RecordResult { id: write.id, outcome: Some(proto::record_result::Outcome::Change(self.change)) });
        }

        // Documents: append
        let mut docs = Vec::new();
        for append in request.docs {
            self.change += 1;
            let doc = self.docs.entry(append.doc_id.clone()).or_default();
            let first = doc.seq + 1;
            for envelope in append.envelopes {
                doc.seq += 1;
                doc.updates.push((doc.seq, envelope));
            }
            doc.change = self.change;
            docs.push(proto::DocAppendResult { doc_id: append.doc_id, first_seq: first, last_seq: doc.seq });
        }
        protobuf(&proto::PushResponse { records, docs, change: self.change })
    }

    /// Whether an envelope's header matches what it arrives with.
    fn envelope_ok(&self, bytes: &[u8], kind: Kind, object: &str, device: Uuid) -> bool {
        let Ok(envelope) = Envelope::parse(bytes) else {
            return false;
        };
        let header = envelope.header();
        let id = |bytes: &[u8; 16]| Uuid::from_bytes(*bytes);
        header.kind == kind
            && id(header.space_id.as_bytes()) == self.space
            && id(header.object_id.as_bytes()).to_string() == object
            && id(header.author_device_id.as_bytes()) == device
    }

    // ---------- Pull ---------- //

    /// `GET /spaces/{space}/changes?since=&limit=`, paged as the server pages it.
    fn changes(&self, space: &str, query: &str) -> Reply {
        if space != self.space.to_string() {
            return error(404, "not_found", "Not found.");
        }
        let since = param(query, "since");
        let limit = param(query, "limit").clamp(1, 1000) as usize;
        let mut records: Vec<proto::Record> = self
            .records
            .iter()
            .filter(|(_, r)| r.change > since)
            .map(|(id, r)| proto::Record { id: id.clone(), change: r.change, envelope: r.envelope.clone(), tombstone: r.tombstone })
            .collect();
        records.sort_by_key(|r| r.change);
        records.truncate(limit);
        let mut docs: Vec<proto::DocHead> = self
            .docs
            .iter()
            .filter(|(_, d)| d.change > since)
            .map(|(id, d)| proto::DocHead { doc_id: id.clone(), seq: d.seq, snapshot_seq: d.snapshot_seq, change: d.change, deleted: d.deleted })
            .collect();
        docs.sort_by_key(|d| d.change);
        docs.truncate(limit);

        // Stop at the lowest change a full page reached
        let ends: Vec<u64> = [(records.len() == limit).then(|| records.last().unwrap().change), (docs.len() == limit).then(|| docs.last().unwrap().change)].into_iter().flatten().collect();
        let more = !ends.is_empty();
        let boundary = ends.into_iter().min().unwrap_or(u64::MAX);
        records.retain(|r| r.change <= boundary);
        docs.retain(|d| d.change <= boundary);
        let cursor = if more { boundary } else { since.max(self.change) };
        protobuf(&proto::Changes { space_id: space.into(), records, docs, cursor, more })
    }

    /// `GET /docs/{doc}?after=`.
    fn doc_log(&self, doc_id: &str, query: &str) -> Reply {
        let Some(doc) = self.docs.get(doc_id) else {
            return error(404, "not_found", "Not found.");
        };
        let after = param(query, "after");
        let (snapshot, from) = match &doc.snapshot {
            Some(envelope) if after < doc.snapshot_seq => (Some(proto::Snapshot { doc_id: doc_id.into(), seq: doc.snapshot_seq, envelope: envelope.clone() }), doc.snapshot_seq),
            _ => (None, after),
        };
        let page: Vec<proto::DocUpdate> = doc.updates.iter().filter(|(seq, _)| *seq > from).take(1001).map(|(seq, envelope)| proto::DocUpdate { seq: *seq, envelope: envelope.clone() }).collect();
        let more = page.len() > 1000;
        protobuf(&proto::DocLog { doc_id: doc_id.into(), snapshot, updates: page.into_iter().take(1000).collect(), more })
    }

    // ---------- Compaction and deletion ---------- //

    /// `POST /docs/{doc}/snapshot`.
    fn snapshot(&mut self, device: Uuid, doc_id: &str, body: &[u8]) -> Reply {
        let Ok(snapshot) = proto::Snapshot::decode(body) else {
            return error(400, "bad_request", "The request couldn't be read.");
        };
        if !self.envelope_ok(&snapshot.envelope, Kind::DocumentSnapshot, doc_id, device) {
            return error(400, "bad_envelope", "An encrypted item doesn't match.");
        }
        let Some(doc) = self.docs.get_mut(doc_id) else {
            return error(404, "not_found", "Not found.");
        };
        if snapshot.seq > doc.seq {
            return error(400, "bad_request", "The snapshot covers updates the server doesn't have.");
        }
        if snapshot.seq > doc.snapshot_seq {
            doc.snapshot_seq = snapshot.seq;
            doc.snapshot = Some(snapshot.envelope);
            doc.updates.retain(|(seq, _)| *seq > snapshot.seq);
            self.snapshots += 1;
        }
        protobuf(&proto::SnapshotAck { doc_id: doc_id.into(), seq: doc.snapshot_seq })
    }

    /// `DELETE /docs/{doc}`.
    fn delete_doc(&mut self, doc_id: &str) -> Reply {
        let Some(doc) = self.docs.get_mut(doc_id) else {
            return error(404, "not_found", "Not found.");
        };
        if !doc.deleted {
            self.change += 1;
            *doc = StoredDoc { deleted: true, change: self.change, seq: doc.seq, ..StoredDoc::default() };
        }
        Reply::with_header(204, "x-done", "1")
    }

    // ---------- Blobs ---------- //

    /// `POST /blobs`: a ticket to this server's own blob link.
    fn start_blob(&mut self, body: &[u8]) -> Reply {
        if self.sync_unavailable {
            return error(402, "sync_unavailable", "Sync isn't included in this plan.");
        }
        if self.storage_full {
            return error(507, "storage_full", "Your storage is full, so new files won't sync until you make room or upgrade. Text keeps syncing.");
        }
        let Ok(upload) = proto::BlobUpload::decode(body) else {
            return error(400, "bad_request", "The request couldn't be read.");
        };
        self.blob_starts.push(upload.blob_id.clone());

        // A retry keeps its reservation; a stored blob or a different size is refused
        match self.blobs.get(&upload.blob_id) {
            Some(existing) if existing.stored => return error(409, "blob_exists", "That file is already uploaded."),
            Some(existing) if existing.size != upload.size => return error(409, "blob_changed", "That file changed since its upload started."),
            Some(_) => {}
            None => {
                self.blobs.insert(upload.blob_id.clone(), StoredBlob { size: upload.size, bytes: None, stored: false });
            }
        }
        let ticket = proto::BlobTicket { blob_id: upload.blob_id.clone(), url: format!("/blob-data/{}", upload.blob_id), method: "PUT".into(), headers: Default::default(), size: upload.size };
        let mut reply = protobuf(&ticket);
        reply.status = 201;
        reply
    }

    /// `PUT /blob-data/{blob}`: no larger than declared, and never replacing bytes that arrived.
    fn receive_blob(&mut self, blob: &str, bytes: &[u8]) -> Reply {
        if self.failed_puts > 0 {
            self.failed_puts -= 1;
            return error(503, "unavailable", "The server is restarting.");
        }
        let Some(stored) = self.blobs.get_mut(blob) else {
            return error(403, "forbidden", "This upload link has expired.");
        };
        if bytes.len() as u64 > stored.size {
            return error(413, "too_large", "The file is larger than declared.");
        }
        if stored.bytes.is_some() {
            return error(409, "blob_exists", "That file is already uploaded. Confirm the upload instead.");
        }
        self.blob_puts += 1;
        stored.bytes = Some(bytes.to_vec());
        Reply::with_header(204, "x-done", "1")
    }

    /// `POST /blobs/{blob}/complete`.
    fn finish_blob(&mut self, blob: &str) -> Reply {
        if self.failed_confirmations > 0 {
            self.failed_confirmations -= 1;
            return error(503, "unavailable", "The server is restarting.");
        }
        match self.blobs.get_mut(blob) {
            Some(stored) if stored.bytes.is_some() => {
                stored.stored = true;
                if self.lost_confirmations > 0 {
                    self.lost_confirmations -= 1;
                    return error(503, "unavailable", "The server is restarting.");
                }
                Reply::with_header(204, "x-done", "1")
            }
            Some(_) => error(409, "blob_missing", "The file hasn't finished uploading. Try again."),
            None => error(404, "not_found", "Not found."),
        }
    }

    /// `GET /blobs/{blob}`: where to download it.
    fn blob_ticket(&self, blob: &str) -> Reply {
        match self.blobs.get(blob) {
            Some(stored) if stored.stored => protobuf(&proto::BlobTicket { blob_id: blob.into(), url: format!("{}/blob-data/{blob}", self.url), method: "GET".into(), headers: Default::default(), size: stored.size }),
            _ => error(404, "not_found", "Not found."),
        }
    }
}

/// A protobuf reply.
fn protobuf(message: &impl Message) -> Reply {
    Reply::bytes(200, "application/x-protobuf", message.encode_to_vec())
}

/// An API error reply.
fn error(status: u16, code: &str, message: &str) -> Reply {
    Reply::json(status, json!({ "error": { "code": code, "message": message, "requestId": "r" } }))
}

/// A number from the query string, 0 when absent.
fn param(query: &str, name: &str) -> u64 {
    query.split('&').filter_map(|pair| pair.split_once('=')).find(|(key, _)| *key == name).and_then(|(_, value)| value.parse().ok()).unwrap_or(0)
}
