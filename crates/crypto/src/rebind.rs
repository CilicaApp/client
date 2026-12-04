//! §12 Device rebind signatures: how a device proves to the server that it still holds its key
//! when it signs in again.

use crate::{DeviceKeys, DevicePublicKeys, Id};

/// Signature prefix for re-attaching a device to a new session.
const REBIND_CONTEXT: &[u8] = b"cilica/device-rebind/v1";

/// Length of a rebind challenge: `issued_at_ms(u64) || hmac(32)`.
pub const REBIND_CHALLENGE_LEN: usize = 8 + 32;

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

#[cfg(test)]
mod tests {
    use super::*;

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
