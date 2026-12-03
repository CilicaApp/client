//! §3 Recovery: the recovery secret, its printable code, and the account keys wrapped by it.

use core::fmt;

use zeroize::Zeroizing;

use crate::primitives::{hkdf, open, random_secret, seal, sha256};
use crate::{AccountKeys, AccountPublicKeys, Error, Id, Result};

/// HKDF info and AAD prefix for the recovery wrap.
const CONTEXT: &[u8] = b"cilica/recovery/v1";

/// Crockford base32, most significant bits first.
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Symbols that carry the 256-bit secret (260 bits, the last 4 zero).
const SECRET_SYMBOLS: usize = 52;

/// Symbols that carry the 20-bit checksum.
const CHECK_SYMBOLS: usize = 4;

/// Symbols per printed group.
const GROUP: usize = 4;

// ---------- The secret and its code ---------- //

/// The 32-byte recovery secret, shown to the person once as a recovery key and never stored by
/// the server.
pub struct RecoverySecret(Zeroizing<[u8; 32]>);

impl RecoverySecret {
    /// Creates a new recovery secret.
    pub fn generate() -> Self {
        Self(random_secret())
    }

    /// The recovery key to show the person: 13 groups of four Crockford base32 symbols for the
    /// secret, then one group for the checksum, joined by hyphens.
    pub fn to_code(&self) -> Zeroizing<String> {
        // Encode the secret and its checksum as symbols
        let mut symbols = Zeroizing::new([0u8; SECRET_SYMBOLS + CHECK_SYMBOLS]);
        encode_bits(self.0.as_ref(), &mut symbols[..SECRET_SYMBOLS]);
        encode_bits(&checksum(&self.0), &mut symbols[SECRET_SYMBOLS..]);

        // Print them in hyphenated groups, sized up front so the string never reallocates
        let groups = symbols.len() / GROUP;
        let mut code = Zeroizing::new(String::with_capacity(symbols.len() + groups - 1));
        for (index, symbol) in symbols.iter().enumerate() {
            if index > 0 && index % GROUP == 0 {
                code.push('-');
            }
            code.push(char::from(ALPHABET[usize::from(*symbol)]));
        }
        code
    }

    /// Reads a recovery key as typed: case-insensitive, hyphens and whitespace ignored, `I` and
    /// `L` read as `1` and `O` as `0`.
    ///
    /// Fails with [`Error::InvalidRecoveryKey`] on a character outside the alphabet, the wrong
    /// length, or a checksum mismatch, so a typo is caught before any network request.
    pub fn from_code(code: &str) -> Result<Self> {
        // Read the symbols
        let mut symbols = Zeroizing::new([0u8; SECRET_SYMBOLS + CHECK_SYMBOLS]);
        let mut count = 0;
        for character in code.chars() {
            if character == '-' || character.is_whitespace() {
                continue;
            }
            let slot = symbols.get_mut(count).ok_or(Error::InvalidRecoveryKey)?;
            *slot = symbol_value(character).ok_or(Error::InvalidRecoveryKey)?;
            count += 1;
        }
        if count != symbols.len() {
            return Err(Error::InvalidRecoveryKey);
        }

        // Decode the secret, then check the checksum
        let mut secret = Zeroizing::new([0u8; 32]);
        if !decode_bits(&symbols[..SECRET_SYMBOLS], secret.as_mut()) {
            return Err(Error::InvalidRecoveryKey);
        }
        let mut expected = [0u8; CHECK_SYMBOLS];
        encode_bits(&checksum(&secret), &mut expected);
        if symbols[SECRET_SYMBOLS..] != expected {
            return Err(Error::InvalidRecoveryKey);
        }
        Ok(Self(secret))
    }

    /// Opens account keys wrapped by [`AccountKeys::wrap_for_recovery`] and checks they are the
    /// account's published keys. Fails with [`Error::AccountKeys`].
    pub fn open_account_keys(
        &self,
        account_id: Id,
        wrap: &[u8],
        expected: &AccountPublicKeys,
    ) -> Result<AccountKeys> {
        let plaintext =
            open(&self.wrap_key(account_id), &aad(account_id), wrap).ok_or(Error::AccountKeys)?;
        AccountKeys::from_plaintext(&plaintext, expected, Error::AccountKeys)
    }

    /// The X25519 secret for §3 v2: `HKDF-SHA256(ikm = secret, salt = account_id, info =
    /// "cilica/recovery-kem/v1")`.
    pub(crate) fn kem_secret(&self, account_id: Id) -> Zeroizing<[u8; 32]> {
        hkdf(self.0.as_ref(), account_id.as_bytes(), b"cilica/recovery-kem/v1")
    }

    /// `HKDF-SHA256(ikm = secret, salt = account_id, info = "cilica/recovery/v1")`.
    fn wrap_key(&self, account_id: Id) -> Zeroizing<[u8; 32]> {
        hkdf(self.0.as_ref(), account_id.as_bytes(), CONTEXT)
    }
}

impl fmt::Debug for RecoverySecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("RecoverySecret(..)")
    }
}

// ---------- The wrap ---------- //

impl AccountKeys {
    /// Wraps the account keys under a recovery secret, for the server to keep. Returns
    /// `nonce(24) || ciphertext`.
    pub fn wrap_for_recovery(&self, account_id: Id, secret: &RecoverySecret) -> Vec<u8> {
        seal(
            &secret.wrap_key(account_id),
            &aad(account_id),
            self.to_bytes().as_ref(),
        )
    }
}

/// `"cilica/recovery/v1" || account_id`.
fn aad(account_id: Id) -> Vec<u8> {
    [CONTEXT, account_id.as_bytes()].concat()
}

// ---------- Crockford base32 ---------- //

/// The first 20 bits of SHA-256 of the secret, in the first three bytes.
fn checksum(secret: &[u8; 32]) -> [u8; 3] {
    let digest = sha256(&[secret]);
    [digest[0], digest[1], digest[2]]
}

/// Splits `bytes` into 5-bit symbols, most significant bit first, filling `out` and padding the
/// last symbol with zero bits. Bits beyond `out` are dropped.
fn encode_bits(bytes: &[u8], out: &mut [u8]) {
    let mut next = bytes.iter();
    let mut acc: u32 = 0;
    let mut bits = 0;
    for symbol in out {
        if bits < 5 {
            acc = (acc << 8) | u32::from(next.next().copied().unwrap_or(0));
            bits += 8;
        }
        bits -= 5;
        *symbol = ((acc >> bits) & 0x1f) as u8;
        acc &= (1 << bits) - 1;
    }
}

/// Joins 5-bit symbols back into bytes, filling `out`. Returns false unless the padding bits
/// left over are all zero, so every secret has exactly one code.
fn decode_bits(symbols: &[u8], out: &mut [u8]) -> bool {
    let mut acc: u32 = 0;
    let mut bits = 0;
    let mut written = 0;
    for symbol in symbols {
        acc = (acc << 5) | u32::from(*symbol);
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out[written] = (acc >> bits) as u8;
            written += 1;
            acc &= (1 << bits) - 1;
        }
    }
    written == out.len() && acc == 0
}

/// The value of one typed Crockford symbol, accepting lower case and the confusable letters.
fn symbol_value(character: char) -> Option<u8> {
    let character = match character.to_ascii_uppercase() {
        'I' | 'L' => '1',
        'O' => '0',
        other => other,
    };
    let byte = u8::try_from(character).ok()?;
    ALPHABET
        .iter()
        .position(|&symbol| symbol == byte)
        .map(|index| index as u8)
}
