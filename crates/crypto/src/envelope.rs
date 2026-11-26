//! §7 The content envelope for document updates, snapshots, records and presence.

use crate::encoding::Reader;
use crate::primitives::{NONCE_LEN, TAG_LEN, open_with_nonce, random, seal_with_nonce};
use crate::{DeviceKeys, DevicePublicKeys, Error, Id, Result, SigningPublicKey, SpaceKey};

/// Signature prefix for an envelope.
const CONTEXT: &[u8] = b"cilica/envelope/v1";

/// The envelope format version.
const VERSION: u8 = 1;

/// Length of the header.
const HEADER_LEN: usize = 1 + 1 + 16 + 4 + 16 + 16;

/// Length of the signature.
const SIG_LEN: usize = 64;

/// What an envelope carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum Kind {
    /// An incremental document (Yjs) update.
    DocumentUpdate = 1,
    /// A compacted document snapshot.
    DocumentSnapshot = 2,
    /// A record: everything that isn't a document body.
    Record = 3,
    /// A presence (awareness) message, never stored.
    Presence = 4,
    /// A remote task's result, written by the server's task runner (crypto.md §9).
    TaskResult = 5,
}

impl Kind {
    /// The kind for its wire byte.
    fn from_byte(byte: u8) -> Option<Self> {
        match byte {
            1 => Some(Self::DocumentUpdate),
            2 => Some(Self::DocumentSnapshot),
            3 => Some(Self::Record),
            4 => Some(Self::Presence),
            5 => Some(Self::TaskResult),
            _ => None,
        }
    }
}

/// The envelope's cleartext header: `version(u8 = 1) || kind(u8) || space_id(16) || epoch(u32)
/// || object_id(16) || author_device_id(16)`. It is the AEAD's associated data and is signed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EnvelopeHeader {
    /// What the envelope carries.
    pub kind: Kind,
    /// The space whose key encrypts it.
    pub space_id: Id,
    /// The key epoch it is encrypted under.
    pub epoch: u32,
    /// The document or record it belongs to.
    pub object_id: Id,
    /// The device that wrote and signed it.
    pub author_device_id: Id,
}

impl EnvelopeHeader {
    /// The 54-byte encoded header.
    fn to_bytes(self) -> [u8; HEADER_LEN] {
        let mut out = [0u8; HEADER_LEN];
        out[0] = VERSION;
        out[1] = self.kind as u8;
        out[2..18].copy_from_slice(self.space_id.as_bytes());
        out[18..22].copy_from_slice(&self.epoch.to_be_bytes());
        out[22..38].copy_from_slice(self.object_id.as_bytes());
        out[38..54].copy_from_slice(self.author_device_id.as_bytes());
        out
    }
}

/// A parsed, not yet verified envelope:
/// `header(54) || nonce(24) || body || signature(64)`.
///
/// Its header is readable so the caller can find the author's certificate and the key for the
/// epoch; nothing else is trusted until [`Self::open`] has verified the signature.
#[derive(Debug, Clone, Copy)]
pub struct Envelope<'a> {
    header: EnvelopeHeader,
    /// The header exactly as received, which is what the AEAD and signature cover.
    header_bytes: &'a [u8],
    nonce: [u8; NONCE_LEN],
    body: &'a [u8],
    signature: [u8; SIG_LEN],
}

impl<'a> Envelope<'a> {
    /// Parses an envelope. Fails with [`Error::UnsupportedVersion`] for another format version
    /// and [`Error::Malformed`] for a bad layout or unknown kind.
    pub fn parse(bytes: &'a [u8]) -> Result<Self> {
        // Check the length and version first
        if bytes.len() < HEADER_LEN + NONCE_LEN + TAG_LEN + SIG_LEN {
            return Err(Error::Malformed);
        }
        if bytes[0] != VERSION {
            return Err(Error::UnsupportedVersion);
        }

        // Read the header, nonce, body and signature
        let mut reader = Reader::new(bytes);
        let header_bytes = reader.take(HEADER_LEN)?;
        let mut fields = Reader::new(&header_bytes[1..]);
        let header = EnvelopeHeader {
            kind: Kind::from_byte(fields.u8()?).ok_or(Error::Malformed)?,
            space_id: fields.id()?,
            epoch: fields.u32()?,
            object_id: fields.id()?,
            author_device_id: fields.id()?,
        };
        let nonce = reader.array()?;
        let rest = reader.rest();
        let (body, signature) = rest.split_at(rest.len() - SIG_LEN);
        let signature = signature.try_into().map_err(|_| Error::Malformed)?;
        Ok(Self {
            header,
            header_bytes,
            nonce,
            body,
            signature,
        })
    }

    /// The claimed header, for routing. Not trusted until [`Self::open`] succeeds.
    pub fn header(&self) -> &EnvelopeHeader {
        &self.header
    }

    /// Verifies and decrypts the envelope.
    ///
    /// Checks, in order: the kind is `kind`, the space and object are `space_id` and
    /// `object_id`, the signature verifies under `author` (the certified keys of the header's
    /// author device, whom the caller has checked is a current member with the right role), and
    /// only then decrypts under `key`, the space key for the header's epoch. Fails with
    /// [`Error::Envelope`].
    pub fn open(
        &self,
        kind: Kind,
        space_id: Id,
        object_id: Id,
        author: &DevicePublicKeys,
        key: &SpaceKey,
    ) -> Result<Vec<u8>> {
        self.open_signed(kind, space_id, object_id, &author.sign, key)
    }

    /// As [`Self::open`], for an author known only by a signing key: a link guest (§16).
    pub fn open_signed(
        &self,
        kind: Kind,
        space_id: Id,
        object_id: Id,
        author: &SigningPublicKey,
        key: &SpaceKey,
    ) -> Result<Vec<u8>> {
        // Check the context the caller expects
        let header = &self.header;
        if header.kind != kind || header.space_id != space_id || header.object_id != object_id {
            return Err(Error::Envelope);
        }

        // Verify the signature before decrypting anything
        let message = signed_message(self.header_bytes, &self.nonce, self.body);
        if !author.verifies(&message, &self.signature) {
            return Err(Error::Envelope);
        }

        // Decrypt
        let mut plaintext =
            open_with_nonce(key.as_bytes(), &self.nonce, self.header_bytes, self.body)
                .ok_or(Error::Envelope)?;
        Ok(core::mem::take(&mut *plaintext))
    }
}

impl DeviceKeys {
    /// Encrypts `plaintext` under the space key for `header.epoch` and signs the envelope with
    /// this device's key. `header.author_device_id` must be this device's own id.
    pub fn seal_envelope(
        &self,
        header: &EnvelopeHeader,
        key: &SpaceKey,
        plaintext: &[u8],
    ) -> Vec<u8> {
        // Encrypt with the header as associated data
        let header = header.to_bytes();
        let nonce = random::<NONCE_LEN>();
        let body = seal_with_nonce(key.as_bytes(), &nonce, &header, plaintext);

        // Sign everything that precedes the signature
        let signature = self.sign(&signed_message(&header, &nonce, &body));
        [header.as_slice(), &nonce, &body, &signature].concat()
    }
}

/// `"cilica/envelope/v1" || header || nonce || body`.
fn signed_message(header: &[u8], nonce: &[u8], body: &[u8]) -> Vec<u8> {
    [CONTEXT, header, nonce, body].concat()
}
