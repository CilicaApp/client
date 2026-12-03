//! Shared spaces: §14 v2 record ids from a key the members share, §16 the identities of people
//! who edit through a link (the link's signing key, the owner's certificate for it, the guest
//! certificates it signs, and the link secret kept for members), and §19 the statements an owner's
//! device signs for each person it adds.

use core::fmt;

use ed25519_dalek::{Signer, SigningKey};
use zeroize::Zeroizing;

use crate::encoding::Reader;
use crate::primitives::{hkdf, open, seal, sha256};
use crate::rotation::uuid_v8;
use crate::{DeviceKeys, DevicePublicKeys, Error, Id, LinkSecret, Result, Role, SigningPublicKey, SpaceEpoch, SpaceKey};

/// HKDF info for a shared space's record key.
const RECORD_KEY_CONTEXT: &[u8] = b"cilica/space-record-key/v1";

/// HKDF info prefix for record ids in a shared space.
const RECORD_ID_CONTEXT: &[u8] = b"cilica/space-record-id/v1";

/// HKDF info for a link's signing key.
const LINK_SIGN_CONTEXT: &[u8] = b"cilica/link-sign/v1";

/// Signature prefix for a link certificate.
const LINK_CERT_CONTEXT: &[u8] = b"cilica/link-cert/v1";

/// Signature prefix for a guest certificate.
const GUEST_CERT_CONTEXT: &[u8] = b"cilica/guest-cert/v1";

/// Signature prefix for proving a link to the server.
const LINK_SESSION_CONTEXT: &[u8] = b"cilica/link-session/v1";

/// AAD prefix for the link secret kept for members.
const LINK_SECRET_CONTEXT: &[u8] = b"cilica/link-secret/v1";

/// Signature prefix for a member statement.
const MEMBER_CONTEXT: &[u8] = b"cilica/share-member/v1";

/// Length of an encoded link certificate.
const LINK_CERT_LEN: usize = 16 + 16 + 1 + 32 + 16 + 64;

/// Length of an encoded guest certificate.
const GUEST_CERT_LEN: usize = 16 + 16 + 16 + 32 + 8 + 64;

// ---------- Record ids ---------- //

/// §14 v2: the key a shared space's record ids derive from, so every member names a record the
/// same way. Derived from the space's epoch-0 key, which every member reaches through the epoch
/// chain (§5), so it never changes when the space key rotates.
pub struct SpaceRecordKey(Zeroizing<[u8; 32]>);

impl SpaceRecordKey {
    /// `HKDF-SHA256(ikm = epoch-0 key, salt = space_id, info = "cilica/space-record-key/v1")`.
    pub fn derive(space_id: Id, epoch_zero: &SpaceKey) -> Self {
        Self(hkdf(epoch_zero.as_bytes(), space_id.as_bytes(), RECORD_KEY_CONTEXT))
    }

    /// A record's server id in the space: `HKDF-SHA256(ikm = record key, salt = space_id, info =
    /// "cilica/space-record-id/v1" || len(collection)(u8) || collection || local_id)`, first 16
    /// bytes, as a version-8 UUID.
    pub fn record_id(&self, space_id: Id, collection: &str, local_id: &str) -> Id {
        let length = u8::try_from(collection.len()).expect("collection names are short");
        let info = [RECORD_ID_CONTEXT, &[length], collection.as_bytes(), local_id.as_bytes()].concat();
        uuid_v8(&hkdf(self.0.as_ref(), space_id.as_bytes(), &info))
    }
}

impl fmt::Debug for SpaceRecordKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SpaceRecordKey(..)")
    }
}

// ---------- Link signing ---------- //

/// The Ed25519 key a link secret derives. Whoever holds the link can sign with it: to prove the
/// link to the server without showing the secret, and to vouch for the guests who edit through it.
pub struct LinkSigningKey(SigningKey);

impl LinkSecret {
    /// The link's signing key: Ed25519 from `HKDF-SHA256(ikm = link_secret, salt = space_id,
    /// info = "cilica/link-sign/v1")`.
    pub fn signing_key(&self, space_id: Id) -> LinkSigningKey {
        let seed = hkdf(self.as_bytes(), space_id.as_bytes(), LINK_SIGN_CONTEXT);
        LinkSigningKey(SigningKey::from_bytes(&seed))
    }

