//! §11 Passkey unlock and §18 the key relay: account keys sealed to a key a passkey's PRF output
//! derives, the account's certificate for that key, and the short-lived relay that hands a
//! bundle between the app and a browser through the server, keyed by a secret that only travels
//! in a link's fragment.

use core::fmt;

use zeroize::Zeroizing;

use crate::encoding::Reader;
use crate::keys::EncryptionPublicKey;
use crate::primitives::{hkdf, hpke_open, hpke_seal, open, random_secret, seal, sha256};
use crate::{AccountBundle, AccountKeys, AccountPublicKeys, Error, Id, Result};

/// HKDF info for the X25519 secret a passkey's PRF output derives.
const KEM_CONTEXT: &[u8] = b"cilica/passkey-kem/v1";

/// HPKE info prefix for the bundle sealed to a passkey.
const WRAP_CONTEXT: &[u8] = b"cilica/passkey/v1";

/// Signature prefix for a passkey certificate.
const CERT_CONTEXT: &[u8] = b"cilica/passkey-cert/v1";

/// HKDF info and AAD prefix for a relayed bundle.
const RELAY_CONTEXT: &[u8] = b"cilica/relay/v1";

/// Length of an encoded passkey certificate: the signed fields and the signature.
const CERT_LEN: usize = 16 + 32 + 32 + 8 + 64;

/// The PRF input every client asks a passkey to evaluate (crypto.md §11), so the same passkey
/// gives the same output on every browser: `SHA-256("cilica/passkey-prf/v1")`.
pub fn passkey_prf_salt() -> [u8; 32] {
    sha256(&[b"cilica/passkey-prf/v1"])
}

// ---------- The passkey's secret ---------- //

/// A passkey's 32-byte PRF output for [`passkey_prf_salt`]. It never leaves the browser that
/// asked for it, and the server never sees it.
pub struct PasskeySecret(Zeroizing<[u8; 32]>);

impl PasskeySecret {
    /// Takes the PRF output the browser returned.
    pub fn from_prf(output: &[u8; 32]) -> Self {
        Self(Zeroizing::new(*output))
    }

    /// The public half of the key this passkey derives for `account_id`, which the account
    /// certifies and seals its bundle to.
    pub fn public_key(&self, account_id: Id) -> EncryptionPublicKey {
        EncryptionPublicKey::for_secret(&self.kem_secret(account_id))
    }

    /// Opens a bundle sealed by [`AccountBundle::wrap_for_passkey`] and checks it holds the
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

    /// `HKDF-SHA256(ikm = prf_output, salt = account_id, info = "cilica/passkey-kem/v1")`.
    fn kem_secret(&self, account_id: Id) -> Zeroizing<[u8; 32]> {
        hkdf(self.0.as_ref(), account_id.as_bytes(), KEM_CONTEXT)
    }
}

impl fmt::Debug for PasskeySecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PasskeySecret(..)")
    }
}

impl AccountBundle {
    /// HPKE-seals the bundle to a passkey's certified key, for the server to keep beside the
    /// passkey. Only someone who can make the passkey evaluate its PRF can open it.
    pub fn wrap_for_passkey(&self, account_id: Id, passkey: &PasskeyCertificate) -> Vec<u8> {
        hpke_seal(
            passkey.public_key.as_bytes(),
            &wrap_info(account_id),
            &self.to_bytes(),
        )
    }
}

/// `"cilica/passkey/v1" || account_id`.
fn wrap_info(account_id: Id) -> Vec<u8> {
    [WRAP_CONTEXT, account_id.as_bytes()].concat()
}

// ---------- Certificate ---------- //

/// The account's statement that a passkey's derived key may receive its keys.
///
/// Encoded as `account_id(16) || credential_hash(32) || passkey_enc_pk(32) || created_at_ms(u64)
/// || signature(64)`, 152 bytes, the signature over `"cilica/passkey-cert/v1" ||` the fields.
/// `credential_hash` is SHA-256 of the WebAuthn credential id as unpadded base64url text. Devices
/// only seal the account's keys to a passkey whose certificate verifies under the account's
/// current signing key, so a server can't slip in a key of its own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PasskeyCertificate {
    account_id: Id,
    credential_hash: [u8; 32],
    public_key: EncryptionPublicKey,
    created_at_ms: u64,
    signature: [u8; 64],
}

