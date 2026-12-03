//! Records in a round: recording local changes, pulling the space's changes, writing merged
//! records into their tables, and pushing with compare-and-set (merge and retry on conflict).

use std::collections::BTreeMap;

use cilica_crypto::Kind;
use cilica_domain::{AppEvent, DataScope, Id};
use cilica_store::sync::{Applied, RemoteRow, StoredRecord};
use uuid::Uuid;

use super::record::{Payload, RecordState};
use super::worker::{BATCH, Worker};
use crate::error::{SyncError, SyncResult};
use crate::proto;

/// Most changes asked for per pull.
const PAGE: u32 = 500;
/// Rounds of merge-and-retry before leaving conflicts for the next round.
const CAS_ATTEMPTS: usize = 5;

impl Worker {
    // ---------- Local changes ---------- //

    /// Turns the store's change feed into record states: fields that moved get new clocks,
    /// rows that went become deletes, and each changed record is marked to send.
    pub(super) async fn capture(&mut self) -> SyncResult<()> {
        loop {
            let changes = self.shared.db.sync_changes(BATCH).await?;
            let Some(last) = changes.last().map(|change| change.seq) else { return Ok(()) };
            let mut seen = std::collections::BTreeSet::new();
            for change in changes {
                if !seen.insert((change.collection.clone(), change.local_id.clone())) {
                    continue;
                }
                let row = self.shared.db.sync_read_local(&change.collection, &change.local_id).await?;
                let stored = self.shared.db.sync_record(&change.collection, &change.local_id).await?;
                let mut state = stored.as_ref().map(|record| RecordState::parse(&record.state)).unwrap_or_default();
                if stored.is_none() && row.is_none() {
                    continue;
                }
                let changed = state.capture(row, &self.clock);
                let record = StoredRecord {
                    record_id: stored.as_ref().map_or_else(|| self.keyring.record_id(&change.collection, &change.local_id).to_string(), |r| r.record_id.clone()),
                    collection: change.collection,
                    local_id: change.local_id,
                    change: stored.as_ref().map_or(0, |r| r.change),
                    dirty: stored.as_ref().is_some_and(|r| r.dirty) || changed,
                    pending: state.needs_writing(),
                    state: state.to_json(),
                };
                self.shared.db.sync_save_record(&record).await?;
            }
            self.shared.db.sync_drop_changes(last).await?;
        }
    }

    // ---------- Pulling ---------- //

    /// Reads what changed in the personal space since the cursor, page by page: records are
    /// merged and written here, note bodies fetched.
    pub(super) async fn pull(&mut self) -> SyncResult<()> {
        let space = self.keyring.space_id;
        loop {
            let since = u64::try_from(self.shared.db.sync_cursor(&space.to_string()).await?).unwrap_or(0);
            let changes = self.session.client.changes(self.caller(), space, since, PAGE).await?;
            self.progress(changes.records.len() + changes.docs.len());
            for record in &changes.records {
                self.receive_record(record).await?;
            }
            self.apply_pending().await?;
            for head in &changes.docs {
                self.receive_doc_head(head).await?;
            }
            self.shared.db.sync_set_cursor(&space.to_string(), i64::try_from(changes.cursor).unwrap_or(i64::MAX)).await?;
            if !changes.more {
                return Ok(());
            }
        }
    }

    /// Merges one record from the server into what this computer has. Returns whether it changed
    /// anything here.
    async fn receive_record(&mut self, record: &proto::Record) -> SyncResult<()> {
        let stored = self.shared.db.sync_record_by_id(&record.id).await?;
        let change = i64::try_from(record.change).unwrap_or(i64::MAX);
        if stored.as_ref().is_some_and(|stored| stored.change >= change) {
            return Ok(());
        }
        let Some(payload) = self.open_record(&record.id, &record.envelope).await? else { return Ok(()) };
        self.merge_record(stored, payload, change).await
    }

    /// Opens a record envelope and checks the record is the one its id says.
    async fn open_record(&mut self, record_id: &str, envelope: &[u8]) -> SyncResult<Option<Payload>> {
        let Ok(id) = Uuid::parse_str(record_id) else { return Ok(None) };
        let Some(plaintext) = self.open(envelope, Kind::Record, id).await? else { return Ok(None) };
        let Ok(payload) = serde_json::from_slice::<Payload>(&plaintext) else { return Ok(None) };
        if !payload.is_supported() || self.keyring.record_id(&payload.collection, &payload.id) != id {
            tracing::warn!("a record didn't match its id; left out");
            return Ok(None);
        }
        Ok(Some(payload))
    }

    /// Merges `payload` (at server `change`) into the stored record and saves it to write here.
    async fn merge_record(&mut self, stored: Option<StoredRecord>, payload: Payload, change: i64) -> SyncResult<()> {
        let mut state = stored.as_ref().map(|record| RecordState::parse(&record.state)).unwrap_or_default();
        state.merge(&payload, &self.clock);
        let record = StoredRecord {
            record_id: self.keyring.record_id(&payload.collection, &payload.id).to_string(),
            dirty: !state.same_as(&payload),
            pending: state.needs_writing(),
            state: state.to_json(),
            collection: payload.collection,
            local_id: payload.id,
            change,
        };
        self.shared.db.sync_save_record(&record).await?;
        Ok(())
    }