    /// Seals the link secret under the space key for `at`, so members can copy the link and
    /// re-wrap it when the key rotates. XChaCha20-Poly1305 with `aad = "cilica/link-secret/v1" ||
    /// space_id || epoch || link_id`; returns `nonce(24) || ciphertext`.
    pub fn seal_for_members(&self, at: SpaceEpoch, link_id: Id, key: &SpaceKey) -> Vec<u8> {
        seal(key.as_bytes(), &secret_aad(at, link_id), self.as_bytes())
    }

    /// Opens a link secret sealed by [`Self::seal_for_members`]. Fails with [`Error::LinkWrap`].
    pub fn open_for_member(at: SpaceEpoch, link_id: Id, key: &SpaceKey, sealed: &[u8]) -> Result<Self> {
        let plaintext = open(key.as_bytes(), &secret_aad(at, link_id), sealed).ok_or(Error::LinkWrap)?;
        let bytes: [u8; 32] = plaintext.as_slice().try_into().map_err(|_| Error::LinkWrap)?;
        Ok(Self::from_bytes(bytes))
    }
}

impl LinkSigningKey {
    /// The public half, which the owner certifies and the server checks proofs against.
    pub fn public_key(&self) -> SigningPublicKey {
        SigningPublicKey::from_dalek(self.0.verifying_key())
    }

    /// Proves the link to the server: signs `"cilica/link-session/v1" || link_id || challenge`.
    pub fn sign_session(&self, link_id: Id, challenge: &[u8]) -> [u8; 64] {
        self.0.sign(&[LINK_SESSION_CONTEXT, link_id.as_bytes(), challenge].concat()).to_bytes()
    }

    /// Vouches for a guest's signing key: anyone with an editing link may edit, and this is how
    /// each of them gets an identity members can check.
    pub fn certify_guest(&self, space_id: Id, link_id: Id, guest_id: Id, guest: &SigningPublicKey, created_at_ms: u64) -> GuestCertificate {
        let mut cert = GuestCertificate { space_id, link_id, guest_id, sign: *guest, created_at_ms, signature: [0; 64] };
        cert.signature = self.0.sign(&cert.signed_message()).to_bytes();
        cert
    }
}

impl fmt::Debug for LinkSigningKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LinkSigningKey(..)")
    }
}

/// `"cilica/link-secret/v1" || space_id || epoch || link_id`.
fn secret_aad(at: SpaceEpoch, link_id: Id) -> Vec<u8> {
    [LINK_SECRET_CONTEXT, &at.to_bytes(), link_id.as_bytes()].concat()
}

/// The message [`LinkSigningKey::sign_session`] signs, for whoever checks it.
pub fn link_session_message(link_id: Id, challenge: &[u8]) -> Vec<u8> {
    [LINK_SESSION_CONTEXT, link_id.as_bytes(), challenge].concat()
}

// ---------- Link certificates ---------- //

/// §16: a space owner's device vouching that a link's signing key may open the space with a role.
///
/// Signed over `"cilica/link-cert/v1" || space_id || link_id || role(u8) || link_sign_pk ||
/// granter_device_id`, and encoded as those fields followed by the signature, 145 bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkCertificate {
    space_id: Id,
    link_id: Id,
    role: Role,
    sign: SigningPublicKey,
    granter_device_id: Id,
    signature: [u8; 64],
}

