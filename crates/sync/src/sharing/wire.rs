//! The server's sharing API (docs/sync/server-api.md, "Sharing"): shared spaces, people, invites,
//! links, keys for members and new epochs. Everything here is ids, roles, public keys, signatures
//! and sealed keys; notes themselves sync through `/api/v1/sync` in their own space.

use cilica_domain::Timestamp;
use reqwest::Method;
use serde::de::IgnoredAny;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::connection::{AccountKeysWire, Bytes, Caller, ChainLinkWire, MemberGrantWire, RemovalWire, ServerClient};
use crate::error::SyncResult;

// ---------- Listing ---------- //

/// `GET /api/v1/shares`.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct SharesWire {
    pub shared: Vec<ShareWire>,
}

/// A shared space the account is in.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ShareWire {
    pub space_id: Uuid,
    pub role: u8,
    pub owner_id: String,
    #[serde(default)]
    pub owner_name: Option<String>,
    pub has_key: bool,
    pub created_at: Timestamp,
}

/// `GET /api/v1/shares/pending`.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct PendingWire {
    pub grants: Vec<PendingGrantWire>,
    pub rotations: Vec<PendingRotationWire>,
}

/// A member waiting for the key at the current epoch, with the email and statement the owner's
/// device added them with (crypto.md §19), when the server kept one.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingGrantWire {
    pub space_id: Uuid,
    pub user_id: String,
    pub role: u8,
    pub epoch: u32,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub added: Option<StatementWire>,
}

/// An owner's device saying it added someone's email with a role (crypto.md §19).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatementWire {
    pub device_id: Uuid,
    pub at_ms: u64,
    pub signature: Bytes,
}

/// A space that needs a new key.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingRotationWire {
    pub space_id: Uuid,
}

// ---------- Rosters ---------- //

/// `GET /api/v1/shares/{space}` (crypto.md §17).
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct RosterWire {
    pub space: RosterSpaceWire,
    pub role: u8,
    pub people: Vec<PersonWire>,
    pub grants: Vec<GrantRowWire>,
    #[serde(default)]
    pub invites: Vec<InviteWire>,
    pub link: Option<LinkWire>,
    #[serde(default)]
    pub links: Vec<LinkHistoryWire>,
    #[serde(default)]
    pub guests: Vec<GuestWire>,
}

/// The space in a roster.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RosterSpaceWire {
    pub owner_id: String,
    pub epoch: u32,
}

/// Someone who is or was in the space.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PersonWire {
    pub user_id: String,
    pub name: String,
    pub email: Option<String>,
    pub member: bool,
    pub role: Option<u8>,
    pub has_key: bool,
    pub keys: Option<AccountKeysWire>,
    #[serde(default)]
    pub devices: Vec<PersonDeviceWire>,
}

/// One of a person's devices.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PersonDeviceWire {
    pub id: Uuid,
    pub sign_pk: Bytes,
    pub enc_pk: Bytes,
    pub certificate: Bytes,
    pub certified_at_ms: u64,
    #[serde(default)]
    pub generation: u32,
    /// Another device's signed statement that it removed this one (crypto.md §21), if any.
    #[serde(default)]
    pub removal: Option<RemovalWire>,
}

/// A grant at one epoch.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GrantRowWire {
    pub user_id: String,
    pub epoch: u32,
    pub role: u8,
    pub granted_by: Uuid,
    pub wrapped: Bytes,
    pub signature: Bytes,
}

/// An invite that hasn't been taken up.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InviteWire {
    pub id: String,
    pub email: String,
    pub role: u8,
    pub expires_at: Timestamp,
}

/// The link that's on.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LinkWire {
    pub id: Uuid,
    pub role: u8,
    pub sealed_secret: Bytes,
    pub secret_epoch: u32,
}

/// A link the space has had, with every certificate.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct LinkHistoryWire {
    pub id: Uuid,
    pub certificates: Vec<Bytes>,
}

