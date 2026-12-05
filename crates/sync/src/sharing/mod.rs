//! Sharing notes (docs/proposals/server-plan.md §9): moving a note into a space of its own, the
//! people and roles in it, invites, the link, keys for new members and new epochs, Shared with me,
//! and presence. See docs/sync/crypto.md §4–§6, §10 and §14–§17 for what each key and signature is.
//!
//! Shared spaces sync here, beside the personal space's [`crate::SyncEngine`]: each round lists
//! what's shared with the account, pulls each space's changes (the note's record, its body and its
//! transcript), sends this computer's edits, and, on the owner's computer, wraps keys for members
//! waiting and moves spaces that need it to a new key. A live socket follows the shared spaces and
//! the shared notes open in the editor, for updates and presence.

mod live;
mod roster;
mod rounds;
mod space;
#[cfg(test)]
mod testing;
mod wire;

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard};

use cilica_crypto::{LinkSecret, Role, SpaceEpoch, SpaceKey};
use cilica_domain::{
    AccountStatus, AddedPerson, AppEvent, ChangedOwnerKeys, EncryptionStatus, Events, Id,
    LinkAccess, NoAccount,
    NoteSharing, PersonSuggestion, ServerFeature, ShareInvite, SharePerson, ShareRole, SharedNote,
    SharingOffer,
};
use cilica_store::Db;
use cilica_store::sync::NoteShare;
use tokio::sync::{Notify, mpsc};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use self::live::Outgoing;
use self::roster::{Contact, Contacts, Departures, SpaceOwners, VerifiedRoster, now_ms, safety_code};
use self::space::{Loaded, Space};
use self::wire::{
    EpochGrantWire, HeldKeyWire, LinkRewrapWire, NewLinkWire, RoleChangeWire, SharedRotateWire,
    StatementWire,
};
use crate::account::{Account, Session};
use crate::connection::{Caller, MemberGrantWire, SealedGrantWire};
use crate::error::{SyncError, SyncResult};
use crate::keys::{Identity, Keys, crypto_id};

// ---------- State ---------- //

/// What the service keeps while it runs.
#[derive(Default)]
struct Live {
    /// Shared spaces this computer holds a key for, by id.
    spaces: HashMap<Uuid, Arc<Space>>,
    /// The shared notes open in the editor.
    followed: BTreeSet<Id>,
    /// Spaces that didn't open in the last round because an owner's keys changed without
    /// verifying, with what Shared with me shows to compare.
    changed_owners: HashMap<Uuid, ChangedOwnerKeys>,
    /// Where to send frames on the live socket, while it's open.
    socket: Option<mpsc::UnboundedSender<Outgoing>>,
}

/// The sharing service. One per app, beside the [`Account`] and [`Keys`].
pub struct Sharing {
    account: Arc<Account>,
    keys: Arc<Keys>,
    db: Db,
    events: Events,
    contacts: Contacts,
    owners: SpaceOwners,
    departures: Departures,
    live: Mutex<Live>,
    /// Something changed (the socket said so, or a command ran): run a round soon.
    wake: Notify,
    /// Stops the rounds and the socket.
    running: Mutex<Option<CancellationToken>>,
    /// Serialises rounds and commands that change a space, so two can't race.
    op: tokio::sync::Mutex<()>,
}

impl Sharing {
    /// The service for the signed-in account. Call [`Sharing::encryption_changed`] with every
    /// `encryption_changed` so it runs while this computer holds the account's keys.
    pub fn new(account: Arc<Account>, keys: Arc<Keys>, db: Db, events: Events) -> Arc<Self> {
        Arc::new(Self {
            account,
            keys,
            contacts: Contacts::new(db.clone()),
            owners: SpaceOwners::new(db.clone()),
            departures: Departures::new(db.clone()),
            db,
            events,
            live: Mutex::new(Live::default()),
            wake: Notify::new(),
            running: Mutex::new(None),
            op: tokio::sync::Mutex::new(()),
        })
    }

    // ---------- Running ---------- //

    /// Starts the rounds and the socket when this computer holds the account's keys, and stops
    /// them otherwise. Cheap; call it with every `encryption_changed`.
    pub fn encryption_changed(self: &Arc<Self>, status: &EncryptionStatus) {
        let mut running = self.running.lock().unwrap_or_else(|p| p.into_inner());
        match (status, running.is_some()) {
            (EncryptionStatus::Ready { .. }, false) => {
                let cancel = CancellationToken::new();
                *running = Some(cancel.clone());
                let this = Arc::clone(self);
                tokio::spawn(async move { this.run(cancel).await });
            }
            (EncryptionStatus::Ready { .. }, true) => {}
            (_, _) => {
                if let Some(cancel) = running.take() {
                    cancel.cancel();
                }
                let mut live = self.state();
                live.spaces.clear();
                live.socket = None;
            }
        }
    }

    /// Signing out forgets what's shared here (the shared notes stay as local notes until the
    /// account signs in again, which syncs them once more).
    pub fn account_changed(self: &Arc<Self>, status: &AccountStatus) {
        if matches!(status, AccountStatus::Local) {
            self.encryption_changed(&EncryptionStatus::Off);
        } else {
            self.wake.notify_one();
        }
    }