impl PasskeyCertificate {
    /// Parses a certificate and verifies it under `account`'s signing key, for `credential_id`.
    /// Fails with [`Error::Certificate`] for another account or credential, or a bad signature.
    pub fn verify(
        bytes: &[u8],
        account_id: Id,
        credential_id: &str,
        account: &AccountPublicKeys,
    ) -> Result<Self> {
        // Parse the layout
        if bytes.len() != CERT_LEN {
            return Err(Error::Malformed);
        }
        let mut reader = Reader::new(bytes);
        let cert_account_id = reader.id()?;
        let credential_hash = reader.array()?;
        let public_key = reader.array()?;
        let created_at_ms = reader.u64()?;
        let signature = reader.array()?;
        reader.finish()?;

        // Check the account, the credential and the signature before trusting the key
        let message = [CERT_CONTEXT, &bytes[..CERT_LEN - 64]].concat();
        if cert_account_id != account_id
            || credential_hash != credential_digest(credential_id)
            || !account.sign.verifies(&message, &signature)
        {
            return Err(Error::Certificate);
        }
        let public_key =
            EncryptionPublicKey::from_bytes(&public_key).map_err(|_| Error::Certificate)?;
        Ok(Self {
            account_id,
            credential_hash,
            public_key,
            created_at_ms,
            signature,
        })
    }

    /// The encoded certificate.
    pub fn to_bytes(&self) -> Vec<u8> {
        [self.body().as_slice(), &self.signature].concat()
    }

    /// The passkey's certified key.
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
            &self.credential_hash,
            &self.public_key.to_bytes(),
            &self.created_at_ms.to_be_bytes(),
        ]
        .concat()
    }
}

impl AccountKeys {
    /// Certifies a passkey's derived key for `credential_id`. Done when the passkey is added,
    /// and again under the new keys at every rotation.
    pub fn certify_passkey(
        &self,
        account_id: Id,
        credential_id: &str,
        public_key: EncryptionPublicKey,
        created_at_ms: u64,
    ) -> PasskeyCertificate {
        let mut cert = PasskeyCertificate {
            account_id,
            credential_hash: credential_digest(credential_id),
            public_key,
            created_at_ms,
            signature: [0; 64],
        };
        cert.signature = self.sign(&[CERT_CONTEXT, &cert.body()].concat());
        cert
    }
}

/// SHA-256 of the credential id's base64url text.
fn credential_digest(credential_id: &str) -> [u8; 32] {
    sha256(&[credential_id.as_bytes()])
}

// ---------- Relay ---------- //

/// Which way a relayed bundle travels, bound into its encryption so one can't be replayed as the
/// other.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayPurpose {
    /// From a browser that unlocked with a passkey to a new device that asked for it.
    Unlock = 1,
    /// From a device to a browser that adds a passkey for the account.
    AddPasskey = 2,
}

/// The 32-byte secret of one relay (§18). The device that starts the relay puts it in the
/// fragment of the link it opens in the browser, so it never reaches the server; the relayed
/// bundle sits on the server sealed under it for a few minutes.
pub struct RelayKey(Zeroizing<[u8; 32]>);

impl RelayKey {
    /// A new relay secret.
    pub fn generate() -> Self {
        Self(random_secret())
    }

    /// Reads a relay secret from the link.
    pub fn from_bytes(bytes: &[u8; 32]) -> Self {
        Self(Zeroizing::new(*bytes))
    }

    /// The secret, for the link's fragment.
    pub fn to_bytes(&self) -> Zeroizing<[u8; 32]> {
        Zeroizing::new(*self.0)
    }

    /// Seals a bundle for relay `relay_id`. Returns `nonce(24) || ciphertext`.
    pub fn seal_bundle(
        &self,
        account_id: Id,
        relay_id: Id,
        purpose: RelayPurpose,
        bundle: &AccountBundle,
    ) -> Vec<u8> {
        seal(
            &self.key(relay_id),
            &relay_aad(account_id, relay_id, purpose),
            &bundle.to_bytes(),
        )
    }

    /// Opens a relayed bundle and checks it holds the account's keys at `generation`. Fails with
    /// [`Error::AccountKeys`].
    pub fn open_bundle(
        &self,
        account_id: Id,
        relay_id: Id,
        purpose: RelayPurpose,
        sealed: &[u8],
        expected: &AccountPublicKeys,
        generation: u32,
    ) -> Result<AccountBundle> {
        let plaintext = open(
            &self.key(relay_id),
            &relay_aad(account_id, relay_id, purpose),
            sealed,
        )
        .ok_or(Error::AccountKeys)?;
        AccountBundle::from_plaintext(account_id, &plaintext, expected, generation, None)
    }

    /// `HKDF-SHA256(ikm = secret, salt = relay_id, info = "cilica/relay/v1")`.
    fn key(&self, relay_id: Id) -> Zeroizing<[u8; 32]> {
        hkdf(self.0.as_ref(), relay_id.as_bytes(), RELAY_CONTEXT)
    }
}

impl fmt::Debug for RelayKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("RelayKey(..)")
    }
}

/// `"cilica/relay/v1" || account_id || relay_id || purpose(u8)`.
fn relay_aad(account_id: Id, relay_id: Id, purpose: RelayPurpose) -> Vec<u8> {
    [
        RELAY_CONTEXT,
        account_id.as_bytes(),
        relay_id.as_bytes(),
        &[purpose as u8],
    ]
    .concat()
}
