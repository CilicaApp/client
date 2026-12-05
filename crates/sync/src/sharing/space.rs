//! One shared space as this computer works with it: its key at every epoch it can reach, its
//! record-id key (crypto.md §14 v2), and its verified roster, which decides whose envelopes open.

use std::collections::BTreeMap;
use std::ops::ControlFlow;

use cilica_crypto::plaintext::{frame, unframe};
use cilica_crypto::{AccountPublicKeys, Envelope, EnvelopeHeader, Id, Kind, Role, SpaceEpoch, SpaceKey, SpaceKeyGrant, SpaceRecordKey};
use cilica_domain::{ChangedOwnerKeys, ServerConnection};
use uuid::Uuid;

use super::roster::{Contact, Contacts, SpaceOwners, VerifiedRoster, safety_code};
use super::wire::RosterWire;
use crate::account::Session;
use crate::connection::Caller;
use crate::error::{SyncError, SyncResult};
use crate::keys::{Identity, Keys, crypto_id};

/// Why an envelope didn't open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Unopened {
    /// At an epoch, or from an author or role, this computer doesn't know yet: it may open once the
    /// roster and keys are loaded again, so nothing after it is taken as read.
    NotYet,
    /// It never will: not this object's, malformed, badly signed, or from someone who couldn't
    /// write it at its epoch.
    Invalid,
}

/// What loading a shared space came to.
pub(crate) enum Loaded {
    /// Verified, with its keys.
    Open(Space),
    /// An owner's keys changed in a way that doesn't verify: closed until this person compares
    /// safety codes with them (`owner`) and accepts. The roster as listed, trusting only this
    /// account's keys, is what the share dialog shows and where the new keys come from.
    OwnerKeysChanged { roster: VerifiedRoster, owner: String },
    /// No key this account can open yet, or a roster or key that can't be trusted.
    Closed,
}

impl Loaded {
    /// The space, when it opened.
    pub fn open(self) -> Option<Space> {
        match self {
            Self::Open(space) => Some(space),
            _ => None,
        }
    }

    /// The owner whose keys changed, and the safety code this account (`me`, with keys `mine`)
    /// compares with them, when that's why the space didn't open.
    pub fn changed_owner(&self, me: Uuid, mine: &AccountPublicKeys) -> Option<ChangedOwnerKeys> {
        let Self::OwnerKeysChanged { roster, owner } = self else { return None };
        let safety_code = safety_code(me, mine, owner, &roster.keys_of(owner)?)?;
        Some(ChangedOwnerKeys { user_id: owner.clone(), name: roster.name_of(owner), safety_code })
    }

    /// The keys to pin when the person confirms `user`'s new keys after comparing `code`: none
    /// when the space opens already, and refused (`refused`) unless `user` is the owner whose
    /// keys changed. A code other than the one for the keys listed now means they changed again,
    /// and nothing is accepted unseen.
    pub fn confirm(&self, me: Uuid, mine: &AccountPublicKeys, user: &str, code: &str, refused: impl FnOnce() -> SyncError) -> SyncResult<Option<AccountPublicKeys>> {
        match self {
            Self::Open(_) => Ok(None),
            Self::OwnerKeysChanged { roster, owner } if owner == user => {
                let keys = roster.keys_of(user).ok_or_else(refused)?;
                if safety_code(me, mine, user, &keys).as_deref() != Some(code) {
                    return Err(SyncError::SafetyCodeChanged { name: roster.name_of(user) });
                }
                Ok(Some(keys))
            }
            _ => Err(refused()),
        }
    }
}

/// A shared space this computer holds a key for.
pub(crate) struct Space {
    pub id: Uuid,
    /// The space's current epoch, and the key for every epoch reached through the chain.
    pub epoch: u32,
    keys: BTreeMap<u32, SpaceKey>,
    record_key: Option<SpaceRecordKey>,
    pub roster: VerifiedRoster,
}

