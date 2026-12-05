//! §20 Password unlock: account keys sealed to a key the password's OPAQUE export key derives,
//! the account's certificate for that key, and the password's endorsement of the account's keys.
//! Signing in with the password on a new device gives the export key, which opens the bundle
//! without another device or the recovery key, and checks the keys it opens are ones the password
//! vouched for rather than keys the server made up.

use core::fmt;

use ed25519_dalek::{Signer, SigningKey};
use zeroize::Zeroizing;

use crate::encoding::Reader;
use crate::keys::{EncryptionPublicKey, SigningPublicKey};
use crate::primitives::{hkdf, hpke_open, hpke_seal};
use crate::{AccountBundle, AccountKeys, AccountPublicKeys, Error, Id, Result};

/// HKDF info for the X25519 secret a password's export key derives. A key from this context only
/// unlocks with an endorsement.
const KEM_CONTEXT: &[u8] = b"cilica/password-kem/v2";

/// HKDF info for the X25519 secret of password unlocks set up before endorsements, which unlock
/// without one.
const LEGACY_KEM_CONTEXT: &[u8] = b"cilica/password-kem/v1";

/// HKDF info for the Ed25519 seed of the password's endorsement key.
const ENDORSE_KEY_CONTEXT: &[u8] = b"cilica/password-endorse/v1";

