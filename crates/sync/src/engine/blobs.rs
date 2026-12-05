//! Files (docs/sync/crypto.md §8): images in notes, and recordings when "Back up recordings" is
//! on. Each file is encrypted on the way up with its own random key, in 64 KiB chunks as it is
//! read (never whole in memory), sent to the link the server hands out, confirmed, then named in
//! a record (`attachment` by file name, `recording` by note) that carries the blob's id and key.
//! Other computers download images in the background and on demand, and recordings when they
//! back recordings up too. A full account pauses uploads; text keeps syncing.
//!
//! An upload keeps its blob id and key (`sync_uploads`) until the file's record is saved, so a
//! retry, in a later round or after a restart, asks the server for the same blob: the server
//! holds room for an unconfirmed upload until it sweeps it, and a retry never holds it twice.
//! After a sweep the same id simply starts afresh.

use std::path::{Path, PathBuf};

use base64ct::{Base64UrlUnpadded, Encoding};
use cilica_crypto::{BlobKey, BlobOpener, BlobSealer, CHUNK_SIZE, Id as CryptoId};
use cilica_domain::{Id, new_id};
use cilica_store::sync::{Fields, LocalRow, PendingUpload, StoredRecord};
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use uuid::Uuid;

use super::Shared;
use super::record::RecordState;
use super::worker::Worker;
use crate::connection::{Caller, ServerClient};
use crate::error::{SyncError, SyncResult};
use crate::proto;

/// Most files downloaded in the background per round, so a big restore doesn't hold up text.
const DOWNLOADS_PER_ROUND: usize = 20;

/// A file's blob as its record names it.
struct BlobRef {
    blob: Uuid,
    key: BlobKey,
}

impl BlobRef {
    /// The blob a record's values name, if they do.
    fn from_fields(fields: &Fields) -> Option<Self> {
        let blob = Uuid::parse_str(fields.get("blob")?.as_str()?).ok()?;
        let key: [u8; 32] = Base64UrlUnpadded::decode_vec(fields.get("key")?.as_str()?).ok()?.try_into().ok()?;
        Some(Self { blob, key: BlobKey::from_bytes(&key) })
    }
}

impl Worker {
    // ---------- Up ---------- //

    /// Uploads images (and recordings, when backed up) the account doesn't have yet. Stops at a
    /// full account and says so, until its plan or usage changes.
    pub(super) async fn upload_files(&mut self) -> SyncResult<()> {
        if self.shared.health().storage_full {
            return Ok(());
        }
        let result: SyncResult<()> = async {
            // Images in the attachments folder without a record
            for (name, path) in self.unsent_attachments().await? {
                let (blob, size) = self.upload_file("attachment", &name, &path).await?;
                self.record_file("attachment", &name, json!({ "blob": blob.blob.to_string(), "key": key_text(&blob.key), "size": size })).await?;
            }

            // Recordings, when this computer backs them up
            if self.shared.db.get_settings().await?.sync.back_up_recordings {
                for (note, relative) in self.shared.db.notes_with_recordings().await? {
                    if self.shared.db.sync_record("recording", &note.to_string()).await?.is_some() {
                        continue;
                    }
                    let path = self.shared.folders.data.join(&relative);
                    if !tokio::fs::metadata(&path).await.is_ok_and(|meta| meta.is_file()) {
                        continue;
                    }
                    let (blob, size) = self.upload_file("recording", &note.to_string(), &path).await?;
                    self.record_file("recording", &note.to_string(), json!({ "path": relative, "blob": blob.blob.to_string(), "key": key_text(&blob.key), "size": size })).await?;
                }
            }
            Ok(())
        }
        .await;
        match result {
            Err(error) if error.has_code("storage_full") => {
                self.shared.update(|health| health.storage_full = true);
                Ok(())
            }
            other => other,
        }
    }

