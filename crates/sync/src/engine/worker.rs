//! The worker: one task per running engine that syncs in rounds, waits between them, backs off
//! after failures (honouring the server's `retry-after`) and keeps the live connection going.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::sync::Arc;
use std::time::{Duration, Instant};

use cilica_domain::now;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::clock::Clock;
use super::keyring::{Keyring, Unopened};
use super::realtime::{self, Signal};
use super::{LAST_SYNCED_KEY, Shared, plan_includes_sync};
use crate::account::Session;
use crate::connection::Caller;
use crate::error::{SyncError, SyncResult};

/// Most local changes recorded per batch.
pub(super) const BATCH: u32 = 200;
/// How long a round works before the status says Syncing.
const SHOW_SYNCING_AFTER: Duration = Duration::from_millis(1000);

// ---------- The loop ---------- //

/// Runs rounds until `cancel`: after a change (debounced), when the server says something
/// changed, and every so often; backing off after failures.
pub(super) async fn run(shared: Arc<Shared>, cancel: CancellationToken) {
    let (signals_tx, mut signals) = mpsc::unbounded_channel::<Signal>();
    let mut worker: Option<Worker> = None;
    let mut failures = 0u32;
    let mut wait = Duration::ZERO;
    let mut last_pull = Instant::now();
    shared.wake.notify_one();

    loop {
        // Wait for a reason to sync
        let due = tokio::select! {
            _ = cancel.cancelled() => break,
            _ = tokio::time::sleep(wait.max(shared.timing.poll)) => wait > Duration::ZERO || last_pull.elapsed() >= shared.timing.pull_every,
            _ = shared.wake.notified(), if wait.is_zero() => {
                tokio::select! { _ = cancel.cancelled() => break, _ = tokio::time::sleep(shared.timing.debounce) => {} }
                true
            }
            Some(signal) = signals.recv() => {
                if let Some(worker) = worker.as_mut() {
                    worker.signal(signal).await;
                }
                wait.is_zero()
            }
        };
        if !due && !shared.db.sync_has_local_changes().await.unwrap_or(false) {
            continue;
        }

        // Start (or restart) the worker, then sync
        let result = async {
            if worker.is_none() {
                let started = Worker::start(&shared, &cancel, signals_tx.clone()).await?;
                worker = Some(started);
            }
            worker.as_mut().expect("started above").sync().await
        }
        .await;
        last_pull = Instant::now();
        wait = Duration::ZERO;
        match result {
            Ok(()) => failures = 0,
            Err(error) => {
                failures += 1;
                wait = settle(&shared, &cancel, &mut worker, error, failures).await;
            }
        }
    }
    *shared.live.lock().unwrap_or_else(|p| p.into_inner()) = None;
}

/// Decides what a failed round means and how long to wait before the next.
async fn settle(shared: &Shared, cancel: &CancellationToken, worker: &mut Option<Worker>, error: SyncError, failures: u32) -> Duration {
    let backoff = backoff(shared.timing.backoff, shared.timing.max_backoff, failures);
    match error {
        // The network or the server is away: keep changes here and try later
        SyncError::Unreachable { .. } | SyncError::TimedOut { .. } => {
            shared.update(|health| health.offline = true);
            backoff
        }
        SyncError::Server { status, .. } if status >= 500 => {
            shared.update(|health| health.offline = true);
            backoff
        }
        // The server asked for a pause
        SyncError::Busy { retry_after, .. } => retry_after.max(shared.timing.backoff) + jitter(retry_after / 4 + shared.timing.backoff),
        // Signed out, or the keys went away: the engine is stopped from outside
        SyncError::SessionEnded | SyncError::NotSignedIn => {
            if let Err(error) = shared.account.refresh().await {
                tracing::info!(code = ?error.code(), "could not check the session after the server ended it");
            }
            cancel.cancel();
            Duration::ZERO
        }
        SyncError::Locked | SyncError::KeysChanged { .. } | SyncError::DeviceRemoved => {
            *worker = None;
            shared.update(|health| health.failure = Some(error.to_string()));
            shared.timing.max_backoff
        }
        // Anything else: say so, start afresh later
        other => {
            tracing::warn!(code = ?other.code(), "a sync round failed");
            *worker = None;
            shared.update(|health| {
                health.syncing = None;
                health.failure = Some(other.to_string());
            });
            backoff
        }
    }
}

