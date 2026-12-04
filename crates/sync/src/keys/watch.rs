//! Watching the account while unlocked: checking the server again after a check that couldn't
//! reach it, re-attaching this device when the session moved, and moving the account to new keys
//! when a removal left that owed (crypto.md §12, §15). Realtime push replaces this in phase 4.

use std::sync::Arc;

use tokio_util::sync::CancellationToken;

use super::Keys;
use crate::connection::Caller;

/// How many looks pass between asking the key directory whether a rotation is owed.
const ROTATION_LOOK_EVERY: u32 = 3;

impl Keys {
    /// Looks at the account every so often until `stop` is cancelled.
    pub(super) fn spawn_watch(self: &Arc<Self>, stop: CancellationToken) {
        let keys = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop.cancelled() => return,
                    _ = tokio::time::sleep(keys.timing.watch) => {}
                }
                keys.look().await;
            }
        });
    }

    /// One look: a full check when the last one couldn't reach the server or the session moved,
    /// and any key rotation still owed (the directory is asked every few looks).
    async fn look(self: &Arc<Self>) {
        let (identity, verified) = {
            let live = self.live();
            (live.identity.clone(), live.verified)
        };
        let Some(identity) = identity else { return };
        if !verified {
            if let Err(error) = self.refresh().await {
                tracing::debug!(code = ?error.code(), "the encryption check failed again");
            }
            return;
        }
        let Ok(session) = self.session().await else { return };

        // A refused device route means the session moved, so check again (which re-attaches)
        let caller = Caller::device(&session.token, identity.device_id);
        match self.settle(session.client.current_device(caller).await).await {
            Ok(()) => {}
            Err(error) if error.has_status(403) => {
                let _ = self.refresh().await;
                return;
            }
            Err(error) => tracing::debug!(code = ?error.code(), "could not reach the server to look at the account"),
        }

        // Every few looks, whether a removal elsewhere left a rotation for this device
        let ask = {
            let mut live = self.live();
            live.looks = live.looks.wrapping_add(1);
            live.looks.is_multiple_of(ROTATION_LOOK_EVERY)
        };
        if ask && let Ok(directory) = session.client.key_status(Caller::session(&session.token)).await {
            let mut live = self.live();
            live.rotation_owed |= directory.rotation_pending;
            live.password_unlock = directory.password_unlock;
        }
        self.retry_rotations(&session, &identity).await;
    }
}
