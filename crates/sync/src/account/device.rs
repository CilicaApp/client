//! Waiting for the person to approve a device sign-in in their browser (RFC 8628 §3.4–3.5).

use std::time::Duration;

use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::connection::{DeviceCode, ServerClient, SessionToken, TokenPoll};
use crate::error::{SyncError, SyncResult};

/// Seconds added to the interval each time the server says `slow_down`.
const SLOW_DOWN_SECONDS: u32 = 5;
/// The longest wait between polls while the network is failing, in seconds.
const MAX_BACKOFF_SECONDS: u32 = 60;

/// Polls the server until the person approves, declines, the code runs out or the app cancels.
pub(crate) struct DevicePoller {
    client: ServerClient,
    code: DeviceCode,
    /// How long one of the server's seconds lasts: one second, except in tests.
    second: Duration,
    cancel: CancellationToken,
}

impl DevicePoller {
    /// A poller for `code`. Cancelling `cancel` stops it at once, even mid-request.
    pub fn new(client: ServerClient, code: DeviceCode, second: Duration, cancel: CancellationToken) -> Self {
        Self { client, code, second, cancel }
    }

    /// Waits for the session token. Network failures are retried with a growing pause until the
    /// code runs out; `slow_down` lengthens the interval for good.
    pub async fn wait_for_token(&self) -> SyncResult<SessionToken> {
        let deadline = Instant::now() + self.second * self.code.expires_in;
        let mut interval = self.code.interval;
        let mut failures: u32 = 0;
        loop {
            // Wait the interval (longer after network failures), never past the deadline
            let backoff = interval.saturating_mul(1 << failures.min(6)).min(MAX_BACKOFF_SECONDS.max(interval));
            let wait = (self.second * backoff).min(deadline.saturating_duration_since(Instant::now()));
            tokio::select! {
                _ = self.cancel.cancelled() => return Err(SyncError::Cancelled),
                _ = tokio::time::sleep(wait) => {}
            }
            if Instant::now() >= deadline {
                return Err(SyncError::SignInExpired);
            }

            // Ask once; a cancel drops the request in flight
            let poll = tokio::select! {
                _ = self.cancel.cancelled() => return Err(SyncError::Cancelled),
                poll = self.client.poll_device_token(&self.code) => poll,
            };
            match poll {
                Ok(TokenPoll::Granted(token)) => return Ok(token),
                Ok(TokenPoll::Pending) => failures = 0,
                Ok(TokenPoll::SlowDown) => {
                    failures = 0;
                    interval += SLOW_DOWN_SECONDS;
                }
                Err(error) if error.is_transient() => {
                    failures += 1;
                    tracing::debug!(%error, failures, "sign-in poll failed; trying again");
                }
                Err(error) => return Err(error),
            }
        }
    }
}
