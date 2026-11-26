//! Rounds of shared-space sync: what's shared with the account, each space's changes in and this
//! computer's edits out, and the owner's duties (keys for members waiting, new keys owed).

use std::sync::Arc;

use cilica_crypto::Kind;
use cilica_domain::{AppEvent, DataScope, Id, ShareRole};
use cilica_store::notes::NewNote;
use cilica_store::sync::{DocState, NoteShare, RemoteDoc, RemoteRow, SharedDoc, SharedRecord, TranscriptLine, shared_note_fields};
use serde_json::Value;
use uuid::Uuid;

use super::space::Space;
use super::{Sharing, owner_grant, unverified};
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
                    _ => self.forget(space, share.note_id, true).await?,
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
            let space = match self.space(&session, &identity, row.space_id, row.epoch).await {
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

    /// A space's runtime, loaded once per epoch.
    async fn space(&self, session: &Session, identity: &Identity, id: Uuid, epoch: u32) -> SyncResult<Option<Arc<Space>>> {
        if let Some(space) = self.state().spaces.get(&id).filter(|space| space.epoch == epoch) {
            return Ok(Some(Arc::clone(space)));
        }
        let Some(space) = Space::load(&self.keys, session, identity, id).await? else { return Ok(None) };
        let space = Arc::new(space);
        self.state().spaces.insert(id, Arc::clone(&space));
        Ok(Some(space))
    }

    // ---------- Pulling ---------- //

    /// Reads what changed in a space since its cursor: the note's record and transcript, then its
    /// body. A note that arrives here for the first time is linked to its space.
    async fn pull(&self, session: &Session, identity: &Identity, space: &Space) -> SyncResult<()> {
        let caller = Caller::device(&session.token, identity.device_id);
        let key = space.id.to_string();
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
        let Some((_, plaintext)) = space.open(&record.envelope, Kind::Record, id) else {
            tracing::warn!("a shared record didn't verify as written by an editor; left out");
            return Ok(());
        };
        let Ok(payload) = serde_json::from_slice::<Payload>(&plaintext) else { return Ok(()) };
        if !payload.is_supported() || space.record_id(&payload.collection, &payload.id)? != id {
            return Ok(());
        }
        let Ok(note) = Id::parse_str(&payload.id) else { return Ok(()) };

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
        if head.deleted {
            return Ok(());
        }
        let mut doc = self.db.shared_doc(note).await?.unwrap_or(SharedDoc { note_id: note, space_id: space.id.to_string(), applied_seq: 0, head_seq: 0, uploaded: false });
        doc.head_seq = doc.head_seq.max(i64::try_from(head.seq).unwrap_or(i64::MAX));
        self.db.save_shared_doc(&doc).await?;
        self.link_note(space, note).await?;
        self.fetch_doc(session, identity, space, &mut doc).await
    }

    /// Reads a shared body's log after what this computer applied and merges it into the note.
    pub(super) async fn fetch_doc(&self, session: &Session, identity: &Identity, space: &Space, doc: &mut SharedDoc) -> SyncResult<()> {
        let caller = Caller::device(&session.token, identity.device_id);
        let object = Uuid::from_bytes(*doc.note_id.as_bytes());
        while doc.head_seq > doc.applied_seq {
            let log = session.client.doc_log(caller, object, u64::try_from(doc.applied_seq).unwrap_or(0)).await?;
            let mut updates = Vec::new();
            let mut last = doc.applied_seq;
            if let Some(snapshot) = &log.snapshot {
                if let Some((_, state)) = space.open(&snapshot.envelope, Kind::DocumentSnapshot, object) {
                    updates.push(state);
                }
                last = last.max(i64::try_from(snapshot.seq).unwrap_or(0));
            }
            for update in &log.updates {
                match space.open(&update.envelope, Kind::DocumentUpdate, object) {
                    Some((_, bytes)) => updates.push(bytes),
                    None => tracing::warn!("a shared note update didn't verify as written by an editor; left out"),
                }
                last = last.max(i64::try_from(update.seq).unwrap_or(0));
            }
            if last <= doc.applied_seq {
                return Ok(());
            }
            match self.db.apply_remote_doc(doc.note_id, &updates).await? {
                RemoteDoc::MissingNote => return Ok(()),
                RemoteDoc::Changed { .. } => self.events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Notes], note_id: Some(doc.note_id) }),
                RemoteDoc::Unchanged => {}
            }
            doc.applied_seq = last;
            self.db.save_shared_doc(doc).await?;
            if !log.more {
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

    /// Wraps keys for members waiting (whose keys check out), and moves spaces that need it to a
    /// new key: someone left or was removed, the link was turned off, or a member's keys rotated.
    async fn owner_duties(&self, session: &Session, identity: &Identity) -> SyncResult<()> {
        let pending = session.client.shares_pending(Caller::device(&session.token, identity.device_id)).await?;
        for rotation in &pending.rotations {
            let space = self.reload(session, identity, rotation.space_id).await?;
            if let Err(error) = self.rotate(session, identity, &space, None).await {
                tracing::info!(code = ?error.code(), "a shared note's new key waits");
            }
        }
        for grant in pending.grants.iter().filter(|grant| !pending.rotations.iter().any(|r| r.space_id == grant.space_id)) {
            let space = self.reload(session, identity, grant.space_id).await?;
            if space.epoch != grant.epoch {
                continue;
            }
            let role = ShareRole::from_byte(grant.role).unwrap_or(ShareRole::Viewer);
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

    /// Access to a shared space ended (left, removed, or sharing stopped). When it wasn't this
    /// person's choice (`keep`), the note stays as a copy of their own under a new id; otherwise
    /// it goes.
    pub(super) async fn forget(&self, space: Uuid, note: Option<Id>, keep: bool) -> SyncResult<()> {
        if let Some(note) = note
            && let Ok(existing) = self.db.get_note(note).await
        {
            if keep {
                let copy = NewNote { title: existing.title.clone(), body_md: existing.body_md.clone(), ..NewNote::default() };
                self.db.create_note(copy).await?;
                tracing::info!("kept a copy of a note that's no longer shared");
            }
            self.db.delete_note_forever(note).await?;
            self.events.emit(AppEvent::DataChanged { scopes: vec![DataScope::Notes], note_id: None });
        }
        self.db.forget_share(&space.to_string()).await?;
        let _ = self.keys.forget_space(space);
        self.state().spaces.remove(&space);
        Ok(())
    }
}
