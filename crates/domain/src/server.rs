//! Connecting to a Cilica server (docs/proposals/server-plan.md §4, §5, §10). These types cross
//! IPC; the client itself lives in `crates/sync`.
//!
//! The session token is never part of any of these types: it stays in the OS keychain.

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::{Id, Timestamp};

// ---------- Servers ---------- //

/// Something a server can offer, or a plan can include.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum ServerFeature {
    Sync,
    Backup,
    WebEditor,
    Sharing,
    LinkSharing,
    Collaboration,
    Transcription,
    Ai,
    RemoteTasks,
}

/// Who may create an account on a server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum SignUpPolicy {
    Open,
    /// Only people the server's admin invites.
    Invite,
    /// Only email addresses on domains the admin allows.
    Domains,
    Closed,
}

/// The ways a server lets people sign in (on its own web page; the app only sees the result).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SignInMethods {
    pub password: bool,
    pub magic_link: bool,
    pub passkey: bool,
    /// Social providers by name ("google", "apple").
    pub social: Vec<String>,
}

/// Links the server's operator set. Each is an `https://` (or local `http://`) address, or absent.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Type)]
pub struct OperatorLinks {
    pub upgrade: Option<String>,
    pub billing: Option<String>,
    pub privacy: Option<String>,
    pub support: Option<String>,
}

/// A server's public description (its capabilities document), as the app shows it before and
/// after signing in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct ServerInfo {
    /// The normalised address: `https://example.com`, or a local `http://` one.
    pub url: String,
    pub name: String,
    pub version: String,
    pub sign_in: SignInMethods,
    pub sign_up: SignUpPolicy,
    /// What the server offers, in a stable order.
    pub features: Vec<ServerFeature>,
    pub links: OperatorLinks,
    /// Largest single upload, in bytes.
    pub max_upload_bytes: f64,
}

// ---------- Accounts ---------- //

/// The signed-in person, as the server knows them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct ServerAccount {
    pub id: String,
    pub email: String,
    pub name: String,
    pub email_verified: bool,
}

/// A plan or add-on, by name.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct PlanRef {
    pub id: String,
    pub name: String,
}

/// Where an account stands with its plan.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum EntitlementState {
    Active,
    /// The plan has ended but everything still works for a short while.
    Grace,
    /// The plan has ended; the account is back on the server's default plan.
    Lapsed,
}

/// Limits that come with a plan. `None` means unlimited.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Type)]
pub struct PlanQuotas {
    pub storage_bytes: Option<f64>,
    pub transcription_seconds_per_month: Option<f64>,
    pub ai_credits_per_month: Option<f64>,
    pub seats: Option<f64>,
    pub remote_tasks: Option<f64>,
}

/// What the account can use right now.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct Entitlements {
    pub plan: PlanRef,
    pub addons: Vec<PlanRef>,
    /// Features switched on, in a stable order.
    pub features: Vec<ServerFeature>,
    pub quotas: PlanQuotas,
    pub state: EntitlementState,
    /// When the current plan ends, if it does.
    pub valid_until: Option<Timestamp>,
}

/// The server this app is signed in to, as kept in the database. Nothing here is secret: the
/// session token lives in the OS keychain.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct ServerConnection {
    pub url: String,
    pub server_name: String,
    pub account_id: String,
    pub account_email: String,
    pub signed_in_at: Timestamp,
}

/// What the server said when the app last asked.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AccountDetails {
    pub server: ServerInfo,
    pub account: ServerAccount,
    pub entitlements: Entitlements,
    pub checked_at: Timestamp,
}

/// How this app uses Cilica: on its own, or signed in to a server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AccountStatus {
    /// Just this computer. Nothing is sent anywhere.
    Local,
    SignedIn {
        connection: ServerConnection,
        /// `None` until the server has answered since the app started.
        details: Option<Box<AccountDetails>>,
        /// Why the latest check did not reach the server, for people.
        problem: Option<String>,
    },
}

// ---------- Signing in ---------- //

/// A sign-in waiting for the person to approve it in their browser.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SignInCode {
    /// Matches the `sign_in_finished` event for this attempt.
    pub id: Id,
    /// The code the browser shows, so the person can check it is this app asking.
    pub user_code: String,
    /// The sign-in page, for people to type in by hand.
    pub verification_uri: String,
    /// The sign-in page with the code filled in.
    pub verification_uri_complete: String,
    pub server: ServerInfo,
}

// ---------- Encryption and devices ---------- //

/// Where end-to-end encryption stands on this computer for the signed-in account (plan §6).
/// Signing in is not unlocking: an account's notes open only on devices that hold its keys.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EncryptionStatus {
    /// Not signed in to a server.
    Off,
    /// Asking the server about the account's keys.
    Checking,
    /// The server could not be reached to check. `problem` says why, for people.
    Unavailable { problem: String },
    /// The account has no keys yet: this is its first device, and setting up creates them.
    NeedsSetUp,
    /// The account has keys but this computer doesn't. Another device approves it, or the
    /// recovery key unlocks it. `problem` says why an earlier attempt did not work.
    NeedsUnlock { has_recovery_key: bool, problem: Option<String> },
    /// Waiting for another device to approve this one. Both show `pairing_code`.
    AwaitingApproval { pairing_code: String, expires_at: Timestamp },
    /// This computer holds the account's keys. `recovery_key_saved` is false while a recovery key
    /// made here hasn't been confirmed as saved.
    Ready { recovery_key_saved: bool },
    /// The server's keys for the account differ from the ones this computer saw before. Nothing is
    /// encrypted or unlocked until that is resolved.
    KeysChanged { server_name: String },
}

/// A recovery key to show once. It is the only copy: the server keeps the account keys wrapped
/// by it but never the key itself.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct RecoveryKey {
    /// 14 groups of four characters joined by hyphens.
    pub code: String,
}

/// One of the account's devices, as Settings › Account and sync lists it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AccountDevice {
    pub id: String,
    pub name: String,
    /// `macos`, `windows`, `linux`, `web`, `ios` or `android`.
    pub platform: String,
    pub added_at: Timestamp,
    pub last_seen_at: Timestamp,
    pub this_device: bool,
    /// False when the device's certificate isn't signed by the account's keys: the server listed
    /// a device the account never approved.
    pub verified: bool,
}

/// A new device asking to join the account, waiting for one of its devices to approve it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct DeviceApprovalRequest {
    pub id: String,
    pub name: String,
    pub platform: String,
    /// The code the new device shows, computed here from its keys. Approve only when they match.
    pub pairing_code: String,
    pub requested_at: Timestamp,
    pub expires_at: Timestamp,
}