/// A guest vouched for by a link.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct GuestWire {
    pub certificate: Bytes,
}

// ---------- Changes ---------- //

/// `POST /api/v1/shares/{space}/people`: a member, an invite, or nobody with that email.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AddedWire {
    pub member: Option<AddedMemberWire>,
    pub no_account: Option<NoAccountWire>,
}

/// Nobody has the email, and whether the server would let them sign up.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NoAccountWire {
    pub email: String,
    pub can_sign_up: bool,
}

/// `GET /api/v1/shares/people`.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct PeopleWire {
    pub people: Vec<PersonSuggestionWire>,
}

/// Someone in one of the account's organisations.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PersonSuggestionWire {
    pub user_id: String,
    pub name: String,
    pub email: String,
}

/// Someone added who has keys.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AddedMemberWire {
    pub user_id: String,
}

/// A grant for one member at an epoch.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EpochGrantWire {
    #[serde(flatten)]
    pub grant: MemberGrantWire,
    pub epoch: u32,
}

/// `PUT /api/v1/shares/{space}/people/{user}`: a new role with the owner's device's statement for
/// it, and for someone who holds the key, the key at that role.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoleChangeWire {
    pub user_id: String,
    pub role: u8,
    #[serde(flatten)]
    pub key: Option<HeldKeyWire>,
    pub added: StatementWire,
}

/// The key at a role for someone who holds it: a grant (crypto.md §4) at `epoch`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HeldKeyWire {
    pub epoch: u32,
    pub wrapped: Bytes,
    pub signature: Bytes,
}

/// The link's key re-wrapped for a new epoch.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LinkRewrapWire {
    pub wrap: Bytes,
    pub sealed_secret: Bytes,
}

/// `POST /api/v1/shares/{space}/rotate` and `/owner`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SharedRotateWire {
    pub epoch: u32,
    pub grants: Vec<MemberGrantWire>,
    pub wrapped_previous: Bytes,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<LinkRewrapWire>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
}

/// `POST /api/v1/shares/{space}/link`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NewLinkWire {
    pub id: Uuid,
    pub role: u8,
    pub certificate: Bytes,
    pub wrap: Bytes,
    pub sealed_secret: Bytes,
    pub epoch: u32,
}

// ---------- Requests ---------- //

impl ServerClient {
    /// What's shared with the account.
    pub(crate) async fn shares(&self, caller: Caller<'_>) -> SyncResult<SharesWire> {
        self.call(Method::GET, "/api/v1/shares", caller, None::<&()>).await
    }

    /// What the owner's devices owe: keys for members waiting, spaces that need a new key.
    pub(crate) async fn shares_pending(&self, caller: Caller<'_>) -> SyncResult<PendingWire> {
        self.call(Method::GET, "/api/v1/shares/pending", caller, None::<&()>).await
    }

    /// Starts sharing a note in a new space.
    pub(crate) async fn create_share(&self, caller: Caller<'_>, space: Uuid, grant: &crate::connection::SealedGrantWire) -> SyncResult<()> {
        let body = serde_json::json!({ "spaceId": space, "grant": grant });
        self.call::<IgnoredAny>(Method::POST, "/api/v1/shares", caller, Some(&body)).await.map(drop)
    }

    /// A shared space's roster.
    pub(crate) async fn roster(&self, caller: Caller<'_>, space: Uuid) -> SyncResult<RosterWire> {
        self.call(Method::GET, &format!("/api/v1/shares/{space}"), caller, None::<&()>).await
    }

    /// Stops sharing.
    pub(crate) async fn stop_share(&self, caller: Caller<'_>, space: Uuid) -> SyncResult<()> {
        self.call_empty(Method::DELETE, &format!("/api/v1/shares/{space}"), caller).await
    }