/// Signature prefix for the password's endorsement of the account's keys.
const ENDORSEMENT_CONTEXT: &[u8] = b"cilica/password-endorsement/v1";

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
    /// certifies and seals its bundle to. Only unlocks with an endorsement ([`Self::endorse`]).
    pub fn public_key(&self, account_id: Id) -> EncryptionPublicKey {
        EncryptionPublicKey::for_secret(&self.kem_secret(account_id, KEM_CONTEXT))
    }

    /// The key a password unlock set up before endorsements is sealed to, for tests that set one
    /// up. Apps only ever certify [`Self::public_key`].
    #[cfg(any(test, feature = "test-server"))]
    pub fn legacy_public_key(&self, account_id: Id) -> EncryptionPublicKey {
        EncryptionPublicKey::for_secret(&self.kem_secret(account_id, LEGACY_KEM_CONTEXT))
    }

    /// The password's signature on the account's keys at `generation`: kept beside the wrap, it
    /// shows a new device the keys it opens are ones someone who knows the password vouched for.
    pub fn endorse(&self, account_id: Id, keys: &AccountPublicKeys, generation: u32) -> PasswordEndorsement {
        let signature = self.endorsement_key(account_id).sign(&endorsement_message(account_id, keys, generation)).to_bytes();
        PasswordEndorsement { generation, signature }
    }

    /// Opens a bundle sealed by [`AccountBundle::wrap_for_password`] to the key `certificate`
    /// names, and checks it holds the account's keys at `generation`, as this device knows them
    /// (pinned, or followed through verified rotations).
    ///
    /// A certificate for [`Self::public_key`] needs `endorsement`: the endorsement the server
    /// keeps, with the account's keys at its generation from the history this device verified up
    /// to `expected`. It must be this password's, of that generation, and no later than
    /// `generation`; otherwise it fails with [`Error::PasswordEndorsement`] before opening
    /// anything. A certificate for the legacy key opens without one. Another password, or keys
    /// that aren't `expected`, fail with [`Error::AccountKeys`].
    pub fn open_bundle(
        &self,
        account_id: Id,
        certificate: &PasswordCertificate,
        wrap: &[u8],
        expected: &AccountPublicKeys,
        generation: u32,
        endorsement: Option<(&PasswordEndorsement, &AccountPublicKeys)>,
    ) -> Result<PasswordUnlock> {
        // Which of the password's keys the account certified decides what it takes
        let context = if certificate.public_key == self.public_key(account_id) {
            KEM_CONTEXT
        } else if certificate.public_key == EncryptionPublicKey::for_secret(&self.kem_secret(account_id, LEGACY_KEM_CONTEXT)) {
            LEGACY_KEM_CONTEXT
        } else {
            return Err(Error::AccountKeys);
        };

        // A key from this version only counts with the password's say-so on the account's keys
        let endorsed = match (context == KEM_CONTEXT, endorsement) {
            (false, _) => None,
            (true, Some((endorsement, keys))) if endorsement.generation <= generation && self.endorses(account_id, keys, endorsement) => Some(endorsement.generation),
            (true, _) => return Err(Error::PasswordEndorsement),
        };

        // Open it
        let plaintext = hpke_open(&self.kem_secret(account_id, context), &wrap_info(account_id), wrap).ok_or(Error::AccountKeys)?;
        let bundle = AccountBundle::from_plaintext(account_id, &plaintext, expected, generation, None)?;
        Ok(PasswordUnlock { bundle, current: endorsed == Some(generation) })
    }

    /// Whether the password unlock the server keeps is as a device writes it now, for the
    /// account's current `keys` at `generation`: certified for [`Self::public_key`], with this
    /// password's endorsement of those keys. A device that holds the bundle and the password
    /// writes it again when it isn't (see [`PasswordUnlock::current`]).
    pub fn is_current(&self, account_id: Id, certificate: &PasswordCertificate, endorsement: Option<&PasswordEndorsement>, keys: &AccountPublicKeys, generation: u32) -> bool {
        certificate.public_key == self.public_key(account_id)
            && endorsement.is_some_and(|endorsement| endorsement.generation == generation && self.endorses(account_id, keys, endorsement))
    }

    /// Whether `endorsement` is this password's signature on `keys` at its generation.
    fn endorses(&self, account_id: Id, keys: &AccountPublicKeys, endorsement: &PasswordEndorsement) -> bool {
        let public = SigningPublicKey::from_dalek(self.endorsement_key(account_id).verifying_key());
        public.verifies(&endorsement_message(account_id, keys, endorsement.generation), &endorsement.signature)
    }

    /// `HKDF-SHA256(ikm = export_key, salt = account_id, info = context)`.
    fn kem_secret(&self, account_id: Id, context: &[u8]) -> Zeroizing<[u8; 32]> {
        hkdf(self.0.as_ref(), account_id.as_bytes(), context)
    }

    /// The Ed25519 key seeded by `HKDF-SHA256(ikm = export_key, salt = account_id, info =
    /// "cilica/password-endorse/v1")`. Its public half is never stored: a device works it out.
    fn endorsement_key(&self, account_id: Id) -> SigningKey {
        SigningKey::from_bytes(&self.kem_secret(account_id, ENDORSE_KEY_CONTEXT))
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

/// `"cilica/password-endorsement/v1" || account_id || generation(u32) || sign_pk || enc_pk`.
fn endorsement_message(account_id: Id, keys: &AccountPublicKeys, generation: u32) -> Vec<u8> {
    [ENDORSEMENT_CONTEXT, account_id.as_bytes(), &generation.to_be_bytes(), &keys.sign.to_bytes(), &keys.enc.to_bytes()].concat()
}

/// `"cilica/password/v1" || account_id`.
fn wrap_info(account_id: Id) -> Vec<u8> {
    [WRAP_CONTEXT, account_id.as_bytes()].concat()
}

// ---------- Endorsement ---------- //

/// The password's signature on the account's keys at a generation (§20), which the server keeps
/// beside the wrap. Only someone who knows the password can make one, so a new device that signs
/// in with the password believes keys the server serves only when they are, or follow through
/// verified rotations from, keys the password endorsed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PasswordEndorsement {
    /// The generation of the account's keys it signs.
    pub generation: u32,
    pub signature: [u8; 64],
}

/// What [`PasswordSecret::open_bundle`] opened.
#[derive(Debug)]
pub struct PasswordUnlock {
    pub bundle: AccountBundle,
    /// Whether the password unlock is as a device writes it now: a key that needs an endorsement,
    /// endorsing the current generation. A device holding the bundle and the password writes it
    /// again when it isn't.
    pub current: bool,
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

    fn secret() -> PasswordSecret {
        PasswordSecret::from_export_key(&[5; 64]).unwrap()
    }

    /// A first bundle with password unlock set up as a device writes it now.
    fn set_up() -> (AccountBundle, PasswordCertificate, Vec<u8>, PasswordEndorsement) {
        let bundle = AccountBundle::first(account(), AccountKeys::generate(), None);
        let cert = bundle.keys.certify_password(account(), secret().public_key(account()), 1);
        let wrap = bundle.wrap_for_password(account(), &cert);
        let endorsement = secret().endorse(account(), &bundle.keys.public_keys(), bundle.generation);
        (bundle, cert, wrap, endorsement)
    }

