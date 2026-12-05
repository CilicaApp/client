//! One shared space as this computer works with it: its key at every epoch it can reach, its
//! record-id key (crypto.md §14 v2), and its verified roster, which decides whose envelopes open.

use std::collections::BTreeMap;

use cilica_crypto::plaintext::{frame, unframe};
use cilica_crypto::{Envelope, EnvelopeHeader, Kind, Role, SpaceEpoch, SpaceKey, SpaceKeyGrant, SpaceRecordKey};
use uuid::Uuid;

use super::roster::{Contact, Contacts, SpaceOwners, VerifiedRoster};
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
    /// Loads a space: verifies its roster against the keys this computer trusts (its own
    /// account's, and those pinned in `contacts`) and the first owner pinned in `owners`, pins its
    /// owners' keys on first sight, opens this account's grant at the current epoch (or takes the
    /// key kept here), and walks the epoch chain back to epoch 0, which must pass through the key
    /// kept here. `None` while this account has no key it can open yet, or when the roster or the
    /// new key can't be trusted.
    pub async fn load(keys: &Keys, contacts: &Contacts, owners: &SpaceOwners, session: &Session, identity: &Identity, space: Uuid) -> SyncResult<Option<Self>> {
        let caller = Caller::device(&session.token, identity.device_id);
        let wire = session.client.roster(caller, space).await?;
        let epoch = wire.space.epoch;
        let me = identity.account_id.to_string();

        // Everyone checked against the keys pinned for them, this account against its own
        let others = wire.people.iter().map(|person| person.user_id.as_str()).filter(|user| *user != me);
        let mut pins = contacts.pins(&session.connection, others).await?;
        pins.push((identity.account(), identity.bundle.keys.public_keys()));
        let Some(roster) = VerifiedRoster::verify(space, wire, &pins) else {
            tracing::warn!("the server listed someone in a shared space more than once; left out");
            return Ok(None);
        };

        // A space's first owner never changes: pinned the first time, checked every time after
        let Some(first) = roster.roster.owner(0) else { return Ok(None) };
        if !owners.check(&session.connection, space, first).await? {
            tracing::warn!("the server listed a shared space under another first owner than this computer pinned; left out");
            return Ok(None);
        }

        // Every owner's keys pinned on first sight, and followed through verified rotations after
        for owner in roster.owners().iter().filter(|owner| **owner != me) {
            let trusted = match roster.histories.get(owner) {
                Some(history) => contacts.check(&session.connection, owner, history).await? == Contact::Trusted,
                None => false,
            };
            if !trusted {
                tracing::warn!("a shared space's owner's keys changed in a way that doesn't verify; left out");
                return Ok(None);
            }
        }

        // A space's epoch never goes back: an older one would seal under a key removed people hold
        let cached = keys.cached_space(space);
        if cached.as_ref().is_some_and(|cached| cached.epoch > epoch) {
            tracing::warn!("the server listed a shared space at an older key than this computer has; left out");
            return Ok(None);
        }

        // The current key: kept here, or opened from this account's grant
        let kept = cached.as_ref().filter(|cached| cached.epoch == epoch).map(|cached| cached.key.clone());
        let current = match kept.clone() {
            Some(key) => key,
            None => match open_grant(&roster, identity, space, &me, epoch) {
                Some(key) => key,
                None => return Ok(None),
            },
        };

        // Every key back to epoch 0 through the chain, which must reach the key kept here
        let links = session.client.share_chain(caller, space).await?;
        let link = |at: u32| links.iter().find(|link| link.epoch == at).map(|link| link.wrapped_previous.0.as_slice());
        let Ok(chain) = current.chain_back(crypto_id(space), epoch, link, cached.as_ref().map(|cached| (cached.epoch, &cached.key))) else {
            tracing::warn!("a shared space's key doesn't follow from the one before it; left out");
            return Ok(None);
        };
        if kept.is_none() {
            keys.remember_space(space, epoch, current)?;
        }
        let map: BTreeMap<u32, SpaceKey> = (0..).zip(chain).collect();
        let record_key = map.get(&0).map(|zero| SpaceRecordKey::derive(crypto_id(space), zero));
        Ok(Some(Self { id: space, epoch, keys: map, record_key, roster }))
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
