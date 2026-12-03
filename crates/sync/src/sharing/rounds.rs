//! Rounds of shared-space sync: what's shared with the account, each space's changes in and this
//! computer's edits out, and the owner's duties (keys for members waiting, new keys owed).

use std::sync::Arc;

use cilica_crypto::Kind;
use cilica_domain::{AppEvent, DataScope, Events, Id, ToastKind, ToastRequest};
use cilica_store::Db;
use cilica_store::sync::{DocState, NoteShare, RemoteDoc, RemoteRow, SharedDoc, SharedRecord, TranscriptLine, shared_note_fields};
use serde_json::Value;
use uuid::Uuid;

use super::space::{Space, Unopened};
use super::{Rotation, Sharing, owner_grant, unverified};
use crate::account::Session;
use crate::connection::Caller;
use crate::engine::{Clock, Payload, RecordState};
use crate::error::{SyncError, SyncResult};
use crate::keys::Identity;
use crate::proto;

/// The shared note record's collection, and the transcript's (crypto.md §14 v2).
const NOTE: &str = "note";
const TRANSCRIPT: &str = "transcript";

impl Sharing {
    // ---------- Rounds ---------- //

    /// One full round: what's shared, each space in and out, then the owner's duties.
    pub(super) async fn round(self: &Arc<Self>) -> SyncResult<()> {
        let _op = self.op.lock().await;
        let session = self.session().await?;
        let identity = self.keys.unlocked()?;
        let me = identity.account_id.to_string();
        let caller = Caller::device(&session.token, identity.device_id);

        // What's shared with the account; spaces gone from the list lost their access
        let listed = session.client.shares(caller).await?.shared;
        let known = self.db.shared_spaces().await?;
        for share in &known {
            if !listed.iter().any(|row| row.space_id.to_string() == share.space_id) {
                let space = Uuid::parse_str(&share.space_id).map_err(|_| SyncError::NotShared)?;
                match share.note_id {
                    // This account stopped sharing it (on another computer): it's an own note again
                    Some(note) if share.owner_id == me => self.back_to_personal(space, note).await?,
                    // Someone else's note: removed, or they stopped sharing it, so the copy here goes
                    _ => self.forget(share, true).await?,
                }
                self.changed(share.note_id);
            }
        }
        for row in &listed {
            let previous = known.iter().find(|share| share.space_id == row.space_id.to_string());
            let share = NoteShare {
                space_id: row.space_id.to_string(),
                note_id: previous.and_then(|share| share.note_id),
                role: row.role,
                owner_id: row.owner_id.clone(),
                owner_name: row.owner_name.clone().unwrap_or_default(),
                waiting: !row.has_key,
                shared_at: row.created_at,
            };
            if previous != Some(&share) {
                self.db.save_share(&share).await?;
                self.changed(share.note_id);
            }
        }

        // Each space with a key: in, then out
        for row in listed.iter().filter(|row| row.has_key) {
            let space = match self.space(&session, &identity, row.space_id).await {
                Ok(Some(space)) => space,
                Ok(None) => continue,
                Err(error) => {
                    tracing::debug!(code = ?error.code(), "a shared note couldn't be opened this round");
                    continue;
                }
            };
            self.pull(&session, &identity, &space).await?;
            self.push(&session, &identity, &space).await?;
        }

        // The owner's computer: keys for members waiting, new keys owed
        if listed.iter().any(|row| row.owner_id == me) {
            self.owner_duties(&session, &identity).await?;
        }
        self.resubscribe();
        Ok(())
    }

    /// Between full rounds: sends what changed in shared notes here.
    pub(super) async fn push_edits(self: &Arc<Self>) -> SyncResult<()> {
        let spaces: Vec<Arc<Space>> = self.state().spaces.values().cloned().collect();
        if spaces.is_empty() {
            return Ok(());
        }
        let _op = self.op.lock().await;
        let session = self.session().await?;
        let identity = self.keys.unlocked()?;
        for space in spaces {
            self.push(&session, &identity, &space).await?;
        }
        Ok(())
    }