    #[test]
    fn the_password_opens_what_was_sealed_to_its_certified_key() {
        let (bundle, cert, wrap, endorsement) = set_up();
        let expected = bundle.keys.public_keys();
        let verified = PasswordCertificate::verify(&cert.to_bytes(), account(), &expected).unwrap();
        let opened = secret().open_bundle(account(), &verified, &wrap, &expected, bundle.generation, Some((&endorsement, &expected))).unwrap();
        assert_eq!(*opened.bundle.to_bytes(), *bundle.to_bytes());
        assert!(opened.current);
        assert!(secret().is_current(account(), &verified, Some(&endorsement), &expected, 0));
        assert!(!secret().is_current(account(), &verified, None, &expected, 0));
        assert!(!secret().is_current(account(), &verified, Some(&endorsement), &expected, 1));
    }

    #[test]
    fn another_password_or_account_cannot_use_it() {
        let (bundle, cert, wrap, endorsement) = set_up();
        let other = PasswordSecret::from_export_key(&[6; 64]).unwrap();
        let expected = bundle.keys.public_keys();
        assert_eq!(
            other.open_bundle(account(), &cert, &wrap, &expected, bundle.generation, Some((&endorsement, &expected))).unwrap_err(),
            Error::AccountKeys
        );
        assert_eq!(PasswordCertificate::verify(&cert.to_bytes(), Id::from_bytes([2; 16]), &expected).unwrap_err(), Error::Certificate);
        let stranger = AccountKeys::generate().public_keys();
        assert_eq!(PasswordCertificate::verify(&cert.to_bytes(), account(), &stranger).unwrap_err(), Error::Certificate);
        assert_eq!(PasswordSecret::from_export_key(&[0; 32]).unwrap_err(), Error::Malformed);
    }

    #[test]
    fn keys_the_password_never_endorsed_dont_open() {
        // A server's own keys, certifying the password's public key and sealing to it
        let server = AccountBundle::first(account(), AccountKeys::generate(), None);
        let expected = server.keys.public_keys();
        let cert = server.keys.certify_password(account(), secret().public_key(account()), 1);
        let wrap = server.wrap_for_password(account(), &cert);
        let open = |endorsement: Option<(&PasswordEndorsement, &AccountPublicKeys)>| secret().open_bundle(account(), &cert, &wrap, &expected, 0, endorsement).unwrap_err();

        // Without an endorsement, with one of other keys, of another generation, or by another password
        assert_eq!(open(None), Error::PasswordEndorsement);
        let real = AccountKeys::generate().public_keys();
        let theirs = secret().endorse(account(), &real, 0);
        assert_eq!(open(Some((&theirs, &expected))), Error::PasswordEndorsement);
        let later = secret().endorse(account(), &expected, 1);
        assert_eq!(open(Some((&later, &expected))), Error::PasswordEndorsement);
        let other = PasswordSecret::from_export_key(&[6; 64]).unwrap().endorse(account(), &expected, 0);
        assert_eq!(open(Some((&other, &expected))), Error::PasswordEndorsement);
    }

    #[test]
    fn an_endorsement_of_an_earlier_generation_still_opens_but_is_not_current() {
        // Endorsed at generation 0, then rotated to 1 without the password
        let (first, cert, _, endorsement) = set_up();
        let (next, _) = first.rotate(account());
        let next_cert = next.keys.certify_password(account(), cert.public_key(), 2);
        let wrap = next.wrap_for_password(account(), &next_cert);
        let opened = secret()
            .open_bundle(account(), &next_cert, &wrap, &next.keys.public_keys(), next.generation, Some((&endorsement, &first.keys.public_keys())))
            .unwrap();
        assert_eq!(opened.bundle.generation, 1);
        assert!(!opened.current);
    }

    #[test]
    fn a_legacy_key_opens_without_an_endorsement_and_is_not_current() {
        let bundle = AccountBundle::first(account(), AccountKeys::generate(), None);
        let expected = bundle.keys.public_keys();
        let cert = bundle.keys.certify_password(account(), secret().legacy_public_key(account()), 1);
        let wrap = bundle.wrap_for_password(account(), &cert);
        let opened = secret().open_bundle(account(), &cert, &wrap, &expected, 0, None).unwrap();
        assert_eq!(*opened.bundle.to_bytes(), *bundle.to_bytes());
        assert!(!opened.current);
    }
}
