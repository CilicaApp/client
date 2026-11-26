//! §6 Link and invite wraps.

use core::fmt;

use base64ct::{Base64UrlUnpadded, Encoding};
use zeroize::Zeroizing;

use crate::primitives::{hkdf, open, random_secret, seal};
use crate::{Error, Id, Result, SpaceEpoch, SpaceKey};

/// HKDF info and AAD prefix for link and invite wraps.
const CONTEXT: &[u8] = b"cilica/link/v1";

/// Length of a link secret encoded as unpadded base64url.
const FRAGMENT_LEN: usize = 43;

/// The 32-byte secret in a share link's or invite's URL fragment. It never reaches the server.
pub struct LinkSecret(Zeroizing<[u8; 32]>);

impl LinkSecret {
    /// Creates a secret for a new link or invite.
    pub fn generate() -> Self {
        Self(random_secret())
    }

    /// The secret as unpadded base64url, for the URL fragment.
    pub fn to_fragment(&self) -> Zeroizing<String> {
        Zeroizing::new(Base64UrlUnpadded::encode_string(self.0.as_ref()))
    }

    /// Reads the secret from a URL fragment (without the `#`), in constant time. Fails with
    /// [`Error::InvalidLinkSecret`] unless it is exactly 32 bytes of unpadded base64url.
    pub fn from_fragment(fragment: &str) -> Result<Self> {
        if fragment.len() != FRAGMENT_LEN {
            return Err(Error::InvalidLinkSecret);
        }
        let mut secret = Zeroizing::new([0u8; 32]);
        Base64UrlUnpadded::decode(fragment, secret.as_mut())
            .map_err(|_| Error::InvalidLinkSecret)?;
        Ok(Self(secret))
    }

    /// The raw secret, for the derivations in `shared`.
    pub(crate) fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// Wraps a secret recovered by a member.
    pub(crate) fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(Zeroizing::new(bytes))
    }

    /// Wraps the space key for `at` under this link, for the server to keep. Returns
    /// `nonce(24) || ciphertext`.
    pub fn wrap_space_key(&self, at: SpaceEpoch, link_id: Id, key: &SpaceKey) -> Vec<u8> {
        seal(
            &self.wrap_key(at.space_id),
            &aad(at, link_id),
            key.as_bytes(),
        )
    }

    /// Opens a space key wrapped by [`Self::wrap_space_key`]. Fails with [`Error::LinkWrap`].
    pub fn open_space_key(&self, at: SpaceEpoch, link_id: Id, wrap: &[u8]) -> Result<SpaceKey> {
        let plaintext =
            open(&self.wrap_key(at.space_id), &aad(at, link_id), wrap).ok_or(Error::LinkWrap)?;
        SpaceKey::from_plaintext(&plaintext, Error::LinkWrap)
    }

    /// `HKDF-SHA256(ikm = link_secret, salt = space_id, info = "cilica/link/v1")`.
    fn wrap_key(&self, space_id: Id) -> Zeroizing<[u8; 32]> {
        hkdf(self.0.as_ref(), space_id.as_bytes(), CONTEXT)
    }
}

impl fmt::Debug for LinkSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LinkSecret(..)")
    }
}

/// `"cilica/link/v1" || space_id || epoch || link_id`.
fn aad(at: SpaceEpoch, link_id: Id) -> Vec<u8> {
    [CONTEXT, &at.to_bytes(), link_id.as_bytes()].concat()
}