impl Space {
    /// Loads a space: checks its owners' keys against the pins (pinning them on first sight and
    /// following verified rotations), verifies its roster against the keys this computer trusts
    /// (its own account's, and those pinned in `contacts`) and the first owner pinned in `owners`,
    /// opens this account's grant at the current epoch (or takes the key kept here), and walks the
    /// epoch chain back to epoch 0, which must pass through the key kept here. An owner whose keys
    /// changed in a way that doesn't verify leaves the space closed until this person compares
    /// safety codes and accepts the new keys (crypto.md §17, Pinned contacts).
    pub async fn load(keys: &Keys, contacts: &Contacts, owners: &SpaceOwners, session: &Session, identity: &Identity, space: Uuid) -> SyncResult<Loaded> {
        let caller = Caller::device(&session.token, identity.device_id);
        let wire = session.client.roster(caller, space).await?;
        let epoch = wire.space.epoch;
        let me = identity.account_id.to_string();
        let own = (identity.account(), identity.bundle.keys.public_keys());
        let roster = match Self::trusted_roster(contacts, owners, &session.connection, space, wire, own, &me).await? {
            ControlFlow::Continue(roster) => roster,
            ControlFlow::Break(loaded) => return Ok(loaded),
        };

        // A space's epoch never goes back: an older one would seal under a key removed people hold
        let cached = keys.cached_space(space);
        if cached.as_ref().is_some_and(|cached| cached.epoch > epoch) {
            tracing::warn!("the server listed a shared space at an older key than this computer has; left out");
            return Ok(Loaded::Closed);
        }

        // The current key: kept here, or opened from this account's grant
        let kept = cached.as_ref().filter(|cached| cached.epoch == epoch).map(|cached| cached.key.clone());
        let current = match kept.clone() {
            Some(key) => key,
            None => match open_grant(&roster, identity, space, &me, epoch) {
                Some(key) => key,
                None => return Ok(Loaded::Closed),
            },
        };

        // Every key back to epoch 0 through the chain, which must reach the key kept here
        let links = session.client.share_chain(caller, space).await?;
        let link = |at: u32| links.iter().find(|link| link.epoch == at).map(|link| link.wrapped_previous.0.as_slice());
        let Ok(chain) = current.chain_back(crypto_id(space), epoch, link, cached.as_ref().map(|cached| (cached.epoch, &cached.key))) else {
            tracing::warn!("a shared space's key doesn't follow from the one before it; left out");
            return Ok(Loaded::Closed);
        };
        if kept.is_none() {
            keys.remember_space(space, epoch, current)?;
        }
        let map: BTreeMap<u32, SpaceKey> = (0..).zip(chain).collect();
        let record_key = map.get(&0).map(|zero| SpaceRecordKey::derive(crypto_id(space), zero));
        Ok(Loaded::Open(Self { id: space, epoch, keys: map, record_key, roster }))
    }

    /// Checks a roster's people against what this computer trusts: the first owner pinned in
    /// `owners`, every owner's keys against the pins in `contacts` (pinned on first sight,
    /// followed through verified rotations), and everyone else against theirs, this account
    /// (`own`, `me`) against its own keys. Breaks with what the load comes to when the space can't
    /// open with it.
    async fn trusted_roster(contacts: &Contacts, owners: &SpaceOwners, connection: &ServerConnection, space: Uuid, wire: RosterWire, own: (Id, AccountPublicKeys), me: &str) -> SyncResult<ControlFlow<Loaded, VerifiedRoster>> {
        // The roster as listed, trusting only this account's own keys, to find its owners
        let Some(listed) = VerifiedRoster::verify(space, wire.clone(), &[own]) else {
            tracing::warn!("the server listed someone in a shared space more than once; left out");
            return Ok(ControlFlow::Break(Loaded::Closed));
        };

        // A space's first owner never changes: pinned the first time, checked every time after
        let Some(first) = listed.roster.owner(0) else { return Ok(ControlFlow::Break(Loaded::Closed)) };
        if !owners.check(connection, space, first).await? {
            tracing::warn!("the server listed a shared space under another first owner than this computer pinned; left out");
            return Ok(ControlFlow::Break(Loaded::Closed));
        }

        // Every owner's keys pinned on first sight, followed through verified rotations after,
        // and anything else left for this person to compare and accept
        for owner in listed.owners().iter().filter(|owner| **owner != me) {
            let Some(history) = listed.histories.get(owner) else { return Ok(ControlFlow::Break(Loaded::Closed)) };
            if contacts.check(connection, owner, history).await? == Contact::Changed {
                tracing::warn!("a shared space's owner's keys changed in a way that doesn't verify; closed until accepted");
                let owner = owner.clone();
                return Ok(ControlFlow::Break(Loaded::OwnerKeysChanged { roster: listed, owner }));
            }
        }

        // Everyone checked against the keys pinned for them, this account against its own
        let others = wire.people.iter().map(|person| person.user_id.as_str()).filter(|user| *user != me);
        let mut pins = contacts.pins(connection, others).await?;
        pins.push(own);
        let Some(roster) = VerifiedRoster::verify(space, wire, &pins) else { return Ok(ControlFlow::Break(Loaded::Closed)) };
        if roster.roster.owner(0) != Some(first) {
            return Ok(ControlFlow::Break(Loaded::Closed));
        }
        Ok(ControlFlow::Continue(roster))
    }