    /// Image files with no record yet, by name.
    async fn unsent_attachments(&self) -> SyncResult<Vec<(String, PathBuf)>> {
        let mut found = Vec::new();
        let Ok(mut entries) = tokio::fs::read_dir(&self.shared.folders.attachments).await else { return Ok(found) };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || !entry.file_type().await.is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            if self.shared.db.sync_record("attachment", &name).await?.is_none() {
                found.push((name, entry.path()));
            }
        }
        Ok(found)
    }

    /// Encrypts and uploads one file as it reads it, then confirms it, as the blob an earlier
    /// attempt for the same file started when there is one. Returns the blob and the file's size.
    async fn upload_file(&mut self, collection: &str, local_id: &str, path: &Path) -> SyncResult<(BlobRef, u64)> {
        self.busy();
        let size = tokio::fs::metadata(path).await.map_err(|_| self.file_problem())?.len();
        let sealed_len = BlobSealer::sealed_len(size);
        let blob = self.upload_blob(collection, local_id, sealed_len).await?;
        let upload = proto::BlobUpload { blob_id: blob.blob.to_string(), space_id: self.keyring.space_id.to_string(), size: sealed_len };

        // Ask for a link; a blob the server already stored was confirmed by an earlier attempt
        // whose answer never arrived, and a blob it can't continue starts again next round
        let ticket = match self.session.client.start_blob_upload(self.caller(), &upload).await {
            Ok(ticket) => ticket,
            Err(error) if error.has_code("blob_exists") => return Ok((blob, size)),
            Err(error) if error.has_code("blob_changed") => {
                self.shared.db.sync_forget_upload(collection, local_id).await?;
                return Err(error);
            }
            Err(error) => return Err(error),
        };

        // Stream the file through the sealer; its fresh nonce prefix makes sealing again under the
        // same key safe
        let file = tokio::fs::File::open(path).await.map_err(|_| self.file_problem())?;
        let sealer = BlobSealer::new(&blob.key, crypto_id(blob.blob));
        let stream = futures_util::stream::unfold((file, Some(sealer)), |(mut file, sealer)| async move {
            let mut sealer = sealer?;
            let mut buffer = vec![0u8; CHUNK_SIZE];
            match file.read(&mut buffer).await {
                Ok(0) => Some((sealer.finish().map_err(std::io::Error::other), (file, None))),
                Ok(read) => {
                    let piece = sealer.update(&buffer[..read]).map_err(std::io::Error::other);
                    Some((piece, (file, Some(sealer))))
                }
                Err(error) => Some((Err(error), (file, None))),
            }
        });

        // Send and confirm. A server storing files itself answers `blob_exists` when an earlier
        // attempt's bytes all arrived; those are confirmed instead
        match self.session.client.upload_to(&ticket, reqwest::Body::wrap_stream(stream), sealed_len).await {
            Err(error) if !error.has_code("blob_exists") => return Err(error),
            _ => {}
        }
        self.session.client.finish_blob_upload(self.caller(), blob.blob).await?;
        Ok((blob, size))
    }

    /// The blob to upload a file as: the one an earlier attempt started, when it was for this
    /// space and the same size, or a new one, remembered before anything is sent.
    async fn upload_blob(&self, collection: &str, local_id: &str, sealed_len: u64) -> SyncResult<BlobRef> {
        let space_id = self.keyring.space_id.to_string();
        if let Some(earlier) = self.shared.db.sync_upload(collection, local_id).await?
            && earlier.space_id == space_id
            && u64::try_from(earlier.sealed_len).ok() == Some(sealed_len)
            && let (Ok(blob), Ok(key)) = (Uuid::parse_str(&earlier.blob_id), <[u8; 32]>::try_from(earlier.blob_key.as_slice()))
        {
            return Ok(BlobRef { blob, key: BlobKey::from_bytes(&key) });
        }
        let blob = BlobRef { blob: Uuid::from_bytes(*new_id().as_bytes()), key: BlobKey::generate() };
        let upload = PendingUpload {
            collection: collection.into(),
            local_id: local_id.into(),
            space_id,
            blob_id: blob.blob.to_string(),
            blob_key: blob.key.to_bytes().to_vec(),
            sealed_len: i64::try_from(sealed_len).map_err(|_| self.file_problem())?,
        };
        self.shared.db.sync_save_upload(&upload).await?;
        Ok(blob)
    }

    /// Records a file this computer just uploaded, to send with the other records, and forgets
    /// its upload in the same step.
    async fn record_file(&mut self, collection: &str, local_id: &str, fields: Value) -> SyncResult<()> {
        let stored = self.shared.db.sync_record(collection, local_id).await?;
        let mut state = stored.as_ref().map(|r| RecordState::parse(&r.state)).unwrap_or_default();
        let fields = fields.as_object().cloned().unwrap_or_default();
        state.capture(Some(LocalRow { fields, stamp: None, defaults: None }), &self.clock);
        state.written();
        let record = StoredRecord {
            record_id: self.keyring.record_id(collection, local_id).to_string(),
            collection: collection.into(),
            local_id: local_id.into(),
            change: stored.as_ref().map_or(0, |r| r.change),
            state: state.to_json(),
            dirty: true,
            pending: false,
        };
        Ok(self.shared.db.sync_save_uploaded(&record).await?)
    }

    // ---------- Down ---------- //

    /// Downloads, in the background, images the account has that this computer doesn't, and
    /// recordings when this computer backs them up.
    pub(super) async fn download_files(&mut self) -> SyncResult<()> {
        let mut fetched = 0;
        for record in self.shared.db.sync_records_in("attachment").await? {
            if fetched >= DOWNLOADS_PER_ROUND {
                return Ok(());
            }
            let Some(values) = RecordState::parse(&record.state).values() else { continue };
            let target = self.shared.folders.attachments.join(safe_name(&record.local_id)?);
            if target.exists() {
                continue;
            }
            match download(&self.session.client, self.caller(), &values, &target).await {
                Ok(()) => fetched += 1,
                Err(error) => tracing::info!(code = ?error.code(), "an image couldn't be downloaded yet"),
            }
        }

        if !self.shared.db.get_settings().await?.sync.back_up_recordings {
            return Ok(());
        }
        for record in self.shared.db.sync_records_in("recording").await? {
            if fetched >= DOWNLOADS_PER_ROUND {
                return Ok(());
            }
            let Some(values) = RecordState::parse(&record.state).values() else { continue };
            let (Ok(note), Some(relative)) = (Id::parse_str(&record.local_id), values.get("path").and_then(Value::as_str)) else { continue };
            let Ok(current) = self.shared.db.get_note_audio(note).await else { continue };
            if current.0.is_some_and(|path| self.shared.folders.data.join(path).exists()) {
                continue;
            }
            let Some(target) = inside(&self.shared.folders.data, relative) else { continue };
            match download(&self.session.client, self.caller(), &values, &target).await {
                Ok(()) => {
                    self.shared.db.set_note_audio(note, Some(relative), current.1).await?;
                    fetched += 1;
                }
                Err(error) => tracing::info!(code = ?error.code(), "a recording couldn't be downloaded yet"),
            }
        }
        Ok(())
    }

    /// The error for a local file that can't be read.
    fn file_problem(&self) -> SyncError {
        SyncError::Server { status: 0, code: None, message: "Cilica couldn't read a file to back it up. It will try again.".into() }
    }
}

