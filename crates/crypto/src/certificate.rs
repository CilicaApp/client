//! §1 Device certificates.

use crate::encoding::Reader;
use crate::keys::{EncryptionPublicKey, SigningPublicKey};
use crate::{AccountKeys, AccountPublicKeys, DevicePublicKeys, Error, Id, Result};

/// Domain separation for the certificate signature.
const CONTEXT: &[u8] = b"cilica/device-cert/v1";

/// Length of an encoded certificate: the signed fields and the signature.
const LEN: usize = 16 + 16 + 32 + 32 + 8 + 64;

/// An account's statement that a device's keys belong to it.
///
/// Encoded as `account_id(16) || device_id(16) || device_sign_pk(32) || device_enc_pk(32) ||
/// created_at_ms(u64) || signature(64)`. A certificate read from bytes only exists once it has
/// verified, so every value it exposes is vouched for by the account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceCertificate {
    account_id: Id,
    device_id: Id,
    keys: DevicePublicKeys,
    created_at_ms: u64,
    signature: [u8; 64],
}

impl DeviceCertificate {
    /// Parses a certificate and verifies it under the account's pinned signing key.
    ///
    /// Fails with [`Error::Certificate`] if the certificate names another account, carries an
    /// invalid key, or isn't signed by `account`.
    pub fn verify(bytes: &[u8], account_id: Id, account: &AccountPublicKeys) -> Result<Self> {
        // Parse the layout
        if bytes.len() != LEN {
            return Err(Error::Malformed);
        }
        let mut reader = Reader::new(bytes);
        let cert_account_id = reader.id()?;
        let device_id = reader.id()?;
        let sign = reader.array()?;
        let enc = reader.array()?;
        let created_at_ms = reader.u64()?;
        let signature = reader.array()?;
        reader.finish()?;

        // Check the account and the signature before trusting any key in it
        let message = signed_message(&bytes[..LEN - 64]);
        if cert_account_id != account_id || !account.sign.verifies(&message, &signature) {
            return Err(Error::Certificate);
        }
        let keys = DevicePublicKeys {
            sign: SigningPublicKey::from_bytes(&sign).map_err(|_| Error::Certificate)?,
            enc: EncryptionPublicKey::from_bytes(&enc).map_err(|_| Error::Certificate)?,
        };
        Ok(Self {
            account_id,
            device_id,
            keys,
            created_at_ms,
            signature,
        })
    }

    /// The encoded certificate.
    pub fn to_bytes(&self) -> Vec<u8> {
        [self.body().as_slice(), &self.signature].concat()
    }

    /// The account the device belongs to.
    pub fn account_id(&self) -> Id {
        self.account_id
    }

    /// The certified device.
    pub fn device_id(&self) -> Id {
        self.device_id
    }

    /// The device's certified public keys.
    pub fn keys(&self) -> &DevicePublicKeys {
        &self.keys
    }

    /// When the certificate was issued, in milliseconds since the Unix epoch.
    pub fn created_at_ms(&self) -> u64 {
        self.created_at_ms
    }

    /// The account's signature alone, as the server's key directory stores it next to the
    /// fields it covers.
    pub fn signature(&self) -> [u8; 64] {
        self.signature
    }

    /// The signed fields, without the context string.
    fn body(&self) -> Vec<u8> {
        [
            self.account_id.as_bytes().as_slice(),
            self.device_id.as_bytes(),
            &self.keys.sign.to_bytes(),
            &self.keys.enc.to_bytes(),
            &self.created_at_ms.to_be_bytes(),
        ]
        .concat()
    }
}

impl AccountKeys {
    /// Certifies a device's keys as belonging to this account. Done by a device itself once it
    /// opened the account keys (with the password, a passkey or the recovery key), and again for
    /// every device at a rotation.
    pub fn certify_device(
        &self,
        account_id: Id,
        device_id: Id,
        device: &DevicePublicKeys,
        created_at_ms: u64,
    ) -> DeviceCertificate {
        let mut cert = DeviceCertificate {
            account_id,
            device_id,
            keys: *device,
            created_at_ms,
            signature: [0; 64],
        };
        cert.signature = self.sign(&signed_message(&cert.body()));
        cert
    }
}

/// `"cilica/device-cert/v1" || body`.
fn signed_message(body: &[u8]) -> Vec<u8> {
    [CONTEXT, body].concat()
}