    /// The notes open in the editor; the shared ones are followed live.
    pub fn follow_notes(&self, notes: Vec<Id>) {
        let notes: BTreeSet<Id> = notes.into_iter().collect();
        let socket = {
            let mut live = self.state();
            if live.followed == notes {
                return;
            }
            live.followed = notes;
            live.socket.clone()
        };
        if let Some(socket) = socket {
            let _ = socket.send(Outgoing::Follow);
        }
    }

    /// Rounds until cancelled: every few seconds, sooner when woken.
    async fn run(self: Arc<Self>, cancel: CancellationToken) {
        live::start(Arc::clone(&self), cancel.child_token());
        let mut tick = 0u32;
        loop {
            // A full round now and then and when something changed; edits go out every second
            let full = tick.is_multiple_of(10);
            let outcome = if full {
                self.round().await
            } else {
                self.push_edits().await
            };
            if let Err(error) = outcome {
                tracing::debug!(code = ?error.code(), "a sharing round didn't finish; it runs again shortly");
            }
            tick = tick.wrapping_add(1);
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = self.wake.notified() => tick = 0,
                _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {}
            }
        }
    }

    // ---------- The share dialog ---------- //

    /// What the share dialog shows for a note. A note that isn't shared shows only what's possible.
    pub async fn get(&self, note: Id) -> SyncResult<NoteSharing> {
        let Some(share) = self.db.share_for_note(note).await? else {
            return self.unshared(note).await;
        };
        let session = self.session().await?;
        let identity = self.keys.unlocked()?;
        let space = Uuid::parse_str(&share.space_id).map_err(|_| SyncError::NotShared)?;
        let loaded = self.load_any(&session, &identity, space).await?;
        let (roster, open) = match &loaded {
            Loaded::Open(space) => (&space.roster, Some(space)),
            Loaded::OwnerKeysChanged { roster, .. } => (roster, None),
            Loaded::Closed => return Ok(self.waiting(note, &share).await),
        };
        let me = identity.account_id.to_string();
        let mine = identity.bundle.keys.public_keys();

        // People in the note, the owner first
        let mut people = Vec::new();
        for person in roster.wire.people.iter().filter(|person| person.member) {
            let theirs = roster.keys_of(&person.user_id);
            let is_you = person.user_id == me;
            people.push(SharePerson {
                user_id: person.user_id.clone(),
                name: person.name.clone(),
                email: person.email.clone(),
                role: person
                    .role
                    .and_then(ShareRole::from_byte)
                    .unwrap_or(ShareRole::Viewer),
                is_you,
                waiting_for_key: !person.has_key,
                safety_code: theirs.filter(|_| !is_you).and_then(|theirs| {
                    safety_code(identity.account_id, &mine, &person.user_id, &theirs)
                }),
                key_changed: !is_you
                    && self
                        .contacts
                        .changed(&session.connection, &person.user_id)
                        .await?,
            });
        }
        people.sort_by_key(|person| {
            (
                person.role != ShareRole::Owner,
                !person.is_you,
                person.name.to_lowercase(),
            )
        });
        let invites = roster
            .wire
            .invites
            .iter()
            .map(|invite| ShareInvite {
                id: invite.id.clone(),
                email: invite.email.clone(),
                role: ShareRole::from_byte(invite.role).unwrap_or(ShareRole::Viewer),
                expires_at: invite.expires_at,
            })
            .collect();

        // The link, which any member can copy once the space opens
        let (link, link_url) = match (&roster.wire.link, open) {
            (Some(wire), Some(space)) => {
                let access = if wire.role >= 2 {
                    LinkAccess::Edit
                } else {
                    LinkAccess::View
                };
                (access, link_url(&session, space, wire))
            }
            _ => (LinkAccess::Off, None),
        };
        let owner_name = people
            .iter()
            .find(|person| person.role == ShareRole::Owner)
            .map(|person| person.name.clone())
            .unwrap_or_default();
        Ok(NoteSharing {
            note_id: note,
            shared: true,
            role: ShareRole::from_byte(roster.wire.role).unwrap_or(ShareRole::Viewer),
            owner_name,
            people,
            invites,
            link,
            link_url,
            waiting_for_key: false,
            offer: self.offer(roster.wire.space.owner_id == me).await,
        })
    }

    /// Adds someone by email, with this device's statement that the owner did (crypto.md §19). A
    /// note that isn't shared moves into its own space first. Nobody with that email comes back as
    /// `no_account`, with nothing created; `invite` then asks the server to invite them to sign
    /// up, which it only does where its sign-up policy allows.
    pub async fn add_person(
        &self,
        note: Id,
        email: &str,
        role: ShareRole,
        invite: bool,
    ) -> SyncResult<AddedPerson> {
        let email = email.trim();
        let no_account = {
            let _op = self.op.lock().await;
            let (session, identity, space) = self.owned_or_share(note).await?;
            let caller = Caller::device(&session.token, identity.device_id);
            let statement = statement(&identity, space.id, email, role_of(role))?;
            let added = session
                .client
                .add_person(caller, space.id, email, role.to_byte(), invite, &statement)
                .await?;
            // Someone with keys gets the key now; anyone else when they have keys
            if let Some(member) = added.member {
                let space = self.reload(&session, &identity, space.id).await?;
                if let Err(error) = self
                    .grant(
                        &session,
                        &identity,
                        &space,
                        &member.user_id,
                        role_of(role),
                        space.epoch,
                    )
                    .await
                {
                    tracing::info!(code = ?error.code(), "added someone; their key waits until their keys check out");
                }
            }
            added.no_account.map(|wire| NoAccount {
                email: wire.email,
                can_sign_up: wire.can_sign_up,
            })
        };
        self.changed(Some(note));
        Ok(AddedPerson {
            sharing: self.get(note).await?,
            no_account,
        })
    }

    /// People in this person's organisations whose name or email has `query` in it, to add.
    pub async fn search_people(&self, query: &str) -> SyncResult<Vec<PersonSuggestion>> {
        let session = self.session().await?;
        let identity = self.keys.unlocked()?;
        let found = session
            .client
            .search_people(
                Caller::device(&session.token, identity.device_id),
                query.trim(),
            )
            .await?;
        Ok(found
            .people
            .into_iter()
            .map(|person| PersonSuggestion {
                user_id: person.user_id,
                name: person.name,
                email: person.email,
            })
            .collect())
    }

    /// Changes someone's role. Raising it, or changing it for someone still waiting, sends this
    /// device's statement that the owner did (crypto.md §19) and, for someone who holds the key, a
    /// grant at the current key. Lowering it for someone who holds the key moves the note to a new
    /// key with their grant at the lower role, so what they wrote before stays theirs to have
    /// written and nothing new from them counts at the old role. Making someone the owner hands
    /// the note over.
    pub async fn set_role(&self, note: Id, user: &str, role: ShareRole) -> SyncResult<NoteSharing> {
        if role == ShareRole::Owner {
            return self.transfer(note, user).await;
        }
        {
            let _op = self.op.lock().await;
            let (session, identity, space) = self.owned(note).await?;
            let person = space
                .roster
                .wire
                .people
                .iter()
                .find(|person| person.user_id == user && person.member)
                .ok_or(SyncError::NotShared)?;
            let account = Uuid::parse_str(user).map_err(|_| SyncError::NotShared)?;
            let held = space.roster.roster.role(crypto_id(account), space.epoch);
            if person.has_key && held.is_some_and(|held| role_of(role) < held) {
                // No statement from before this counts for them any more
                self.departures
                    .record(&session.connection, space.id, user, now_ms())
                    .await?;
                self.rotate(&session, &identity, &space, Rotation::Lower(user, role_of(role)))
                    .await?;
            } else {
                let email = person.email.as_deref().ok_or_else(|| unverified(&session))?;
                let added = statement(&identity, space.id, email, role_of(role))?;
                self.departures
                    .record(&session.connection, space.id, user, added.at_ms)
                    .await?;

                // Someone who holds the key gets it again at the new role
                let key = if person.has_key {
                    let keys = self.trusted_keys(&session, &space, user).await?;
                    let grant =
                        grant_wire(&identity, &space, user, &keys, role_of(role), space.epoch)?;
                    Some(HeldKeyWire {
                        epoch: space.epoch,
                        wrapped: grant.wrapped,
                        signature: grant.signature,
                    })
                } else {
                    None
                };
                session
                    .client
                    .set_member_role(
                        Caller::device(&session.token, identity.device_id),
                        space.id,
                        &RoleChangeWire {
                            user_id: user.to_string(),
                            role: role.to_byte(),
                            key,
                            added,
                        },
                    )
                    .await?;
            }
        }
        self.changed(Some(note));
        self.get(note).await
    }

    /// Removes someone, then moves the note to a key they never get.
    pub async fn remove_person(&self, note: Id, user: &str) -> SyncResult<NoteSharing> {
        {
            let _op = self.op.lock().await;
            let (session, identity, space) = self.owned(note).await?;
            // No statement from before this, nor the grant they held, brings them back
            self.departures
                .removed(&session.connection, space.id, user, now_ms(), space.roster.last_grant(user))
                .await?;
            session
                .client
                .remove_person(
                    Caller::device(&session.token, identity.device_id),
                    space.id,
                    user,
                )
                .await?;
            let space = self.reload(&session, &identity, space.id).await?;
            self.rotate(&session, &identity, &space, Rotation::Without(user))
                .await?;
        }
        self.changed(Some(note));
        self.get(note).await
    }

    /// Cancels an invite nobody has taken up.
    pub async fn cancel_invite(&self, note: Id, invite: &str) -> SyncResult<NoteSharing> {
        {
            let (session, identity, space) = self.owned(note).await?;
            session
                .client
                .cancel_invite(
                    Caller::device(&session.token, identity.device_id),
                    space.id,
                    invite,
                )
                .await?;
        }
        self.changed(Some(note));
        self.get(note).await
    }

    /// General access: off (then a new key the link never gets), or anyone with the link who can
    /// view or edit. A note that isn't shared moves into its own space first.
    pub async fn set_link(&self, note: Id, access: LinkAccess) -> SyncResult<NoteSharing> {
        {
            let _op = self.op.lock().await;
            if access == LinkAccess::Off && self.db.share_for_note(note).await?.is_none() {
                return self.get(note).await;
            }
            let (session, identity, space) = self.owned_or_share(note).await?;
            let caller = Caller::device(&session.token, identity.device_id);
            let role = if access == LinkAccess::Edit {
                Role::Editor
            } else {
                Role::Viewer
            };
            match (&space.roster.wire.link, access) {
                (None, LinkAccess::Off) => {}
                (Some(_), LinkAccess::Off) => {
                    session.client.disable_link(caller, space.id).await?;
                    let space = self.reload(&session, &identity, space.id).await?;
                    self.rotate(&session, &identity, &space, Rotation::Renew)
                        .await?;
                }
                (None, _) => {
                    // A new link: its secret, its certified signing key, the key wrapped by it
                    let secret = LinkSecret::generate();
                    let link_id = Uuid::now_v7();
                    let at = SpaceEpoch::new(crypto_id(space.id), space.epoch);
                    let certificate = identity.device.certify_link(
                        identity.device(),
                        crypto_id(space.id),
                        crypto_id(link_id),
                        role,
                        &secret.signing_key(crypto_id(space.id)).public_key(),
                    );
                    let body = NewLinkWire {
                        id: link_id,
                        role: role as u8,
                        certificate: certificate.to_bytes().into(),
                        wrap: secret
                            .wrap_space_key(at, crypto_id(link_id), space.current())
                            .into(),
                        sealed_secret: secret
                            .seal_for_members(at, crypto_id(link_id), space.current())
                            .into(),
                        epoch: space.epoch,
                    };
                    session.client.create_link(caller, space.id, &body).await?;
                }
                (Some(wire), _) if wire.role != role as u8 => {
                    let secret = link_secret(&space, wire).ok_or_else(|| unverified(&session))?;
                    let certificate = identity.device.certify_link(
                        identity.device(),
                        crypto_id(space.id),
                        crypto_id(wire.id),
                        role,
                        &secret.signing_key(crypto_id(space.id)).public_key(),
                    );
                    session
                        .client
                        .set_link_role(caller, space.id, role as u8, &certificate.to_bytes())
                        .await?;
                }
                (Some(_), _) => {}
            }
        }
        self.changed(Some(note));
        self.get(note).await
    }

    /// Makes another member the owner, as a rotation: they own it from the new epoch on, and this
    /// person is an editor.
    pub async fn transfer(&self, note: Id, user: &str) -> SyncResult<NoteSharing> {
        {
            let _op = self.op.lock().await;
            let (session, identity, space) = self.owned(note).await?;
            self.rotate(&session, &identity, &space, Rotation::Transfer(user))
                .await?;
        }
        self.changed(Some(note));
        self.get(note).await
    }

    /// After comparing safety codes, accepts someone's new keys and wraps what they're owed.
    /// `code` is the safety code the person compared: keys that changed again since are refused.
    pub async fn trust_new_keys(&self, note: Id, user: &str, code: &str) -> SyncResult<NoteSharing> {
        let session = self.session().await?;
        let identity = self.keys.unlocked()?;
        let share = self
            .db
            .share_for_note(note)
            .await?
            .ok_or(SyncError::NotShared)?;
        let space_id = Uuid::parse_str(&share.space_id).map_err(|_| SyncError::NotShared)?;
        let loaded = self.load_any(&session, &identity, space_id).await?;
        let roster = match &loaded {
            Loaded::Open(space) => &space.roster,
            Loaded::OwnerKeysChanged { roster, .. } => roster,
            Loaded::Closed => return Err(SyncError::NotShared),
        };
        let mine = identity.bundle.keys.public_keys();
        let keys = roster
            .keys_for_code(identity.account_id, &mine, user, code)?
            .ok_or_else(|| unverified(&session))?;
        self.contacts
            .trust(&session.connection, user, &keys)
            .await?;
        self.wake.notify_one();
        self.changed(Some(note));
        self.get(note).await
    }

    /// After comparing safety codes, accepts the new keys of an owner of a note that hasn't opened
    /// here (Shared with me), and the note opens on the next round. `safety_code` is the code the
    /// person compared: keys that changed again since then are refused, never accepted unseen.
    pub async fn trust_owner_keys(&self, space_id: &str, user: &str, code: &str) -> SyncResult<()> {
        let session = self.session().await?;
        let identity = self.keys.unlocked()?;
        let space = Uuid::parse_str(space_id).map_err(|_| SyncError::NotShared)?;
        let loaded = self.load_any(&session, &identity, space).await?;
        let mine = identity.bundle.keys.public_keys();
        // Nothing to pin when it opens already: accepted here or in the share dialog
        if let Some(keys) =
            loaded.confirm(identity.account_id, &mine, user, code, || unverified(&session))?
        {
            self.contacts
                .trust(&session.connection, user, &keys)
                .await?;
        }
        self.state().changed_owners.remove(&space);
        self.changed(None);
        Ok(())
    }

    /// Stops sharing a note this person owns: the space goes, everyone else's devices remove their
    /// copy, and the note goes back into this person's own space.
    pub async fn stop(&self, note: Id) -> SyncResult<()> {
        let _op = self.op.lock().await;
        let (session, identity, space) = self.owned(note).await?;
        session
            .client
            .stop_share(Caller::device(&session.token, identity.device_id), space.id)
            .await?;
        self.back_to_personal(&session, space.id, note).await?;
        tracing::info!("stopped sharing a note");
        self.changed(Some(note));
        Ok(())
    }

    /// Leaves a note someone else shared. The copy here goes.
    pub async fn leave(&self, note: Id) -> SyncResult<()> {
        let _op = self.op.lock().await;
        let share = self
            .db
            .share_for_note(note)
            .await?
            .ok_or(SyncError::NotShared)?;
        let session = self.session().await?;
        let identity = self.keys.unlocked()?;
        if share.owner_id == identity.account_id.to_string() {
            return Err(SyncError::Server {
                status: 400,
                code: Some("owner_leaving".into()),
                message: "You own this note. Make someone else the owner first, or stop sharing."
                    .into(),
            });
        }
        let space = Uuid::parse_str(&share.space_id).map_err(|_| SyncError::NotShared)?;
        session
            .client
            .remove_person(
                Caller::device(&session.token, identity.device_id),
                space,
                &identity.account_id.to_string(),
            )
            .await?;
        self.forget(&share, false).await?;
        self.changed(None);
        Ok(())
    }

    // ---------- Shared with me ---------- //

    /// Notes others shared with this person, including ones still waiting for a key.
    pub async fn shared_with_me(&self) -> SyncResult<Vec<SharedNote>> {
        let me = self
            .keys
            .unlocked()
            .map(|identity| identity.account_id.to_string())
            .unwrap_or_default();
        let changed_owners = self.state().changed_owners.clone();
        let mut notes = Vec::new();
        for share in self.db.shared_spaces().await? {
            if share.owner_id == me {
                continue;
            }
            let space = Uuid::parse_str(&share.space_id).ok();
            let title = match share.note_id {
                Some(note) => self
                    .db
                    .get_note(note)
                    .await
                    .map(|note| note.title)
                    .unwrap_or_default(),
                None => String::new(),
            };
            notes.push(SharedNote {
                note_id: share.note_id.filter(|_| !share.waiting),
                space_id: share.space_id.clone(),
                title,
                owner_name: share.owner_name.clone(),
                role: ShareRole::from_byte(share.role).unwrap_or(ShareRole::Viewer),
                waiting_for_key: share.waiting || share.note_id.is_none(),
                // A note that opened here asks in its share dialog instead
                owner_keys_changed: space
                    .filter(|_| share.note_id.is_none())
                    .and_then(|space| changed_owners.get(&space).cloned()),
                shared_at: share.shared_at,
            });
        }
        notes.sort_by(|a, b| b.shared_at.cmp(&a.shared_at));
        Ok(notes)
    }

    // ---------- Presence ---------- //

    /// Seals this person's presence in a shared note and sends it to the others there. Ignored
    /// for notes that aren't shared or while the socket is closed; it's never stored.
    pub async fn presence(&self, note: Id, update: &str) -> SyncResult<()> {
        use base64ct::{Base64, Encoding};
        let Ok(update) = Base64::decode_vec(update) else {
            return Ok(());
        };
        let Some(share) = self.db.share_for_note(note).await? else {
            return Ok(());
        };
        let Ok(space_id) = Uuid::parse_str(&share.space_id) else {
            return Ok(());
        };
        let (space, socket) = {
            let live = self.state();
            (live.spaces.get(&space_id).cloned(), live.socket.clone())
        };
        let (Some(space), Some(socket), Ok(identity)) = (space, socket, self.keys.unlocked())
        else {
            return Ok(());
        };
        let envelope = space.seal(
            &identity,
            cilica_crypto::Kind::Presence,
            Uuid::from_bytes(*note.as_bytes()),
            &update,
        );
        let _ = socket.send(Outgoing::Presence { note, envelope });
        Ok(())
    }

    // ---------- Keys for members ---------- //

    /// Wraps the space key at `epoch` for a member whose keys check out against the pin.
    async fn grant(
        &self,
        session: &Session,
        identity: &Identity,
        space: &Space,
        user: &str,
        role: Role,
        epoch: u32,
    ) -> SyncResult<()> {
        let keys = self.trusted_keys(session, space, user).await?;
        let grant = grant_wire(identity, space, user, &keys, role, epoch)?;
        session
            .client
            .grant_member(
                Caller::device(&session.token, identity.device_id),
                space.id,
                &EpochGrantWire { grant, epoch },
            )
            .await
    }

    /// Someone's verified keys, when they're the ones pinned or follow from them.
    async fn trusted_keys(
        &self,
        session: &Session,
        space: &Space,
        user: &str,
    ) -> SyncResult<cilica_crypto::AccountPublicKeys> {
        let history = space
            .roster
            .histories
            .get(user)
            .ok_or_else(|| unverified(session))?;
        match self
            .contacts
            .check(&session.connection, user, history)
            .await?
        {
            Contact::Trusted => Ok(history.current().0),
            Contact::Changed => Err(SyncError::ContactKeysChanged {
                name: space.roster.name_of(user),
            }),
        }
    }

    /// Moves a shared space to its next epoch from the owner's device: a new key for everyone
    /// [`Rotation::roles`] keeps whose keys check out, the old key chained under it, the link
    /// re-wrapped when it's on.
    async fn rotate(
        &self,
        session: &Session,
        identity: &Identity,
        space: &Space,
        rotation: Rotation<'_>,
    ) -> SyncResult<()> {
        let epoch = space.epoch + 1;
        let key = SpaceKey::generate();
        let at = SpaceEpoch::new(crypto_id(space.id), epoch);
        let me = identity.account_id.to_string();

        // Everyone who keeps access, at the role their grant says (or the rotation's)
        let mut grants: Vec<MemberGrantWire> = Vec::new();
        for (user, role) in rotation.roles(&space.roster, &me)? {
            let keys = if user == me {
                identity.bundle.keys.public_keys()
            } else {
                match self.trusted_keys(session, space, &user).await {
                    Ok(keys) => keys,
                    // Someone whose keys changed waits for the key, unless this rotation is for them
                    Err(_) if rotation.subject() != Some(user.as_str()) => continue,
                    Err(error) => return Err(error),
                }
            };
            grants.push(sign_grant(identity, &key, at, &user, &keys, role)?);
        }

        // The link gets the new key too, when it's on
        let link = match &space.roster.wire.link {
            Some(wire) => {
                let secret = link_secret(space, wire).ok_or_else(|| unverified(session))?;
                Some(LinkRewrapWire {
                    wrap: secret.wrap_space_key(at, crypto_id(wire.id), &key).into(),
                    sealed_secret: secret.seal_for_members(at, crypto_id(wire.id), &key).into(),
                })
            }
            None => None,
        };
        let body = SharedRotateWire {
            epoch,
            grants,
            wrapped_previous: key.chain_previous(at, space.current()).into(),
            link,
            user_id: match rotation {
                Rotation::Transfer(user) => Some(user.to_string()),
                _ => None,
            },
        };
        match session
            .client
            .rotate_share(
                Caller::device(&session.token, identity.device_id),
                space.id,
                &body,
            )
            .await
        {
            Ok(()) => {}
            // Someone else moved it on first: a renewal is done, anything else is asked again
            Err(SyncError::Server {
                code: Some(code), ..
            }) if code == "epoch_conflict" && rotation.subject().is_none() => return Ok(()),
            Err(error) => return Err(error),
        }
        tracing::info!(epoch, "moved a shared note to a new key");
        self.keys.remember_space(space.id, epoch, key)?;
        self.state().spaces.remove(&space.id);
        Ok(())
    }

    // ---------- Helpers ---------- //

    /// The share dialog for a note that isn't shared yet.
    async fn unshared(&self, note: Id) -> SyncResult<NoteSharing> {
        let name = match self.account.status().await? {
            AccountStatus::SignedIn {
                details: Some(details),
                ..
            } => details.account.name,
            _ => String::new(),
        };
        Ok(NoteSharing {
            note_id: note,
            shared: false,
            role: ShareRole::Owner,
            owner_name: name,
            people: Vec::new(),
            invites: Vec::new(),
            link: LinkAccess::Off,
            link_url: None,
            waiting_for_key: false,
            offer: self.offer(true).await,
        })
    }

    /// The share dialog while this person waits for the owner's computer to share the key.
    async fn waiting(&self, note: Id, share: &NoteShare) -> NoteSharing {
        NoteSharing {
            note_id: note,
            shared: true,
            role: ShareRole::from_byte(share.role).unwrap_or(ShareRole::Viewer),
            owner_name: share.owner_name.clone(),
            people: Vec::new(),
            invites: Vec::new(),
            link: LinkAccess::Off,
            link_url: None,
            waiting_for_key: true,
            offer: self.offer(false).await,
        }
    }

    /// What this server and the person's plan allow, with why not in words.
    async fn offer(&self, owner: bool) -> SharingOffer {
        let details = match self.account.status().await {
            Ok(AccountStatus::SignedIn {
                details: Some(details),
                ..
            }) => details,
            _ => {
                return SharingOffer {
                    people: false,
                    links: false,
                    reason: Some("Sign in to a Cilica server to share notes.".into()),
                };
            }
        };
        let server = &details.server.features;
        let plan = &details.entitlements.features;
        let has = |feature: ServerFeature| server.contains(&feature) && plan.contains(&feature);
        if !owner {
            return SharingOffer {
                people: false,
                links: false,
                reason: Some("Only the note's owner can change who has access.".into()),
            };
        }
        if !server.contains(&ServerFeature::Sharing) {
            return SharingOffer {
                people: false,
                links: false,
                reason: Some(format!(
                    "{} doesn't offer sharing. Ask whoever runs it.",
                    details.server.name
                )),
            };
        }
        if !has(ServerFeature::Sharing) {
            return SharingOffer {
                people: false,
                links: false,
                reason: Some(
                    "Your plan doesn't include sharing. Upgrade your plan to share notes.".into(),
                ),
            };
        }
        // Plans from before links had their own switch follow the sharing one, as the server does
        let links = server.contains(&ServerFeature::LinkSharing)
            && (plan.contains(&ServerFeature::LinkSharing)
                || plan.contains(&ServerFeature::Sharing));
        let reason = (!links).then(|| {
            "Sharing by link isn't available here. Add people by email instead.".to_string()
        });
        SharingOffer {
            people: true,
            links,
            reason,
        }
    }

    /// A note this person owns, its space loaded fresh.
    async fn owned(&self, note: Id) -> SyncResult<(Session, Arc<Identity>, Space)> {
        let share = self
            .db
            .share_for_note(note)
            .await?
            .ok_or(SyncError::NotShared)?;
        let session = self.session().await?;
        let identity = self.keys.unlocked()?;
        if share.owner_id != identity.account_id.to_string() {
            return Err(SyncError::NotOwner {
                owner: share.owner_name,
            });
        }
        let space = self
            .reload(
                &session,
                &identity,
                Uuid::parse_str(&share.space_id).map_err(|_| SyncError::NotShared)?,
            )
            .await?;
        Ok((session, identity, space))
    }

    /// A note this person owns, shared first when it isn't yet.
    async fn owned_or_share(&self, note: Id) -> SyncResult<(Session, Arc<Identity>, Space)> {
        if self.db.share_for_note(note).await?.is_none() {
            self.share(note).await?;
        }
        self.owned(note).await
    }

    /// A space loaded fresh from the server, or `None` while it doesn't open.
    async fn load_space(
        &self,
        session: &Session,
        identity: &Identity,
        space: Uuid,
    ) -> SyncResult<Option<Space>> {
        Ok(self.load_any(session, identity, space).await?.open())
    }

    /// A space loaded fresh from the server, whatever that came to.
    async fn load_any(
        &self,
        session: &Session,
        identity: &Identity,
        space: Uuid,
    ) -> SyncResult<Loaded> {
        Space::load(&self.keys, &self.contacts, &self.owners, session, identity, space).await
    }

    /// A space loaded fresh from the server, which must open.
    async fn reload(
        &self,
        session: &Session,
        identity: &Identity,
        space: Uuid,
    ) -> SyncResult<Space> {
        self.load_space(session, identity, space)
            .await?
            .ok_or_else(|| unverified(session))
    }

    /// The signed-in session.
    async fn session(&self) -> SyncResult<Session> {
        self.account.session().await
    }

    /// Tells the UI the share dialog (for `note`, or every note) and Shared with me changed.
    fn changed(&self, note: Option<Id>) {
        self.events.emit(AppEvent::SharingChanged { note_id: note });
        self.wake.notify_one();
    }

    /// Asks the live socket to follow the shared spaces and notes as they are now.
    fn resubscribe(&self) {
        if let Some(socket) = self.state().socket.clone() {
            let _ = socket.send(Outgoing::Follow);
        }
    }

    /// The in-memory state. A panic elsewhere never makes it unusable.
    fn state(&self) -> MutexGuard<'_, Live> {
        self.live.lock().unwrap_or_else(|p| p.into_inner())
    }
}