impl LinkCertificate {
    /// Parses a certificate without verifying it.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        if bytes.len() != LINK_CERT_LEN {
            return Err(Error::Malformed);
        }
        let mut reader = Reader::new(bytes);
        let space_id = reader.id()?;
        let link_id = reader.id()?;
        let role = Role::from_byte(reader.u8()?).filter(|role| *role != Role::Owner).ok_or(Error::Malformed)?;
        let sign = SigningPublicKey::from_bytes(&reader.array()?)?;
        let granter_device_id = reader.id()?;
        let signature = reader.array()?;
        reader.finish()?;
        Ok(Self { space_id, link_id, role, sign, granter_device_id, signature })
    }

    /// The encoded certificate.
    pub fn to_bytes(&self) -> Vec<u8> {
        [self.signed_fields().as_slice(), &self.signature].concat()
    }

    /// The space it claims to open.
    pub fn space_id(&self) -> Id {
        self.space_id
    }

    /// The link it is for.
    pub fn link_id(&self) -> Id {
        self.link_id
    }

    /// The device that claims to have made it, whose certificate the caller looks up.
    pub fn granter_device_id(&self) -> Id {
        self.granter_device_id
    }

    /// Checks the certificate is for `space_id` and signed by `granter` (a device of the space's
    /// owner, as the caller has checked), and returns the link's role and signing key. Fails with
    /// [`Error::LinkCertificate`].
    pub fn verify(&self, space_id: Id, granter: &DevicePublicKeys) -> Result<(Role, SigningPublicKey)> {
        if self.space_id != space_id || !granter.sign.verifies(&self.signed_message(), &self.signature) {
            return Err(Error::LinkCertificate);
        }
        Ok((self.role, self.sign))
    }

    /// The fields in front of the signature.
    fn signed_fields(&self) -> Vec<u8> {
        [self.space_id.as_bytes().as_slice(), self.link_id.as_bytes(), &[self.role as u8], &self.sign.to_bytes(), self.granter_device_id.as_bytes()].concat()
    }

    /// `"cilica/link-cert/v1" || fields`.
    fn signed_message(&self) -> Vec<u8> {
        [LINK_CERT_CONTEXT, &self.signed_fields()].concat()
    }
}

impl DeviceKeys {
    /// Certifies a link's signing key for a space with `role` (viewer or editor), signed by this
    /// device. `device_id` is this device's own id.
    pub fn certify_link(&self, device_id: Id, space_id: Id, link_id: Id, role: Role, link: &SigningPublicKey) -> LinkCertificate {
        let mut cert = LinkCertificate { space_id, link_id, role, sign: *link, granter_device_id: device_id, signature: [0; 64] };
        cert.signature = self.sign(&cert.signed_message());
        cert
    }
}

// ---------- Guest certificates ---------- //

/// §16: a link vouching for one guest's signing key.
///
/// Signed by the link's signing key over `"cilica/guest-cert/v1" || space_id || link_id ||
/// guest_id || guest_sign_pk || created_at_ms(u64)`, and encoded as those fields followed by the
/// signature, 152 bytes. The guest signs its envelopes with that key, `author_device_id` being
/// its `guest_id`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuestCertificate {
    space_id: Id,
    link_id: Id,
    guest_id: Id,
    sign: SigningPublicKey,
    created_at_ms: u64,
    signature: [u8; 64],
}

impl GuestCertificate {
    /// Parses a certificate without verifying it.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        if bytes.len() != GUEST_CERT_LEN {
            return Err(Error::Malformed);
        }
        let mut reader = Reader::new(bytes);
        let space_id = reader.id()?;
        let link_id = reader.id()?;
        let guest_id = reader.id()?;
        let sign = SigningPublicKey::from_bytes(&reader.array()?)?;
        let created_at_ms = reader.u64()?;
        let signature = reader.array()?;
        reader.finish()?;
        Ok(Self { space_id, link_id, guest_id, sign, created_at_ms, signature })
    }

    /// The encoded certificate.
    pub fn to_bytes(&self) -> Vec<u8> {
        [self.signed_fields().as_slice(), &self.signature].concat()
    }

    /// The guest it claims to be for.
    pub fn guest_id(&self) -> Id {
        self.guest_id
    }

    /// The link it claims to come from.
    pub fn link_id(&self) -> Id {
        self.link_id
    }

    /// Checks the certificate is for the space and link of `link_key` (a link's signing key
    /// from a verified [`LinkCertificate`]) and signed by it, and returns the guest's signing key.
    /// Fails with [`Error::LinkCertificate`].
    pub fn verify(&self, space_id: Id, link_id: Id, link_key: &SigningPublicKey) -> Result<SigningPublicKey> {
        if self.space_id != space_id || self.link_id != link_id || !link_key.verifies(&self.signed_message(), &self.signature) {
            return Err(Error::LinkCertificate);
        }
        Ok(self.sign)
    }

    /// The fields in front of the signature.
    fn signed_fields(&self) -> Vec<u8> {
        [self.space_id.as_bytes().as_slice(), self.link_id.as_bytes(), self.guest_id.as_bytes(), &self.sign.to_bytes(), &self.created_at_ms.to_be_bytes()].concat()
    }

    /// `"cilica/guest-cert/v1" || fields`.
    fn signed_message(&self) -> Vec<u8> {
        [GUEST_CERT_CONTEXT, &self.signed_fields()].concat()
    }
}

