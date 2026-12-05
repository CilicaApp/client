//! §17 Who may write in a shared space: an account's keys through its rotations, and the roster
//! of members, roles, links and guests, checked from the signatures alone.
//!
//! The server lists everything; nothing it says is trusted until it verifies here. Rules:
//!
//! - An account's keys at each generation follow from its rotation statements (§15), starting
//!   from the keys the first statement moved from (or the published keys when it never rotated),
//!   and must end at the published keys. Keys this device pinned for the account (its own, a
//!   contact's, a space's owner's) must be on that path, or nothing of the account's counts.
//! - A roster lists each account once and each device once; one that lists either twice is the
//!   server's doing and verifies nothing.
//! - A device counts for an account when its certificate verifies under the account's keys of the
//!   generation it names. It's current while that's the account's current generation and no
//!   device of the account signed its removal (§21) from a certificate of that generation or a
//!   later one. The server's own say that a device was removed counts for nothing.
//! - Epoch 0's owner grant is signed by a device of the account it's for. Each later epoch's owner
//!   grant is signed by a device of the previous epoch's owner. Every other grant at epoch `n` is
//!   signed by a device of the owner at `n` or `n - 1` (the outgoing owner signs the epoch that
//!   transfers ownership).
//! - An epoch whose owner grants that qualify name more than one account verifies nothing, and
//!   neither does any epoch after it: a space has one owner at a time.
//! - A link counts when one of its certificates is signed by a device of any owner the space has
//!   had; its guests count when their certificate is signed by the link's key, and their guest id
//!   is nobody else's: not a listed device's, nor another guest's.
//! - An account with more than one grant at an epoch has the highest role among them: a role is
//!   raised with another grant at the same epoch, and lowered only by moving to a new epoch, so
//!   what someone wrote before stays theirs to have written.
//! - Content at epoch `n` may be written by a device of an account whose grant at `n` is editor or
//!   owner, or by a guest of a link certified to edit. Presence may come from any member or guest.
//! - Someone waiting for the key gets it (§19) at the role a current device of an account that has
//!   owned the space signed it added them with, unless that statement is older than their latest
//!   removal or role change; or, when they held a grant before, at no more than its role.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use crate::{
    AccountPublicKeys, AccountRotation, DeviceCertificate, DevicePublicKeys, DeviceRemoval, EncryptionPublicKey, GuestCertificate, Id, LinkCertificate, MemberStatement, Result, Role,
    SigningPublicKey, SpaceKeyGrant,
};

// ---------- Account history ---------- //

/// An account's public keys at every generation, verified through its rotations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountHistory {
    account_id: Id,
    generations: Vec<AccountPublicKeys>,
}

impl AccountHistory {
    /// Follows `rotations` (each statement with the `sign_pk || enc_pk` it moved from, oldest
    /// first) to the `published` keys at `generation`. Fails with [`crate::Error::AccountRotation`]
    /// when the path doesn't verify or doesn't end at what's published.
    pub fn verify(account_id: Id, rotations: &[(Vec<u8>, Vec<u8>)], published: &AccountPublicKeys, generation: u32) -> Result<Self> {
        // Generation 0 is what the first statement moved from, or what's published
        let first = match rotations.first() {
            Some((_, previous)) => keys_from(previous).ok_or(crate::Error::AccountRotation)?,
            None => *published,
        };
        let mut generations = vec![first];
        for (statement, _) in rotations {
            let rotation = AccountRotation::from_bytes(statement).map_err(|_| crate::Error::AccountRotation)?;
            let current = generations.last().expect("starts with one");
            let next = rotation.verify(account_id, current, u32::try_from(generations.len() - 1).unwrap_or(u32::MAX))?;
            generations.push(next);
        }
        if generations.last() != Some(published) || generations.len() != generation as usize + 1 {
            return Err(crate::Error::AccountRotation);
        }
        Ok(Self { account_id, generations })
    }

    /// The account's current keys and generation.
    pub fn current(&self) -> (AccountPublicKeys, u32) {
        (*self.generations.last().expect("never empty"), u32::try_from(self.generations.len() - 1).unwrap_or(u32::MAX))
    }

    /// The keys at a generation.
    pub fn at(&self, generation: u32) -> Option<&AccountPublicKeys> {
        self.generations.get(generation as usize)
    }

    /// Whether `pinned` (keys first seen at `generation`) is on this account's path.
    pub fn includes(&self, pinned: &AccountPublicKeys, generation: u32) -> bool {
        self.at(generation) == Some(pinned)
    }

    /// Whether `pinned` keys are this account's at some generation on its path, wherever they
    /// were first seen.
    pub fn reaches(&self, pinned: &AccountPublicKeys) -> bool {
        self.generations.contains(pinned)
    }

