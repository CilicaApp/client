//! Note bodies in a round (docs/proposals/server-plan.md §8, Documents): each note's Yjs
//! document has an append-only log of encrypted updates on the server, plus a snapshot that
//! folds the log's start in. This computer sends its own updates as they are queued, fetches the
//! log after what it applied, writes snapshots once a log grows long, and on its first sync sends
//! each note in full (or only what the server's copy lacks, when the server has one).

use std::collections::BTreeMap;

use cilica_crypto::Kind;
use cilica_domain::Id;
use cilica_notedoc::NoteDoc;
use cilica_store::sync::{DocState, OutboxUpdate, RemoteDoc};
use uuid::Uuid;

use super::worker::Worker;
use crate::error::{SyncError, SyncResult};
use crate::proto;

/// Largest sealed update the server takes in a log; bigger edits go up as a snapshot.
const MAX_UPDATE_BYTES: usize = 1024 * 1024 - 4096;
/// Updates in a log before the device that has caught up folds them into a snapshot.
const COMPACT_AFTER: i64 = 64;
/// Most notes sent in full per batch on a first sync.
const UPLOAD_BATCH: u32 = 50;
/// Most queued updates read per batch.
const OUTBOX_BATCH: u32 = 500;
/// Most notes per push.
const NOTES_PER_PUSH: usize = 100;

impl Worker {
    // ---------- Pulling ---------- //

    /// Takes in where a note body stands on the server and fetches what this computer lacks.
    pub(super) async fn receive_doc_head(&mut self, head: &proto::DocHead) -> SyncResult<()> {
        let Ok(note) = Id::parse_str(&head.doc_id) else { return Ok(()) };
        let mut doc = self.shared.db.sync_doc(note).await?.unwrap_or_else(|| DocState::new(note));
        if head.deleted {
            // The note's own record removes it here; the body is simply gone
            doc.deleted = true;
            return Ok(self.shared.db.sync_save_doc(&doc).await?);
        }
        doc.head_seq = doc.head_seq.max(i64::try_from(head.seq).unwrap_or(i64::MAX));
        doc.snapshot_seq = doc.snapshot_seq.max(i64::try_from(head.snapshot_seq).unwrap_or(i64::MAX));
        self.shared.db.sync_save_doc(&doc).await?;
        if doc.head_seq > doc.applied_seq {
            self.fetch_doc(&mut doc).await?;
        }
        Ok(())
    }

    /// Fetches bodies the server has more of than this computer applied: ones that arrived
    /// before their note, or whose download stopped half way.
    pub(super) async fn catch_up_docs(&mut self) -> SyncResult<()> {
        for mut doc in self.shared.db.sync_docs_behind().await? {
            self.fetch_doc(&mut doc).await?;
        }
        Ok(())
    }

    /// Reads a note's log after what this computer applied (its snapshot first when it is
    /// behind it), opens each update and merges them into the note.
    async fn fetch_doc(&mut self, doc: &mut DocState) -> SyncResult<()> {
        let id = Uuid::from_bytes(*doc.note_id.as_bytes());
        loop {
            let log = self.session.client.doc_log(self.caller(), id, u64::try_from(doc.applied_seq).unwrap_or(0)).await?;
            let (updates, last) = self.open_log(id, &log).await?;
            if last <= doc.applied_seq {
                return Ok(());
            }
            // A body that only exists because it came from the server has nothing of its own to upload
            if !doc.uploaded && self.shared.db.note_doc_state(doc.note_id).await?.is_none() {
                doc.uploaded = true;
            }
            self.busy();
            match self.shared.db.apply_remote_doc(doc.note_id, &updates).await? {
                // Its note hasn't arrived: leave the body for when it has
                RemoteDoc::MissingNote => return Ok(()),
                RemoteDoc::Changed { .. } => self.note_changed(doc.note_id),
                RemoteDoc::Unchanged => {}
            }
            doc.applied_seq = last;
            doc.head_seq = doc.head_seq.max(last);
            if let Some(snapshot) = &log.snapshot {
                doc.snapshot_seq = doc.snapshot_seq.max(i64::try_from(snapshot.seq).unwrap_or(0));
            }
            self.shared.db.sync_save_doc(doc).await?;
            if !log.more {
                return Ok(());
            }
        }
    }

