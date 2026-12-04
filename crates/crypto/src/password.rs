//! §20 Password unlock: account keys sealed to a key the password's OPAQUE export key derives,
//! and the account's certificate for that key. Signing in with the password on a new device
//! gives the export key, which opens the bundle without another device or the recovery key.

use core::fmt;

use zeroize::Zeroizing;

use crate::encoding::Reader;
use crate::keys::EncryptionPublicKey;
use crate::primitives::{hkdf, hpke_open, hpke_seal};
use crate::{AccountBundle, AccountKeys, AccountPublicKeys, Error, Id, Result};

/// HKDF info for the X25519 secret a password's export key derives.
const KEM_CONTEXT: &[u8] = b"cilica/password-kem/v1";

/// HPKE info prefix for the bundle sealed to the password's key.
const WRAP_CONTEXT: &[u8] = b"cilica/password/v1";

/// Signature prefix for a password certificate.
const CERT_CONTEXT: &[u8] = b"cilica/password-cert/v1";

/// Length of an OPAQUE export key with SHA-512.
pub const EXPORT_KEY_LEN: usize = 64;

/// Length of an encoded password certificate: the signed fields and the signature.
const CERT_LEN: usize = 16 + 32 + 8 + 64;

// ---------- The password's secret ---------- //

/// The 64-byte OPAQUE export key a password sign-in gives the client. The server never sees it,
/// and only someone who knows the password can make the server's answer give it.
pub struct PasswordSecret(Zeroizing<[u8; EXPORT_KEY_LEN]>);

impl PasswordSecret {
    /// Takes an export key, from this crate's OPAQUE client or handed over by the server's sign-in
    /// page in the browser. Fails with [`Error::Malformed`] unless it is 64 bytes.
    pub fn from_export_key(export_key: &[u8]) -> Result<Self> {
        let bytes: [u8; EXPORT_KEY_LEN] = export_key.try_into().map_err(|_| Error::Malformed)?;
        Ok(Self(Zeroizing::new(bytes)))
    }

    /// The export key's bytes, for a caller that has to carry it between processes (the web
    /// build's hand-over from the sign-in page). Keep them zeroized.
    pub fn export_key(&self) -> &[u8; EXPORT_KEY_LEN] {
        &self.0
    }

    /// The public half of the key this password derives for `account_id`, which the account
    /// certifies and seals its bundle to.
    pub fn public_key(&self, account_id: Id) -> EncryptionPublicKey {
        EncryptionPublicKey::for_secret(&self.kem_secret(account_id))
    }

    /// Opens a bundle sealed by [`AccountBundle::wrap_for_password`] and checks it holds the
    /// account's keys at `generation`, as this device knows them (pinned, or followed through
    /// verified rotations). Fails with [`Error::AccountKeys`].
    pub fn open_bundle(
        &self,
        account_id: Id,
        wrap: &[u8],
        expected: &AccountPublicKeys,
        generation: u32,
    ) -> Result<AccountBundle> {
        let plaintext = hpke_open(&self.kem_secret(account_id), &wrap_info(account_id), wrap)
            .ok_or(Error::AccountKeys)?;
        AccountBundle::from_plaintext(account_id, &plaintext, expected, generation, None)
    }

    /// `HKDF-SHA256(ikm = export_key, salt = account_id, info = "cilica/password-kem/v1")`.
    fn kem_secret(&self, account_id: Id) -> Zeroizing<[u8; 32]> {
        hkdf(self.0.as_ref(), account_id.as_bytes(), KEM_CONTEXT)
    }
}

impl fmt::Debug for PasswordSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PasswordSecret(..)")
    }
}

impl AccountBundle {
    /// HPKE-seals the bundle to the password's certified key, for the server to keep. Only
    /// someone who can sign in with the password can open it. Rotations seal the new bundle to
    /// the same key without needing the password.
    pub fn wrap_for_password(&self, account_id: Id, password: &PasswordCertificate) -> Vec<u8> {
        hpke_seal(
            password.public_key.as_bytes(),
            &wrap_info(account_id),
            &self.to_bytes(),
        )
    }
}

/// `"cilica/password/v1" || account_id`.
fn wrap_info(account_id: Id) -> Vec<u8> {
    [WRAP_CONTEXT, account_id.as_bytes()].concat()
}

// ---------- Certificate ---------- //

/// The account's statement that the password's derived key may receive its keys.
///
/// Encoded as `account_id(16) || password_enc_pk(32) || created_at_ms(u64) || signature(64)`,
/// 120 bytes, the signature over `"cilica/password-cert/v1" ||` the fields. Devices only open or
/// seal to a password key whose certificate verifies under the account's signing key, so a
/// server can't slip in a key of its own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PasswordCertificate {
    account_id: Id,
    public_key: EncryptionPublicKey,
    created_at_ms: u64,
    signature: [u8; 64],
}

