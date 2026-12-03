//! §8 Blobs: streaming encryption of attachments, images and recordings.
//!
//! Layout: `version(u8 = 1) || blob_id(16) || nonce_prefix(19)`, then STREAM chunks
//! (XChaCha20-Poly1305, nonce = `nonce_prefix || counter(u32) || last(u8)`). Every chunk but
//! the last holds exactly [`CHUNK_SIZE`] bytes of plaintext; the last holds fewer, possibly
//! none, and is marked final, so truncation at any point is detected.

use core::fmt;

use zeroize::Zeroizing;

use crate::encoding::Reader;
use crate::primitives::{
    NONCE_LEN, TAG_LEN, open_with_nonce, random, random_secret, seal_with_nonce,
};
use crate::{Error, Id, Result};

/// Plaintext bytes per STREAM chunk: 64 KiB.
pub const CHUNK_SIZE: usize = 64 * 1024;

/// Per-chunk AAD prefix.
const CONTEXT: &[u8] = b"cilica/blob/v1";

/// The blob format version.
const VERSION: u8 = 1;

/// Length of the STREAM nonce prefix.
const PREFIX_LEN: usize = 19;

/// Length of the blob header.
const HEADER_LEN: usize = 1 + 16 + PREFIX_LEN;

/// Length of a full encrypted chunk.
const SEALED_CHUNK: usize = CHUNK_SIZE + TAG_LEN;

// ---------- Keys ---------- //

/// A blob's own random key, carried inside the encrypted record that references the blob.
#[derive(Clone)]
pub struct BlobKey(Zeroizing<[u8; 32]>);

impl BlobKey {
    /// Creates a key for a new blob.
    pub fn generate() -> Self {
        Self(random_secret())
    }

    /// Restores a key read from a decrypted record.
    pub fn from_bytes(bytes: &[u8; 32]) -> Self {
        Self(Zeroizing::new(*bytes))
    }

    /// The raw key, for the record that references the blob. Handle with care.
    pub fn to_bytes(&self) -> Zeroizing<[u8; 32]> {
        self.0.clone()
    }

    /// Encrypts a whole blob held in memory. Fails only with [`Error::BlobTooLarge`].
    pub fn seal(&self, blob_id: Id, plaintext: &[u8]) -> Result<Vec<u8>> {
        let mut sealer = BlobSealer::new(self, blob_id);
        let mut out = sealer.update(plaintext)?;
        out.extend(sealer.finish()?);
        Ok(out)
    }

    /// Decrypts a whole blob held in memory. Fails with [`Error::Blob`] if it belongs to
    /// another blob id or was tampered with, reordered or truncated.
    pub fn open(&self, blob_id: Id, sealed: &[u8]) -> Result<Vec<u8>> {
        let mut opener = BlobOpener::new(self, blob_id);
        let mut out = opener.update(sealed)?;
        out.extend(opener.finish()?);
        Ok(out)
    }
}

impl fmt::Debug for BlobKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("BlobKey(..)")
    }
}

// ---------- STREAM ---------- //

/// The state shared by sealing and opening: key, nonce prefix, AAD and chunk counter.
struct Stream {
    key: Zeroizing<[u8; 32]>,
    prefix: [u8; PREFIX_LEN],
    /// `"cilica/blob/v1" || blob_id`, the same for every chunk.
    aad: Vec<u8>,
    /// The next chunk's index. Wider than STREAM's 32-bit counter so running out is detected
    /// rather than wrapping.
    counter: u64,
}

impl Stream {
    /// Starts a stream for one blob.
    fn new(key: &BlobKey, blob_id: Id, prefix: [u8; PREFIX_LEN]) -> Self {
        Self {
            key: key.0.clone(),
            prefix,
            aad: [CONTEXT, blob_id.as_bytes()].concat(),
            counter: 0,
        }
    }

    /// The nonce for the next chunk, advancing the counter. Fails once the 32-bit counter is
    /// spent, so a nonce is never reused.
    fn next_nonce(&mut self, last: bool) -> Option<[u8; NONCE_LEN]> {
        let counter = u32::try_from(self.counter).ok()?;
        self.counter += 1;
        let mut nonce = [0u8; NONCE_LEN];
        nonce[..PREFIX_LEN].copy_from_slice(&self.prefix);
        nonce[PREFIX_LEN..PREFIX_LEN + 4].copy_from_slice(&counter.to_be_bytes());
        nonce[NONCE_LEN - 1] = u8::from(last);
        Some(nonce)
    }

    /// Encrypts the next chunk.
    fn seal_chunk(&mut self, chunk: &[u8], last: bool) -> Result<Vec<u8>> {
        let nonce = self.next_nonce(last).ok_or(Error::BlobTooLarge)?;
        Ok(seal_with_nonce(&self.key, &nonce, &self.aad, chunk))
    }

    /// Decrypts the next chunk.
    fn open_chunk(&mut self, chunk: &[u8], last: bool) -> Result<Vec<u8>> {
        let nonce = self.next_nonce(last).ok_or(Error::Blob)?;
        let mut plaintext =
            open_with_nonce(&self.key, &nonce, &self.aad, chunk).ok_or(Error::Blob)?;
        Ok(core::mem::take(&mut *plaintext))
    }
}

// ---------- Sealing ---------- //

/// Encrypts a blob piece by piece, so a large file never has to sit in memory whole.
///
/// Feed plaintext to [`Self::update`] in pieces of any size and append each returned piece of
/// ciphertext; the first carries the header. [`Self::finish`] returns the final chunk.
pub struct BlobSealer {
    stream: Stream,
    /// The header, until it has been returned with the first output.
    header: Option<[u8; HEADER_LEN]>,
    /// Plaintext not yet sealed: less than one chunk, allocated once so it never reallocates.
    buffer: Zeroizing<Vec<u8>>,
}