/// `base` doubled per failure up to `max`, with up to as much again of jitter so a fleet of
/// computers coming back after an outage spreads out.
fn backoff(base: Duration, max: Duration, failures: u32) -> Duration {
    let wait = base.saturating_mul(1u32 << failures.saturating_sub(1).min(16)).min(max);
    wait / 2 + jitter(wait / 2)
}

/// [`backoff`], for the tests.
#[cfg(test)]
pub(super) fn backoff_for_test(base: Duration, max: Duration, failures: u32) -> Duration {
    backoff(base, max, failures)
}

/// A random duration up to `max`.
pub(super) fn jitter(max: Duration) -> Duration {
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos());
    let fraction = (hasher.finish() % 10_000) as u32;
    max.mul_f64(f64::from(fraction) / 10_000.0)
}

// ---------- The worker ---------- //

/// One signed-in, unlocked session's sync: the server, the keys and the clock.
pub(super) struct Worker {
    pub shared: Arc<Shared>,
    pub session: Session,
    pub keyring: Keyring,
    pub clock: Clock,
    /// Counted items while downloading for the first time.
    pub first_download: Option<u32>,
    /// When the current round began.
    round_started: Instant,
}

impl Worker {
    /// Takes the session and the keys, starts capturing for the account (afresh for a new
    /// one), and opens the live connection.
    pub(super) async fn start(shared: &Arc<Shared>, cancel: &CancellationToken, signals: mpsc::UnboundedSender<Signal>) -> SyncResult<Self> {
        let session = shared.account.session().await?;
        let personal = shared.keys.personal(&session).await?;
        let devices = shared.keys.devices(&session).await?;
        let device_id = personal.identity.device_id;
        let account = format!("{} {}", session.connection.url, session.connection.account_id);

        // Capture for this account; a device syncing for the first time gets its own Yjs client ID
        let fresh = shared.db.sync_start(&account).await?;
        shared.db.bind_doc_client_to_device(&device_id.to_string()).await?;
        let state = shared.db.sync_state().await?;
        let keyring = Keyring::new(personal.identity, personal.space_id, personal.epoch, personal.key, devices);
        let first_download = (fresh || shared.db.sync_cursor(&keyring.space_id.to_string()).await? == 0).then_some(0);
        if fresh {
            tracing::info!("starting a first sync for this account");
        }

        // Live updates
        let live = realtime::start(Arc::clone(shared), &session, keyring.space_id, device_id, cancel.child_token(), signals);
        *shared.live.lock().unwrap_or_else(|p| p.into_inner()) = Some(live);
        Ok(Self { shared: Arc::clone(shared), clock: Clock::new(device_id, &state.hlc), session, keyring, first_download, round_started: Instant::now() })
    }