// ---------- Member statements ---------- //

/// §19: an owner's device saying it added someone, by email, to a space with a role, so the
/// owner's other devices hand the space key only to people the owner added.
///
/// Signed by the adding device over `"cilica/share-member/v1" || space_id || email_hash(32) ||
/// role(u8) || signer_device_id || signed_at_ms(u64)`. The server keeps the device, the time and
/// the signature beside the person; whoever checks it supplies the space, email and role it
/// expects.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemberStatement {
    space_id: Id,
    email_hash: [u8; 32],
    role: Role,
    signer_device_id: Id,
    signed_at_ms: u64,
    signature: [u8; 64],
}

impl MemberStatement {
    /// A statement to check: the space, email and role the checker expects, with the signer, time
    /// and signature the server listed. Fails with [`Error::Malformed`] for the owner's role,
    /// which nobody is added with.
    pub fn new(space_id: Id, email: &str, role: Role, signer_device_id: Id, signed_at_ms: u64, signature: [u8; 64]) -> Result<Self> {
        if role == Role::Owner {
            return Err(Error::Malformed);
        }
        Ok(Self { space_id, email_hash: email_hash(email), role, signer_device_id, signed_at_ms, signature })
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

    /// Checks `signer` (the certified key of a device of the space's owner, as the caller has
    /// checked) signed this statement. Fails with [`Error::MemberStatement`].
    pub fn verify(&self, signer: &SigningPublicKey) -> Result<()> {
        if !signer.verifies(&self.signed_message(), &self.signature) {
            return Err(Error::MemberStatement);
        }
        Ok(())
    }

    /// `"cilica/share-member/v1" || space_id || email_hash || role || signer_device_id ||
    /// signed_at_ms`.
    fn signed_message(&self) -> Vec<u8> {
        [MEMBER_CONTEXT, self.space_id.as_bytes(), &self.email_hash, &[self.role as u8], self.signer_device_id.as_bytes(), &self.signed_at_ms.to_be_bytes()].concat()
    }
}

/// SHA-256 of an email as it's compared: trimmed and lowercased, as UTF-8.
pub fn email_hash(email: &str) -> [u8; 32] {
    sha256(&[email.trim().to_lowercase().as_bytes()])
}

impl DeviceKeys {
    /// Signs that this device added `email` to a space with `role` (viewer or editor) at
    /// `signed_at_ms`. `device_id` is this device's own id. Fails with [`Error::Malformed`] for
    /// the owner's role.
    pub fn sign_member(&self, device_id: Id, space_id: Id, email: &str, role: Role, signed_at_ms: u64) -> Result<MemberStatement> {
        let mut statement = MemberStatement::new(space_id, email, role, device_id, signed_at_ms, [0; 64])?;
        statement.signature = self.sign(&statement.signed_message());
        Ok(statement)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(byte: u8) -> Id {
        Id::from_bytes([byte; 16])
    }

    #[test]
    fn space_record_ids_are_shared_stable_and_keyed() {
        let key = SpaceKey::generate();
        let a = SpaceRecordKey::derive(id(3), &key);
        let b = SpaceRecordKey::derive(id(3), &SpaceKey::from_bytes(&key.to_bytes()));
        let record = a.record_id(id(3), "note", "019a");
        assert_eq!(record, b.record_id(id(3), "note", "019a"));
        assert_eq!(record.as_bytes()[6] >> 4, 8);
        assert_ne!(record, a.record_id(id(4), "note", "019a"));
        assert_ne!(record, SpaceRecordKey::derive(id(3), &SpaceKey::generate()).record_id(id(3), "note", "019a"));
        assert_ne!(a.record_id(id(3), "ab", "c"), a.record_id(id(3), "a", "bc"));
    }

    #[test]
    fn guests_are_vouched_for_by_a_certified_link() {
        let owner = DeviceKeys::generate();
        let secret = LinkSecret::generate();
        let link_key = secret.signing_key(id(3));
        let cert = owner.certify_link(id(2), id(3), id(4), Role::Editor, &link_key.public_key());
        let parsed = LinkCertificate::from_bytes(&cert.to_bytes()).unwrap();
        let (role, sign) = parsed.verify(id(3), &owner.public_keys()).unwrap();
        assert_eq!(role, Role::Editor);
        assert!(parsed.verify(id(9), &owner.public_keys()).is_err());
        assert!(parsed.verify(id(3), &DeviceKeys::generate().public_keys()).is_err());

        // A guest's key, vouched for by the link
        let guest = DeviceKeys::generate();
        let guest_cert = link_key.certify_guest(id(3), id(4), id(7), &guest.public_keys().sign, 5);
        let parsed = GuestCertificate::from_bytes(&guest_cert.to_bytes()).unwrap();
        assert_eq!(parsed.verify(id(3), id(4), &sign).unwrap(), guest.public_keys().sign);
        // Someone without the link can't vouch
        let other = LinkSecret::generate().signing_key(id(3));
        let forged = other.certify_guest(id(3), id(4), id(7), &guest.public_keys().sign, 5);
        assert!(forged.verify(id(3), id(4), &sign).is_err());
        assert!(parsed.verify(id(3), id(5), &sign).is_err());

        // The session proof verifies under the link's key
        let proof = link_key.sign_session(id(4), b"challenge");
        assert!(sign.verifies(&link_session_message(id(4), b"challenge"), &proof));
    }

    #[test]
    fn member_statements_bind_the_space_email_role_and_signer() {
        let owner = DeviceKeys::generate();
        let statement = owner.sign_member(id(2), id(3), " Sam@Example.com ", Role::Editor, 7).unwrap();
        let sign = owner.public_keys().sign;
        let listed = |space, email, role, device, at| MemberStatement::new(space, email, role, device, at, statement.signature()).unwrap();
        assert!(listed(id(3), "sam@example.com", Role::Editor, id(2), 7).verify(&sign).is_ok());
        assert_eq!(email_hash("sam@example.com"), email_hash("  SAM@example.COM"));
        // Another space, person, role, signer or time, or someone else's key, is refused
        assert!(listed(id(4), "sam@example.com", Role::Editor, id(2), 7).verify(&sign).is_err());
        assert!(listed(id(3), "eve@example.com", Role::Editor, id(2), 7).verify(&sign).is_err());
        assert!(listed(id(3), "sam@example.com", Role::Viewer, id(2), 7).verify(&sign).is_err());
        assert!(listed(id(3), "sam@example.com", Role::Editor, id(5), 7).verify(&sign).is_err());
        assert!(listed(id(3), "sam@example.com", Role::Editor, id(2), 8).verify(&sign).is_err());
        assert!(statement.verify(&DeviceKeys::generate().public_keys().sign).is_err());
        // Nobody is added as owner
        assert!(owner.sign_member(id(2), id(3), "sam@example.com", Role::Owner, 7).is_err());
    }

    #[test]
    fn members_recover_the_link_secret() {
        let secret = LinkSecret::generate();
        let key = SpaceKey::generate();
        let at = SpaceEpoch::new(id(3), 2);
        let sealed = secret.seal_for_members(at, id(4), &key);
        let opened = LinkSecret::open_for_member(at, id(4), &key, &sealed).unwrap();
        assert_eq!(*opened.to_fragment(), *secret.to_fragment());
        assert!(LinkSecret::open_for_member(SpaceEpoch::new(id(3), 3), id(4), &key, &sealed).is_err());
        assert!(LinkSecret::open_for_member(at, id(4), &SpaceKey::generate(), &sealed).is_err());
    }
}
