//! Cilica's end-to-end encryption, format v1.
//!
//! Implements every construction in `docs/sync/crypto.md`: device certificates, account keys
//! sealed to a device, recovery, passkey and password wraps, the client side of OPAQUE password
//! sign-in, the key relay, space-key grants, the epoch chain, link wraps
//! and link-session proofs, the content envelope, streaming blob encryption, task keys, safety codes,
//! device rebind signatures and record ids, account key rotation and the bundle
//! devices hold, shared spaces' record ids, link and guest certificates, the statements an
//! owner's device signs for the people it adds and a device signs for a device it removes, plus
//! the plaintext framing inside envelopes.
//!
//! The crate is pure Rust and builds natively and for `wasm32-unknown-unknown`. All randomness
//! comes from the operating system's CSPRNG. Secret types zeroize on drop and never print their
//! bytes. Every opening function verifies signatures before it decrypts anything, and fails with
//! one variant per construction so callers can't tell which check rejected the input.

mod account;
mod blob;
mod certificate;
mod encoding;
mod envelope;
mod error;
mod id;
mod keys;
mod link;
mod opaque;
mod rebind;
mod passkey;
mod password;
pub mod plaintext;
mod primitives;
mod record;
mod recovery;
mod removal;
mod roster;
mod rotation;
mod safety;
mod shared;
mod space;
mod task;

#[cfg(test)]
mod vectors;

pub use blob::{BlobKey, BlobOpener, BlobSealer, CHUNK_SIZE};
pub use certificate::DeviceCertificate;
pub use envelope::{Envelope, EnvelopeHeader, Kind};
pub use error::{Error, Result};
pub use id::Id;
pub use keys::{
    AccountKeys, AccountPublicKeys, DeviceKeys, DevicePublicKeys, EncryptionPublicKey,
    SigningPublicKey,
};
pub use link::LinkSecret;
pub use opaque::{PasswordLogin, PasswordRegistration};
#[cfg(any(test, feature = "test-server"))]
pub use opaque::PasswordServer;
pub use passkey::{PasskeyCertificate, PasskeySecret, RelayKey, RelayPurpose, passkey_prf_salt};
pub use rebind::REBIND_CHALLENGE_LEN;
pub use password::{EXPORT_KEY_LEN, PasswordCertificate, PasswordEndorsement, PasswordSecret, PasswordUnlock};
pub use recovery::RecoverySecret;
pub use removal::DeviceRemoval;
pub use roster::{AccountHistory, Added, Author, ListedRemoval, Roster, RosterDevice, RosterPerson, Waiting};
pub use rotation::{AccountBundle, AccountRotation, RecordIdKey};
pub use shared::{GuestCertificate, LinkCertificate, LinkSigningKey, MemberStatement, SpaceRecordKey, email_hash, link_session_message};
pub use safety::SafetyCode;
pub use space::{Role, SpaceEpoch, SpaceKey, SpaceKeyGrant};
pub use task::{RunnerIdentity, RunnerKeys, RunnerPublicIdentity, RunnerPublicKey, TaskKey};