/// Fetches one image now, for the editor. Returns whether it was downloaded just now.
pub(super) async fn fetch_attachment(shared: &Shared, name: &str) -> SyncResult<bool> {
    let target = shared.folders.attachments.join(safe_name(name)?);
    if target.exists() {
        return Ok(false);
    }
    let Some(record) = shared.db.sync_record("attachment", name).await? else { return Ok(false) };
    let Some(values) = RecordState::parse(&record.state).values() else { return Ok(false) };
    let session = shared.account.session().await?;
    let device = shared.keys.personal(&session).await?.identity.device_id;
    download(&session.client, Caller::device(&session.token, device), &values, &target).await?;
    Ok(true)
}

/// Downloads and decrypts the blob a record names into `target`, through a partial file so a
/// cut-off download never looks like the file.
async fn download(client: &ServerClient, caller: Caller<'_>, values: &Fields, target: &Path) -> SyncResult<()> {
    let blob = BlobRef::from_fields(values).ok_or(SyncError::Unverified { host: client.address().host() })?;
    let ticket = client.blob_download(caller, blob.blob).await?;
    let response = client.download_stream(&ticket).await?;

    // Decrypt as it arrives into the partial file, then move it into place
    let folder = target.parent().ok_or(SyncError::Keychain)?;
    tokio::fs::create_dir_all(folder).await.map_err(|_| write_problem())?;
    let partial = folder.join(format!(".{}.part", target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()));
    let mut file = tokio::fs::File::create(&partial).await.map_err(|_| write_problem())?;
    let mut opener = BlobOpener::new(&blob.key, crypto_id(blob.blob));
    let mut stream = response.bytes_stream();
    let unverified = || SyncError::Unverified { host: client.address().host() };
    let written = async {
        while let Some(piece) = stream.next().await {
            let piece = piece.map_err(|_| SyncError::Unreachable { host: client.address().host() })?;
            let plain = opener.update(&piece).map_err(|_| unverified())?;
            file.write_all(&plain).await.map_err(|_| write_problem())?;
        }
        let last = opener.finish().map_err(|_| unverified())?;
        file.write_all(&last).await.map_err(|_| write_problem())?;
        file.flush().await.map_err(|_| write_problem())?;
        Ok::<(), SyncError>(())
    }
    .await;
    drop(file);
    if let Err(error) = written {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(error);
    }
    tokio::fs::rename(&partial, target).await.map_err(|_| write_problem())?;
    Ok(())
}

/// The error for a file that can't be written here.
fn write_problem() -> SyncError {
    SyncError::Server { status: 0, code: None, message: "Cilica couldn't save a file from your account on this computer. Check there is space on the disk.".into() }
}

/// An attachment name that stays inside its folder.
fn safe_name(name: &str) -> SyncResult<&str> {
    let plain = !name.is_empty() && !name.starts_with('.') && !name.contains(['/', '\\']) && name != "..";
    if plain { Ok(name) } else { Err(SyncError::Unverified { host: "the server".into() }) }
}

/// `relative` under `root`, refusing anything that would leave it.
fn inside(root: &Path, relative: &str) -> Option<PathBuf> {
    let path = Path::new(relative);
    let plain = path.components().all(|part| matches!(part, std::path::Component::Normal(_)));
    plain.then(|| root.join(path))
}

/// A blob key as a record carries it.
fn key_text(key: &BlobKey) -> String {
    Base64UrlUnpadded::encode_string(key.to_bytes().as_ref())
}

/// A UUID as the crypto layouts carry it.
fn crypto_id(id: Uuid) -> CryptoId {
    CryptoId::from_bytes(*id.as_bytes())
}