impl BlobSealer {
    /// Starts encrypting a blob under a fresh random nonce prefix.
    pub fn new(key: &BlobKey, blob_id: Id) -> Self {
        let prefix = random::<PREFIX_LEN>();
        let mut header = [0u8; HEADER_LEN];
        header[0] = VERSION;
        header[1..17].copy_from_slice(blob_id.as_bytes());
        header[17..].copy_from_slice(&prefix);
        Self {
            stream: Stream::new(key, blob_id, prefix),
            header: Some(header),
            buffer: Zeroizing::new(Vec::with_capacity(CHUNK_SIZE)),
        }
    }

    /// The size of a sealed blob of `plaintext` bytes: the header, the plaintext, and a tag per
    /// chunk (every blob ends with a final chunk, empty when the size is a multiple of a chunk).
    pub fn sealed_len(plaintext: u64) -> u64 {
        let chunks = plaintext / CHUNK_SIZE as u64 + 1;
        HEADER_LEN as u64 + plaintext + chunks * TAG_LEN as u64
    }

    /// Encrypts the next piece of plaintext and returns the ciphertext ready so far. Fails
    /// only with [`Error::BlobTooLarge`], past 256 TiB.
    pub fn update(&mut self, mut data: &[u8]) -> Result<Vec<u8>> {
        let mut out = self.take_header();
        while !data.is_empty() {
            // Fill the buffer up to one chunk
            let take = data.len().min(CHUNK_SIZE - self.buffer.len());
            let (head, rest) = data.split_at(take);
            self.buffer.extend_from_slice(head);
            data = rest;

            // A full chunk is never the last one, so it can go out now
            if self.buffer.len() == CHUNK_SIZE {
                out.extend(self.stream.seal_chunk(&self.buffer, false)?);
                self.buffer.clear();
            }
        }
        Ok(out)
    }

    /// Encrypts what's left as the final chunk and returns the rest of the ciphertext.
    pub fn finish(mut self) -> Result<Vec<u8>> {
        let mut out = self.take_header();
        out.extend(self.stream.seal_chunk(&self.buffer, true)?);
        Ok(out)
    }

    /// The header the first time it's asked for, nothing after.
    fn take_header(&mut self) -> Vec<u8> {
        self.header.take().map(Vec::from).unwrap_or_default()
    }
}

// ---------- Opening ---------- //

/// Decrypts a blob piece by piece.
///
/// Feed ciphertext to [`Self::update`] in pieces of any size. Each returned piece of plaintext
/// is authentic, but the blob is only complete, and not truncated, once [`Self::finish`]
/// succeeds: on any error, discard everything this opener returned. After an error every call
/// fails.
pub struct BlobOpener {
    key: BlobKey,
    /// The blob the caller expects; a header naming another blob is rejected.
    blob_id: Id,
    /// The stream, once the header has arrived.
    stream: Option<Stream>,
    /// Ciphertext not yet opened: at most one full chunk plus the latest piece.
    buffer: Vec<u8>,
    /// Set by any error, after which every call fails.
    failed: bool,
}

impl BlobOpener {
    /// Starts decrypting the blob `blob_id`.
    pub fn new(key: &BlobKey, blob_id: Id) -> Self {
        Self {
            key: key.clone(),
            blob_id,
            stream: None,
            buffer: Vec::new(),
            failed: false,
        }
    }

    /// Decrypts every complete non-final chunk received so far. Fails with [`Error::Blob`]
    /// for another blob's header or a chunk that doesn't authenticate, and with
    /// [`Error::UnsupportedVersion`] for a newer format.
    pub fn update(&mut self, data: &[u8]) -> Result<Vec<u8>> {
        let result = self.process(data);
        self.failed = result.is_err();
        result
    }

    /// Decrypts the final chunk. Fails with [`Error::Blob`] if the blob is truncated or the
    /// final chunk doesn't authenticate.
    pub fn finish(mut self) -> Result<Vec<u8>> {
        let (Some(stream), false) = (self.stream.as_mut(), self.failed) else {
            return Err(Error::Blob);
        };
        if self.buffer.len() < TAG_LEN {
            return Err(Error::Blob);
        }
        stream.open_chunk(&self.buffer, true)
    }

    /// The body of [`Self::update`].
    fn process(&mut self, data: &[u8]) -> Result<Vec<u8>> {
        if self.failed {
            return Err(Error::Blob);
        }
        self.buffer.extend_from_slice(data);

        // Read the header once enough has arrived
        let mut consumed = 0;
        if self.stream.is_none() {
            if self.buffer.len() < HEADER_LEN {
                return Ok(Vec::new());
            }
            self.stream = Some(self.read_header()?);
            consumed = HEADER_LEN;
        }
        let stream = self.stream.as_mut().expect("the header has been read");

        // A full-size chunk is never the last one, so it can be opened as soon as it's here
        let mut out = Vec::new();
        while self.buffer.len() - consumed >= SEALED_CHUNK {
            let chunk = &self.buffer[consumed..consumed + SEALED_CHUNK];
            out.extend(stream.open_chunk(chunk, false)?);
            consumed += SEALED_CHUNK;
        }
        self.buffer.drain(..consumed);
        Ok(out)
    }

    /// Parses the header at the front of the buffer and starts the stream.
    fn read_header(&self) -> Result<Stream> {
        let mut reader = Reader::new(&self.buffer[..HEADER_LEN]);
        if reader.u8()? != VERSION {
            return Err(Error::UnsupportedVersion);
        }
        if reader.id()? != self.blob_id {
            return Err(Error::Blob);
        }
        Ok(Stream::new(&self.key, self.blob_id, reader.array()?))
    }
}