    /// Opens a page of a log: the updates (snapshot first) and the newest seq it covers. Updates
    /// that don't verify are left out.
    async fn open_log(&mut self, id: Uuid, log: &proto::DocLog) -> SyncResult<(Vec<Vec<u8>>, i64)> {
        let mut updates = Vec::new();
        let mut last = 0i64;
        if let Some(snapshot) = &log.snapshot {
            if let Some(state) = self.open(&snapshot.envelope, Kind::DocumentSnapshot, id).await? {
                updates.push(state);
            }
            last = i64::try_from(snapshot.seq).unwrap_or(0);
        }
        for update in &log.updates {
            if let Some(update_bytes) = self.open(&update.envelope, Kind::DocumentUpdate, id).await? {
                updates.push(update_bytes);
            }
            last = last.max(i64::try_from(update.seq).unwrap_or(0));
        }
        Ok((updates, last))
    }

    /// Updates for an open note the socket delivered: applied at once when they follow on
    /// from what this computer has; otherwise the next pull fetches the gap.
    pub(super) async fn apply_live_updates(&mut self, note: Id, updates: Vec<proto::DocUpdate>) -> SyncResult<()> {
        let Some(mut doc) = self.shared.db.sync_doc(note).await? else { return Ok(()) };
        // This computer's own appends come back too: nothing new in those
        let updates: Vec<proto::DocUpdate> = updates.into_iter().filter(|u| i64::try_from(u.seq).unwrap_or(0) > doc.applied_seq).collect();
        let Some(first) = updates.iter().map(|u| i64::try_from(u.seq).unwrap_or(0)).min() else { return Ok(()) };
        if first != doc.applied_seq + 1 {
            self.shared.wake.notify_one();
            return Ok(());
        }
        let log = proto::DocLog { doc_id: note.to_string(), snapshot: None, updates, more: false };
        let (opened, last) = self.open_log(Uuid::from_bytes(*note.as_bytes()), &log).await?;
        if let RemoteDoc::Changed { .. } = self.shared.db.apply_remote_doc(note, &opened).await? {
            self.note_changed(note);
        }
        doc.applied_seq = last;
        doc.head_seq = doc.head_seq.max(last);
        Ok(self.shared.db.sync_save_doc(&doc).await?)
    }

    // ---------- First uploads ---------- //

    /// Sends notes this computer hasn't sent in full yet: everything when the server has nothing
    /// of the note, otherwise only what its copy lacks. A note both computers converted from the
    /// same Markdown merges into one copy instead of doubling, because the conversion makes the
    /// same items on both (`NoteDoc::import`) and the server's copy is taken in first.
    pub(super) async fn upload_docs(&mut self) -> SyncResult<()> {
        loop {
            let notes = self.shared.db.sync_docs_to_upload(UPLOAD_BATCH).await?;
            if notes.is_empty() {
                return Ok(());
            }
            for note in notes {
                self.upload_doc(note).await?;
            }
        }
    }

