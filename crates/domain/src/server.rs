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
    /// The server serves the page a desktop app opens in the browser to unlock or add a passkey
    /// (crypto.md §11, §18). Server-level only: plans don't include it.
    PasskeyUnlock,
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

/// The ways a server lets people sign in. The app signs in with a password itself; passkeys and
/// social providers go through the server's page in the browser.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SignInMethods {
    pub password: bool,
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
    /// The models the server's AI gateway offers, in the server's order (empty without `ai`).
    #[serde(default)]
    pub ai_models: Vec<GatewayModel>,
    /// The cloud transcription service the server offers, if any.
    #[serde(default)]
    pub transcription: Option<TranscriptionService>,
}

// ---------- Server-backed services ---------- //

/// The API a gateway model is reached through. The app speaks it with its own provider clients.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum GatewayProtocol {
    /// The Anthropic Messages API.
    Anthropic,
    /// OpenAI Chat Completions (also how the server reaches Ollama models).
    Openai,
}

/// A model the server's AI gateway offers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct GatewayModel {
    /// The server's id for it, sent as the request's model.
    pub id: String,
    pub display_name: String,
    pub protocol: GatewayProtocol,
    /// Tokens the model reads at once, when the server says.
    pub context_window: Option<u32>,
}

/// How the app sends audio to a server's transcription provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum RelayTransport {
    /// A live WebSocket stream in the provider's own protocol (Soniox, Deepgram, AssemblyAI).
    Stream,
    /// One file per utterance, OpenAI-style.
    File,
}

/// The cloud transcription service a server offers: who does the work behind it and how the
/// app reaches it. Named in the confirmation before any audio is sent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TranscriptionService {
    /// The provider's name as the server's admin gave it ("Soniox").
    pub provider: String,
    /// The provider's protocol: `soniox`, `deepgram`, `assemblyai`, `openai` or `openai_compat`.
    pub protocol: String,
    pub transport: RelayTransport,
    /// The provider labels speakers while the meeting is live.
    pub live_speakers: bool,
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
    /// What the account has used this period, when the server says.
    #[serde(default)]
    pub usage: Option<AccountUsage>,
}

/// The day this month's allowances renew, for messages ("1 December"): the first of next
/// month in UTC, as servers meter by calendar month.
pub fn allowance_renewal_day(now: Timestamp) -> String {
    use chrono::Datelike;
    let today = now.date_naive();
    let (year, month) = if today.month() == 12 { (today.year() + 1, 1) } else { (today.year(), today.month() + 1) };
    chrono::NaiveDate::from_ymd_opt(year, month, 1).map(|day| day.format("%-d %B").to_string()).unwrap_or_else(|| "the first of next month".into())
}

/// What an account has used in one metering period (a calendar month in UTC on the server).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AccountUsage {
    /// When the period started.
    pub period_start: Timestamp,
    /// When it ends, and the monthly allowances renew.
    pub period_end: Timestamp,
    pub ai_credits: f64,
    pub transcription_seconds: f64,
    pub storage_bytes: f64,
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

/// A sign-in waiting for the person to finish it in their browser.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct BrowserSignIn {
    /// Matches the `sign_in_finished` event for this attempt.
    pub id: Id,
    /// The server's sign-in page for this attempt, to open (again) in the browser.
    pub url: String,
    pub server: ServerInfo,
}

