//! Space keys: §4 grants to members and §5 the epoch chain.

use core::fmt;

use zeroize::Zeroizing;

use crate::encoding::Reader;
use crate::primitives::{hpke_open, hpke_seal, open, random_secret, seal, sha256};
use crate::{AccountKeys, AccountPublicKeys, DeviceKeys, DevicePublicKeys, Error, Id, Result};

/// HPKE info prefix for a space key sealed to a member.
const WRAP_CONTEXT: &[u8] = b"cilica/space-key/v1";

/// Signature prefix for a grant.
const GRANT_CONTEXT: &[u8] = b"cilica/space-grant/v1";

/// AAD prefix for the epoch chain.
const CHAIN_CONTEXT: &[u8] = b"cilica/epoch-chain/v1";

/// Length of a space key sealed to a member: `enc(32) || ciphertext(32 + 16)`.
const WRAPPED_LEN: usize = 32 + 32 + 16;

/// Length of an encoded grant.
const GRANT_LEN: usize = 16 + 4 + 16 + 1 + 16 + WRAPPED_LEN + 64;

// ---------- Space keys ---------- //

/// A space's symmetric key at one epoch.
#[derive(Clone)]
pub struct SpaceKey(Zeroizing<[u8; 32]>);

impl SpaceKey {
    /// Creates a key for a new space or a new epoch.
    pub fn generate() -> Self {
        Self(random_secret())
    }

    /// Restores a key kept in local storage.
    pub fn from_bytes(bytes: &[u8; 32]) -> Self {
        Self(Zeroizing::new(*bytes))
    }

    /// The raw key, for local storage. Handle with care.
    pub fn to_bytes(&self) -> Zeroizing<[u8; 32]> {
        self.0.clone()
    }

    /// The raw key, for the constructions that encrypt under it.
    pub(crate) fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// Restores a key from decrypted bytes, failing with `error` unless there are exactly 32.
    pub(crate) fn from_plaintext(plaintext: &[u8], error: Error) -> Result<Self> {
        Ok(Self(Zeroizing::new(
            plaintext.try_into().map_err(|_| error)?,
        )))
    }

    /// §5: encrypts the previous epoch's key under this one, the key for `at`, so holders of
    /// the newest key can read the whole history. Returns `nonce(24) || ciphertext`.
    pub fn chain_previous(&self, at: SpaceEpoch, previous: &SpaceKey) -> Vec<u8> {
        seal(&self.0, &chain_aad(at), previous.0.as_ref())
    }

    /// §5: opens the previous epoch's key from a link made by [`Self::chain_previous`], where
    /// this is the key for `at`. Fails with [`Error::EpochChain`].
    pub fn open_previous(&self, at: SpaceEpoch, link: &[u8]) -> Result<SpaceKey> {
        let plaintext = open(&self.0, &chain_aad(at), link).ok_or(Error::EpochChain)?;
        Self::from_plaintext(&plaintext, Error::EpochChain)
    }

    /// §5: every key of the space from epoch 0 to `epoch` (this key's), by epoch, opening the link
    /// `link(n)` gives for each epoch `n` on the way down. A new key counts only when it chains
    /// back to what came before: when this device already holds the key of an epoch (`known`),
    /// the chain must arrive at that very key. Fails with [`Error::EpochChain`] when a link is
    /// missing or doesn't open, or the chain arrives somewhere else.
    pub fn chain_back<'a>(&self, space_id: Id, epoch: u32, link: impl Fn(u32) -> Option<&'a [u8]>, known: Option<(u32, &SpaceKey)>) -> Result<Vec<SpaceKey>> {
        // Down the chain to epoch 0
        let mut keys = vec![self.clone()];
        for at in (1..=epoch).rev() {
            let previous = keys.last().expect("starts with one").open_previous(SpaceEpoch::new(space_id, at), link(at).ok_or(Error::EpochChain)?)?;
            keys.push(previous);
        }
        keys.reverse();

        // It must arrive at the key held here
        if let Some((at, held)) = known {
            let reached = keys.get(at as usize).ok_or(Error::EpochChain)?;
            if reached.as_bytes() != held.as_bytes() {
                return Err(Error::EpochChain);
            }
        }
        Ok(keys)
    }
}

impl fmt::Debug for SpaceKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SpaceKey(..)")
    }
}

/// A space at one key epoch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SpaceEpoch {
    /// The space.
    pub space_id: Id,
    /// The key epoch, starting at 0 and counting up with each rotation.
    pub epoch: u32,
}

