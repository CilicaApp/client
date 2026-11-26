//! What the server's own services (the AI gateway and cloud transcription, plan §11) need to call
//! the server as this account from this computer: the server's address, the session token and
//! this device's id. The server only serves a device that is set up for the account, so access
//! needs this computer's keys to be unlocked.

use std::fmt;

use uuid::Uuid;

use super::Keys;
use crate::connection::SessionToken;
use crate::error::{SyncError, SyncResult};

// ---------- ServiceAccess ---------- //

/// The address, session and device a server-backed service calls with. Holds the session token:
/// send it to `server_url` and nowhere else. `Debug` never shows it.
pub struct ServiceAccess {
    /// The signed-in server's normalised address (`https://example.com`).
    pub server_url: String,
    /// The session, for `Authorization: Bearer`.
    pub token: SessionToken,
    /// This computer's id in the account, for `X-Cilica-Device`.
    pub device_id: Uuid,
}

impl fmt::Debug for ServiceAccess {
    /// The address and device only.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ServiceAccess").field("server_url", &self.server_url).field("device_id", &self.device_id).finish_non_exhaustive()
    }
}

impl Keys {
    /// Access for a server-backed service, read fresh each time. Fails with
    /// [`SyncError::NotSignedIn`] when signed out and [`SyncError::Locked`] until this computer is
    /// set up for the account (its keys unlocked for this very server and account).
    pub async fn service_access(&self) -> SyncResult<ServiceAccess> {
        // The session, then this computer's identity in the same account
        let session = self.account.session().await?;
        let identity = self.live().identity.clone().ok_or(SyncError::Locked)?;
        let same_account = identity.server == session.connection.url && identity.account_id.to_string() == session.connection.account_id;
        if !same_account {
            return Err(SyncError::Locked);
        }
        Ok(ServiceAccess { server_url: session.connection.url, token: session.token, device_id: identity.device_id })
    }
}
