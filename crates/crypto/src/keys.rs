//! Account and device key pairs and their public halves.

use core::fmt;

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use zeroize::Zeroizing;

use crate::primitives::{random_secret, x25519_is_low_order, x25519_public};
use crate::{Error, Result};

// ---------- Public keys ---------- //

/// An Ed25519 public key that verifies signatures. Always a valid, non-weak point.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct SigningPublicKey(VerifyingKey);

impl SigningPublicKey {
    /// Parses a compressed Ed25519 point, rejecting invalid encodings and small-order (weak)
    /// keys, which could make a forged signature verify.
    pub fn from_bytes(bytes: &[u8; 32]) -> Result<Self> {
        let key = VerifyingKey::from_bytes(bytes).map_err(|_| Error::InvalidPublicKey)?;
        if key.is_weak() {
            return Err(Error::InvalidPublicKey);
        }
        Ok(Self(key))
    }

    /// The 32-byte compressed point.
    pub fn to_bytes(&self) -> [u8; 32] {
        self.0.to_bytes()
    }

    /// Wraps a key derived in this crate, which is never weak.
    pub(crate) fn from_dalek(key: VerifyingKey) -> Self {
        Self(key)
    }

    /// Whether `signature` is a valid strict Ed25519 signature over `message`.
    pub(crate) fn verifies(&self, message: &[u8], signature: &[u8; 64]) -> bool {
        self.0
            .verify_strict(message, &Signature::from_bytes(signature))
            .is_ok()
    }
}

impl fmt::Debug for SigningPublicKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write_hex(f, "SigningPublicKey", &self.to_bytes())
    }
}

/// An X25519 public key that HPKE seals to. Never a low-order point.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct EncryptionPublicKey([u8; 32]);

impl EncryptionPublicKey {
    /// Parses an X25519 public key, rejecting low-order points, which would make every shared
    /// secret all zeros.
    pub fn from_bytes(bytes: &[u8; 32]) -> Result<Self> {
        if x25519_is_low_order(bytes) {
            return Err(Error::InvalidPublicKey);
        }
        Ok(Self(*bytes))
    }

    /// The 32-byte key.
    pub fn to_bytes(&self) -> [u8; 32] {
        self.0
    }

    /// The key's bytes, for the HPKE helpers.
    pub(crate) fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// The public key for an X25519 secret, which is never low order.
    pub(crate) fn for_secret(secret: &[u8; 32]) -> Self {
        Self(x25519_public(secret))
    }
}

impl fmt::Debug for EncryptionPublicKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write_hex(f, "EncryptionPublicKey", &self.0)
    }
}

/// An account's published identity: its signing and encryption public keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AccountPublicKeys {
    /// Verifies device certificates.
    pub sign: SigningPublicKey,
    /// Receives space-key grants.
    pub enc: EncryptionPublicKey,
}

/// A device's public keys, as its certificate carries them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DevicePublicKeys {
    /// Verifies the device's envelopes and grants.
    pub sign: SigningPublicKey,
    /// Receives account keys when the device is approved.
    pub enc: EncryptionPublicKey,
}

// ---------- Key pairs ---------- //

/// An Ed25519 signing key and an X25519 secret, the shape shared by account and device keys.
///
/// Serialized as `sign_seed(32) || enc_secret(32)`, the plaintext of the account-key wraps.
struct KeyPair {
    sign: SigningKey,
    /// The X25519 secret as drawn, clamped only when used.
    enc: Zeroizing<[u8; 32]>,
}

impl KeyPair {
    /// Draws a fresh signing seed and encryption secret.
    fn generate() -> Self {
        let seed = random_secret();
        Self {
            sign: SigningKey::from_bytes(&seed),
            enc: random_secret(),
        }
    }

    /// Restores a pair from `sign_seed(32) || enc_secret(32)`.
    fn from_bytes(bytes: &[u8; 64]) -> Self {
        let mut seed = Zeroizing::new([0u8; 32]);
        let mut enc = Zeroizing::new([0u8; 32]);
        seed.copy_from_slice(&bytes[..32]);
        enc.copy_from_slice(&bytes[32..]);
        Self {
            sign: SigningKey::from_bytes(&seed),
            enc,
        }
    }