impl SpaceEpoch {
    /// Names a space at an epoch.
    pub fn new(space_id: Id, epoch: u32) -> Self {
        Self { space_id, epoch }
    }

    /// `space_id(16) || epoch(u32)`.
    pub(crate) fn to_bytes(self) -> [u8; 20] {
        let mut out = [0u8; 20];
        out[..16].copy_from_slice(self.space_id.as_bytes());
        out[16..].copy_from_slice(&self.epoch.to_be_bytes());
        out
    }
}

/// `"cilica/epoch-chain/v1" || space_id || epoch`.
fn chain_aad(at: SpaceEpoch) -> Vec<u8> {
    [CHAIN_CONTEXT, &at.to_bytes()].concat()
}

// ---------- Roles ---------- //

/// What a member may do in a space.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[repr(u8)]
pub enum Role {
    /// Reads.
    Viewer = 1,
    /// Reads and writes.
    Editor = 2,
    /// Reads, writes, shares and transfers ownership.
    Owner = 3,
}

impl Role {
    /// The role for its wire byte.
    pub fn from_byte(byte: u8) -> Option<Self> {
        match byte {
            1 => Some(Self::Viewer),
            2 => Some(Self::Editor),
            3 => Some(Self::Owner),
            _ => None,
        }
    }
}

// ---------- Grants ---------- //

/// §4: a space key sealed to a member's account and signed by the granting device.
///
/// Encoded as `space_id(16) || epoch(u32) || member_account_id(16) || role(u8) ||
/// granter_device_id(16) || enc(32) || ciphertext(48) || signature(64)`. Before it is opened,
/// only the routing fields are readable; the role comes out of [`Self::open`] once the
/// signature has verified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpaceKeyGrant {
    at: SpaceEpoch,
    member_account_id: Id,
    role: Role,
    granter_device_id: Id,
    /// `enc(32) || ciphertext(48)`.
    wrapped: Vec<u8>,
    signature: [u8; 64],
}

impl SpaceKeyGrant {
    /// Parses an encoded grant without verifying it.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        if bytes.len() != GRANT_LEN {
            return Err(Error::Malformed);
        }
        let mut reader = Reader::new(bytes);
        let at = SpaceEpoch::new(reader.id()?, reader.u32()?);
        let member_account_id = reader.id()?;
        let role = Role::from_byte(reader.u8()?).ok_or(Error::Malformed)?;
        let granter_device_id = reader.id()?;
        let wrapped = reader.take(WRAPPED_LEN)?.to_vec();
        let signature = reader.array()?;
        reader.finish()?;
        Ok(Self {
            at,
            member_account_id,
            role,
            granter_device_id,
            wrapped,
            signature,
        })
    }

    /// The encoded grant.
    pub fn to_bytes(&self) -> Vec<u8> {
        [
            self.signed_fields().as_slice(),
            &self.wrapped,
            &self.signature,
        ]
        .concat()
    }

    /// The space and epoch the grant claims to be for.
    pub fn space(&self) -> SpaceEpoch {
        self.at
    }

    /// The account the grant claims to be for.
    pub fn member_account_id(&self) -> Id {
        self.member_account_id
    }

    /// The role it claims, trusted only once [`Self::verify`] or [`Self::open`] succeeds.
    pub fn role(&self) -> Role {
        self.role
    }

    /// Whether `granter` signed this grant, without opening it: how members check each other's
    /// grants (and so their roles) in a shared space's roster (§17).
    pub fn verify(&self, granter: &DevicePublicKeys) -> bool {
        granter.sign.verifies(&self.signed_message(), &self.signature)
    }

    /// The device that claims to have made the grant, whose certificate the caller looks up.
    pub fn granter_device_id(&self) -> Id {
        self.granter_device_id
    }

    /// The sealed key, `enc(32) || ciphertext(48)`, as the server stores it.
    pub fn wrapped(&self) -> &[u8] {
        &self.wrapped
    }

    /// The granting device's signature, as the server stores it.
    pub fn signature(&self) -> [u8; 64] {
        self.signature
    }

    /// Verifies and opens the grant as the member it was made for.
    ///
    /// The caller passes what it expects: the space and epoch, its own account, and the
    /// granter's certified keys after checking that the granter may grant in this space. The
    /// signature is verified before anything is decrypted. Fails with [`Error::SpaceKeyGrant`].
    pub fn open(
        &self,
        at: SpaceEpoch,
        member_account_id: Id,
        member: &AccountKeys,
        granter: &DevicePublicKeys,
    ) -> Result<(SpaceKey, Role)> {
        // Check the context, then the signature
        if self.at != at || self.member_account_id != member_account_id {
            return Err(Error::SpaceKeyGrant);
        }
        if !granter
            .sign
            .verifies(&self.signed_message(), &self.signature)
        {
            return Err(Error::SpaceKeyGrant);
        }

        // Only then decrypt
        let info = wrap_info(at, member_account_id);
        let plaintext =
            hpke_open(member.enc_secret(), &info, &self.wrapped).ok_or(Error::SpaceKeyGrant)?;
        Ok((
            SpaceKey::from_plaintext(&plaintext, Error::SpaceKeyGrant)?,
            self.role,
        ))
    }

    /// The fields in front of the wrapped key, in wire order.
    fn signed_fields(&self) -> Vec<u8> {
        [
            self.at.to_bytes().as_slice(),
            self.member_account_id.as_bytes(),
            &[self.role as u8],
            self.granter_device_id.as_bytes(),
        ]
        .concat()
    }

    /// `"cilica/space-grant/v1" || space_id || epoch || member_account_id || role ||
    /// granter_device_id || sha256(enc || ciphertext)`.
    fn signed_message(&self) -> Vec<u8> {
        [
            GRANT_CONTEXT,
            &self.signed_fields(),
            &sha256(&[&self.wrapped]),
        ]
        .concat()
    }
}

