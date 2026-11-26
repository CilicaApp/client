//! §14 Record ids: the server-visible id of an encrypted record, derived from what it holds.

use crate::primitives::hkdf;
use crate::{AccountKeys, Id};

/// Context for the derivation.
const CONTEXT: &[u8] = b"cilica/record-id/v1";

impl AccountKeys {
    /// The id under which a record syncs: `collection` (`note`, `person`, …) and `local_id` (the
    /// row's id in the app, or a fixed name such as `settings`) keyed by the account's private
    /// keys, so every device of the account derives the same id while the server can't tell which
    /// note, person or setting a record belongs to.
    ///
    /// `HKDF-SHA256(ikm = sign_seed || enc_secret, salt = account_id, info = "cilica/record-id/v1"
    /// || len(collection)(u8) || collection || local_id)`, first 16 bytes, with the UUID version
    /// (8) and variant (`10`) bits set so it reads as a UUID. `collection` is at most 255 bytes.
    pub fn record_id(&self, account_id: Id, collection: &str, local_id: &str) -> Id {
        let length = u8::try_from(collection.len()).expect("collection names are short");
        let info = [CONTEXT, &[length], collection.as_bytes(), local_id.as_bytes()].concat();
        let okm = hkdf(self.to_bytes().as_ref(), account_id.as_bytes(), &info);
        let mut id = [0u8; 16];
        id.copy_from_slice(&okm[..16]);
        id[6] = (id[6] & 0x0f) | 0x80;
        id[8] = (id[8] & 0x3f) | 0x80;
        Id::from_bytes(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn record_ids_are_stable_uuids_that_depend_on_every_input() {
        let keys = AccountKeys::generate();
        let account = Id::from_bytes([1; 16]);
        let id = keys.record_id(account, "note", "019a");
        assert_eq!(id, keys.record_id(account, "note", "019a"));
        assert_eq!(id.as_bytes()[6] >> 4, 8, "version 8");
        assert_eq!(id.as_bytes()[8] >> 6, 0b10, "RFC 9562 variant");
        assert_ne!(id, keys.record_id(account, "person", "019a"));
        assert_ne!(id, keys.record_id(account, "note", "019b"));
        assert_ne!(id, keys.record_id(Id::from_bytes([2; 16]), "note", "019a"));
        assert_ne!(id, AccountKeys::generate().record_id(account, "note", "019a"));
        // The length prefix keeps "ab" + "c" apart from "a" + "bc"
        assert_ne!(keys.record_id(account, "ab", "c"), keys.record_id(account, "a", "bc"));
    }
}