    /// Writes merged records that this computer's rows don't hold yet. Records whose note or
    /// person hasn't arrived wait for it; ones with a local change not yet recorded wait for the
    /// next capture. Tells the UI what changed.
    pub(super) async fn apply_pending(&mut self) -> SyncResult<()> {
        let pending = self.shared.db.sync_pending_records().await?;
        if pending.is_empty() {
            return Ok(());
        }
        let states: Vec<RecordState> = pending.iter().map(|record| RecordState::parse(&record.state)).collect();
        let mut rows: Vec<RemoteRow> =
            pending.iter().zip(&states).map(|(record, state)| RemoteRow { collection: record.collection.clone(), local_id: record.local_id.clone(), fields: state.values() }).collect();

        // A shared note's own fields come from its shared space; the personal record only places it
        for row in &mut rows {
            if row.collection == "note"
                && let Ok(note) = Id::parse_str(&row.local_id)
                && self.shared.db.share_for_note(note).await?.is_some()
            {
                row.fields = row.fields.as_ref().map(cilica_store::sync::personal_note_fields);
            }
        }
        let report = self.shared.db.sync_apply(&rows).await?;

        // Settle each record
        let mut deleted_notes = Vec::new();
        for ((record, mut state), outcome) in pending.into_iter().zip(states).zip(&report.outcomes) {
            match outcome {
                Applied::Done | Applied::Skipped => {
                    if record.collection == "note" && state.deleted.is_some() {
                        deleted_notes.push(record.local_id.clone());
                    }
                    state.written();
                    self.shared.db.sync_save_record(&StoredRecord { pending: false, state: state.to_json(), ..record }).await?;
                }
                Applied::Deferred | Applied::Busy => {}
            }
        }

        // Tell the UI, once per batch
        if !report.scopes.is_empty() {
            let note_id = match report.notes.as_slice() {
                [one] => Some(*one),
                _ => None,
            };
            self.shared.events.emit(AppEvent::DataChanged { scopes: report.scopes.clone(), note_id });
        }
        if report.settings_changed {
            let settings = self.shared.db.get_settings().await?;
            self.shared.events.emit(AppEvent::SettingsChanged { settings });
        }
        for note in deleted_notes {
            if let Ok(id) = Id::parse_str(&note) {
                self.forget_doc(id).await?;
            }
        }
        Ok(())
    }

    // ---------- Pushing ---------- //

    /// Sends records with local changes, compare-and-set on the version each was based on. A
    /// record someone else wrote first comes back as it is now: it is merged, written here and
    /// sent again. Records deleted before they ever reached the server are just forgotten.
    pub(super) async fn push_records(&mut self) -> SyncResult<()> {
        for _ in 0..CAS_ATTEMPTS {
            let dirty = self.shared.db.sync_dirty_records(BATCH).await?;
            if dirty.is_empty() {
                return Ok(());
            }

            // Seal each record
            let mut writes = Vec::new();
            let mut sent: BTreeMap<String, (StoredRecord, RecordState)> = BTreeMap::new();
            for record in dirty {
                let state = RecordState::parse(&record.state);
                if record.change == 0 && state.deleted.is_some() {
                    self.shared.db.sync_forget_record(&record.record_id).await?;
                    continue;
                }
                let Ok(id) = Uuid::parse_str(&record.record_id) else { continue };
                let payload = serde_json::to_vec(&state.payload(&record.collection, &record.local_id)).map_err(|_| SyncError::UnexpectedResponse { host: self.session.client.address().host() })?;
                writes.push(proto::RecordWrite {
                    id: record.record_id.clone(),
                    base_change: u64::try_from(record.change).unwrap_or(0),
                    envelope: self.keyring.seal(Kind::Record, id, &payload),
                    tombstone: state.deleted.is_some(),
                });
                sent.insert(record.record_id.clone(), (record, state));
            }
            if writes.is_empty() {
                continue;
            }

            // Push, then settle each answer
            self.busy();
            let request = proto::PushRequest { space_id: self.keyring.space_id.to_string(), records: writes, docs: Vec::new() };
            let response = self.session.client.push(self.caller(), &request).await?;
            let mut conflicts = 0;
            for result in response.records {
                let Some((record, state)) = sent.remove(&result.id) else { continue };
                match result.outcome {
                    Some(proto::record_result::Outcome::Change(change)) => {
                        let deleted_note = record.collection == "note" && state.deleted.is_some();
                        let local_id = record.local_id.clone();
                        let change = i64::try_from(change).unwrap_or(i64::MAX);
                        self.shared.db.sync_save_record(&StoredRecord { change, dirty: false, ..record }).await?;
                        if deleted_note && let Ok(note) = Id::parse_str(&local_id) {
                            self.delete_doc(note).await?;
                        }
                    }
                    Some(proto::record_result::Outcome::Current(current)) => {
                        conflicts += 1;
                        self.settle_conflict(record, current).await?;
                    }
                    None => {}
                }
            }
            if conflicts == 0 && sent.is_empty() {
                continue;
            }
            self.apply_pending().await?;
        }
        Ok(())
    }

    /// Another device wrote a record first: merge its version and send ours again on top of it.
    async fn settle_conflict(&mut self, record: StoredRecord, current: proto::Record) -> SyncResult<()> {
        let change = i64::try_from(current.change).unwrap_or(i64::MAX);
        // The server has no such record (it was never stored, or we were wrong): send it as new
        if current.change == 0 || current.envelope.is_empty() {
            self.shared.db.sync_save_record(&StoredRecord { change: 0, ..record }).await?;
            return Ok(());
        }
        match self.open_record(&record.record_id, &current.envelope).await? {
            Some(payload) => self.merge_record(Some(record), payload, change).await,
            // Theirs can't be read: build on it anyway, so ours goes in
            None => self.shared.db.sync_save_record(&StoredRecord { change, ..record }).await.map_err(Into::into),
        }
    }

    /// Notes that changed, for the editor and lists.
    pub(super) fn note_changed(&self, note: Id) {
        self.shared.events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Notes], note_id: Some(note) });
    }
}