impl DeviceKeys {
    /// §4: seals a space key to a member's account encryption key and signs the grant with
    /// this device's key. `device_id` is this device's own id.
    pub fn grant_space_key(
        &self,
        device_id: Id,
        key: &SpaceKey,
        at: SpaceEpoch,
        member_account_id: Id,
        member: &AccountPublicKeys,
        role: Role,
    ) -> SpaceKeyGrant {
        // Seal the key to the member's account
        let info = wrap_info(at, member_account_id);
        let wrapped = hpke_seal(member.enc.as_bytes(), &info, key.as_bytes());

        // Sign the grant
        let mut grant = SpaceKeyGrant {
            at,
            member_account_id,
            role,
            granter_device_id: device_id,
            wrapped,
            signature: [0; 64],
        };
        grant.signature = self.sign(&grant.signed_message());
        grant
    }
}

/// `"cilica/space-key/v1" || space_id || epoch || member_account_id`.
fn wrap_info(at: SpaceEpoch, member_account_id: Id) -> Vec<u8> {
    [WRAP_CONTEXT, &at.to_bytes(), member_account_id.as_bytes()].concat()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Keys for epochs 0 to `last`, and each epoch's link to the one before, as a rotation makes them.
    fn chained(space: Id, last: u32) -> (Vec<SpaceKey>, Vec<Vec<u8>>) {
        let keys: Vec<SpaceKey> = (0..=last).map(|_| SpaceKey::generate()).collect();
        let links = (0..=last).map(|at| if at == 0 { Vec::new() } else { keys[at as usize].chain_previous(SpaceEpoch::new(space, at), &keys[at as usize - 1]) }).collect();
        (keys, links)
    }

    #[test]
    fn a_new_key_reaches_every_earlier_one_and_must_arrive_at_the_one_held() {
        let space = Id::from_bytes([4; 16]);
        let (keys, links) = chained(space, 3);
        let link = |at: u32| links.get(at as usize).map(Vec::as_slice);
        let walked = keys[3].chain_back(space, 3, link, Some((1, &keys[1]))).unwrap();
        assert_eq!(walked.iter().map(|key| *key.to_bytes()).collect::<Vec<_>>(), keys.iter().map(|key| *key.to_bytes()).collect::<Vec<_>>());

        // A key the server made up that doesn't chain to the one held here, or a missing link
        let forged = SpaceKey::generate();
        let made_up = forged.chain_previous(SpaceEpoch::new(space, 3), &SpaceKey::generate());
        let swapped = |at: u32| if at == 3 { Some(made_up.as_slice()) } else { link(at) };
        assert_eq!(forged.chain_back(space, 3, swapped, Some((2, &keys[2]))).unwrap_err(), Error::EpochChain);
        assert_eq!(keys[3].chain_back(space, 3, |at| (at != 2).then(|| link(at)).flatten(), None).unwrap_err(), Error::EpochChain);
        assert_eq!(keys[3].chain_back(space, 3, link, Some((3, &keys[2]))).unwrap_err(), Error::EpochChain);
    }
}
