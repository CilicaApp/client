//! Sharing notes (docs/proposals/server-plan.md §9): moving a note into a space of its own, the
//! people and roles in it, invites, the link, keys for new members and new epochs, Shared with me,
//! and presence. See docs/sync/crypto.md §4–§6, §10 and §14–§17 for what each key and signature is.

use std::sync::Arc;

use cilica_domain::{Id, LinkAccess, NoteSharing, ShareRole, SharedNote};
use cilica_store::Db;

use crate::account::Account;
use crate::engine::SyncEngine;
use crate::error::{SyncError, SyncResult};
use crate::keys::Keys;

/// The sharing service. One per app, beside the [`Account`], [`Keys`] and [`SyncEngine`].
pub struct Sharing {
    account: Arc<Account>,
    keys: Arc<Keys>,
    engine: Arc<SyncEngine>,
    db: Db,
}

impl Sharing {
    /// The service for the signed-in account, syncing shared notes through `engine`.
    pub fn new(account: Arc<Account>, keys: Arc<Keys>, engine: Arc<SyncEngine>, db: Db) -> Arc<Self> {
        Arc::new(Self { account, keys, engine, db })
    }

    /// What the share dialog shows for a note.
    pub async fn get(&self, _note: Id) -> SyncResult<NoteSharing> {
        Err(SyncError::NotShared)
    }

    /// Adds someone by email, sharing the note first when it isn't yet.
    pub async fn add_person(&self, _note: Id, _email: &str, _role: ShareRole) -> SyncResult<NoteSharing> {
        Err(SyncError::NotShared)
    }

    /// Changes someone's role.
    pub async fn set_role(&self, _note: Id, _user: &str, _role: ShareRole) -> SyncResult<NoteSharing> {
        Err(SyncError::NotShared)
    }

    /// Removes someone and moves the note to a new key.
    pub async fn remove_person(&self, _note: Id, _user: &str) -> SyncResult<NoteSharing> {
        Err(SyncError::NotShared)
    }

    /// Cancels an invite.
    pub async fn cancel_invite(&self, _note: Id, _invite: &str) -> SyncResult<NoteSharing> {
        Err(SyncError::NotShared)
    }

    /// Turns the link on or off, or changes what it allows.
    pub async fn set_link(&self, _note: Id, _access: LinkAccess) -> SyncResult<NoteSharing> {
        Err(SyncError::NotShared)
    }

    /// Hands the note to another member.
    pub async fn transfer(&self, _note: Id, _user: &str) -> SyncResult<NoteSharing> {
        Err(SyncError::NotShared)
    }

    /// Accepts someone's changed keys after the person compared safety codes.
    pub async fn trust_new_keys(&self, _note: Id, _user: &str) -> SyncResult<NoteSharing> {
        Err(SyncError::NotShared)
    }

    /// Stops sharing a note this person owns.
    pub async fn stop(&self, _note: Id) -> SyncResult<()> {
        Err(SyncError::NotShared)
    }

    /// Leaves a note someone else shared.
    pub async fn leave(&self, _note: Id) -> SyncResult<()> {
        Err(SyncError::NotShared)
    }

    /// Notes others shared with this person.
    pub async fn shared_with_me(&self) -> SyncResult<Vec<SharedNote>> {
        Ok(Vec::new())
    }

    /// Sends this person's presence in a shared note.
    pub async fn presence(&self, _note: Id, _update: &str) -> SyncResult<()> {
        Ok(())
    }
}