    /// `sign_seed(32) || enc_secret(32)`.
    fn to_bytes(&self) -> Zeroizing<[u8; 64]> {
        let mut out = Zeroizing::new([0u8; 64]);
        out[..32].copy_from_slice(self.sign.as_bytes());
        out[32..].copy_from_slice(self.enc.as_ref());
        out
    }

    /// The Ed25519 public key.
    fn sign_public(&self) -> SigningPublicKey {
        SigningPublicKey(self.sign.verifying_key())
    }

    /// The X25519 public key.
    fn enc_public(&self) -> EncryptionPublicKey {
        EncryptionPublicKey::for_secret(&self.enc)
    }

    /// An Ed25519 signature over `message`.
    fn sign(&self, message: &[u8]) -> [u8; 64] {
        self.sign.sign(message).to_bytes()
    }
}

/// An account's private identity keys. Every device of the account holds a copy.
pub struct AccountKeys(KeyPair);

impl AccountKeys {
    /// Creates a new account identity. Done once, on the account's first device.
    pub fn generate() -> Self {
        Self(KeyPair::generate())
    }

    /// Restores keys from `sign_seed(32) || enc_secret(32)`, as kept in the keychain.
    pub fn from_bytes(bytes: &[u8; 64]) -> Self {
        Self(KeyPair::from_bytes(bytes))
    }

    /// `sign_seed(32) || enc_secret(32)`, for the keychain. Handle with care.
    pub fn to_bytes(&self) -> Zeroizing<[u8; 64]> {
        self.0.to_bytes()
    }

    /// The public half, as published in the key directory.
    pub fn public_keys(&self) -> AccountPublicKeys {
        AccountPublicKeys {
            sign: self.0.sign_public(),
            enc: self.0.enc_public(),
        }
    }

    /// Signs `message` with the account signing key.
    pub(crate) fn sign(&self, message: &[u8]) -> [u8; 64] {
        self.0.sign(message)
    }

    /// The X25519 secret, for opening grants sealed to the account.
    pub(crate) fn enc_secret(&self) -> &[u8; 32] {
        &self.0.enc
    }
}

impl fmt::Debug for AccountKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("AccountKeys(..)")
    }
}

/// A device's own private keys. They never leave the device.
pub struct DeviceKeys(KeyPair);

impl DeviceKeys {
    /// Creates keys for a new device.
    pub fn generate() -> Self {
        Self(KeyPair::generate())
    }

    /// Restores keys from `sign_seed(32) || enc_secret(32)`, as kept in the keychain.
    pub fn from_bytes(bytes: &[u8; 64]) -> Self {
        Self(KeyPair::from_bytes(bytes))
    }

    /// `sign_seed(32) || enc_secret(32)`, for the keychain. Handle with care.
    pub fn to_bytes(&self) -> Zeroizing<[u8; 64]> {
        self.0.to_bytes()
    }

    /// The public half, for the device certificate.
    pub fn public_keys(&self) -> DevicePublicKeys {
        DevicePublicKeys {
            sign: self.0.sign_public(),
            enc: self.0.enc_public(),
        }
    }

    /// Signs `message` with the device signing key.
    pub(crate) fn sign(&self, message: &[u8]) -> [u8; 64] {
        self.0.sign(message)
    }

    /// The X25519 secret, for opening account keys sealed to the device.
    pub(crate) fn enc_secret(&self) -> &[u8; 32] {
        &self.0.enc
    }
}

impl fmt::Debug for DeviceKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DeviceKeys(..)")
    }
}

// ---------- Formatting ---------- //

/// Writes `Name(hex)` for a public value.
pub(crate) fn write_hex(f: &mut fmt::Formatter<'_>, name: &str, bytes: &[u8]) -> fmt::Result {
    write!(f, "{name}(")?;
    for byte in bytes {
        write!(f, "{byte:02x}")?;
    }
    write!(f, ")")
}
