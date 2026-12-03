//! The sync engine (docs/proposals/server-plan.md §8): keeps this computer's notes and everything
//! that follows the person in step with the account's encrypted copy on the server.
//!
//! - **Local first.** Every write lands in SQLite as before; the store captures it for sync (a
//!   change feed for records, an outbox of Yjs updates for note bodies) and the engine sends it
//!   when it can. Nothing in the UI waits on the network, and everything works offline.
//! - **One engine per account.** It runs while the app is signed in and this computer holds the
//!   account's keys ([`SyncEngine::encryption_changed`]), and stops when either ends. Signing out
//!   forgets the account's sync state ([`SyncEngine::account_changed`]).
//! - **Rounds.** Each round records local changes, pulls what changed in the personal space since
//!   its cursor, writes it here, then pushes records (compare-and-set, merging and retrying when
//!   another device wrote first), note-body updates, first uploads, files and snapshots.
//! - **Live.** A WebSocket tells the engine when the space or an open note changes; the server's
//!   log stays the source of truth, so a lost socket only costs a little latency.
//!
//! See `record` for how records merge, `docs` for note bodies, `blobs` for files.

mod blobs;
mod clock;
mod docs;
mod keyring;
mod realtime;
mod record;
mod records;
mod worker;

#[cfg(test)]
mod tests;

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use cilica_domain::{
    AccountStatus, AppEvent, EncryptionStatus, Events, Id, ServerFeature, SyncOverview,
    SyncProblem, SyncStatus, Timestamp,
};
use cilica_store::Db;
use tokio::sync::{Notify, mpsc};
use tokio_util::sync::CancellationToken;

pub(crate) use self::clock::Clock;
pub(crate) use self::keyring::{Opener, Unopened};
use self::realtime::Live;
pub(crate) use self::record::{Payload, RecordState};
use crate::account::Account;
use crate::error::SyncResult;
use crate::keys::{KeySource, Keys};
pub(crate) use cilica_crypto::plaintext::{frame, unframe};

/// Settings key for when this computer last finished a sync.
const LAST_SYNCED_KEY: &str = "sync.last_synced_at";

// ---------- Timing ---------- //

/// How often the engine looks and how long it waits.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Timing {
    /// Between looks for local changes.
    pub poll: Duration,
    /// After a change, before sending, so a burst of typing goes as one push.
    pub debounce: Duration,
    /// Between pulls when nothing says anything changed (the socket can miss things).
    pub pull_every: Duration,
    /// The first wait after a failure; it doubles up to `max_backoff`, with jitter.
    pub backoff: Duration,
    pub max_backoff: Duration,
}

impl Timing {
    /// The app's pace.
    const APP: Self = Self {
        poll: Duration::from_millis(1500),
        debounce: Duration::from_millis(800),
        pull_every: Duration::from_secs(5 * 60),
        backoff: Duration::from_secs(2),
        max_backoff: Duration::from_secs(5 * 60),
    };
}

/// Where the engine keeps files on this computer.
#[derive(Debug, Clone)]
pub(crate) struct Folders {
    /// The app data folder: recording paths are relative to it.
    pub data: PathBuf,
    /// Images in notes (`attachments/<hash>.<ext>`).
    pub attachments: PathBuf,
}

// ---------- Status ---------- //

/// What the engine knows about how sync is going.
#[derive(Debug, Clone, Default)]
struct Health {
    running: bool,
    offline: bool,
    /// The plan doesn't include sync: reads only.
    read_only: bool,
    /// The account's storage is full: files wait.
    storage_full: bool,
    /// A failure that doesn't pass on its own, for people.
    failure: Option<String>,
    /// Working through changes; `Some` counts items during a first download.
    syncing: Option<Option<u32>>,
    last_synced_at: Option<Timestamp>,
}

impl Health {
    /// The one status the UI shows.
    fn status(&self) -> SyncStatus {
        if !self.running {
            return SyncStatus::Off;
        }
        if self.offline {
            return SyncStatus::Offline;
        }
        if let Some(message) = &self.failure {
            return SyncStatus::Problem {
                problem: SyncProblem::Failed,
                message: message.clone(),
            };
        }
        if self.read_only {
            return SyncStatus::Problem {
                problem: SyncProblem::PlanWithoutSync,
                message: "Your plan doesn't include sync, so changes stay on this computer. Everything already on the server still downloads.".into(),
            };
        }
        if let Some(done) = self.syncing {
            return SyncStatus::Syncing { done };
        }
        if self.storage_full {
            return SyncStatus::Problem {
                problem: SyncProblem::StorageFull,
                message: "Your storage is full, so new images and recordings wait on this computer. Text keeps syncing. Make room or upgrade your plan.".into(),
            };
        }
        SyncStatus::Synced
    }
}