    /// A space's runtime, loaded fresh each full round so new members and guests are known before
    /// their envelopes are checked.
    async fn space(&self, session: &Session, identity: &Identity, id: Uuid) -> SyncResult<Option<Arc<Space>>> {
        let Some(space) = self.load_space(session, identity, id).await? else {
            self.state().spaces.remove(&id);
            return Ok(None);
        };
        let space = Arc::new(space);
        self.state().spaces.insert(id, Arc::clone(&space));
        Ok(Some(space))
    }

    // ---------- Pulling ---------- //

    /// Reads what changed in a space since its cursor: the note's record and transcript, then its
    /// body. A body that waited last round, on someone or a key this computer didn't know yet, is
    /// read again first. A note that arrives here for the first time is linked to its space.
    async fn pull(&self, session: &Session, identity: &Identity, space: &Space) -> SyncResult<()> {
        let caller = Caller::device(&session.token, identity.device_id);
        let key = space.id.to_string();
        let held = self.db.shared_spaces().await?.into_iter().find(|share| share.space_id == key).and_then(|share| share.note_id);
        if let Some(note) = held
            && let Some(mut doc) = self.db.shared_doc(note).await?
            && doc.head_seq > doc.applied_seq
        {
            self.fetch_doc(session, identity, space, &mut doc).await?;
        }
        loop {
            let since = u64::try_from(self.db.sync_cursor(&key).await?).unwrap_or(0);
            let changes = session.client.changes(caller, space.id, since, 500).await?;
            for record in &changes.records {
                self.receive_record(identity, space, record).await?;
            }
            for head in &changes.docs {
                self.receive_doc(session, identity, space, head).await?;
            }
            self.db.sync_set_cursor(&key, i64::try_from(changes.cursor).unwrap_or(i64::MAX)).await?;
            if !changes.more {
                return Ok(());
            }
        }
    }