    /// Sends one note body in full, or what the server's copy lacks.
    async fn upload_doc(&mut self, note: Id) -> SyncResult<()> {
        let mut doc = self.shared.db.sync_doc(note).await?.unwrap_or_else(|| DocState::new(note));
        if doc.head_seq > doc.applied_seq {
            self.fetch_doc(&mut doc).await?;
        }

        // Updates queued before this point are covered by the state read after it
        let covered = self.shared.db.sync_outbox_last(note).await?;
        let Some(state) = self.shared.db.note_doc_state(note).await? else {
            doc.uploaded = true;
            return Ok(self.shared.db.sync_save_doc(&doc).await?);
        };
        let missing = if doc.head_seq == 0 {
            Some(state)
        } else {
            let server = self.server_copy(note).await?;
            missing_from(&state, &server).map_err(cilica_store::StoreError::from)?
        };

        // Send it, then mark the note uploaded and its queue covered
        if let Some(update) = missing {
            self.append(note, &mut doc, vec![update]).await?;
        }
        doc.uploaded = true;
        self.shared.db.sync_save_doc(&doc).await?;
        if let Some(covered) = covered {
            self.shared.db.sync_drop_outbox(note, covered).await?;
        }
        Ok(())
    }

    /// The server's copy of a note, read in full into a scratch document.
    async fn server_copy(&mut self, note: Id) -> SyncResult<NoteDoc> {
        let id = Uuid::from_bytes(*note.as_bytes());
        let server = NoteDoc::with_client_id(1);
        let mut after = 0u64;
        loop {
            let log = self.session.client.doc_log(self.caller(), id, after).await?;
            let (updates, last) = self.open_log(id, &log).await?;
            for update in updates {
                server.apply_update_v2(&update).map_err(cilica_store::StoreError::from)?;
            }
            after = u64::try_from(last).unwrap_or(after).max(after);
            if !log.more {
                return Ok(server);
            }
        }
    }

    // ---------- Pushing ---------- //

    /// Sends queued note-body updates, many notes per push. Updates for notes that are gone, or
    /// whose bodies the server deleted, are dropped; notes not yet sent in full wait for that.
    pub(super) async fn push_doc_updates(&mut self) -> SyncResult<()> {
        loop {
            let queued = self.shared.db.sync_outbox(OUTBOX_BATCH).await?;
            if queued.is_empty() {
                return Ok(());
            }

            // Group by note, oldest first, leaving notes that wait for their first upload
            let mut by_note: BTreeMap<Id, Vec<OutboxUpdate>> = BTreeMap::new();
            for update in queued {
                by_note.entry(update.note_id).or_default().push(update);
            }
            let mut ready = Vec::new();
            let mut waiting = 0;
            for (note, updates) in by_note {
                let doc = self.shared.db.sync_doc(note).await?;
                let last = updates.last().map_or(0, |u| u.seq);
                if doc.as_ref().is_some_and(|doc| doc.deleted) || self.shared.db.note_doc_state(note).await?.is_none() {
                    self.shared.db.sync_drop_outbox(note, last).await?;
                } else if doc.as_ref().is_some_and(|doc| doc.uploaded) {
                    ready.push((note, updates));
                } else {
                    waiting += 1;
                }
            }
            if ready.is_empty() {
                return if waiting > 0 { self.upload_docs().await } else { Ok(()) };
            }

            // Send in pushes of many notes each
            for chunk in ready.chunks(NOTES_PER_PUSH) {
                self.push_chunk(chunk).await?;
            }
        }
    }