    /// Adds someone by email with the owner's device's statement that it did; `invite` asks for an
    /// invite to sign up when they have no account.
    pub(crate) async fn add_person(&self, caller: Caller<'_>, space: Uuid, email: &str, role: u8, invite: bool, added: &StatementWire) -> SyncResult<AddedWire> {
        let body = serde_json::json!({ "email": email, "role": role, "invite": invite, "added": added });
        self.call(Method::POST, &format!("/api/v1/shares/{space}/people"), caller, Some(&body)).await
    }

    /// People in the account's organisations whose name or email has `query` in it.
    pub(crate) async fn search_people(&self, caller: Caller<'_>, query: &str) -> SyncResult<PeopleWire> {
        let query: String = url::form_urlencoded::byte_serialize(query.as_bytes()).collect();
        self.call(Method::GET, &format!("/api/v1/shares/people?q={query}"), caller, None::<&()>).await
    }

    /// Wraps the key for a member at an epoch.
    pub(crate) async fn grant_member(&self, caller: Caller<'_>, space: Uuid, grant: &EpochGrantWire) -> SyncResult<()> {
        self.call::<IgnoredAny>(Method::POST, &format!("/api/v1/shares/{space}/people/{}/grant", grant.grant.user_id), caller, Some(grant)).await.map(drop)
    }

    /// Changes a member's role.
    pub(crate) async fn set_member_role(&self, caller: Caller<'_>, space: Uuid, change: &RoleChangeWire) -> SyncResult<()> {
        self.call::<IgnoredAny>(Method::PUT, &format!("/api/v1/shares/{space}/people/{}", change.user_id), caller, Some(change)).await.map(drop)
    }

    /// Removes someone, or leaves.
    pub(crate) async fn remove_person(&self, caller: Caller<'_>, space: Uuid, user: &str) -> SyncResult<()> {
        self.call_empty(Method::DELETE, &format!("/api/v1/shares/{space}/people/{user}"), caller).await
    }

    /// Cancels an invite.
    pub(crate) async fn cancel_invite(&self, caller: Caller<'_>, space: Uuid, invite: &str) -> SyncResult<()> {
        self.call_empty(Method::DELETE, &format!("/api/v1/shares/{space}/invites/{invite}"), caller).await
    }

    /// Moves a shared space to its next epoch, or hands it over (`user_id` set).
    pub(crate) async fn rotate_share(&self, caller: Caller<'_>, space: Uuid, body: &SharedRotateWire) -> SyncResult<()> {
        let path = if body.user_id.is_some() { format!("/api/v1/shares/{space}/owner") } else { format!("/api/v1/shares/{space}/rotate") };
        self.call::<IgnoredAny>(Method::POST, &path, caller, Some(body)).await.map(drop)
    }

    /// Turns the link on.
    pub(crate) async fn create_link(&self, caller: Caller<'_>, space: Uuid, body: &NewLinkWire) -> SyncResult<()> {
        self.call::<IgnoredAny>(Method::POST, &format!("/api/v1/shares/{space}/link"), caller, Some(body)).await.map(drop)
    }

    /// Changes what the link allows.
    pub(crate) async fn set_link_role(&self, caller: Caller<'_>, space: Uuid, role: u8, certificate: &[u8]) -> SyncResult<()> {
        let body = serde_json::json!({ "role": role, "certificate": Bytes(certificate.to_vec()) });
        self.call::<IgnoredAny>(Method::PUT, &format!("/api/v1/shares/{space}/link"), caller, Some(&body)).await.map(drop)
    }

    /// Turns the link off.
    pub(crate) async fn disable_link(&self, caller: Caller<'_>, space: Uuid) -> SyncResult<()> {
        self.call_empty(Method::DELETE, &format!("/api/v1/shares/{space}/link"), caller).await
    }

    /// A shared space's epoch chain.
    pub(crate) async fn share_chain(&self, caller: Caller<'_>, space: Uuid) -> SyncResult<Vec<ChainLinkWire>> {
        self.space_chain(caller, space).await
    }
}