    /// Merges one record and writes it here: the note's own fields, or its transcript.
    async fn receive_record(&self, identity: &Identity, space: &Space, record: &proto::Record) -> SyncResult<()> {
        let Ok(id) = Uuid::parse_str(&record.id) else { return Ok(()) };
        let Ok((_, plaintext)) = space.open(&record.envelope, Kind::Record, id) else {
            tracing::warn!("a shared record didn't verify as written by an editor; left out");
            return Ok(());
        };
        let Ok(payload) = serde_json::from_slice::<Payload>(&plaintext) else { return Ok(()) };
        if !payload.is_supported() || space.record_id(&payload.collection, &payload.id)? != id {
            return Ok(());
        }
        let Ok(note) = Id::parse_str(&payload.id) else { return Ok(()) };
        if holds_another(&self.db, space.id, note).await? {
            return Ok(());
        }

        // Merge into what's kept here
        let clock = self.clock(identity).await?;
        let stored = self.db.shared_record(&space.id.to_string(), &payload.collection, &payload.id).await?;
        let mut state = stored.as_ref().map(|r| RecordState::parse(&r.state)).unwrap_or_default();
        state.merge(&payload, &clock);
        self.db
            .save_shared_record(&SharedRecord {
                space_id: space.id.to_string(),
                record_id: id.to_string(),
                collection: payload.collection.clone(),
                local_id: payload.id.clone(),
                change: i64::try_from(record.change).unwrap_or(i64::MAX),
                state: state.to_json(),
                dirty: stored.is_some_and(|r| r.dirty) && !state.same_as(&payload),
            })
            .await?;

        // Write it into the note here
        match payload.collection.as_str() {
            NOTE => {
                let fields = state.values().map(|fields| shared_note_fields(&fields));
                let report = self.db.sync_apply(&[RemoteRow { collection: NOTE.into(), local_id: payload.id.clone(), fields }]).await?;
                self.link_note(space, note).await?;
                if !report.scopes.is_empty() {
                    self.events.emit(AppEvent::DataChanged { scopes: report.scopes, note_id: Some(note) });
                }
            }
            TRANSCRIPT if space.roster.owner() != Some(identity.account_id.to_string()) => {
                let lines: Vec<TranscriptLine> = state.values().and_then(|fields| fields.get("lines").cloned()).and_then(|lines| serde_json::from_value(lines).ok()).unwrap_or_default();
                if self.db.get_note(note).await.is_ok() && self.db.write_shared_transcript(note, &lines).await? {
                    self.events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Transcript], note_id: Some(note) });
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Takes in where a shared body stands and fetches what this computer lacks.
    async fn receive_doc(&self, session: &Session, identity: &Identity, space: &Space, head: &proto::DocHead) -> SyncResult<()> {
        let Ok(note) = Id::parse_str(&head.doc_id) else { return Ok(()) };
        if head.deleted || holds_another(&self.db, space.id, note).await? {
            return Ok(());
        }
        let mut doc = self.db.shared_doc(note).await?.unwrap_or(SharedDoc { note_id: note, space_id: space.id.to_string(), applied_seq: 0, head_seq: 0, uploaded: false });
        doc.head_seq = doc.head_seq.max(i64::try_from(head.seq).unwrap_or(i64::MAX));
        self.db.save_shared_doc(&doc).await?;
        self.link_note(space, note).await?;
        self.fetch_doc(session, identity, space, &mut doc).await
    }

    /// Reads a shared body's log after what this computer applied and merges it into the note,
    /// up to the first update that may open once the roster is loaded again (the next round).
    pub(super) async fn fetch_doc(&self, session: &Session, identity: &Identity, space: &Space, doc: &mut SharedDoc) -> SyncResult<()> {
        let caller = Caller::device(&session.token, identity.device_id);
        let object = Uuid::from_bytes(*doc.note_id.as_bytes());
        while doc.head_seq > doc.applied_seq {
            let log = session.client.doc_log(caller, object, u64::try_from(doc.applied_seq).unwrap_or(0)).await?;
            let read = LogRead::of(space, object, &log, doc.applied_seq);
            if read.waiting {
                tracing::info!("a shared note update waits until this computer knows who wrote it");
            }
            if read.through <= doc.applied_seq {
                return Ok(());
            }
            match self.db.apply_remote_doc(doc.note_id, &read.updates).await? {
                RemoteDoc::MissingNote => return Ok(()),
                RemoteDoc::Changed { .. } => self.events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Notes], note_id: Some(doc.note_id) }),
                RemoteDoc::Unchanged => {}
            }
            doc.applied_seq = read.through;
            self.db.save_shared_doc(doc).await?;
            if read.waiting || !log.more {
                break;
            }
        }
        Ok(())
    }

    /// Notes which note a space holds, once it's here.
    async fn link_note(&self, space: &Space, note: Id) -> SyncResult<()> {
        let Some(mut share) = self.db.shared_spaces().await?.into_iter().find(|share| share.space_id == space.id.to_string()) else { return Ok(()) };
        if share.note_id == Some(note) || self.db.get_note(note).await.is_err() {
            return Ok(());
        }
        share.note_id = Some(note);
        self.db.save_share(&share).await?;
        self.db.note_left_personal(note).await?;
        self.changed(Some(note));
        Ok(())
    }

    // ---------- Pushing ---------- //

    /// Sends this computer's edits to a shared note: its own fields, its transcript (the owner),
    /// and its body's queued updates. Viewers send nothing.
    async fn push(&self, session: &Session, identity: &Identity, space: &Space) -> SyncResult<()> {
        let Some(role) = space.role(identity.account_id) else { return Ok(()) };
        if role < cilica_crypto::Role::Editor {
            return Ok(());
        }
        let Some(note) = self.db.shared_spaces().await?.into_iter().find(|share| share.space_id == space.id.to_string()).and_then(|share| share.note_id) else { return Ok(()) };
        if self.db.get_note(note).await.is_err() {
            return Ok(());
        }
        let caller = Caller::device(&session.token, identity.device_id);
        let object = Uuid::from_bytes(*note.as_bytes());

        // The body's queued updates, appended
        let queued = self.db.note_outbox(note).await?;
        if let Some(&(last, _)) = queued.last() {
            let envelopes = queued.iter().map(|(_, update)| space.seal(identity, Kind::DocumentUpdate, object, update)).collect();
            let request = proto::PushRequest { space_id: space.id.to_string(), records: Vec::new(), docs: vec![proto::DocAppend { doc_id: note.to_string(), envelopes }] };
            let response = session.client.push(caller, &request).await?;
            self.db.sync_drop_outbox(note, last).await?;
            if let Some(appended) = response.docs.first() {
                let mut doc = self.db.shared_doc(note).await?.unwrap_or(SharedDoc { note_id: note, space_id: space.id.to_string(), applied_seq: 0, head_seq: 0, uploaded: true });
                // Our own updates are already here; nobody else's came in between when they follow on
                if doc.applied_seq + 1 == i64::try_from(appended.first_seq).unwrap_or(0) {
                    doc.applied_seq = i64::try_from(appended.last_seq).unwrap_or(doc.applied_seq);
                }
                doc.head_seq = doc.head_seq.max(i64::try_from(appended.last_seq).unwrap_or(0));
                self.db.save_shared_doc(&doc).await?;
            }
        }

        // The note's own fields, and its transcript from the owner
        let row = self.db.sync_read_local(NOTE, &note.to_string()).await?.map(|mut row| {
            row.fields = shared_note_fields(&row.fields);
            row
        });
        self.push_record(session, identity, space, NOTE, note, row).await?;
        if role == cilica_crypto::Role::Owner {
            let lines = self.db.shared_transcript(note).await?;
            if !lines.is_empty() {
                let mut fields = cilica_store::sync::Fields::new();
                fields.insert("lines".into(), serde_json::to_value(lines).unwrap_or(Value::Null));
                let row = cilica_store::sync::LocalRow { fields, stamp: None, defaults: None };
                self.push_record(session, identity, space, TRANSCRIPT, note, Some(row)).await?;
            }
        }
        Ok(())
    }

    /// Captures a record's fields and sends them when they changed, compare-and-set on the
    /// version this computer last had (a conflict is merged on the next pull and sent again).
    async fn push_record(&self, session: &Session, identity: &Identity, space: &Space, collection: &str, note: Id, row: Option<cilica_store::sync::LocalRow>) -> SyncResult<()> {
        let clock = self.clock(identity).await?;
        let stored = self.db.shared_record(&space.id.to_string(), collection, &note.to_string()).await?;
        let mut state = stored.as_ref().map(|r| RecordState::parse(&r.state)).unwrap_or_default();
        let changed = state.capture(row, &clock);
        let dirty = changed || stored.as_ref().is_some_and(|r| r.dirty);
        let record_id = space.record_id(collection, &note.to_string())?;
        let mut record = SharedRecord { space_id: space.id.to_string(), record_id: record_id.to_string(), collection: collection.into(), local_id: note.to_string(), change: stored.as_ref().map_or(0, |r| r.change), state: state.to_json(), dirty };
        if !dirty {
            return Ok(());
        }
        self.db.save_shared_record(&record).await?;

        // Seal and send
        let payload = serde_json::to_vec(&state.payload(collection, &note.to_string())).map_err(|_| unverified(session))?;
        let write = proto::RecordWrite { id: record.record_id.clone(), base_change: u64::try_from(record.change).unwrap_or(0), envelope: space.seal(identity, Kind::Record, record_id, &payload), tombstone: false };
        let request = proto::PushRequest { space_id: space.id.to_string(), records: vec![write], docs: Vec::new() };
        let response = session.client.push(Caller::device(&session.token, identity.device_id), &request).await?;
        self.db.sync_set_hlc(clock.last().as_str()).await?;
        if let Some(proto::record_result::Outcome::Change(change)) = response.records.first().and_then(|result| result.outcome.clone()) {
            record.change = i64::try_from(change).unwrap_or(i64::MAX);
            record.dirty = false;
            self.db.save_shared_record(&record).await?;
        }
        Ok(())
    }

    /// The clock for this device, carrying on from the newest one seen here.
    async fn clock(&self, identity: &Identity) -> SyncResult<Clock> {
        Ok(Clock::new(identity.device_id, &self.db.sync_state().await?.hlc))
    }

    // ---------- The owner's duties ---------- //

    /// Wraps keys for members waiting whom the owner added (and whose keys check out), and moves
    /// spaces that need it to a new key: someone left or was removed, the link was turned off, or a member's keys rotated.
    async fn owner_duties(&self, session: &Session, identity: &Identity) -> SyncResult<()> {
        let pending = session.client.shares_pending(Caller::device(&session.token, identity.device_id)).await?;
        for rotation in &pending.rotations {
            let space = self.reload(session, identity, rotation.space_id).await?;
            if let Err(error) = self.rotate(session, identity, &space, Rotation::Renew).await {
                tracing::info!(code = ?error.code(), "a shared note's new key waits");
            }
        }
        for grant in pending.grants.iter().filter(|grant| !pending.rotations.iter().any(|r| r.space_id == grant.space_id)) {
            let space = self.reload(session, identity, grant.space_id).await?;
            if space.epoch != grant.epoch {
                continue;
            }
            // Only someone the owner added gets the key, at no more than the role they were added with
            let Some(role) = space.roster.waiting_role(space.id, grant) else {
                tracing::warn!("someone waiting for a shared note's key wasn't added by its owner; nothing was shared with them");
                continue;
            };
            match self.grant(session, identity, &space, &grant.user_id, role, grant.epoch).await {
                Ok(()) => tracing::info!("shared a note's key with someone who was waiting"),
                Err(error) => tracing::info!(code = ?error.code(), "someone's key waits"),
            }
        }
        Ok(())
    }

    // ---------- Sharing and losing access ---------- //

    /// Moves a note into a space of its own: a new key granted to this account as owner, the
    /// note's body deleted in the personal space and sent whole into the new one, its own fields
    /// and transcript after it.
    pub(super) async fn share(&self, note: Id) -> SyncResult<()> {
        let session = self.session().await?;
        let identity = self.keys.unlocked()?;
        let caller = Caller::device(&session.token, identity.device_id);
        self.db.get_note(note).await?;

        // The space, with its first key
        let space_id = Uuid::now_v7();
        let key = cilica_crypto::SpaceKey::generate();
        session.client.create_share(caller, space_id, &owner_grant(&identity, space_id, &key)).await?;
        self.keys.remember_space(space_id, 0, key)?;
        let space = self.reload(&session, &identity, space_id).await?;

        // The body leaves the personal space and starts again in the shared one
        let object = Uuid::from_bytes(*note.as_bytes());
        match session.client.delete_doc(caller, object).await {
            Ok(()) => {}
            Err(error) if error.has_status(404) => {}
            Err(error) => return Err(error),
        }
        let last = self.db.sync_outbox_last(note).await?;
        let state = self.db.note_doc_state(note).await?.unwrap_or_default();
        let envelope = space.seal(&identity, Kind::DocumentUpdate, object, &state);
        let request = proto::PushRequest { space_id: space_id.to_string(), records: Vec::new(), docs: vec![proto::DocAppend { doc_id: note.to_string(), envelopes: vec![envelope] }] };
        let response = session.client.push(caller, &request).await?;
        if let Some(last) = last {
            self.db.sync_drop_outbox(note, last).await?;
        }
        let seq = response.docs.first().map_or(0, |doc| i64::try_from(doc.last_seq).unwrap_or(0));
        self.db.save_shared_doc(&SharedDoc { note_id: note, space_id: space_id.to_string(), applied_seq: seq, head_seq: seq, uploaded: true }).await?;

        // This computer now keeps it as shared; the personal space stops carrying its body
        let name = match self.account.status().await? {
            cilica_domain::AccountStatus::SignedIn { details: Some(details), .. } => details.account.name,
            _ => String::new(),
        };
        self.db.save_share(&NoteShare { space_id: space_id.to_string(), note_id: Some(note), role: 3, owner_id: identity.account_id.to_string(), owner_name: name, waiting: false, shared_at: cilica_domain::now() }).await?;
        let mut personal = self.db.sync_doc(note).await?.unwrap_or_else(|| DocState::new(note));
        personal.deleted = true;
        self.db.sync_save_doc(&personal).await?;
        self.db.note_left_personal(note).await?;
        let space = Arc::new(space);
        self.state().spaces.insert(space_id, Arc::clone(&space));
        self.push(&session, &identity, &space).await?;
        tracing::info!("moved a note into a shared space of its own");
        Ok(())
    }

    /// After stopping sharing: the note's body goes back into the personal space, sent whole.
    pub(super) async fn back_to_personal(&self, space: Uuid, note: Id) -> SyncResult<()> {
        self.db.forget_share(&space.to_string()).await?;
        self.keys.forget_space(space)?;
        self.state().spaces.remove(&space);
        // A fresh state makes the personal engine send the body in full
        self.db.sync_save_doc(&DocState::new(note)).await?;
        Ok(())
    }

    /// Access to someone else's shared note ended (left, removed, or they stopped sharing): the
    /// copy on this computer goes, with its key. When it wasn't this person's choice (`tell`),
    /// they're told once.
    pub(super) async fn forget(&self, share: &NoteShare, tell: bool) -> SyncResult<()> {
        remove_copy(&self.db, &self.events, share, tell).await?;
        if let Ok(space) = Uuid::parse_str(&share.space_id) {
            let _ = self.keys.forget_space(space);
            self.state().spaces.remove(&space);
        }
        Ok(())
    }
}

