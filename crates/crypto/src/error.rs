//! The crate's error type.

/// Everything that can go wrong in this crate.
///
/// Opening and verification failures are a single variant per construction: a wrong key, a
/// wrong context, a bad signature and tampered bytes all look the same, so callers can't build
/// an oracle out of the difference. No variant carries secret data.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    /// The input has the wrong length or layout.
    #[error("The data is malformed.")]
    Malformed,
    /// The input was made by a newer format version than this build understands.
    #[error(
        "The data uses a format this version of Cilica doesn't understand. Update Cilica and try again."
    )]
    UnsupportedVersion,
    /// A public key isn't a valid key, or is a weak key that must not be trusted.
    #[error("The public key isn't valid.")]
    InvalidPublicKey,
    /// A recovery key has a typo: a character that can't appear, the wrong length, or a checksum
    /// that doesn't match.
    #[error("The recovery key has a typo. Check it against the one you saved and try again.")]
    InvalidRecoveryKey,
    /// A link secret isn't 32 bytes of unpadded base64url.
    #[error("The link is incomplete. Copy the whole link and try again.")]
    InvalidLinkSecret,
    /// A device certificate didn't verify for the expected account.
    #[error("The device certificate isn't valid for this account.")]
    Certificate,
    /// Account keys couldn't be opened, or didn't match the account's published keys.
    #[error("The account keys couldn't be unlocked.")]
    AccountKeys,
    /// A space-key grant didn't verify or couldn't be opened.
    #[error("The space key grant couldn't be opened.")]
    SpaceKeyGrant,
    /// A link in the epoch chain couldn't be opened.
    #[error("The previous space key couldn't be opened.")]
    EpochChain,
    /// A link or invite wrap couldn't be opened.
    #[error("The shared key couldn't be opened with this link.")]
    LinkWrap,
    /// An envelope was for another context, wasn't signed by the given device, or was tampered
    /// with.
    #[error("The update couldn't be opened.")]
    Envelope,
    /// A blob was for another blob id, was tampered with, reordered or truncated.
    #[error("The file couldn't be decrypted.")]
    Blob,
    /// A blob is longer than STREAM's 32-bit chunk counter allows (256 TiB).
    #[error("The file is too large to encrypt.")]
    BlobTooLarge,
    /// An account key rotation statement didn't verify or doesn't follow on.
    #[error("The account's new keys couldn't be verified.")]
    AccountRotation,
    /// A link or guest certificate didn't verify.
    #[error("The shared link couldn't be verified.")]
    LinkCertificate,
    /// A statement that an owner's device added someone to a shared space didn't verify.
    #[error("Who was added to the shared note couldn't be verified.")]
    MemberStatement,
    /// A shared space's roster listed someone, or one of their devices, more than once.
    #[error("The people in the shared note couldn't be verified.")]
    Roster,
    /// A statement that a device of the account removed another didn't verify.
    #[error("The device's removal couldn't be verified.")]
    DeviceRemoval,
    /// The password's endorsement of the account's keys was missing, or wasn't the password's
    /// signature on keys of the account's verified history.
    #[error("The account's keys couldn't be verified with your password.")]
    PasswordEndorsement,
    /// An OPAQUE password sign-in or registration failed: a wrong password, an account without
    /// one, or an answer the client couldn't use.
    #[error("That email and password don't match.")]
    Password,
    /// A task key couldn't be opened or its contents are invalid.
    #[error("The task key couldn't be opened.")]
    TaskKey,
}

/// The crate's result type.
pub type Result<T, E = Error> = core::result::Result<T, E>;