impl PasswordCertificate {
    /// Parses a certificate and verifies it under `account`'s signing key. Fails with
    /// [`Error::Certificate`] for another account or a bad signature.
    pub fn verify(bytes: &[u8], account_id: Id, account: &AccountPublicKeys) -> Result<Self> {
        // Parse the layout
        if bytes.len() != CERT_LEN {
            return Err(Error::Malformed);
        }
        let mut reader = Reader::new(bytes);
        let cert_account_id = reader.id()?;
        let public_key = reader.array()?;
        let created_at_ms = reader.u64()?;
        let signature = reader.array()?;
        reader.finish()?;

        // Check the account and the signature before trusting the key
        let message = [CERT_CONTEXT, &bytes[..CERT_LEN - 64]].concat();
        if cert_account_id != account_id || !account.sign.verifies(&message, &signature) {
            return Err(Error::Certificate);
        }
        let public_key =
            EncryptionPublicKey::from_bytes(&public_key).map_err(|_| Error::Certificate)?;
        Ok(Self {
            account_id,
            public_key,
            created_at_ms,
            signature,
        })
    }

    /// The encoded certificate.
    pub fn to_bytes(&self) -> Vec<u8> {
        [self.body().as_slice(), &self.signature].concat()
    }

    /// The password's certified key.
    pub fn public_key(&self) -> EncryptionPublicKey {
        self.public_key
    }

    /// When the certificate was issued, in milliseconds since the Unix epoch.
    pub fn created_at_ms(&self) -> u64 {
        self.created_at_ms
    }

    /// The signed fields, without the context string.
    fn body(&self) -> Vec<u8> {
        [
            self.account_id.as_bytes().as_slice(),
            &self.public_key.to_bytes(),
            &self.created_at_ms.to_be_bytes(),
        ]
        .concat()
    }
}

impl AccountKeys {
    /// Certifies the password's derived key. Done when password unlock is turned on, and again
    /// under the new keys at every rotation.
    pub fn certify_password(
        &self,
        account_id: Id,
        public_key: EncryptionPublicKey,
        created_at_ms: u64,
    ) -> PasswordCertificate {
        let mut cert = PasswordCertificate {
            account_id,
            public_key,
            created_at_ms,
            signature: [0; 64],
        };
        cert.signature = self.sign(&[CERT_CONTEXT, &cert.body()].concat());
        cert
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account() -> Id {
        Id::from_bytes([1; 16])
    }

    #[test]
    fn the_password_opens_what_was_sealed_to_its_certified_key() {
        let secret = PasswordSecret::from_export_key(&[5; 64]).unwrap();
        let bundle = AccountBundle::first(account(), AccountKeys::generate(), None);
        let cert = bundle
            .keys
            .certify_password(account(), secret.public_key(account()), 1);
        let expected = bundle.keys.public_keys();
        let verified = PasswordCertificate::verify(&cert.to_bytes(), account(), &expected).unwrap();
        let wrap = bundle.wrap_for_password(account(), &verified);
        let opened = secret
            .open_bundle(account(), &wrap, &expected, bundle.generation)
            .unwrap();
        assert_eq!(*opened.to_bytes(), *bundle.to_bytes());
    }

    #[test]
    fn another_password_or_account_cannot_use_it() {
        let secret = PasswordSecret::from_export_key(&[5; 64]).unwrap();
        let other = PasswordSecret::from_export_key(&[6; 64]).unwrap();
        let bundle = AccountBundle::first(account(), AccountKeys::generate(), None);
        let cert = bundle
            .keys
            .certify_password(account(), secret.public_key(account()), 1);
        let expected = bundle.keys.public_keys();
        let wrap = bundle.wrap_for_password(account(), &cert);
        assert_eq!(
            other.open_bundle(account(), &wrap, &expected, bundle.generation).unwrap_err(),
            Error::AccountKeys
        );
        assert_eq!(
            PasswordCertificate::verify(&cert.to_bytes(), Id::from_bytes([2; 16]), &expected)
                .unwrap_err(),
            Error::Certificate
        );
        let stranger = AccountKeys::generate().public_keys();
        assert_eq!(
            PasswordCertificate::verify(&cert.to_bytes(), account(), &stranger).unwrap_err(),
            Error::Certificate
        );
        assert_eq!(PasswordSecret::from_export_key(&[0; 32]).unwrap_err(), Error::Malformed);
    }
}
