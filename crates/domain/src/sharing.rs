//! Sharing notes and editing them together (docs/proposals/server-plan.md §9): the share dialog's
//! state, what's shared with the person, and who else is in a note right now.

use serde::{Deserialize, Serialize};

use crate::{Id, Timestamp};

/// What someone may do in a shared note.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ShareRole {
    /// Reads.
    Viewer,
    /// Reads and edits.
    Editor,
    /// Edits and decides who has access.
    Owner,
}

impl ShareRole {
    /// The role's byte in key grants (crypto.md §4).
    pub fn to_byte(self) -> u8 {
        match self {
            Self::Viewer => 1,
            Self::Editor => 2,
            Self::Owner => 3,
        }
    }

    /// The role for a grant's byte.
    pub fn from_byte(byte: u8) -> Option<Self> {
        match byte {
            1 => Some(Self::Viewer),
            2 => Some(Self::Editor),
            3 => Some(Self::Owner),
            _ => None,
        }
    }

    /// Whether the role may change the note.
    pub fn can_edit(self) -> bool {
        !matches!(self, Self::Viewer)
    }
}

/// General access: only the people added, or anyone with the link.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum LinkAccess {
    /// Only people added.
    Off,
    /// Anyone with the link can view.
    View,
    /// Anyone with the link can edit.
    Edit,
}

/// A person in the share dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
pub struct SharePerson {
    pub user_id: String,
    pub name: String,
    /// Only the owner sees emails.
    pub email: Option<String>,
    pub role: ShareRole,
    pub is_you: bool,
    /// Added, but the owner's computer hasn't shared the key with them yet.
    pub waiting_for_key: bool,
    /// Twelve groups of five digits to compare in person (crypto.md §10), when their keys are known.
    pub safety_code: Option<String>,
    /// Their keys changed since this computer first saw them and the change couldn't be verified.
    /// Nothing more is shared with them until the person checks the safety code and confirms.
    pub key_changed: bool,
}

/// Someone invited by email who doesn't have an account with keys yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
pub struct ShareInvite {
    pub id: String,
    pub email: String,
    pub role: ShareRole,
    pub expires_at: Timestamp,
}

/// Whether this server and the person's plan let them share.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
pub struct SharingOffer {
    /// Adding people is possible.
    pub people: bool,
    /// Turning on a link is possible.
    pub links: bool,
    /// Why not, in words, when one of them isn't.
    pub reason: Option<String>,
}

/// Everything the share dialog shows for one note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
pub struct NoteSharing {
    pub note_id: Id,
    /// The note is in a shared space of its own.
    pub shared: bool,
    /// This person's role: `Owner` for a note that isn't shared yet.
    pub role: ShareRole,
    pub owner_name: String,
    pub people: Vec<SharePerson>,
    pub invites: Vec<ShareInvite>,
    pub link: LinkAccess,
    /// The link to copy, when one is on.
    pub link_url: Option<String>,
    /// This person was added but doesn't have the key yet.
    pub waiting_for_key: bool,
    pub offer: SharingOffer,
}

/// A note someone else shared with this person, for the sidebar's Shared with me.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
pub struct SharedNote {
    /// The note here, once its key and first sync arrived.
    pub note_id: Option<Id>,
    pub space_id: String,
    /// Empty until the note has arrived.
    pub title: String,
    pub owner_name: String,
    pub role: ShareRole,
    /// Waiting for the owner's computer to share the key.
    pub waiting_for_key: bool,
    /// A note that hasn't opened here because an owner's keys changed in a way that doesn't
    /// verify: who, and the safety code to compare before confirming. `None` otherwise.
    pub owner_keys_changed: Option<ChangedOwnerKeys>,
    pub shared_at: Timestamp,
}

/// An owner of a note shared with this person whose keys changed in a way that doesn't verify. The
/// note stays closed until the person compares the safety code with them and confirms.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
pub struct ChangedOwnerKeys {
    pub user_id: String,
    pub name: String,
    /// Twelve groups of five digits, as the share dialog shows them.
    pub safety_code: String,
}

/// Someone in one of the person's organisations who can be shared with, suggested as they type.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
pub struct PersonSuggestion {
    pub user_id: String,
    pub name: String,
    pub email: String,
}

/// Nobody on the server has the email someone tried to add.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
pub struct NoAccount {
    pub email: String,
    /// The server's sign-up policy would let them make an account, so an invite could help.
    pub can_sign_up: bool,
}

/// What adding someone by email did: the dialog's new state, and `no_account` when nobody has
/// that email (nothing was created; the dialog offers the note's link instead).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
pub struct AddedPerson {
    pub sharing: NoteSharing,
    pub no_account: Option<NoAccount>,
}