// ---------- Rotations ---------- //

/// Why a shared space moves to its next key, and what that changes for whom.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Rotation<'a> {
    /// Someone left, the link went off, or someone's account keys rotated: everyone keeps their
    /// role.
    Renew,
    /// Someone was removed: they never get the new key.
    Without(&'a str),
    /// Someone becomes the owner from the new epoch, and this person an editor.
    Transfer(&'a str),
    /// Someone's role goes down to this one from the new epoch.
    Lower(&'a str, Role),
}

impl<'a> Rotation<'a> {
    /// Who gets the next key, and at what role: everyone the server still lists as a member whose
    /// grant at the current epoch verified, at the role that grant says or the lower one the
    /// server lists, apart from anyone this rotation leaves out or lowers. People still waiting
    /// for a key stay waiting, and nobody but the owner, or a transfer's new owner, is granted
    /// ownership.
    fn roles(self, roster: &VerifiedRoster, me: &str) -> SyncResult<Vec<(String, Role)>> {
        let mut roles = roster.members_at(roster.wire.space.epoch);
        match self {
            Self::Renew => {}
            Self::Without(user) => {
                roles.remove(user);
            }
            Self::Lower(user, lower) => {
                let role = roles.get_mut(user).ok_or_else(|| SyncError::WaitingForKey {
                    name: roster.name_of(user),
                })?;
                *role = (*role).min(lower);
            }
            Self::Transfer(user) => {
                if !roles.contains_key(user) {
                    return Err(SyncError::WaitingForKey {
                        name: roster.name_of(user),
                    });
                }
                for (member, role) in &mut roles {
                    if member == user {
                        *role = Role::Owner;
                    } else if member == me {
                        *role = Role::Editor;
                    }
                }
            }
        }
        Ok(roles.into_iter().collect())
    }

    /// The person this rotation is for, whose grant it can't go without.
    fn subject(self) -> Option<&'a str> {
        match self {
            Self::Transfer(user) | Self::Lower(user, _) => Some(user),
            Self::Renew | Self::Without(_) => None,
        }
    }
}

// ---------- Free helpers ---------- //

/// A grant of the space key at `epoch` for a member, signed by this device.
fn grant_wire(
    identity: &Identity,
    space: &Space,
    user: &str,
    keys: &cilica_crypto::AccountPublicKeys,
    role: Role,
    epoch: u32,
) -> SyncResult<MemberGrantWire> {
    let key = space.key(epoch).ok_or(SyncError::NotShared)?;
    let at = SpaceEpoch::new(crypto_id(space.id), epoch);
    sign_grant(identity, key, at, user, keys, role)
}

/// A grant of `key` at `at` for a member, signed by this device.
fn sign_grant(
    identity: &Identity,
    key: &SpaceKey,
    at: SpaceEpoch,
    user: &str,
    keys: &cilica_crypto::AccountPublicKeys,
    role: Role,
) -> SyncResult<MemberGrantWire> {
    let member = Uuid::parse_str(user).map_err(|_| SyncError::NotShared)?;
    let grant =
        identity
            .device
            .grant_space_key(identity.device(), key, at, crypto_id(member), keys, role);
    Ok(MemberGrantWire {
        user_id: user.to_string(),
        role: role as u8,
        wrapped: grant.wrapped().into(),
        signature: grant.signature().as_slice().into(),
    })
}

/// This device's statement that the owner added `email` to `space` with `role` (crypto.md §19).
/// A note has one owner, so nobody is added as one.
fn statement(identity: &Identity, space: Uuid, email: &str, role: Role) -> SyncResult<StatementWire> {
    let at_ms = now_ms();
    let statement = identity
        .device
        .sign_member(identity.device(), crypto_id(space), email, role, at_ms)
        .map_err(|_| SyncError::OneOwner)?;
    Ok(StatementWire {
        device_id: identity.device_id,
        at_ms,
        signature: statement.signature().as_slice().into(),
    })
}

/// The crypto role for a sharing role.
fn role_of(role: ShareRole) -> Role {
    match role {
        ShareRole::Viewer => Role::Viewer,
        ShareRole::Editor => Role::Editor,
        ShareRole::Owner => Role::Owner,
    }
}

/// The link's secret, opened with the space key it was sealed under for members.
fn link_secret(space: &Space, wire: &wire::LinkWire) -> Option<LinkSecret> {
    let key = space.key(wire.secret_epoch)?;
    LinkSecret::open_for_member(
        SpaceEpoch::new(crypto_id(space.id), wire.secret_epoch),
        crypto_id(wire.id),
        key,
        &wire.sealed_secret.0,
    )
    .ok()
}

/// The link to copy: `<server>/shared/<link id>#<secret>`.
fn link_url(session: &Session, space: &Space, wire: &wire::LinkWire) -> Option<String> {
    let secret = link_secret(space, wire)?;
    Some(format!(
        "{}/shared/{}#{}",
        session.connection.url.trim_end_matches('/'),
        wire.id,
        secret.to_fragment().as_str()
    ))
}

/// The error for keys or signatures from the server that don't verify.
fn unverified(session: &Session) -> SyncError {
    SyncError::Unverified {
        host: session.client.address().host(),
    }
}

/// The sealed grant of a new space's epoch-0 key for its owner.
fn owner_grant(identity: &Identity, space: Uuid, key: &SpaceKey) -> SealedGrantWire {
    let grant = identity.device.grant_space_key(
        identity.device(),
        key,
        SpaceEpoch::new(crypto_id(space), 0),
        identity.account(),
        &identity.bundle.keys.public_keys(),
        Role::Owner,
    );
    SealedGrantWire {
        wrapped: grant.wrapped().into(),
        signature: grant.signature().as_slice().into(),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::testing::{Person, roster};
    use super::*;

    #[test]
    fn a_rotation_keeps_only_people_with_a_verified_grant_at_their_verified_role() {
        let space = Uuid::now_v7();
        let key = SpaceKey::generate();
        let (ada, mia, vic, bob, eve) = (Person::new("ada@example.com"), Person::new("mia@example.com"), Person::new("vic@example.com"), Person::new("bob@example.com"), Person::new("eve@example.com"));
        let grants = vec![
            ada.grant(space, 0, &key, &ada, Role::Owner),
            ada.grant(space, 0, &key, &mia, Role::Editor),
            ada.grant(space, 0, &key, &vic, Role::Viewer),
            // Someone who left still has their grant listed
            ada.grant(space, 0, &key, &bob, Role::Editor),
            // A grant the owner never made
            mia.grant(space, 0, &key, &eve, Role::Editor),
        ];
        // The server claims Vic edits and lists Eve, an account of its own, as an editor too
        let people = [(&ada, true, 3), (&mia, true, 2), (&vic, true, 2), (&bob, false, 2), (&eve, true, 2)];
        let roster = roster(space, 0, &people, grants);
        let me = ada.user();
        let roles = |rotation: Rotation| rotation.roles(&roster, &me).unwrap().into_iter().collect::<BTreeMap<_, _>>();

        let renewed = roles(Rotation::Renew);
        assert_eq!(renewed, BTreeMap::from([(ada.user(), Role::Owner), (mia.user(), Role::Editor), (vic.user(), Role::Viewer)]));
        let without = roles(Rotation::Without(&mia.user()));
        assert_eq!(without, BTreeMap::from([(ada.user(), Role::Owner), (vic.user(), Role::Viewer)]));

        // A transfer makes them owner and this person an editor; nobody else is granted ownership
        let transferred = roles(Rotation::Transfer(&mia.user()));
        assert_eq!(transferred, BTreeMap::from([(ada.user(), Role::Editor), (mia.user(), Role::Owner), (vic.user(), Role::Viewer)]));
        assert!(matches!(Rotation::Transfer(&eve.user()).roles(&roster, &me), Err(SyncError::WaitingForKey { .. })));
    }

    #[test]
    fn lowering_a_role_grants_the_next_key_at_the_lower_role_and_never_raises_one() {
        let space = Uuid::now_v7();
        let key = SpaceKey::generate();
        let (ada, mia, vic, eve) = (Person::new("ada@example.com"), Person::new("mia@example.com"), Person::new("vic@example.com"), Person::new("eve@example.com"));
        let grants = vec![ada.grant(space, 0, &key, &ada, Role::Owner), ada.grant(space, 0, &key, &mia, Role::Editor), ada.grant(space, 0, &key, &vic, Role::Editor)];
        // The server lists Vic lower than his grant says: he keeps the lower role too
        let roster = roster(space, 0, &[(&ada, true, 3), (&mia, true, 2), (&vic, true, 1), (&eve, true, 2)], grants);
        let me = ada.user();
        let roles: BTreeMap<_, _> = Rotation::Lower(&mia.user(), Role::Viewer).roles(&roster, &me).unwrap().into_iter().collect();
        assert_eq!(roles, BTreeMap::from([(ada.user(), Role::Owner), (mia.user(), Role::Viewer), (vic.user(), Role::Viewer)]));
        let roles: BTreeMap<_, _> = Rotation::Lower(&vic.user(), Role::Editor).roles(&roster, &me).unwrap().into_iter().collect();
        assert_eq!(roles.get(&vic.user()), Some(&Role::Viewer));
        assert!(matches!(Rotation::Lower(&eve.user(), Role::Viewer).roles(&roster, &me), Err(SyncError::WaitingForKey { .. })));
    }
}
