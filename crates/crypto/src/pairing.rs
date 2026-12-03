//! §12 Device rebind signatures and §13 pairing codes: how a device proves who it is to the
//! server, and to the person approving it.

use core::fmt;

use crate::primitives::sha256;
use crate::{DeviceKeys, DevicePublicKeys, Id};

/// Signature prefix for re-attaching a device to a new session.
const REBIND_CONTEXT: &[u8] = b"cilica/device-rebind/v1";

/// Hash prefix for a pairing code.
const PAIRING_CONTEXT: &[u8] = b"cilica/pairing/v1";

/// Length of a rebind challenge: `issued_at_ms(u64) || hmac(32)`.
pub const REBIND_CHALLENGE_LEN: usize = 8 + 32;

// ---------- Rebind ---------- //

impl DeviceKeys {
    /// §12: signs the server's challenge so it re-attaches this device to the session it signed
    /// in with again. `device_id` is this device's own id.
    pub fn sign_rebind(&self, device_id: Id, challenge: &[u8; REBIND_CHALLENGE_LEN]) -> [u8; 64] {
        self.sign(&rebind_message(device_id, challenge))
    }
}

impl DevicePublicKeys {
    /// Whether `signature` is this device's rebind signature over `challenge`, as the server
    /// checks it.
    pub fn verifies_rebind(
        &self,
        device_id: Id,
        challenge: &[u8; REBIND_CHALLENGE_LEN],
        signature: &[u8; 64],
    ) -> bool {
        self.sign
            .verifies(&rebind_message(device_id, challenge), signature)
    }
}

/// `"cilica/device-rebind/v1" || device_id || challenge`.
fn rebind_message(device_id: Id, challenge: &[u8; REBIND_CHALLENGE_LEN]) -> Vec<u8> {
    [REBIND_CONTEXT, device_id.as_bytes(), challenge].concat()
}

// ---------- Pairing code ---------- //

/// §13: the six-digit code a new device and an approving device both show, so the person can
/// check the account keys go to the device they are holding. A server that swapped in keys of
/// its own would make the two codes differ.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PairingCode(u32);

impl PairingCode {
    /// The code for a device asking to join `account_id` with these public keys.
    pub fn new(account_id: Id, device_id: Id, device: &DevicePublicKeys) -> Self {
        let digest = sha256(&[
            PAIRING_CONTEXT,
            account_id.as_bytes(),
            device_id.as_bytes(),
            &device.sign.to_bytes(),
            &device.enc.to_bytes(),
        ]);
        let value = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
        Self(value % 1_000_000)
    }

    /// The code as a number below 1,000,000.
    pub fn value(&self) -> u32 {
        self.0
    }
}

impl fmt::Display for PairingCode {
    /// Six zero-padded digits in two groups of three: `042 917`.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:03} {:03}", self.0 / 1000, self.0 % 1000)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pairing_code_is_six_digits_in_two_groups() {
        assert_eq!(PairingCode(42_917).to_string(), "042 917");
        assert_eq!(PairingCode(7).to_string(), "000 007");
        assert_eq!(PairingCode(999_999).to_string(), "999 999");
    }

    #[test]
    fn the_pairing_code_changes_with_the_keys() {
        let device = DeviceKeys::generate().public_keys();
        let other = DeviceKeys::generate().public_keys();
        let (account, id) = (Id::from_bytes([1; 16]), Id::from_bytes([2; 16]));
        assert_eq!(
            PairingCode::new(account, id, &device),
            PairingCode::new(account, id, &device)
        );
        assert_ne!(
            PairingCode::new(account, id, &device),
            PairingCode::new(account, id, &other)
        );
    }

    #[test]
    fn a_rebind_signature_only_covers_its_device_and_challenge() {
        let keys = DeviceKeys::generate();
        let (id, other) = (Id::from_bytes([3; 16]), Id::from_bytes([4; 16]));
        let challenge = [9u8; REBIND_CHALLENGE_LEN];
        let signature = keys.sign_rebind(id, &challenge);
        assert!(
            keys.public_keys()
                .verifies_rebind(id, &challenge, &signature)
        );
        assert!(
            !keys
                .public_keys()
                .verifies_rebind(other, &challenge, &signature)
        );
        assert!(
            !keys
                .public_keys()
                .verifies_rebind(id, &[8u8; REBIND_CHALLENGE_LEN], &signature)
        );
    }
}