    /// The current key.
    pub fn current(&self) -> &SpaceKey {
        &self.keys[&self.epoch]
    }

    /// The key at an epoch, if reached.
    pub fn key(&self, epoch: u32) -> Option<&SpaceKey> {
        self.keys.get(&epoch)
    }

    /// This account's verified role at the current epoch.
    pub fn role(&self, account: Uuid) -> Option<Role> {
        self.roster.roster.role(crypto_id(account), self.epoch)
    }

    /// A record's server id in this space (crypto.md §14 v2).
    pub fn record_id(&self, collection: &str, local_id: &str) -> SyncResult<Uuid> {
        let key = self.record_key.as_ref().ok_or(SyncError::NotShared)?;
        Ok(Uuid::from_bytes(*key.record_id(crypto_id(self.id), collection, local_id).as_bytes()))
    }

    /// Opens an envelope of `kind` for `object` when the roster says its author may write it
    /// (or, for presence, is in the space), signature first. Returns the author too. An author,
    /// role or key this computer doesn't know at the current epoch or a later one is
    /// [`Unopened::NotYet`]: a member added, or raised, since the roster was loaded.
    pub fn open(&self, bytes: &[u8], kind: Kind, object: Uuid) -> Result<(Uuid, Vec<u8>), Unopened> {
        let envelope = Envelope::parse(bytes).map_err(|_| Unopened::Invalid)?;
        let header = envelope.header();
        if header.kind != kind || header.space_id != crypto_id(self.id) || header.object_id != crypto_id(object) {
            return Err(Unopened::Invalid);
        }

        // Who may sign it, and the key: what isn't known yet at the newest epoch may be later
        let unknown = if header.epoch >= self.epoch { Unopened::NotYet } else { Unopened::Invalid };
        let author = header.author_device_id;
        let sign = if kind == Kind::Presence { self.roster.roster.present(author).map(|author| author.sign) } else { self.roster.roster.writer(author, header.epoch).copied() }.ok_or(unknown)?;
        let key = self.keys.get(&header.epoch).ok_or(Unopened::NotYet)?;

        // Then the signature, and only then the content
        let framed = envelope.open_signed(kind, crypto_id(self.id), crypto_id(object), &sign, key).map_err(|_| Unopened::Invalid)?;
        Ok((Uuid::from_bytes(*author.as_bytes()), unframe(&framed).ok_or(Unopened::Invalid)?))
    }

    /// A space as tests hold it: `keys` by epoch, the newest the current one.
    #[cfg(test)]
    pub fn for_tests(id: Uuid, keys: BTreeMap<u32, SpaceKey>, roster: VerifiedRoster) -> Self {
        let epoch = keys.keys().copied().max().unwrap_or(0);
        let record_key = keys.get(&0).map(|zero| SpaceRecordKey::derive(crypto_id(id), zero));
        Self { id, epoch, keys, record_key, roster }
    }