// ---------- Losing access ---------- //

/// Takes a shared note this person lost access to off this computer, and tells them once when it
/// wasn't their choice (`tell`). The owner's own note never comes here: stopping sharing moves it
/// back into their space instead.
pub(super) async fn remove_copy(db: &Db, events: &Events, share: &NoteShare, tell: bool) -> SyncResult<()> {
    let Some(title) = db.remove_shared_note(&share.space_id, share.note_id).await? else { return Ok(()) };
    tracing::info!("removed a shared note this account no longer has access to");
    events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Notes, DataScope::Trash], note_id: share.note_id });
    if tell {
        events.emit(AppEvent::Toast { toast: removed_notice(&share.owner_name, &title) });
    }
    Ok(())
}

/// What of one page of a shared body's log this computer can take in.
struct LogRead {
    /// The snapshot's and updates' contents that opened, in order.
    updates: Vec<Vec<u8>>,
    /// The sequence number read through: everything up to it opened or never will.
    through: i64,
    /// Stopped at one that may open once the roster is loaded again.
    waiting: bool,
}

impl LogRead {
    /// Reads `log` after `applied`, skipping what never opens and stopping before the first that
    /// may open later, so nothing after it is taken as read.
    fn of(space: &Space, object: Uuid, log: &proto::DocLog, applied: i64) -> Self {
        let mut read = Self { updates: Vec::new(), through: applied, waiting: false };
        let snapshot = log.snapshot.iter().map(|snapshot| (Kind::DocumentSnapshot, snapshot.seq, &snapshot.envelope));
        let updates = log.updates.iter().map(|update| (Kind::DocumentUpdate, update.seq, &update.envelope));
        for (kind, seq, envelope) in snapshot.chain(updates) {
            match space.open(envelope, kind, object) {
                Ok((_, bytes)) => read.updates.push(bytes),
                Err(Unopened::NotYet) => {
                    read.waiting = true;
                    break;
                }
                Err(Unopened::Invalid) => tracing::warn!("a shared note update didn't verify as written by an editor; left out"),
            }
            read.through = read.through.max(i64::try_from(seq).unwrap_or(0));
        }
        read
    }
}