/// What the engine and its tasks share.
pub(crate) struct Shared {
    db: Db,
    events: Events,
    account: Arc<Account>,
    keys: Arc<dyn KeySource>,
    folders: Folders,
    timing: Timing,
    health: Mutex<Health>,
    /// Pokes the worker: something changed, sync soon.
    wake: Notify,
    /// Notes open in the editor, followed live.
    following: Mutex<BTreeSet<Id>>,
    /// Tells the live connection to follow different notes.
    live: Mutex<Option<mpsc::UnboundedSender<Live>>>,
    /// The account's devices may have changed (one was removed here): look again next round.
    devices_stale: AtomicBool,
}

impl Shared {
    /// The in-memory health. A panic elsewhere never makes it unusable.
    fn health(&self) -> MutexGuard<'_, Health> {
        self.health.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Changes the health and tells the UI when the status it shows changed.
    fn update(&self, change: impl FnOnce(&mut Health)) {
        let (before, after) = {
            let mut health = self.health();
            let before = health.status();
            change(&mut health);
            (before, health.status())
        };
        if before != after {
            self.events.emit(AppEvent::SyncChanged { status: after });
        }
    }
}

// ---------- Engine ---------- //

/// A running worker and how to stop it.
struct Running {
    cancel: CancellationToken,
}

/// The sync engine. One per app, beside the [`Account`] and [`Keys`]; share it behind an `Arc`.
pub struct SyncEngine {
    shared: Arc<Shared>,
    running: Mutex<Option<Running>>,
}

impl SyncEngine {
    /// The engine for `account`, taking keys from `keys`, syncing `db`, with files under
    /// `data_dir` (recordings) and `attachments_dir` (images). Call
    /// [`SyncEngine::encryption_changed`] and [`SyncEngine::account_changed`] with every event of
    /// those kinds so it starts and stops with them.
    pub fn new(
        account: Arc<Account>,
        keys: Arc<Keys>,
        db: Db,
        events: Events,
        data_dir: PathBuf,
        attachments_dir: PathBuf,
    ) -> Arc<Self> {
        Self::with_source(
            account,
            keys,
            db,
            events,
            Folders {
                data: data_dir,
                attachments: attachments_dir,
            },
            Timing::APP,
        )
    }

    /// As [`SyncEngine::new`] with any key source and pace (tests).
    pub(crate) fn with_source(
        account: Arc<Account>,
        keys: Arc<dyn KeySource>,
        db: Db,
        events: Events,
        folders: Folders,
        timing: Timing,
    ) -> Arc<Self> {
        let shared = Shared {
            db,
            events,
            account,
            keys,
            folders,
            timing,
            health: Mutex::new(Health::default()),
            wake: Notify::new(),
            following: Mutex::new(BTreeSet::new()),
            live: Mutex::new(None),
            devices_stale: AtomicBool::new(false),
        };
        Arc::new(Self {
            shared: Arc::new(shared),
            running: Mutex::new(None),
        })
    }

    // ---------- Following the account ---------- //

    /// Starts syncing when this computer holds the account's keys, and stops otherwise. Cheap;
    /// call it with every `encryption_changed`.
    pub fn encryption_changed(self: &Arc<Self>, status: &EncryptionStatus) {
        if matches!(status, EncryptionStatus::Ready { .. }) {
            self.start()
        } else {
            self.stop()
        }
    }

    /// Signing out stops sync and forgets the account's sync state on this computer (notes stay;
    /// signing in again merges them with the account's). Call it with every `account_changed`.
    pub fn account_changed(self: &Arc<Self>, status: &AccountStatus) {
        if matches!(status, AccountStatus::Local) {
            self.stop();
            let db = self.shared.db.clone();
            tokio::spawn(async move {
                if let Err(error) = db.sync_stop().await {
                    tracing::warn!(%error, "could not forget the account's sync state");
                }
                if let Err(error) = db.delete_value(LAST_SYNCED_KEY).await {
                    tracing::debug!(%error, "could not forget when this computer last synced");
                }
            });
        } else {
            // The plan may have changed: look again
            self.shared.wake.notify_one();
        }
    }