    /// Seals `plaintext` as `kind` for `object` under the current epoch, signed by this device.
    pub fn seal(&self, identity: &Identity, kind: Kind, object: Uuid, plaintext: &[u8]) -> Vec<u8> {
        let header = EnvelopeHeader { kind, space_id: crypto_id(self.id), epoch: self.epoch, object_id: crypto_id(object), author_device_id: identity.device() };
        identity.device.seal_envelope(&header, self.current(), &frame(plaintext))
    }
}

/// Opens this account's grant at `epoch`, when the roster verified it: one a device of the space's
/// owner signed (at this epoch, or the one before while ownership moves), never another member's.
fn open_grant(roster: &VerifiedRoster, identity: &Identity, space: Uuid, me: &str, epoch: u32) -> Option<SpaceKey> {
    roster.roster.role(identity.account(), epoch)?;
    let owners: Vec<_> = [Some(epoch), epoch.checked_sub(1)].into_iter().flatten().filter_map(|at| roster.roster.owner(at)).collect();
    roster.grants(space, me, epoch).find_map(|(bytes, granter)| {
        let (account, granter_keys) = roster.device(granter)?;
        if !owners.contains(&crypto_id(account)) {
            return None;
        }
        let grant = SpaceKeyGrant::from_bytes(&bytes).ok()?;
        grant.open(SpaceEpoch::new(crypto_id(space), epoch), identity.account(), &identity.bundle.keys, granter_keys).ok().map(|(key, _)| key)
    })
}

#[cfg(test)]
mod tests {
    use cilica_store::Db;

    use super::*;
    use crate::sharing::testing::{Person, connection, roster_wire};

    #[tokio::test]
    async fn an_owners_unverified_new_keys_keep_the_space_closed_until_accepted() {
        let (contacts, owners) = (Contacts::new(Db::open_in_memory().await.unwrap()), SpaceOwners::new(Db::open_in_memory().await.unwrap()));
        let (space, key) = (Uuid::now_v7(), SpaceKey::generate());
        let (ann, sam) = (Person::new("ann@example.com"), Person::new("sam@example.com"));
        let own = (crypto_id(sam.id), sam.keys.public_keys());
        let (me, connection) = (sam.user(), connection());
        let listed = |ann: &Person| roster_wire(0, &[(ann, true, 3), (&sam, true, 2)], vec![ann.grant(space, 0, &key, ann, Role::Owner), ann.grant(space, 0, &key, &sam, Role::Editor)]);
        let trust = |wire: RosterWire| Space::trusted_roster(&contacts, &owners, &connection, space, wire, own, &me);

        // First sight pins Ann as the first owner, and her keys
        assert!(matches!(trust(listed(&ann)).await.unwrap(), ControlFlow::Continue(_)));

        // Keys the server swapped in for hers don't open it: Sam is asked to compare, and stays asked
        let swapped = ann.swapped();
        for _ in 0..2 {
            let ControlFlow::Break(Loaded::OwnerKeysChanged { roster, owner }) = trust(listed(&swapped)).await.unwrap() else { panic!("the owner's new keys need accepting") };
            assert_eq!(owner, ann.user());
            assert_eq!(roster.keys_of(&ann.user()), Some(swapped.keys.public_keys()));
        }
        assert!(contacts.changed(&connection, &ann.user()).await.unwrap());

        // Accepted after comparing safety codes, it opens, and her old keys are the ones refused now
        contacts.trust(&connection, &ann.user(), &swapped.keys.public_keys()).await.unwrap();
        let ControlFlow::Continue(roster) = trust(listed(&swapped)).await.unwrap() else { panic!("accepted keys open it") };
        assert_eq!(roster.owner().as_deref(), Some(ann.user().as_str()));
        assert!(matches!(trust(listed(&ann)).await.unwrap(), ControlFlow::Break(Loaded::OwnerKeysChanged { .. })));
    }