/// Whether a space already holds a note other than `note`. A space holds one note, so a record or
/// body naming another is refused rather than written over a note here.
async fn holds_another(db: &Db, space: Uuid, note: Id) -> SyncResult<bool> {
    let share = db.shared_spaces().await?.into_iter().find(|share| share.space_id == space.to_string());
    Ok(share.and_then(|share| share.note_id).is_some_and(|held| held != note))
}

/// "Sam Lee stopped sharing “Launch plan” with you", and what that did here.
fn removed_notice(owner: &str, title: &str) -> ToastRequest {
    let owner = if owner.trim().is_empty() { "The owner" } else { owner.trim() };
    let title = if title.trim().is_empty() { "Untitled" } else { title.trim() };
    ToastRequest {
        kind: ToastKind::Info,
        title: format!("{owner} stopped sharing “{title}” with you"),
        description: Some("It's been removed from this computer.".into()),
        action_label: None,
        action: None,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;

    use cilica_crypto::{DeviceKeys, Role, SpaceKey};
    use cilica_domain::RecordingSink;
    use cilica_store::NewNote;

    use super::*;
    use crate::sharing::testing::{Person, roster};

    /// A page of a body's log: each envelope at the next sequence number.
    fn log(envelopes: Vec<Vec<u8>>) -> proto::DocLog {
        let updates = envelopes.into_iter().zip(1..).map(|(envelope, seq)| proto::DocUpdate { seq, envelope }).collect();
        proto::DocLog { doc_id: String::new(), snapshot: None, updates, more: false }
    }

    /// The texts a read took in.
    fn texts(read: &LogRead) -> Vec<String> {
        read.updates.iter().map(|bytes| String::from_utf8_lossy(bytes).into_owned()).collect()
    }

    #[test]
    fn a_body_waits_at_an_update_it_cant_check_yet_and_skips_one_that_never_will() {
        let (space, note) = (Uuid::now_v7(), Uuid::now_v7());
        let (zero, one) = (SpaceKey::generate(), SpaceKey::generate());
        let (ada, mia, kim) = (Person::new("ada@example.com"), Person::new("mia@example.com"), Person::new("kim@example.com"));
        let grants = vec![ada.grant(space, 0, &zero, &ada, Role::Owner), ada.grant(space, 0, &zero, &mia, Role::Editor)];
        let listed = roster(space, 0, &[(&ada, true, 3), (&mia, true, 2)], grants);
        let held = Space::for_tests(space, BTreeMap::from([(0, zero.clone())]), listed);

        // A forged signature never opens; Kim, whom this roster doesn't list yet, may
        let forged = {
            let mut impostor = Person::new("mia@example.com");
            impostor.device = mia.device;
            impostor.device_keys = DeviceKeys::generate();
            impostor.update(space, 0, &zero, note, "forged")
        };
        let page = log(vec![ada.update(space, 0, &zero, note, "one"), forged, kim.update(space, 0, &zero, note, "new member"), ada.update(space, 0, &zero, note, "after")]);
        let read = LogRead::of(&held, note, &page, 0);
        assert_eq!((texts(&read), read.through, read.waiting), (vec!["one".to_string()], 2, true));

        // So does anything at an epoch whose key hasn't reached this computer
        let read = LogRead::of(&held, note, &log(vec![ada.update(space, 1, &one, note, "next key")]), 0);
        assert_eq!((texts(&read), read.through, read.waiting), (vec![], 0, true));
    }

    #[test]
    fn after_a_role_is_lowered_what_was_written_before_still_counts_and_nothing_new_does() {
        let (space, note) = (Uuid::now_v7(), Uuid::now_v7());
        let (zero, one) = (SpaceKey::generate(), SpaceKey::generate());
        let (ada, mia, kim) = (Person::new("ada@example.com"), Person::new("mia@example.com"), Person::new("kim@example.com"));
        // Mia edited at epoch 0, was lowered to viewer there, and the note moved to epoch 1
        let grants = vec![
            ada.grant(space, 0, &zero, &ada, Role::Owner),
            ada.grant(space, 0, &zero, &mia, Role::Editor),
            ada.grant(space, 0, &zero, &mia, Role::Viewer),
            ada.grant(space, 1, &one, &ada, Role::Owner),
            ada.grant(space, 1, &one, &mia, Role::Viewer),
        ];
        let listed = roster(space, 1, &[(&ada, true, 3), (&mia, true, 1)], grants);
        let held = Space::for_tests(space, BTreeMap::from([(0, zero.clone()), (1, one.clone())]), listed);

        // Someone catching up keeps her earlier edit; an older update from nobody the roster lists
        // never opens; her new one waits rather than counting
        let page = log(vec![mia.update(space, 0, &zero, note, "before"), kim.update(space, 0, &zero, note, "stranger"), mia.update(space, 1, &one, note, "after")]);
        let read = LogRead::of(&held, note, &page, 0);
        assert_eq!((texts(&read), read.through, read.waiting), (vec!["before".to_string()], 2, true));
    }

    /// A note shared by Sam Lee, here on this computer.
    async fn shared_note(db: &Db, title: &str) -> NoteShare {
        let note = db.create_note(NewNote { title: title.into(), body_md: "Ship it on Friday".into(), ..NewNote::default() }).await.unwrap();
        let share = NoteShare { space_id: Uuid::now_v7().to_string(), note_id: Some(note.id), role: 2, owner_id: "owner".into(), owner_name: "Sam Lee".into(), waiting: false, shared_at: cilica_domain::now() };
        db.save_share(&share).await.unwrap();
        share
    }

    /// The toasts raised so far.
    fn toasts(sink: &RecordingSink) -> Vec<ToastRequest> {
        sink.0.lock().unwrap().iter().filter_map(|event| if let AppEvent::Toast { toast } = event { Some(toast.clone()) } else { None }).collect()
    }

    #[tokio::test]
    async fn losing_access_removes_the_copy_and_says_so_once() {
        let db = Db::open_in_memory().await.unwrap();
        let sink = Arc::new(RecordingSink::default());
        let events: Events = sink.clone();
        let share = shared_note(&db, "Launch plan").await;

        // The copy goes, and the person is told who stopped sharing what
        remove_copy(&db, &events, &share, true).await.unwrap();
        assert!(db.get_note(share.note_id.unwrap()).await.is_err());
        assert!(db.list_notes().await.unwrap().is_empty());
        assert!(db.shared_spaces().await.unwrap().is_empty());
        let told = toasts(&sink);
        assert_eq!(told.len(), 1);
        assert_eq!(told[0].title, "Sam Lee stopped sharing “Launch plan” with you");
        assert_eq!(told[0].description.as_deref(), Some("It's been removed from this computer."));

        // Once: nothing more to remove, nothing more to say
        remove_copy(&db, &events, &share, true).await.unwrap();
        assert_eq!(toasts(&sink).len(), 1);
    }

    #[tokio::test]
    async fn leaving_on_purpose_removes_the_copy_quietly() {
        let db = Db::open_in_memory().await.unwrap();
        let sink = Arc::new(RecordingSink::default());
        let events: Events = sink.clone();
        let share = shared_note(&db, "Launch plan").await;
        remove_copy(&db, &events, &share, false).await.unwrap();
        assert!(db.get_note(share.note_id.unwrap()).await.is_err());
        assert!(toasts(&sink).is_empty());
        assert!(sink.0.lock().unwrap().iter().any(|event| matches!(event, AppEvent::DataChanged { .. })));
    }

    #[tokio::test]
    async fn a_space_only_ever_writes_the_note_it_holds() {
        let db = Db::open_in_memory().await.unwrap();
        let share = shared_note(&db, "Launch plan").await;
        let space = Uuid::parse_str(&share.space_id).unwrap();
        let held = share.note_id.unwrap();
        let private = db.create_note(NewNote { title: "Private".into(), ..NewNote::default() }).await.unwrap();
        assert!(!holds_another(&db, space, held).await.unwrap());
        assert!(holds_another(&db, space, private.id).await.unwrap());
        // A space not linked to a note yet takes the first one that arrives
        assert!(!holds_another(&db, Uuid::now_v7(), private.id).await.unwrap());
    }

    #[test]
    fn the_notice_names_the_owner_and_the_note_even_when_either_is_blank() {
        assert_eq!(removed_notice(" ", "").title, "The owner stopped sharing “Untitled” with you");
    }
}