    /// A device's keys when its certificate (§1, the encoded 168 bytes) verifies under the
    /// account's keys of `generation`.
    pub fn certify(&self, certificate: &[u8], generation: u32) -> Option<DevicePublicKeys> {
        let keys = self.at(generation)?;
        DeviceCertificate::verify(certificate, self.account_id, keys).ok().map(|cert| *cert.keys())
    }
}

/// `sign_pk(32) || enc_pk(32)` as public keys.
fn keys_from(bytes: &[u8]) -> Option<AccountPublicKeys> {
    let sign: [u8; 32] = bytes.get(..32)?.try_into().ok()?;
    let enc: [u8; 32] = bytes.get(32..64)?.try_into().ok()?;
    (bytes.len() == 64).then_some(())?;
    Some(AccountPublicKeys { sign: SigningPublicKey::from_bytes(&sign).ok()?, enc: EncryptionPublicKey::from_bytes(&enc).ok()? })
}

// ---------- Roster ---------- //

/// One of an account's devices as a roster lists it.
#[derive(Debug, Clone)]
pub struct RosterDevice {
    pub id: Id,
    /// Its encoded certificate (§1).
    pub certificate: Vec<u8>,
    /// The generation of the account's keys that signed the certificate.
    pub generation: u32,
    /// The statement that another device of the account removed it, when the server lists one.
    pub removal: Option<ListedRemoval>,
}

/// A device's signed statement that it removed another of the account's devices (§21), as the
/// server lists it beside the removed one.
#[derive(Debug, Clone, Copy)]
pub struct ListedRemoval {
    pub signer_device_id: Id,
    pub signed_at_ms: u64,
    pub signature: [u8; 64],
}

/// One account in a space's roster: its verified history and its devices' certificates.
pub struct RosterPerson {
    pub account_id: Id,
    pub history: AccountHistory,
    pub devices: Vec<RosterDevice>,
}

/// Someone allowed to sign content or presence in a space.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Author {
    pub sign: SigningPublicKey,
    /// The account a device belongs to, or `None` for a link guest.
    pub account_id: Option<Id>,
    /// For a guest, the link it came through and the most it was ever allowed.
    pub link: Option<(Id, Role)>,
}

/// A device whose certificate verified, with the account it belongs to.
#[derive(Debug, Clone)]
struct Certified {
    account: Id,
    keys: DevicePublicKeys,
    /// Certified at the account's current generation (§15).
    current: bool,
}

/// An owner's device saying it added someone with a role (§19), as the server keeps it.
#[derive(Debug, Clone, Copy)]
pub struct Added<'a> {
    /// The email the entry lists for them.
    pub email: &'a str,
    pub device_id: Id,
    pub signed_at_ms: u64,
    pub signature: [u8; 64],
}

/// Someone the server lists as waiting for a space's key at its current epoch (§19).
#[derive(Debug, Clone, Copy)]
pub struct Waiting<'a> {
    pub account_id: Id,
    /// The role the server lists for them.
    pub role: Role,
    /// The statement the server kept, if any.
    pub added: Option<Added<'a>>,
    /// Their latest removal or role change this device knows of, in Unix milliseconds: a
    /// statement signed before it doesn't bring them back.
    pub not_before_ms: u64,
    /// This device removed them after their latest grant, so that grant no longer speaks for
    /// them: only a statement signed since does.
    pub removed: bool,
}

/// A shared space's verified roster (§17).
#[derive(Debug, Clone, Default)]
pub struct Roster {
    owners: BTreeMap<u32, Id>,
    roles: HashMap<(Id, u32), Role>,
    authors: HashMap<Id, Author>,
    devices: HashMap<Id, Certified>,
}

