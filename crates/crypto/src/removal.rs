//! §21 Device removals: a device of the account saying it removed another, so the account's other
//! devices (and the removed one) believe a removal only an account device made, never one the
//! server makes up.

use crate::{DeviceKeys, Error, Id, Result, SigningPublicKey};

/// Signature prefix for removing a device from an account.
const REMOVAL_CONTEXT: &[u8] = b"cilica/device-removal/v1";

/// §21: the statement that a device of the account removed `device_id` from it.
///
/// Signed by the removing device over `"cilica/device-removal/v1" || account_id || device_id ||
/// signer_device_id || signed_at_ms(u64)`. The server keeps the signer, the time and the signature
/// beside the removed device; whoever checks it supplies the account and device it expects.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceRemoval {
    account_id: Id,
    device_id: Id,
    signer_device_id: Id,
    signed_at_ms: u64,
    signature: [u8; 64],
}

impl DeviceRemoval {
    /// A removal to check: the account and removed device the checker expects, with the signer,
    /// time and signature the server listed.
    pub fn new(account_id: Id, device_id: Id, signer_device_id: Id, signed_at_ms: u64, signature: [u8; 64]) -> Self {
        Self { account_id, device_id, signer_device_id, signed_at_ms, signature }
    }

    /// The device that claims to have signed it, whose certificate the caller looks up.
    pub fn signer_device_id(&self) -> Id {
        self.signer_device_id
    }

    /// When the device signed it, in Unix milliseconds.
    pub fn signed_at_ms(&self) -> u64 {
        self.signed_at_ms
    }

    /// The signature, as the server stores it.
    pub fn signature(&self) -> [u8; 64] {
        self.signature
    }

    /// Checks `signer` (the certified key of a device of the account, as the caller has checked)
    /// signed this removal. Fails with [`Error::DeviceRemoval`].
    pub fn verify(&self, signer: &SigningPublicKey) -> Result<()> {
        if !signer.verifies(&self.signed_message(), &self.signature) {
            return Err(Error::DeviceRemoval);
        }
        Ok(())
    }

    /// `"cilica/device-removal/v1" || account_id || device_id || signer_device_id || signed_at_ms`.
    fn signed_message(&self) -> Vec<u8> {
        [REMOVAL_CONTEXT, self.account_id.as_bytes(), self.device_id.as_bytes(), self.signer_device_id.as_bytes(), &self.signed_at_ms.to_be_bytes()].concat()
    }
}

impl DeviceKeys {
    /// Signs that this device removed `removed` from the account at `signed_at_ms`. `device_id`
    /// is this device's own id.
    pub fn sign_removal(&self, device_id: Id, account_id: Id, removed: Id, signed_at_ms: u64) -> DeviceRemoval {
        let mut removal = DeviceRemoval::new(account_id, removed, device_id, signed_at_ms, [0; 64]);
        removal.signature = self.sign(&removal.signed_message());
        removal
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(byte: u8) -> Id {
        Id::from_bytes([byte; 16])
    }

    #[test]
    fn a_removal_only_covers_its_account_device_signer_and_time() {
        let keys = DeviceKeys::generate();
        let sign = keys.public_keys().sign;
        let removal = keys.sign_removal(id(2), id(1), id(3), 1_700_000_000_000);
        removal.verify(&sign).unwrap();

        // Every field is covered
        let forged = |account, device, signer, at| DeviceRemoval::new(account, device, signer, at, removal.signature());
        assert_eq!(forged(id(9), id(3), id(2), 1_700_000_000_000).verify(&sign), Err(Error::DeviceRemoval));
        assert_eq!(forged(id(1), id(9), id(2), 1_700_000_000_000).verify(&sign), Err(Error::DeviceRemoval));
        assert_eq!(forged(id(1), id(3), id(9), 1_700_000_000_000).verify(&sign), Err(Error::DeviceRemoval));
        assert_eq!(forged(id(1), id(3), id(2), 1_700_000_000_001).verify(&sign), Err(Error::DeviceRemoval));

        // Only the signer's key verifies it
        assert_eq!(removal.verify(&DeviceKeys::generate().public_keys().sign), Err(Error::DeviceRemoval));
    }
}
