//! Which server the app is signed in to, kept in the settings table under its own key so saving
//! the settings document can never sign the app out.

use cilica_domain::ServerConnection;
use cilica_store::Db;

use crate::error::SyncResult;

/// The settings-table key for the connection.
const KEY: &str = "server_connection";

/// Reads and writes the one stored connection.
pub(crate) struct ConnectionRecord {
    db: Db,
}

impl ConnectionRecord {
    /// A record backed by `db`.
    pub fn new(db: Db) -> Self {
        Self { db }
    }

    /// The stored connection, or `None` for just this computer.
    pub async fn load(&self) -> SyncResult<Option<ServerConnection>> {
        Ok(self.db.get_json(KEY).await?)
    }

    /// Stores `connection`, replacing any other.
    pub async fn save(&self, connection: &ServerConnection) -> SyncResult<()> {
        Ok(self.db.set_json(KEY, connection).await?)
    }

    /// Forgets the connection.
    pub async fn clear(&self) -> SyncResult<()> {
        Ok(self.db.delete_value(KEY).await?)
    }
}
