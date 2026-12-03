//! Thin wrappers over the audited primitives, shared by every construction.
//!
//! Opening helpers return `Option` rather than an error so each construction has to pick its own
//! opaque [`crate::Error`] variant.

use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{KeyInit, XChaCha20Poly1305};
use hkdf::Hkdf;
use hpke::{Deserializable, OpModeR, OpModeS, Serializable};
use rand_core::Rng as _;
#[cfg(not(test))]
use rand_core::{CryptoRng, UnwrapErr};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

/// Length of an XChaCha20-Poly1305 nonce.
pub(crate) const NONCE_LEN: usize = 24;

/// Length of a Poly1305 tag.
pub(crate) const TAG_LEN: usize = 16;

/// Length of an HPKE encapsulated key for DHKEM(X25519, HKDF-SHA256).
const ENC_LEN: usize = 32;

/// The HPKE KEM: DHKEM(X25519, HKDF-SHA256).
type HpkeKem = hpke::kem::X25519HkdfSha256;

/// The HPKE KDF: HKDF-SHA256.
type HpkeKdf = hpke::kdf::HkdfSha256;

/// The HPKE AEAD: ChaCha20-Poly1305.
type HpkeAead = hpke::aead::ChaCha20Poly1305;

// ---------- Randomness ---------- //

/// The randomness every operation draws from: the operating system's CSPRNG
/// (`crypto.getRandomValues` on wasm32). Panics only if the OS can't provide randomness, which
/// leaves nothing safe to do.
#[cfg(not(test))]
pub(crate) fn rng() -> impl CryptoRng {
    UnwrapErr(getrandom::SysRng)
}

#[cfg(test)]
pub(crate) use crate::vectors::rng;

/// `N` random bytes for public values such as nonces and salts.
pub(crate) fn random<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    rng().fill_bytes(&mut out);
    out
}

/// 32 random bytes of key material, zeroized on drop.
pub(crate) fn random_secret() -> Zeroizing<[u8; 32]> {
    let mut out = Zeroizing::new([0u8; 32]);
    rng().fill_bytes(out.as_mut());
    out
}

// ---------- Hashing and key derivation ---------- //

/// SHA-256 over the concatenation of `parts`.
pub(crate) fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    hasher.finalize().into()
}

/// HKDF-SHA256 to a 32-byte key.
pub(crate) fn hkdf(ikm: &[u8], salt: &[u8], info: &[u8]) -> Zeroizing<[u8; 32]> {
    let mut okm = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(salt), ikm)
        .expand(info, okm.as_mut())
        .expect("32 bytes is within HKDF-SHA256's output limit");
    okm
}

/// HKDF-SHA256's extract step alone: the 32-byte pseudorandom key for `ikm` under `salt`.
pub(crate) fn hkdf_extract(ikm: &[u8], salt: &[u8]) -> Zeroizing<[u8; 32]> {
    let (prk, _) = Hkdf::<Sha256>::extract(Some(salt), ikm);
    Zeroizing::new(prk.into())
}

/// HKDF-SHA256's expand step from a pseudorandom key made by [`hkdf_extract`], to 32 bytes.
/// `hkdf_expand(&hkdf_extract(ikm, salt), info)` equals `hkdf(ikm, salt, info)`.
pub(crate) fn hkdf_expand(prk: &[u8; 32], info: &[u8]) -> Zeroizing<[u8; 32]> {
    let mut okm = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::from_prk(prk)
        .expect("a 32-byte PRK is long enough")
        .expand(info, okm.as_mut())
        .expect("32 bytes is within HKDF-SHA256's output limit");
    okm
}

// ---------- XChaCha20-Poly1305 ---------- //