    #[tokio::test]
    async fn an_owners_new_keys_are_confirmed_only_with_the_code_compared_for_them() {
        let (contacts, owners) = (Contacts::new(Db::open_in_memory().await.unwrap()), SpaceOwners::new(Db::open_in_memory().await.unwrap()));
        let (space, key) = (Uuid::now_v7(), SpaceKey::generate());
        let (ann, sam, eve) = (Person::new("ann@example.com"), Person::new("sam@example.com"), Person::new("eve@example.com"));
        let (me, mine, connection) = (sam.id, sam.keys.public_keys(), connection());
        let own = (crypto_id(sam.id), mine);
        let listed = |ann: &Person| roster_wire(0, &[(ann, true, 3), (&sam, true, 2)], vec![ann.grant(space, 0, &key, ann, Role::Owner), ann.grant(space, 0, &key, &sam, Role::Editor)]);
        let load = async |wire: RosterWire| match Space::trusted_roster(&contacts, &owners, &connection, space, wire, own, &sam.user()).await.unwrap() {
            ControlFlow::Break(loaded) => loaded,
            ControlFlow::Continue(roster) => Loaded::Open(Space::for_tests(space, BTreeMap::from([(0, key.clone())]), roster)),
        };
        let refused = || SyncError::NotShared;
        assert!(load(listed(&ann)).await.changed_owner(me, &mine).is_none());

        // Shared with me shows Ann's new keys with the code to compare
        let (swapped, again) = (ann.swapped(), ann.swapped());
        let loaded = load(listed(&swapped)).await;
        let shown = loaded.changed_owner(me, &mine).expect("the owner to compare with");
        assert_eq!((shown.user_id.as_str(), shown.name.as_str()), (ann.user().as_str(), "ann@example.com"));
        assert_eq!(Some(shown.safety_code.clone()), safety_code(me, &mine, &ann.user(), &swapped.keys.public_keys()));

        // Only Ann's keys, only with that code, and never keys that changed again since
        assert!(matches!(loaded.confirm(me, &mine, &eve.user(), &shown.safety_code, refused), Err(SyncError::NotShared)));
        let other = load(listed(&again)).await;
        assert!(matches!(other.confirm(me, &mine, &ann.user(), &shown.safety_code, refused), Err(SyncError::SafetyCodeChanged { .. })));
        let keys = loaded.confirm(me, &mine, &ann.user(), &shown.safety_code, refused).unwrap();
        assert_eq!(keys, Some(swapped.keys.public_keys()));

        // Once pinned, the space opens and there's nothing left to confirm
        contacts.trust(&connection, &ann.user(), &swapped.keys.public_keys()).await.unwrap();
        let opened = load(listed(&swapped)).await;
        assert!(opened.changed_owner(me, &mine).is_none());
        assert_eq!(opened.confirm(me, &mine, &ann.user(), &shown.safety_code, refused).unwrap(), None);
    }

    #[tokio::test]
    async fn another_first_owner_never_opens_or_asks() {
        let (contacts, owners) = (Contacts::new(Db::open_in_memory().await.unwrap()), SpaceOwners::new(Db::open_in_memory().await.unwrap()));
        let (space, key) = (Uuid::now_v7(), SpaceKey::generate());
        let (ann, eve, sam) = (Person::new("ann@example.com"), Person::new("eve@example.com"), Person::new("sam@example.com"));
        let own = (crypto_id(sam.id), sam.keys.public_keys());
        let listed = |owner: &Person| roster_wire(0, &[(owner, true, 3), (&sam, true, 2)], vec![owner.grant(space, 0, &key, owner, Role::Owner), owner.grant(space, 0, &key, &sam, Role::Editor)]);
        assert!(matches!(Space::trusted_roster(&contacts, &owners, &connection(), space, listed(&ann), own, &sam.user()).await.unwrap(), ControlFlow::Continue(_)));
        assert!(matches!(Space::trusted_roster(&contacts, &owners, &connection(), space, listed(&eve), own, &sam.user()).await.unwrap(), ControlFlow::Break(Loaded::Closed)));
        assert!(!contacts.changed(&connection(), &eve.user()).await.unwrap());
    }
}