impl Roster {
    /// Builds the roster from what the server listed, keeping only what verifies. `pins` are the
    /// account keys this device already trusts (its own account's, its contacts', a space's
    /// owner's), `grants` encoded grants (§4), `links` each link's id with every certificate it
    /// has had, `guests` encoded guest certificates. Fails with [`crate::Error::Roster`] when the
    /// server lists an account or a device more than once.
    pub fn build(space_id: Id, people: &[RosterPerson], pins: &[(Id, AccountPublicKeys)], grants: &[Vec<u8>], links: &[(Id, Vec<Vec<u8>>)], guests: &[Vec<u8>]) -> Result<Self> {
        // Each account and each device once
        let mut accounts = BTreeSet::new();
        let mut listed = BTreeSet::new();
        for person in people {
            if !accounts.insert(person.account_id) || !person.devices.iter().all(|device| listed.insert(device.id)) {
                return Err(crate::Error::Roster);
            }
        }

        // Every certified device, by id, of an account whose keys reach what's pinned for it
        let mut roster = Self::default();
        for person in people {
            if pins.iter().any(|(account, pinned)| *account == person.account_id && !person.history.reaches(pinned)) {
                continue;
            }
            let (_, generation) = person.history.current();
            let certified: HashMap<Id, (DevicePublicKeys, u32)> = person.devices.iter().filter_map(|device| Some((device.id, (person.history.certify(&device.certificate, device.generation)?, device.generation)))).collect();
            for device in &person.devices {
                let Some((keys, _)) = certified.get(&device.id) else { continue };
                let current = device.generation == generation && !removed(person.account_id, device, &certified);
                roster.devices.insert(device.id, Certified { account: person.account_id, keys: *keys, current });
            }
        }
        let signed_by = |grant: &SpaceKeyGrant, account: Id| roster.devices.get(&grant.granter_device_id()).is_some_and(|device| device.account == account && grant.verify(&device.keys));

        // Grants by epoch, for this space only
        let mut by_epoch: BTreeMap<u32, Vec<SpaceKeyGrant>> = BTreeMap::new();
        for bytes in grants {
            if let Ok(grant) = SpaceKeyGrant::from_bytes(bytes)
                && grant.space().space_id == space_id
            {
                by_epoch.entry(grant.space().epoch).or_default().push(grant);
            }
        }

        // Owners epoch by epoch (exactly one each), then everyone else's roles
        let mut owners_by_epoch = BTreeMap::new();
        let mut roles = HashMap::new();
        let mut previous: Option<Id> = None;
        for (epoch, grants) in &by_epoch {
            let mut owners: BTreeSet<Id> = grants
                .iter()
                .filter(|grant| {
                    grant.role() == Role::Owner
                        && match previous {
                            None => signed_by(grant, grant.member_account_id()),
                            Some(before) => signed_by(grant, before),
                        }
                })
                .map(SpaceKeyGrant::member_account_id)
                .collect();
            if owners.len() > 1 {
                break;
            }
            let Some(owner) = owners.pop_first().or(previous) else { break };
            owners_by_epoch.insert(*epoch, owner);
            for grant in grants {
                let valid = signed_by(grant, owner) || previous.is_some_and(|before| signed_by(grant, before));
                let role = if grant.member_account_id() == owner { Role::Owner } else { grant.role().min(Role::Editor) };
                if valid {
                    let held = roles.entry((grant.member_account_id(), *epoch)).or_insert(role);
                    *held = (*held).max(role);
                }
            }
            previous = Some(owner);
        }
        roster.owners = owners_by_epoch;
        roster.roles = roles;

        // Devices of anyone who held a grant are authors (what they may do is per epoch)
        for (id, device) in &roster.devices {
            if roster.roles.keys().any(|(member, _)| *member == device.account) {
                roster.authors.insert(*id, Author { sign: device.keys.sign, account_id: Some(device.account), link: None });
            }
        }

        // Links certified by any owner, and the guests they vouched for
        let mut link_keys: HashMap<Id, (Role, SigningPublicKey)> = HashMap::new();
        for (link_id, certificates) in links {
            for bytes in certificates {
                let Ok(cert) = LinkCertificate::from_bytes(bytes) else { continue };
                if cert.link_id() != *link_id {
                    continue;
                }
                let Some(granter) = roster.devices.get(&cert.granter_device_id()).filter(|device| roster.has_owned(device.account)) else { continue };
                if let Ok((role, sign)) = cert.verify(space_id, &granter.keys) {
                    let entry = link_keys.entry(*link_id).or_insert((role, sign));
                    entry.0 = entry.0.max(role);
                }
            }
        }

        // A guest whose id is a listed device's or another guest's never stands in for either
        let certificates: Vec<GuestCertificate> = guests.iter().filter_map(|bytes| GuestCertificate::from_bytes(bytes).ok()).collect();
        for cert in &certificates {
            let id = cert.guest_id();
            if listed.contains(&id) || certificates.iter().filter(|other| other.guest_id() == id).count() > 1 {
                continue;
            }
            let Some((role, link_key)) = link_keys.get(&cert.link_id()) else { continue };
            if let Ok(sign) = cert.verify(space_id, cert.link_id(), link_key) {
                roster.authors.insert(id, Author { sign, account_id: None, link: Some((cert.link_id(), *role)) });
            }
        }
        Ok(roster)
    }

    /// The owner at an epoch.
    pub fn owner(&self, epoch: u32) -> Option<Id> {
        self.owners.get(&epoch).copied()
    }