/// Encrypts with a random nonce. Returns `nonce(24) || ciphertext`.
pub(crate) fn seal(key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Vec<u8> {
    let nonce = random::<NONCE_LEN>();
    let body = seal_with_nonce(key, &nonce, aad, plaintext);
    [nonce.as_slice(), &body].concat()
}

/// Encrypts under a nonce the caller has drawn. Returns the ciphertext with its tag.
pub(crate) fn seal_with_nonce(
    key: &[u8; 32],
    nonce: &[u8; NONCE_LEN],
    aad: &[u8],
    plaintext: &[u8],
) -> Vec<u8> {
    XChaCha20Poly1305::new(&(*key).into())
        .encrypt(
            &(*nonce).into(),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .expect("plaintext is within XChaCha20-Poly1305's 256 GiB limit")
}

/// Opens `nonce(24) || ciphertext` made by [`seal`].
pub(crate) fn open(key: &[u8; 32], aad: &[u8], sealed: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    if sealed.len() < NONCE_LEN + TAG_LEN {
        return None;
    }
    let (nonce, body) = sealed.split_at(NONCE_LEN);
    open_with_nonce(key, nonce.try_into().ok()?, aad, body)
}

/// Opens a ciphertext under a known nonce.
pub(crate) fn open_with_nonce(
    key: &[u8; 32],
    nonce: &[u8; NONCE_LEN],
    aad: &[u8],
    body: &[u8],
) -> Option<Zeroizing<Vec<u8>>> {
    XChaCha20Poly1305::new(&(*key).into())
        .decrypt(&(*nonce).into(), Payload { msg: body, aad })
        .ok()
        .map(Zeroizing::new)
}

// ---------- HPKE ---------- //

/// The X25519 public key for a 32-byte secret (clamped on use, per RFC 7748).
pub(crate) fn x25519_public(secret: &[u8; 32]) -> [u8; 32] {
    x25519_dalek::x25519(*secret, x25519_dalek::X25519_BASEPOINT_BYTES)
}

/// Whether an X25519 public key is a low-order point, which would make every shared secret
/// with it all zeros. A clamped scalar is a multiple of the cofactor, so the product is zero
/// exactly for points in the small subgroup.
pub(crate) fn x25519_is_low_order(public: &[u8; 32]) -> bool {
    x25519_dalek::x25519([1; 32], *public) == [0; 32]
}

/// HPKE base-mode single-shot seal with empty AAD. Returns `enc(32) || ciphertext`.
///
/// The recipient must not be a low-order point; [`crate::EncryptionPublicKey`] guarantees that.
pub(crate) fn hpke_seal(recipient: &[u8; 32], info: &[u8], plaintext: &[u8]) -> Vec<u8> {
    let recipient = <HpkeKem as hpke::Kem>::PublicKey::from_bytes(recipient)
        .expect("every 32-byte string is an X25519 public key");
    let (enc, ciphertext) = hpke::single_shot_seal_with_rng::<HpkeAead, HpkeKdf, HpkeKem>(
        &OpModeS::Base,
        &recipient,
        info,
        plaintext,
        &[],
        &mut rng(),
    )
    .expect("the recipient key was checked not to be a low-order point");
    [enc.to_bytes().as_slice(), &ciphertext].concat()
}

/// Opens `enc(32) || ciphertext` made by [`hpke_seal`].
pub(crate) fn hpke_open(
    secret: &[u8; 32],
    info: &[u8],
    sealed: &[u8],
) -> Option<Zeroizing<Vec<u8>>> {
    if sealed.len() < ENC_LEN + TAG_LEN {
        return None;
    }
    let (enc, ciphertext) = sealed.split_at(ENC_LEN);
    let enc = <HpkeKem as hpke::Kem>::EncappedKey::from_bytes(enc).ok()?;
    let secret = <HpkeKem as hpke::Kem>::PrivateKey::from_bytes(secret).ok()?;
    hpke::single_shot_open::<HpkeAead, HpkeKdf, HpkeKem>(
        &OpModeR::Base,
        &secret,
        &enc,
        info,
        ciphertext,
        &[],
    )
    .ok()
    .map(Zeroizing::new)
}