    /// Starts the worker, unless it is running.
    fn start(self: &Arc<Self>) {
        let mut running = self.running.lock().unwrap_or_else(|p| p.into_inner());
        if running.is_some() {
            return;
        }
        let cancel = CancellationToken::new();
        *running = Some(Running {
            cancel: cancel.clone(),
        });
        let shared = Arc::clone(&self.shared);
        shared.update(|health| {
            *health = Health {
                running: true,
                ..Health::default()
            }
        });
        tokio::spawn(async move { worker::run(shared, cancel).await });
    }

    /// Stops the worker and its live connection. Changes keep being captured for next time.
    pub fn stop(&self) {
        if let Some(running) = self
            .running
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            running.cancel.cancel();
        }
        *self.shared.live.lock().unwrap_or_else(|p| p.into_inner()) = None;
        self.shared.update(|health| *health = Health::default());
    }

    // ---------- Reading ---------- //

    /// Where sync stands, from memory. No network.
    pub fn status(&self) -> SyncStatus {
        self.shared.health().status()
    }

    /// Sync in full for Settings: status, when it last finished, storage used against the plan's
    /// limit (as `/me` last said), and whether recordings are backed up.
    pub async fn overview(&self) -> SyncResult<SyncOverview> {
        let remembered = self.shared.health().last_synced_at;
        let last_synced_at = match remembered {
            Some(at) => Some(at),
            None => {
                self.shared
                    .db
                    .get_json::<Timestamp>(LAST_SYNCED_KEY)
                    .await?
            }
        };
        let details = match self.shared.account.status().await? {
            AccountStatus::SignedIn { details, .. } => details,
            AccountStatus::Local => None,
        };
        let entitlements = details.as_ref().map(|details| &details.entitlements);
        Ok(SyncOverview {
            status: self.status(),
            last_synced_at,
            storage_used_bytes: entitlements
                .and_then(|e| e.usage.as_ref())
                .map(|usage| usage.storage_bytes),
            storage_quota_bytes: entitlements.and_then(|e| e.quotas.storage_bytes),
            back_up_recordings: self.shared.db.get_settings().await?.sync.back_up_recordings,
        })
    }

    // ---------- Asking ---------- //

    /// Syncs soon, without waiting for the next look.
    pub fn sync_now(&self) {
        self.shared.wake.notify_one();
    }

    /// The account's devices changed (this computer removed one): looks at them again and syncs
    /// soon, so the removed one's scheduled tasks move here.
    pub fn devices_changed(&self) {
        self.shared
            .devices_stale
            .store(true, std::sync::atomic::Ordering::Relaxed);
        self.shared.wake.notify_one();
    }

    /// The notes open in the editor, so their changes from other devices arrive live.
    pub fn follow_notes(&self, notes: Vec<Id>) {
        let notes: BTreeSet<Id> = notes.into_iter().collect();
        let changed = {
            let mut following = self
                .shared
                .following
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let changed = *following != notes;
            *following = notes;
            changed
        };
        if changed && let Some(live) = &*self.shared.live.lock().unwrap_or_else(|p| p.into_inner())
        {
            let _ = live.send(Live::Follow);
        }
    }

    /// One round, now, outside the background loop (tests drive devices step by step).
    #[cfg(test)]
    pub(crate) async fn round(&self) -> SyncResult<()> {
        let cancel = CancellationToken::new();
        let (signals, _) = mpsc::unbounded_channel();
        let result = async {
            worker::Worker::start(&self.shared, &cancel, signals)
                .await?
                .sync()
                .await
        }
        .await;
        cancel.cancel();
        result
    }

    /// Fetches an image this computer doesn't have yet (`attachments/<name>`), when the account
    /// has it. Returns whether it was downloaded just now (so the editor shows it again).
    pub async fn fetch_attachment(&self, name: &str) -> SyncResult<bool> {
        blobs::fetch_attachment(&self.shared, name).await
    }
}

/// Whether the account's plan, as last fetched, includes sync. Unknown counts as yes; the server
/// has the last word (402).
async fn plan_includes_sync(account: &Account) -> bool {
    match account.status().await {
        Ok(AccountStatus::SignedIn {
            details: Some(details),
            ..
        }) => details.entitlements.features.contains(&ServerFeature::Sync),
        _ => true,
    }
}