    /// Whether `account_id` owned the space at any epoch: their devices' member statements
    /// (§19) still count after they hand it over.
    pub fn has_owned(&self, account_id: Id) -> bool {
        self.owners.values().any(|owner| *owner == account_id)
    }

    /// Every account that has owned the space, oldest first.
    pub fn owners(&self) -> Vec<Id> {
        let mut seen = Vec::new();
        for owner in self.owners.values() {
            if !seen.contains(owner) {
                seen.push(*owner);
            }
        }
        seen
    }

    /// An account's verified role at an epoch.
    pub fn role(&self, account_id: Id, epoch: u32) -> Option<Role> {
        self.roles.get(&(account_id, epoch)).copied()
    }

    /// The latest epoch at which `account_id` held a verified grant.
    pub fn last_grant(&self, account_id: Id) -> Option<u32> {
        self.roles.keys().filter(|(account, _)| *account == account_id).map(|(_, at)| *at).max()
    }

    /// When `account_id` holds no verified grant at `epoch` but held one before, the latest epoch
    /// they did: they were removed, left, or wait again after their keys changed.
    pub fn dropped_after(&self, account_id: Id, epoch: u32) -> Option<u32> {
        if self.role(account_id, epoch).is_some() {
            return None;
        }
        self.roles.keys().filter(|(account, at)| *account == account_id && *at < epoch).map(|(_, at)| *at).max()
    }

    /// The certified keys of a listed device, and its account.
    pub fn device(&self, device_id: Id) -> Option<(Id, &DevicePublicKeys)> {
        self.devices.get(&device_id).map(|device| (device.account, &device.keys))
    }

    /// The role someone waiting for the key at `epoch` (the current one) may get, if any, and
    /// never ownership (§19): the role they're listed with when a current device of an account
    /// that has owned the space signed that it added their email with it, no earlier than their
    /// latest removal or role change; otherwise, for someone granted the key before (whose keys
    /// changed, say) and not removed since, no more than their latest verified grant said, nor
    /// editor. Whoever reads the list also checks the server still lists them as a member.
    pub fn waiting_role(&self, space_id: Id, epoch: u32, waiting: &Waiting<'_>) -> Option<Role> {
        if waiting.role >= Role::Owner {
            return None;
        }

        // Added by a current device of an owner, with this role, since they were last removed
        if let Some(added) = waiting.added
            && self.vouches(space_id, waiting.role, &added, waiting.not_before_ms)
        {
            return Some(waiting.role);
        }

        // Granted before and not removed since, at no more than that role
        if waiting.removed {
            return None;
        }
        let earlier = self.roles.iter().filter(|((account, at), _)| *account == waiting.account_id && *at < epoch).max_by_key(|((_, at), _)| *at).map(|(_, role)| *role)?;
        Some(waiting.role.min(earlier).min(Role::Editor))
    }

    /// Whether a current device of someone who has owned the space signed that it added `email`
    /// with `role`, no earlier than `not_before_ms`.
    fn vouches(&self, space_id: Id, role: Role, added: &Added<'_>, not_before_ms: u64) -> bool {
        if added.signed_at_ms < not_before_ms {
            return false;
        }
        let Some(device) = self.devices.get(&added.device_id).filter(|device| device.current && self.has_owned(device.account)) else { return false };
        MemberStatement::new(space_id, added.email, role, added.device_id, added.signed_at_ms, added.signature).and_then(|statement| statement.verify(&device.keys.sign)).is_ok()
    }

    /// The key to check content (updates, snapshots, records) at `epoch` against, when `author`
    /// may write it: an editor's or owner's device, or a guest of an editing link.
    pub fn writer(&self, author: Id, epoch: u32) -> Option<&SigningPublicKey> {
        let entry = self.authors.get(&author)?;
        let allowed = match (entry.account_id, entry.link) {
            (Some(account), _) => self.role(account, epoch).is_some_and(|role| role >= Role::Editor),
            (None, Some((_, role))) => role >= Role::Editor,
            (None, None) => false,
        };
        allowed.then_some(&entry.sign)
    }

    /// The key to check presence against: anyone in the roster.
    pub fn present(&self, author: Id) -> Option<&Author> {
        self.authors.get(&author)
    }
}