    /// The session as this device.
    pub fn caller(&self) -> Caller<'_> {
        Caller::device(&self.session.token, self.keyring.identity.device_id)
    }

    /// One full round: record local changes, pull, write what came, push, files, compaction.
    pub(super) async fn sync(&mut self) -> SyncResult<()> {
        let read_only = !plan_includes_sync(&self.shared.account).await;
        self.round_started = Instant::now();
        let first = self.first_download;
        self.shared.update(|health| {
            health.read_only = read_only;
            if first.is_some() {
                health.syncing = Some(first);
            }
        });

        // Bring this computer up to date with the account first, so pushes merge
        self.capture().await?;
        self.pull().await?;
        self.apply_pending().await?;
        self.catch_up_docs().await?;

        // Then send, unless the plan says reads only
        if !read_only {
            let pushed = async {
                self.push_records().await?;
                self.upload_docs().await?;
                self.push_doc_updates().await?;
                // Files after text, then the records that name them
                self.upload_files().await?;
                self.push_records().await?;
                self.compact().await
            }
            .await;
            match pushed {
                Err(SyncError::Server { code: Some(code), .. }) if code == "sync_unavailable" => {
                    self.shared.update(|health| health.read_only = true);
                }
                other => other?,
            }
        }
        self.download_files().await?;
        self.shared.db.sync_set_hlc(self.clock.last().as_str()).await?;

        // Done: synced when nothing is left to send
        self.first_download = None;
        let backlog = self.shared.db.sync_backlog().await?;
        let read_only = self.shared.health().read_only;
        if backlog.is_empty() || read_only {
            let at = now();
            self.shared.db.set_json(LAST_SYNCED_KEY, &at).await?;
            self.shared.update(|health| {
                health.last_synced_at = Some(at);
                health.offline = false;
                health.failure = None;
                health.syncing = None;
            });
        } else {
            self.shared.update(|health| {
                health.offline = false;
                health.failure = None;
            });
            self.shared.wake.notify_one();
        }
        Ok(())
    }

    /// Shows Syncing once a round has been at work for a moment, so quick rounds (a save while
    /// typing) don't make the status flicker.
    pub fn busy(&self) {
        if self.round_started.elapsed() >= SHOW_SYNCING_AFTER {
            self.shared.update(|health| {
                if health.syncing.is_none() {
                    health.syncing = Some(None);
                }
            });
        }
    }

    /// Counts items during a first download, for the status.
    pub fn progress(&mut self, items: usize) {
        self.busy();
        if let Some(done) = self.first_download.as_mut() {
            *done = done.saturating_add(u32::try_from(items).unwrap_or(u32::MAX));
            let done = *done;
            self.shared.update(|health| health.syncing = Some(Some(done)));
        }
    }

    /// Handles a signal from the live connection.
    async fn signal(&mut self, signal: Signal) {
        match signal {
            Signal::DocUpdates { doc, updates } => {
                if let Err(error) = self.apply_live_updates(doc, updates).await {
                    tracing::debug!(code = ?error.code(), "live note updates will arrive with the next pull");
                }
            }
            Signal::EntitlementsChanged => {
                if let Err(error) = self.shared.account.refresh().await {
                    tracing::info!(code = ?error.code(), "could not fetch the account after its plan changed");
                }
                self.shared.update(|health| health.storage_full = false);
            }
        }
    }

    // ---------- Keys ---------- //

    /// Opens an envelope, refreshing the account's devices or the space's older keys once when
    /// the keyring doesn't have what it needs yet.
    pub async fn open(&mut self, bytes: &[u8], kind: cilica_crypto::Kind, object: uuid::Uuid) -> SyncResult<Option<Vec<u8>>> {
        for attempt in 0..2 {
            match self.keyring.open(bytes, kind, object) {
                Ok(plaintext) => return Ok(Some(plaintext)),
                Err(Unopened::Invalid) => break,
                Err(_) if attempt == 1 => break,
                Err(Unopened::UnknownDevice) => {
                    let devices = self.shared.keys.devices(&self.session).await?;
                    self.keyring.set_devices(devices);
                }
                Err(Unopened::UnknownEpoch) => self.refresh_keys().await?,
            }
        }
        tracing::warn!(?kind, "something the server sent didn't verify as written by one of the account's devices; left out");
        Ok(None)
    }

    /// Takes the space's current key again (another device may have changed it) and opens the
    /// older ones from the epoch chain.
    async fn refresh_keys(&mut self) -> SyncResult<()> {
        let personal = self.shared.keys.personal(&self.session).await?;
        let mut keys = std::collections::BTreeMap::new();
        let links = self.session.client.space_chain(self.caller(), personal.space_id).await?;
        let mut key = personal.key.clone();
        let mut epoch = personal.epoch;
        let at = |epoch: u32| cilica_crypto::SpaceEpoch::new(crate::keys::crypto_id(personal.space_id), epoch);
        while epoch > 0 {
            let Some(link) = links.iter().find(|link| link.epoch == epoch) else { break };
            let Ok(previous) = key.open_previous(at(epoch), &link.wrapped_previous.0) else { break };
            keys.insert(epoch - 1, previous.clone());
            key = previous;
            epoch -= 1;
        }
        let mut keyring = Keyring::new(personal.identity, personal.space_id, personal.epoch, personal.key, std::collections::HashMap::new());
        keyring.add_keys(keys);
        keyring.set_devices(self.shared.keys.devices(&self.session).await?);
        self.keyring = keyring;
        Ok(())
    }
}
