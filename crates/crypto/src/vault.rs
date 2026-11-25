//! §11 Vault: account keys wrapped by a passphrase, so the web editor can unlock without
//! another device.

use argon2::{Algorithm, Argon2, Params, Version};
use unicode_normalization::UnicodeNormalization;
use zeroize::Zeroizing;

use crate::encoding::Reader;
use crate::primitives::{open, random, seal};
use crate::{AccountKeys, AccountPublicKeys, Error, Id, Result};

/// AAD prefix for the vault wrap.
const CONTEXT: &[u8] = b"cilica/vault/v1";

/// Length of the Argon2id salt.
const SALT_LEN: usize = 16;

/// Argon2id memory cost: 64 MiB, in KiB.
const MEMORY_KIB: u32 = 64 * 1024;

/// Argon2id passes.
const PASSES: u32 = 3;

/// Argon2id lanes.
const LANES: u32 = 1;

impl AccountKeys {
    /// Wraps the account keys under a passphrase, for the server to keep. Returns
    /// `salt(16) || nonce(24) || ciphertext`.
    ///
    /// The server can guess passphrases against this offline, so the caller must insist on a
    /// long one. Fails with [`Error::OutOfMemory`] if Argon2id's 64 MiB can't be allocated.
    pub fn wrap_with_passphrase(&self, account_id: Id, passphrase: &str) -> Result<Vec<u8>> {
        let salt = random::<SALT_LEN>();
        let key = passphrase_key(passphrase, &salt)?;
        let sealed = seal(&key, &aad(account_id), self.to_bytes().as_ref());
        Ok([salt.as_slice(), &sealed].concat())
    }

    /// Opens account keys wrapped by [`Self::wrap_with_passphrase`] and checks they are the
    /// account's published keys.
    ///
    /// Fails with [`Error::AccountKeys`] for a wrong passphrase or a tampered wrap, and with
    /// [`Error::OutOfMemory`] if Argon2id's 64 MiB can't be allocated.
    pub fn open_with_passphrase(
        account_id: Id,
        passphrase: &str,
        wrap: &[u8],
        expected: &AccountPublicKeys,
    ) -> Result<Self> {
        let mut reader = Reader::new(wrap);
        let salt = reader.array::<SALT_LEN>()?;
        let key = passphrase_key(passphrase, &salt)?;
        let plaintext = open(&key, &aad(account_id), reader.rest()).ok_or(Error::AccountKeys)?;
        Self::from_plaintext(&plaintext, expected, Error::AccountKeys)
    }
}

/// Argon2id (m = 64 MiB, t = 3, p = 1) over the NFC-normalized UTF-8 passphrase, so the same
/// passphrase typed on different systems gives the same key.
fn passphrase_key(passphrase: &str, salt: &[u8; SALT_LEN]) -> Result<Zeroizing<[u8; 32]>> {
    // Sized up front (NFC grows text at most threefold) so no copy is left behind by a realloc
    let mut normalized = Zeroizing::new(String::with_capacity(passphrase.len() * 3));
    normalized.extend(passphrase.nfc());
    let params = Params::new(MEMORY_KIB, PASSES, LANES, Some(32))
        .expect("the vault's Argon2id parameters are valid");
    let mut key = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(normalized.as_bytes(), salt, key.as_mut())
        .map_err(|_| Error::OutOfMemory)?;
    Ok(key)
}

/// `"cilica/vault/v1" || account_id`.
fn aad(account_id: Id) -> Vec<u8> {
    [CONTEXT, account_id.as_bytes()].concat()
}