/// Whether a device of `account` signed `device`'s removal (§21): the statement verifies under
/// the signer's certified key, and the signer's certificate is of a generation no older than the
/// removed device's, so a device removed earlier can't sign away one certified at or after it.
fn removed(account: Id, device: &RosterDevice, certified: &HashMap<Id, (DevicePublicKeys, u32)>) -> bool {
    let Some(removal) = device.removal else { return false };
    let Some((signer, signer_generation)) = certified.get(&removal.signer_device_id) else { return false };
    *signer_generation >= device.generation && DeviceRemoval::new(account, device.id, removal.signer_device_id, removal.signed_at_ms, removal.signature).verify(&signer.sign).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AccountBundle, AccountKeys, DeviceKeys, Error, LinkSecret, SpaceEpoch, SpaceKey};

    fn id(byte: u8) -> Id {
        Id::from_bytes([byte; 16])
    }

    /// An account with one device, as a roster lists it.
    struct Someone {
        account: Id,
        keys: AccountKeys,
        device: Id,
        device_keys: DeviceKeys,
    }

    impl Someone {
        fn new(account: u8, device: u8) -> Self {
            Self { account: id(account), keys: AccountKeys::generate(), device: id(device), device_keys: DeviceKeys::generate() }
        }
        fn person(&self) -> RosterPerson {
            let cert = self.keys.certify_device(self.account, self.device, &self.device_keys.public_keys(), 1);
            RosterPerson {
                account_id: self.account,
                history: AccountHistory::verify(self.account, &[], &self.keys.public_keys(), 0).unwrap(),
                devices: vec![RosterDevice { id: self.device, certificate: cert.to_bytes(), generation: 0, removal: None }],
            }
        }
        fn pin(&self) -> (Id, AccountPublicKeys) {
            (self.account, self.keys.public_keys())
        }
        fn grant(&self, space: Id, epoch: u32, to: &Someone, role: Role) -> Vec<u8> {
            self.device_keys.grant_space_key(self.device, &SpaceKey::generate(), SpaceEpoch::new(space, epoch), to.account, &to.keys.public_keys(), role).to_bytes()
        }
    }

    #[test]
    fn histories_follow_rotations_and_certify_by_generation() {
        let account = id(1);
        let first = AccountBundle::first(account, AccountKeys::generate(), None);
        let (second, statement) = first.rotate(account);
        let previous = [first.keys.public_keys().sign.to_bytes(), first.keys.public_keys().enc.to_bytes()].concat();
        let history = AccountHistory::verify(account, &[(statement.to_bytes(), previous.clone())], &second.keys.public_keys(), 1).unwrap();
        assert!(history.includes(&first.keys.public_keys(), 0));
        let device = DeviceKeys::generate();
        let old = first.keys.certify_device(account, id(2), &device.public_keys(), 1).to_bytes();
        assert!(history.certify(&old, 0).is_some());
        assert!(history.certify(&old, 1).is_none());
        // A published key the statements don't lead to is refused
        assert!(AccountHistory::verify(account, &[(statement.to_bytes(), previous)], &AccountKeys::generate().public_keys(), 1).is_err());
    }

    #[test]
    fn roles_follow_the_owner_chain_and_writers_need_edit() {
        let space = id(9);
        let (owner, editor, viewer, stranger) = (Someone::new(1, 11), Someone::new(2, 12), Someone::new(3, 13), Someone::new(4, 14));
        let grants = vec![
            owner.grant(space, 0, &owner, Role::Owner),
            owner.grant(space, 0, &editor, Role::Editor),
            owner.grant(space, 0, &viewer, Role::Viewer),
            // Someone who isn't the owner can't grant anything
            editor.grant(space, 0, &stranger, Role::Editor),
            // A transfer at epoch 1: the outgoing owner signs it all
            owner.grant(space, 1, &editor, Role::Owner),
            owner.grant(space, 1, &owner, Role::Editor),
            // Epoch 2: the new owner rotates and drops the viewer
            editor.grant(space, 2, &editor, Role::Owner),
            editor.grant(space, 2, &owner, Role::Editor),
        ];
        let people = [owner.person(), editor.person(), viewer.person(), stranger.person()];
        let roster = Roster::build(space, &people, &[], &grants, &[], &[]).unwrap();
        assert_eq!(roster.owner(0), Some(owner.account));
        assert_eq!(roster.owner(1), Some(editor.account));
        assert_eq!(roster.owner(2), Some(editor.account));
        assert!(roster.writer(editor.device, 0).is_some());
        assert!(roster.writer(viewer.device, 0).is_none(), "viewers can't write");
        assert!(roster.writer(stranger.device, 0).is_none(), "nobody granted by a non-owner");
        assert!(roster.writer(owner.device, 2).is_some());
        assert!(roster.writer(viewer.device, 2).is_none());
        assert!(roster.present(viewer.device).is_some());
        assert!(roster.present(stranger.device).is_none());
    }

    #[test]
    fn two_grants_at_one_epoch_give_the_higher_role_whatever_the_order() {
        let space = id(9);
        let (owner, member) = (Someone::new(1, 11), Someone::new(2, 12));
        let people = [owner.person(), member.person()];
        let owned = owner.grant(space, 0, &owner, Role::Owner);
        let (viewer, editor) = (owner.grant(space, 0, &member, Role::Viewer), owner.grant(space, 0, &member, Role::Editor));
        for grants in [vec![owned.clone(), viewer.clone(), editor.clone()], vec![owned.clone(), editor.clone(), viewer.clone()]] {
            let roster = Roster::build(space, &people, &[], &grants, &[], &[]).unwrap();
            assert_eq!(roster.role(member.account, 0), Some(Role::Editor));
            assert!(roster.writer(member.device, 0).is_some());
        }
    }

    #[test]
    fn an_epoch_with_two_owners_verifies_nothing_from_there_on() {
        let space = id(9);
        let (owner, editor, server) = (Someone::new(1, 11), Someone::new(2, 12), Someone::new(3, 13));
        let people = [owner.person(), editor.person(), server.person()];

        // Epoch 0: an account the server controls lists its own self-signed owner grant first
        let grants = vec![server.grant(space, 0, &server, Role::Owner), owner.grant(space, 0, &owner, Role::Owner), owner.grant(space, 0, &editor, Role::Editor)];
        let roster = Roster::build(space, &people, &[], &grants, &[], &[]).unwrap();
        assert_eq!(roster.owner(0), None);
        assert!(roster.writer(editor.device, 0).is_none());
        assert!(roster.writer(server.device, 0).is_none());

        // A later epoch the owner's device granted to two owners stops the roster there
        let grants = vec![
            owner.grant(space, 0, &owner, Role::Owner),
            owner.grant(space, 0, &editor, Role::Editor),
            owner.grant(space, 1, &owner, Role::Owner),
            owner.grant(space, 1, &editor, Role::Owner),
            owner.grant(space, 2, &owner, Role::Owner),
        ];
        let roster = Roster::build(space, &people, &[], &grants, &[], &[]).unwrap();
        assert_eq!(roster.owner(0), Some(owner.account));
        assert!(roster.writer(editor.device, 0).is_some());
        assert_eq!((roster.owner(1), roster.owner(2)), (None, None));
    }

    #[test]
    fn guests_count_only_through_a_link_an_owner_certified() {
        let space = id(9);
        let (owner, editor) = (Someone::new(1, 11), Someone::new(2, 12));
        let grants = vec![owner.grant(space, 0, &owner, Role::Owner), owner.grant(space, 0, &editor, Role::Editor)];
        let secret = LinkSecret::generate();
        let link_key = secret.signing_key(space);
        let by_owner = owner.device_keys.certify_link(owner.device, space, id(5), Role::Editor, &link_key.public_key()).to_bytes();
        let by_editor = editor.device_keys.certify_link(editor.device, space, id(6), Role::Editor, &link_key.public_key()).to_bytes();
        let guest = DeviceKeys::generate();
        let guests = vec![
            link_key.certify_guest(space, id(5), id(7), &guest.public_keys().sign, 1).to_bytes(),
            link_key.certify_guest(space, id(6), id(8), &guest.public_keys().sign, 1).to_bytes(),
        ];
        let roster = Roster::build(space, &[owner.person(), editor.person()], &[], &grants, &[(id(5), vec![by_owner]), (id(6), vec![by_editor])], &guests).unwrap();
        assert_eq!(roster.writer(id(7), 3), Some(&guest.public_keys().sign));
        assert!(roster.writer(id(8), 0).is_none(), "only owners certify links");
        // A view link's guest may be present but not write
        let view = owner.device_keys.certify_link(owner.device, space, id(5), Role::Viewer, &link_key.public_key()).to_bytes();
        let roster = Roster::build(space, &[owner.person()], &[], &grants[..1], &[(id(5), vec![view])], &guests[..1]).unwrap();
        assert!(roster.writer(id(7), 0).is_none());
        assert!(roster.present(id(7)).is_some());
    }

    #[test]
    fn a_roster_listing_someone_or_a_device_twice_verifies_nothing() {
        let space = id(9);
        let owner = Someone::new(1, 11);
        let grants = vec![owner.grant(space, 0, &owner, Role::Owner)];

        // The owner listed a second time, with keys and a device of the server's own
        let mut impostor = Someone::new(1, 21);
        impostor.account = owner.account;
        assert_eq!(Roster::build(space, &[owner.person(), impostor.person()], &[], &grants, &[], &[]).unwrap_err(), Error::Roster);

        // One device listed under two accounts
        let mut other = Someone::new(2, 11);
        other.device = owner.device;
        assert_eq!(Roster::build(space, &[owner.person(), other.person()], &[], &grants, &[], &[]).unwrap_err(), Error::Roster);
    }

    #[test]
    fn an_account_whose_keys_dont_reach_the_pin_counts_for_nothing() {
        let space = id(9);
        let (owner, editor) = (Someone::new(1, 11), Someone::new(2, 12));
        let grants = vec![owner.grant(space, 0, &owner, Role::Owner), owner.grant(space, 0, &editor, Role::Editor)];
        let pinned = Roster::build(space, &[owner.person(), editor.person()], &[owner.pin(), editor.pin()], &grants, &[], &[]).unwrap();
        assert_eq!(pinned.owner(0), Some(owner.account));

        // The server lists the owner with keys and a device of its own, which sign an owner grant
        let mut swapped = Someone::new(1, 21);
        swapped.account = owner.account;
        let forged = vec![swapped.grant(space, 0, &swapped, Role::Owner), swapped.grant(space, 0, &Someone::new(3, 13), Role::Editor)];
        let roster = Roster::build(space, &[swapped.person(), editor.person()], &[owner.pin()], &forged, &[], &[]).unwrap();
        assert_eq!(roster.owner(0), None, "the pinned owner's keys aren't the listed ones");
        assert!(roster.device(swapped.device).is_none());
        // Without a pin (first sight) the same roster would verify
        assert!(Roster::build(space, &[swapped.person(), editor.person()], &[], &forged, &[], &[]).unwrap().owner(0).is_some());
    }

    #[test]
    fn a_guest_never_stands_in_for_a_member_device_or_another_guest() {
        let space = id(9);
        let (owner, editor) = (Someone::new(1, 11), Someone::new(2, 12));
        let grants = vec![owner.grant(space, 0, &owner, Role::Owner), owner.grant(space, 0, &editor, Role::Editor)];
        let link_key = LinkSecret::generate().signing_key(space);
        let link = owner.device_keys.certify_link(owner.device, space, id(5), Role::Editor, &link_key.public_key()).to_bytes();
        let guest = DeviceKeys::generate();
        let guests = vec![
            // A guest claiming the editor's device id
            link_key.certify_guest(space, id(5), editor.device, &guest.public_keys().sign, 1).to_bytes(),
            // Two guests with one id
            link_key.certify_guest(space, id(5), id(7), &guest.public_keys().sign, 1).to_bytes(),
            link_key.certify_guest(space, id(5), id(7), &DeviceKeys::generate().public_keys().sign, 2).to_bytes(),
            link_key.certify_guest(space, id(5), id(8), &guest.public_keys().sign, 1).to_bytes(),
        ];
        let roster = Roster::build(space, &[owner.person(), editor.person()], &[], &grants, &[(id(5), vec![link])], &guests).unwrap();
        assert_eq!(roster.writer(editor.device, 0), Some(&editor.device_keys.public_keys().sign), "the member keeps their device");
        assert_eq!(roster.present(editor.device).and_then(|author| author.account_id), Some(editor.account));
        assert!(roster.present(id(7)).is_none());
        assert_eq!(roster.writer(id(8), 0), Some(&guest.public_keys().sign));
    }

    #[test]
    fn only_a_current_owner_device_adds_people_and_never_before_they_were_last_removed() {
        let space = id(9);
        let (owner, sam) = (Someone::new(1, 11), Someone::new(2, 12));
        let grants = vec![owner.grant(space, 0, &owner, Role::Owner)];
        let statement = |by: &Someone, role: Role, at: u64| {
            let signed = by.device_keys.sign_member(by.device, space, "sam@example.com", role, at).unwrap();
            Added { email: "sam@example.com", device_id: by.device, signed_at_ms: at, signature: signed.signature() }
        };
        let waiting = |added: Added<'static>, not_before_ms: u64| Waiting { account_id: sam.account, role: Role::Editor, added: Some(added), not_before_ms, removed: false };
        let roster = Roster::build(space, &[owner.person(), sam.person()], &[], &grants, &[], &[]).unwrap();
        assert_eq!(roster.waiting_role(space, 0, &waiting(statement(&owner, Role::Editor, 50), 0)), Some(Role::Editor));
        assert_eq!(roster.waiting_role(space, 0, &waiting(statement(&owner, Role::Editor, 50), 50)), Some(Role::Editor));

        // A statement older than their latest removal or role change
        assert_eq!(roster.waiting_role(space, 0, &waiting(statement(&owner, Role::Editor, 50), 51)), None);
        // Not signed for the role listed, or by someone who never owned the space
        assert_eq!(roster.waiting_role(space, 0, &waiting(statement(&owner, Role::Viewer, 50), 0)), None);
        assert_eq!(roster.waiting_role(space, 0, &waiting(statement(&sam, Role::Editor, 50), 0)), None);

        // A device the owner removed: still certified at the generation before their keys rotated
        let first = AccountBundle::first(owner.account, AccountKeys::generate(), None);
        let (second, rotation) = first.rotate(owner.account);
        let previous = [first.keys.public_keys().sign.to_bytes(), first.keys.public_keys().enc.to_bytes()].concat();
        let history = AccountHistory::verify(owner.account, &[(rotation.to_bytes(), previous)], &second.keys.public_keys(), 1).unwrap();
        let certificate = first.keys.certify_device(owner.account, owner.device, &owner.device_keys.public_keys(), 1).to_bytes();
        let left_behind = RosterPerson { account_id: owner.account, history, devices: vec![RosterDevice { id: owner.device, certificate, generation: 0, removal: None }] };
        let stale = Roster::build(space, &[left_behind, sam.person()], &[], &grants, &[], &[]).unwrap();
        assert_eq!(stale.owner(0), Some(owner.account), "what it signed before still counts");
        assert_eq!(stale.waiting_role(space, 0, &waiting(statement(&owner, Role::Editor, 50), 0)), None);
    }

    #[test]
    fn an_owner_device_stops_adding_people_once_another_signed_its_removal() {
        let space = id(9);
        let (owner, sam) = (Someone::new(1, 11), Someone::new(2, 12));
        let grants = vec![owner.grant(space, 0, &owner, Role::Owner)];
        let (phone, phone_keys) = (id(13), DeviceKeys::generate());
        let signed = phone_keys.sign_member(phone, space, "sam@example.com", Role::Editor, 50).unwrap();
        let waiting = Waiting {
            account_id: sam.account,
            role: Role::Editor,
            added: Some(Added { email: "sam@example.com", device_id: phone, signed_at_ms: 50, signature: signed.signature() }),
            not_before_ms: 0,
            removed: false,
        };
        let with_phone = |removal: Option<ListedRemoval>| {
            let mut person = owner.person();
            let certificate = owner.keys.certify_device(owner.account, phone, &phone_keys.public_keys(), 1).to_bytes();
            person.devices.push(RosterDevice { id: phone, certificate, generation: 0, removal });
            Roster::build(space, &[person, sam.person()], &[], &grants, &[], &[]).unwrap()
        };
        let by = |keys: &DeviceKeys, signer: Id| {
            let removal = keys.sign_removal(signer, owner.account, phone, 70);
            Some(ListedRemoval { signer_device_id: signer, signed_at_ms: 70, signature: removal.signature() })
        };
        assert_eq!(with_phone(None).waiting_role(space, 0, &waiting), Some(Role::Editor));

        // The laptop signed the phone's removal: what the phone signs no longer adds anyone
        assert_eq!(with_phone(by(&owner.device_keys, owner.device)).waiting_role(space, 0, &waiting), None);

        // A removal the server made up, or signed by a device that isn't the account's, changes nothing
        let forged = Some(ListedRemoval { signer_device_id: owner.device, signed_at_ms: 70, signature: [7; 64] });
        assert_eq!(with_phone(forged).waiting_role(space, 0, &waiting), Some(Role::Editor));
        assert_eq!(with_phone(by(&sam.device_keys, sam.device)).waiting_role(space, 0, &waiting), Some(Role::Editor));
    }

    #[test]
    fn someone_granted_before_waits_for_no_more_than_their_last_grant() {
        let space = id(9);
        let (owner, mia) = (Someone::new(1, 11), Someone::new(2, 12));
        let grants = vec![owner.grant(space, 0, &owner, Role::Owner), owner.grant(space, 0, &mia, Role::Viewer), owner.grant(space, 1, &owner, Role::Owner)];
        let roster = Roster::build(space, &[owner.person(), mia.person()], &[], &grants, &[], &[]).unwrap();
        let waiting = Waiting { account_id: mia.account, role: Role::Editor, added: None, not_before_ms: 0, removed: false };
        assert_eq!(roster.waiting_role(space, 1, &waiting), Some(Role::Viewer));
        assert_eq!(roster.dropped_after(mia.account, 1), Some(0));
        assert_eq!(roster.dropped_after(owner.account, 1), None);
        assert_eq!(roster.dropped_after(id(3), 1), None);
        assert_eq!(roster.waiting_role(space, 1, &Waiting { account_id: id(3), ..waiting }), None);
        assert_eq!(roster.waiting_role(space, 1, &Waiting { role: Role::Owner, ..waiting }), None);
        assert_eq!(roster.last_grant(mia.account), Some(0));

        // Removed since that grant: only a statement brings them back
        assert_eq!(roster.waiting_role(space, 1, &Waiting { removed: true, ..waiting }), None);
    }
}