    /// One push of several notes' queued updates.
    async fn push_chunk(&mut self, chunk: &[(Id, Vec<OutboxUpdate>)]) -> SyncResult<()> {
        let mut appends = Vec::new();
        let mut oversized = Vec::new();
        for (note, updates) in chunk {
            let id = Uuid::from_bytes(*note.as_bytes());
            let envelopes: Vec<Vec<u8>> = updates.iter().map(|u| self.keyring.seal(Kind::DocumentUpdate, id, &u.update)).collect();
            if envelopes.iter().any(|e| e.len() > MAX_UPDATE_BYTES) {
                oversized.push(*note);
                continue;
            }
            appends.push(proto::DocAppend { doc_id: note.to_string(), envelopes });
        }

        // An edit too big for the log goes up as a snapshot of the whole note
        for note in oversized {
            let mut doc = self.shared.db.sync_doc(note).await?.unwrap_or_else(|| DocState::new(note));
            let last = chunk.iter().find(|(n, _)| *n == note).and_then(|(_, u)| u.last()).map_or(0, |u| u.seq);
            if let Some(state) = self.shared.db.note_doc_state(note).await? {
                self.append(note, &mut doc, vec![state]).await?;
            }
            self.shared.db.sync_drop_outbox(note, last).await?;
        }
        if appends.is_empty() {
            return Ok(());
        }

        self.busy();
        let request = proto::PushRequest { space_id: self.keyring.space_id.to_string(), records: Vec::new(), docs: appends };
        let response = match self.session.client.push(self.caller(), &request).await {
            // A note deleted on the server since: find out which in the next pull
            Err(error) if error.has_code("doc_moved") => {
                self.shared.wake.notify_one();
                return self.push_one_by_one(chunk).await;
            }
            other => other?,
        };
        for result in response.docs {
            let Ok(note) = Id::parse_str(&result.doc_id) else { continue };
            let Some((_, updates)) = chunk.iter().find(|(n, _)| *n == note) else { continue };
            self.appended(note, &result).await?;
            if let Some(last) = updates.last() {
                self.shared.db.sync_drop_outbox(note, last.seq).await?;
            }
        }
        Ok(())
    }

    /// Pushes notes one at a time, so one deleted on the server doesn't hold up the rest.
    async fn push_one_by_one(&mut self, chunk: &[(Id, Vec<OutboxUpdate>)]) -> SyncResult<()> {
        for (note, updates) in chunk {
            let mut doc = self.shared.db.sync_doc(*note).await?.unwrap_or_else(|| DocState::new(*note));
            let plain: Vec<Vec<u8>> = updates.iter().map(|u| u.update.clone()).collect();
            match self.append(*note, &mut doc, plain).await {
                Err(error) if error.has_code("doc_moved") => {
                    doc.deleted = true;
                    self.shared.db.sync_save_doc(&doc).await?;
                }
                other => other?,
            }
            if let Some(last) = updates.last() {
                self.shared.db.sync_drop_outbox(*note, last.seq).await?;
            }
        }
        Ok(())
    }

    /// Appends updates to one note's log. One too big for the log is sent as a tiny update that
    /// creates the log, then a snapshot holding it.
    async fn append(&mut self, note: Id, doc: &mut DocState, updates: Vec<Vec<u8>>) -> SyncResult<()> {
        let id = Uuid::from_bytes(*note.as_bytes());
        let (small, large): (Vec<Vec<u8>>, Vec<Vec<u8>>) = updates.into_iter().partition(|u| self.keyring.seal(Kind::DocumentUpdate, id, u).len() <= MAX_UPDATE_BYTES);
        let mut envelopes: Vec<Vec<u8>> = small.iter().map(|u| self.keyring.seal(Kind::DocumentUpdate, id, u)).collect();
        if !large.is_empty() {
            envelopes.push(self.keyring.seal(Kind::DocumentUpdate, id, &NoteDoc::with_client_id(1).encode_state_v2()));
        }
        let request = proto::PushRequest { space_id: self.keyring.space_id.to_string(), records: Vec::new(), docs: vec![proto::DocAppend { doc_id: note.to_string(), envelopes }] };
        let response = self.session.client.push(self.caller(), &request).await?;
        let result = response.docs.into_iter().next().ok_or_else(|| SyncError::UnexpectedResponse { host: self.session.client.address().host() })?;
        self.appended(note, &result).await?;
        *doc = self.shared.db.sync_doc(note).await?.unwrap_or(*doc);

        // Whatever didn't fit goes in the snapshot, with everything else the note holds
        if !large.is_empty()
            && let Some(state) = self.shared.db.note_doc_state(note).await?
        {
            self.snapshot(note, i64::try_from(result.last_seq).unwrap_or(0), &state).await?;
        }
        Ok(())
    }

