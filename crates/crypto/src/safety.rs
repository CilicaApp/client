//! §10 Safety codes for comparing two accounts' identities in person.

use core::fmt;

use sha2::{Digest, Sha512};

use crate::{AccountPublicKeys, Id};

/// Hash prefix for a safety code.
const CONTEXT: &[u8] = b"cilica/safety/v1";

/// Number of 5-digit groups.
const GROUPS: usize = 12;

/// Twelve 5-digit groups that two people compare to check they see the same keys for each
/// other. Both sides compute the same code, whichever of them is `a`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SafetyCode([u32; GROUPS]);

impl SafetyCode {
    /// The code for two accounts and the public keys each side has for them.
    pub fn new(a_id: Id, a: &AccountPublicKeys, b_id: Id, b: &AccountPublicKeys) -> Self {
        // Order the two identities bytewise so both sides hash the same input
        let a = identity(a_id, a);
        let b = identity(b_id, b);
        let (low, high) = if a <= b { (a, b) } else { (b, a) };
        let digest = Sha512::new()
            .chain_update(CONTEXT)
            .chain_update(low)
            .chain_update(high)
            .finalize();

        // Every 5 bytes of the first 30 give two groups: their high and low 20 bits
        let mut groups = [0u32; GROUPS];
        for (pair, bytes) in groups.chunks_exact_mut(2).zip(digest[..30].chunks_exact(5)) {
            let value = bytes
                .iter()
                .fold(0u64, |acc, byte| (acc << 8) | u64::from(*byte));
            pair[0] = ((value >> 20) % 100_000) as u32;
            pair[1] = ((value & 0xf_ffff) % 100_000) as u32;
        }
        Self(groups)
    }

    /// The twelve groups, each below 100000.
    pub fn groups(&self) -> [u32; GROUPS] {
        self.0
    }
}

impl fmt::Display for SafetyCode {
    /// The groups as zero-padded 5-digit numbers separated by spaces.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for (index, group) in self.0.iter().enumerate() {
            if index > 0 {
                f.write_str(" ")?;
            }
            write!(f, "{group:05}")?;
        }
        Ok(())
    }
}

/// `account_id(16) || sign_pk(32) || enc_pk(32)`.
fn identity(account_id: Id, keys: &AccountPublicKeys) -> [u8; 80] {
    let mut out = [0u8; 80];
    out[..16].copy_from_slice(account_id.as_bytes());
    out[16..48].copy_from_slice(&keys.sign.to_bytes());
    out[48..].copy_from_slice(&keys.enc.to_bytes());
    out
}
