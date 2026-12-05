//! sync_uploads: files on their way to the server, so a retry reuses the same blob.

use sqlx::Row;

use super::StoredRecord;
use crate::{Db, StoreResult};

/// A file upload started but not yet confirmed and recorded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingUpload {
    /// The record collection that will name the file (`attachment`, `recording`).
    pub collection: String,
    pub local_id: String,
    pub space_id: String,
    pub blob_id: String,
    /// The blob's 32-byte key.
    pub blob_key: Vec<u8>,
    /// The sealed size the server reserved.
    pub sealed_len: i64,
}

impl Db {
    /// The upload in progress for a file, if there is one.
    pub async fn sync_upload(&self, collection: &str, local_id: &str) -> StoreResult<Option<PendingUpload>> {
        let row = sqlx::query("SELECT space_id, blob_id, blob_key, sealed_len FROM sync_uploads WHERE collection = ? AND local_id = ?")
            .bind(collection)
            .bind(local_id)
            .fetch_optional(self.pool())
            .await?;
        row.map(|row| {
            Ok(PendingUpload {
                collection: collection.into(),
                local_id: local_id.into(),
                space_id: row.try_get(0)?,
                blob_id: row.try_get(1)?,
                blob_key: row.try_get(2)?,
                sealed_len: row.try_get(3)?,
            })
        })
        .transpose()
    }

    /// Remembers an upload before it starts, replacing any earlier one for the same file.
    pub async fn sync_save_upload(&self, upload: &PendingUpload) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO sync_uploads (collection, local_id, space_id, blob_id, blob_key, sealed_len) VALUES (?, ?, ?, ?, ?, ?) \
             ON CONFLICT(collection, local_id) DO UPDATE SET space_id = excluded.space_id, blob_id = excluded.blob_id, blob_key = excluded.blob_key, sealed_len = excluded.sealed_len",
        )
        .bind(&upload.collection)
        .bind(&upload.local_id)
        .bind(&upload.space_id)
        .bind(&upload.blob_id)
        .bind(&upload.blob_key)
        .bind(upload.sealed_len)
        .execute(self.pool())
        .await?;
        Ok(())
    }

    /// Forgets an upload that can't be continued, so the next attempt starts a new blob.
    pub async fn sync_forget_upload(&self, collection: &str, local_id: &str) -> StoreResult<()> {
        sqlx::query("DELETE FROM sync_uploads WHERE collection = ? AND local_id = ?").bind(collection).bind(local_id).execute(self.pool()).await?;
        Ok(())
    }

    /// Saves the record that names an uploaded file and forgets its upload, together, so a file is
    /// never left both recorded and still waiting.
    pub async fn sync_save_uploaded(&self, record: &StoredRecord) -> StoreResult<()> {
        let mut tx = self.begin_write().await?;
        super::save_record(&mut *tx, record).await?;
        sqlx::query("DELETE FROM sync_uploads WHERE collection = ? AND local_id = ?").bind(&record.collection).bind(&record.local_id).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }
}