    /// Records an append the server accepted: this computer already holds those updates, so
    /// when they follow straight on from what it applied, they count as applied.
    async fn appended(&mut self, note: Id, result: &proto::DocAppendResult) -> SyncResult<()> {
        let mut doc = self.shared.db.sync_doc(note).await?.unwrap_or_else(|| DocState::new(note));
        let (first, last) = (i64::try_from(result.first_seq).unwrap_or(0), i64::try_from(result.last_seq).unwrap_or(0));
        if doc.applied_seq + 1 == first {
            doc.applied_seq = last;
        }
        doc.head_seq = doc.head_seq.max(last);
        Ok(self.shared.db.sync_save_doc(&doc).await?)
    }

    // ---------- Compaction ---------- //

    /// Folds long logs into snapshots: for notes this computer is fully caught up on and has
    /// nothing queued for, the whole document goes up as the snapshot at the newest seq.
    pub(super) async fn compact(&mut self) -> SyncResult<()> {
        for doc in self.shared.db.sync_docs_to_compact(COMPACT_AFTER).await? {
            if self.shared.db.sync_outbox_last(doc.note_id).await?.is_some() {
                continue;
            }
            let Some(state) = self.shared.db.note_doc_state(doc.note_id).await? else { continue };
            self.snapshot(doc.note_id, doc.applied_seq, &state).await?;
        }
        Ok(())
    }

    /// Uploads `state` as a note's snapshot at `seq`.
    async fn snapshot(&mut self, note: Id, seq: i64, state: &[u8]) -> SyncResult<()> {
        let id = Uuid::from_bytes(*note.as_bytes());
        let snapshot = proto::Snapshot { doc_id: note.to_string(), seq: u64::try_from(seq).unwrap_or(0), envelope: self.keyring.seal(Kind::DocumentSnapshot, id, state) };
        let ack = self.session.client.snapshot(self.caller(), &snapshot).await?;
        let mut doc = self.shared.db.sync_doc(note).await?.unwrap_or_else(|| DocState::new(note));
        doc.snapshot_seq = doc.snapshot_seq.max(i64::try_from(ack.seq).unwrap_or(0));
        Ok(self.shared.db.sync_save_doc(&doc).await?)
    }

    // ---------- Deleting ---------- //

    /// A note deleted for good here (its tombstone is on the server): delete its body there too.
    pub(super) async fn delete_doc(&mut self, note: Id) -> SyncResult<()> {
        let uploaded = self.shared.db.sync_doc(note).await?.is_some_and(|doc| doc.head_seq > 0 || doc.uploaded);
        if uploaded {
            self.session.client.delete_doc(self.caller(), Uuid::from_bytes(*note.as_bytes())).await?;
        }
        self.forget_doc(note).await
    }

    /// Stops tracking a note body that is gone.
    pub(super) async fn forget_doc(&mut self, note: Id) -> SyncResult<()> {
        let mut doc = self.shared.db.sync_doc(note).await?.unwrap_or_else(|| DocState::new(note));
        doc.deleted = true;
        self.shared.db.sync_save_doc(&doc).await?;
        if let Some(last) = self.shared.db.sync_outbox_last(note).await? {
            self.shared.db.sync_drop_outbox(note, last).await?;
        }
        Ok(())
    }
}

/// What a note's `state` (v2) holds that the server's copy lacks, as one v2 update, or `None`
/// when the server has all of it.
fn missing_from(state: &[u8], server: &NoteDoc) -> Result<Option<Vec<u8>>, cilica_notedoc::Error> {
    let local = NoteDoc::load(state, 1)?;
    let diff = local.encode_diff_v2(&server.state_vector())?;
    let scratch = NoteDoc::load(&server.encode_state_v2(), 1)?;
    let changes = scratch.track_changes()?;
    scratch.apply_update_v2(&diff)?;
    Ok(changes.any().then_some(diff))
}