/// How signing in with a password came out.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PasswordSignIn {
    /// Signed in.
    SignedIn { status: AccountStatus },
    /// The account uses two-step verification: a code from the person's authenticator app, or one
    /// of their backup codes, finishes signing in (`account_verify_code`) within 10 minutes.
    NeedsCode { server: ServerInfo },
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
    /// The account has keys but this computer doesn't. The password, a passkey or the recovery key
    /// unlocks it. `has_password` is true when the account's password can unlock it (signing in
    /// with the password usually already did), `has_passkey` when one of its passkeys can.
    /// `problem` says why an earlier attempt did not work.
    NeedsUnlock { has_recovery_key: bool, has_passkey: bool, has_password: bool, problem: Option<String> },
    /// Waiting for the person to touch their passkey on the page the app opened in their browser
    /// (desktop only). The page stops working at `expires_at`.
    AwaitingPasskey { expires_at: Timestamp },
    /// This computer holds the account's keys. `recovery_key_saved` is false while a recovery key
    /// made here hasn't been confirmed as saved. `password_unlock` says whether the account's
    /// password unlocks its notes on a new device.
    Ready { recovery_key_saved: bool, password_unlock: bool },
    /// The server's keys for the account differ from the ones this computer saw before. Nothing is
    /// encrypted or unlocked until that is resolved.
    KeysChanged { server_name: String },
    /// The account started over at `at` (its notes and keys were deleted, from a browser), so the
    /// keys this computer saw before are gone. Nothing is unlocked until the person continues,
    /// which forgets the old keys here (`encryption_start_fresh`).
    StartedOver { server_name: String, at: Timestamp },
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
    /// False when this computer doesn't trust the device as current: its certificate isn't signed
    /// by the account's current keys, or a device of the account removed it.
    pub verified: bool,
}

/// One of the account's passkeys, as Settings › Account and sync lists it. The same passkey
/// signs in; `unlocks` says whether it also unlocks the account's notes on a new device.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AccountPasskey {
    pub id: String,
    /// The name the person or their browser gave it ("iCloud Keychain"), if any.
    pub name: Option<String>,
    pub added_at: Timestamp,
    pub last_used_at: Option<Timestamp>,
    pub unlocks: bool,
    /// False when the server says it unlocks but its certificate isn't signed by the account's
    /// keys. Such a passkey is never trusted with the keys.
    pub verified: bool,
}

/// How adding a passkey went: done here (the web editor), or handed to the browser the app opened
/// (desktop), where the person finishes it and the list then shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PasskeyAdding {
    Added { passkeys: Vec<AccountPasskey> },
    InBrowser,
}

// ---------- Sync ---------- //

/// Where sync stands, for the one quiet indicator and Settings › Account and sync.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SyncStatus {
    /// Not syncing: signed out, or this computer doesn't hold the account's keys.
    Off,
    /// Everything here is on the server and everything there is here.
    Synced,
    /// Sending or fetching changes. During a first sync `done` counts the items so far.
    Syncing { done: Option<u32> },
    /// The server can't be reached. Changes are kept here and sent when it can.
    Offline,
    /// Something needs the person: what went wrong and what to do next, for people.
    Problem { problem: SyncProblem, message: String },
}

/// What kind of problem stopped part of sync, so the UI can offer the right next step.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum SyncProblem {
    /// The plan doesn't include sync: nothing new goes up, everything can still come down.
    PlanWithoutSync,
    /// The account's storage is full: files wait, text keeps syncing.
    StorageFull,
    /// Something the server sent didn't verify, or another failure that doesn't pass on its own.
    Failed,
}

/// Sync in full, for Settings › Account and sync.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SyncOverview {
    pub status: SyncStatus,
    /// When this computer last finished a sync with nothing left to send.
    pub last_synced_at: Option<Timestamp>,
    /// Bytes stored for the account on the server (ciphertext), when known.
    pub storage_used_bytes: Option<f64>,
    /// The plan's storage limit; `None` is unlimited or unknown.
    pub storage_quota_bytes: Option<f64>,
    /// Recordings go to the server too (Settings › Account and sync › Back up recordings).
    pub back_up_recordings: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowances_renew_on_the_first_of_next_month() {
        let at = |s: &str| s.parse::<Timestamp>().unwrap();
        assert_eq!(allowance_renewal_day(at("2026-11-26T10:00:00Z")), "1 December");
        assert_eq!(allowance_renewal_day(at("2026-12-31T23:59:00Z")), "1 January");
    }
}
