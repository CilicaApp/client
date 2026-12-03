//! §17 Who may write in a shared space: an account's keys through its rotations, and the roster
//! of members, roles, links and guests, checked from the signatures alone.
//!
//! The server lists everything; nothing it says is trusted until it verifies here. Rules:
//!
//! - An account's keys at each generation follow from its rotation statements (§15), starting
//!   from the keys the first statement moved from (or the published keys when it never rotated),
//!   and must end at the published keys. A pinned key must be on that path.
//! - A device counts for an account when its certificate verifies under the account's keys of the
//!   generation it names.
//! - Epoch 0's owner grant is signed by a device of the account it's for. Each later epoch's owner
//!   grant is signed by a device of the previous epoch's owner. Every other grant at epoch `n` is
//!   signed by a device of the owner at `n` or `n - 1` (the outgoing owner signs the epoch that
//!   transfers ownership).
//! - An epoch whose owner grants that qualify name more than one account verifies nothing, and
//!   neither does any epoch after it: a space has one owner at a time.
//! - A link counts when one of its certificates is signed by a device of any owner the space has
//!   had; its guests count when their certificate is signed by the link's key.
//! - An account with more than one grant at an epoch has the highest role among them: a role is
//!   raised with another grant at the same epoch, and lowered only by moving to a new epoch, so
//!   what someone wrote before stays theirs to have written.
//! - Content at epoch `n` may be written by a device of an account whose grant at `n` is editor or
//!   owner, or by a guest of a link certified to edit. Presence may come from any member or guest.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use crate::{
    AccountPublicKeys, AccountRotation, DeviceCertificate, DevicePublicKeys, EncryptionPublicKey, GuestCertificate, Id, LinkCertificate, Result, Role, SigningPublicKey,
    SpaceKeyGrant,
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

/// One account in a space's roster: its verified history and its devices' certificates.
pub struct RosterPerson {
    pub account_id: Id,
    pub history: AccountHistory,
    /// Each device's id, encoded certificate and the generation that signed it.
    pub devices: Vec<(Id, Vec<u8>, u32)>,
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

/// A shared space's verified roster (§17).
#[derive(Debug, Clone, Default)]
pub struct Roster {
    owners: BTreeMap<u32, Id>,
    roles: HashMap<(Id, u32), Role>,
    authors: HashMap<Id, Author>,
}

impl Roster {
    /// Builds the roster from what the server listed, keeping only what verifies. `grants` are
    /// encoded grants (§4), `links` each link's id with every certificate it has had, `guests`
    /// encoded guest certificates.
    pub fn build(space_id: Id, people: &[RosterPerson], grants: &[Vec<u8>], links: &[(Id, Vec<Vec<u8>>)], guests: &[Vec<u8>]) -> Self {
        // Every certified device, by id, with its account
        let mut devices: HashMap<Id, (Id, DevicePublicKeys)> = HashMap::new();
        for person in people {
            for (device, certificate, generation) in &person.devices {
                if let Some(keys) = person.history.certify(certificate, *generation) {
                    devices.insert(*device, (person.account_id, keys));
                }
            }
        }
        let signed_by = |grant: &SpaceKeyGrant, account: Id| devices.get(&grant.granter_device_id()).is_some_and(|(owner, keys)| *owner == account && grant.verify(keys));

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
        let mut roster = Self::default();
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
            roster.owners.insert(*epoch, owner);
            for grant in grants {
                let valid = signed_by(grant, owner) || previous.is_some_and(|before| signed_by(grant, before));
                let role = if grant.member_account_id() == owner { Role::Owner } else { grant.role().min(Role::Editor) };
                if valid {
                    let held = roster.roles.entry((grant.member_account_id(), *epoch)).or_insert(role);
                    *held = (*held).max(role);
                }
            }
            previous = Some(owner);
        }

        // Devices of anyone who held a grant are authors (what they may do is per epoch)
        for (id, (account, keys)) in &devices {
            if roster.roles.keys().any(|(member, _)| member == account) {
                roster.authors.insert(*id, Author { sign: keys.sign, account_id: Some(*account), link: None });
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
                let Some(granter) = devices.get(&cert.granter_device_id()).filter(|(account, _)| roster.has_owned(*account)) else { continue };
                if let Ok((role, sign)) = cert.verify(space_id, &granter.1) {
                    let entry = link_keys.entry(*link_id).or_insert((role, sign));
                    entry.0 = entry.0.max(role);
                }
            }
        }
        for bytes in guests {
            let Ok(cert) = GuestCertificate::from_bytes(bytes) else { continue };
            let Some((role, link_key)) = link_keys.get(&cert.link_id()) else { continue };
            if let Ok(sign) = cert.verify(space_id, cert.link_id(), link_key) {
                roster.authors.insert(cert.guest_id(), Author { sign, account_id: None, link: Some((cert.link_id(), *role)) });
            }
        }
        roster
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

    /// An account's verified role at an epoch.
    pub fn role(&self, account_id: Id, epoch: u32) -> Option<Role> {
        self.roles.get(&(account_id, epoch)).copied()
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AccountBundle, AccountKeys, DeviceKeys, LinkSecret, SpaceEpoch, SpaceKey};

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
                devices: vec![(self.device, cert.to_bytes(), 0)],
            }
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
        let roster = Roster::build(space, &people, &grants, &[], &[]);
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
            let roster = Roster::build(space, &people, &grants, &[], &[]);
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
        let roster = Roster::build(space, &people, &grants, &[], &[]);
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
        let roster = Roster::build(space, &people, &grants, &[], &[]);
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
        let roster = Roster::build(space, &[owner.person(), editor.person()], &grants, &[(id(5), vec![by_owner]), (id(6), vec![by_editor])], &guests);
        assert_eq!(roster.writer(id(7), 3), Some(&guest.public_keys().sign));
        assert!(roster.writer(id(8), 0).is_none(), "only owners certify links");
        // A view link's guest may be present but not write
        let view = owner.device_keys.certify_link(owner.device, space, id(5), Role::Viewer, &link_key.public_key()).to_bytes();
        let roster = Roster::build(space, &[owner.person()], &grants[..1], &[(id(5), vec![view])], &guests[..1]);
        assert!(roster.writer(id(7), 0).is_none());
        assert!(roster.present(id(7)).is_some());
    }
}
