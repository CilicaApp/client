//! Checking a shared space's roster (crypto.md §17) against what this computer already trusts, and
//! pinning the people in it (§17, Pinned contacts), its owners and their keys, and when each
//! person was last removed (§19): every account's keys through its rotations, its certified
//! devices, the grants that say who may do what at each epoch, and the links and guests an owner
//! vouched for.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use cilica_crypto::{AccountHistory, AccountPublicKeys, Added, DevicePublicKeys, EncryptionPublicKey, Id, ListedRemoval, Role, Roster, RosterDevice, RosterPerson, SafetyCode, SigningPublicKey, Waiting};
use cilica_domain::ServerConnection;
use cilica_store::Db;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::wire::{GrantRowWire, PendingGrantWire, RosterWire};
use crate::connection::Bytes;
use crate::error::{SyncError, SyncResult};
use crate::keys::{account_history_of, crypto_id};

/// The settings-table key for pinned contacts.
const CONTACTS_KEY: &str = "server_contact_keys";

/// The settings-table key for each space's pinned first owner.
const OWNERS_KEY: &str = "server_space_owners";

/// The settings-table key for the spaces this account stopped sharing.
const STOPPED_KEY: &str = "server_stopped_spaces";

/// The settings-table key for when each person was last removed from a space, or had their role
/// changed, as this computer knows it.
const DEPARTURES_KEY: &str = "server_share_departures";

// ---------- Verified rosters ---------- //

/// A roster that verified, with what the share dialog and the key wrapping need.
pub(crate) struct VerifiedRoster {
    pub roster: Roster,
    pub wire: RosterWire,
    /// Each person's verified keys, by account id.
    pub histories: HashMap<String, AccountHistory>,
}

impl VerifiedRoster {
    /// Checks everything the server listed for `space` against the account keys this computer
    /// already trusts (`pins`), keeping only what verifies. `None` when the server listed someone
    /// or a device twice.
    pub fn verify(space: Uuid, wire: RosterWire, pins: &[(Id, AccountPublicKeys)]) -> Option<Self> {
        let mut histories = HashMap::new();
        let mut people = Vec::new();
        for person in &wire.people {
            let Ok(account) = Uuid::parse_str(&person.user_id) else { continue };
            let Some(history) = person.keys.as_ref().and_then(|keys| account_history_of(crypto_id(account), keys)) else { continue };
            let devices = person
                .devices
                .iter()
                .filter_map(|device| {
                    let certificate = device_certificate(crypto_id(account), device.id, &device.sign_pk, &device.enc_pk, device.certified_at_ms, &device.certificate)?;
                    let removal = device.removal.as_ref().and_then(|removal| Some(ListedRemoval { signer_device_id: crypto_id(removal.device_id), signed_at_ms: removal.at_ms, signature: removal.signature.array()? }));
                    Some(RosterDevice { id: crypto_id(device.id), certificate, generation: device.generation, removal })
                })
                .collect();
            people.push(RosterPerson { account_id: crypto_id(account), history: history.clone(), devices });
            histories.insert(person.user_id.clone(), history);
        }
        let grants: Vec<Vec<u8>> = wire.grants.iter().filter_map(|grant| grant_bytes(space, grant)).collect();
        let links: Vec<(Id, Vec<Vec<u8>>)> = wire.links.iter().map(|link| (crypto_id(link.id), link.certificates.iter().map(|c| c.0.clone()).collect())).collect();
        let guests: Vec<Vec<u8>> = wire.guests.iter().map(|guest| guest.certificate.0.clone()).collect();
        let roster = Roster::build(crypto_id(space), &people, pins, &grants, &links, &guests).ok()?;
        Some(Self { roster, wire, histories })
    }

    /// The owner at the space's current epoch, as the signatures say.
    pub fn owner(&self) -> Option<String> {
        let owner = self.roster.owner(self.wire.space.epoch)?;
        Some(Uuid::from_bytes(*owner.as_bytes()).to_string())
    }

    /// Every grant listed for a member at an epoch, encoded, with the device that granted it.
    pub fn grants<'a>(&'a self, space: Uuid, user: &'a str, epoch: u32) -> impl Iterator<Item = (Vec<u8>, Uuid)> + 'a {
        self.wire.grants.iter().filter(move |grant| grant.user_id == user && grant.epoch == epoch).filter_map(move |row| Some((grant_bytes(space, row)?, row.granted_by)))
    }

    /// Everyone the server still lists as a member whose grant at `epoch` verified, by account,
    /// with the role that grant says, or the lower role the server lists (never a higher one).
    pub fn members_at(&self, epoch: u32) -> BTreeMap<String, Role> {
        self.wire
            .people
            .iter()
            .filter(|person| person.member)
            .filter_map(|person| {
                let account = Uuid::parse_str(&person.user_id).ok()?;
                let verified = self.roster.role(crypto_id(account), epoch)?;
                let listed = person.role.and_then(Role::from_byte).unwrap_or(verified);
                Some((person.user_id.clone(), verified.min(listed)))
            })
            .collect()
    }

    /// The role a member waiting for the key may get, if any (crypto.md §19, [`Roster::waiting_role`]),
    /// for someone the server still lists as a member, given when they were last removed or had
    /// their role changed as this computer knows it ([`Departures`]).
    pub fn waiting_role(&self, space: Uuid, waiting: &PendingGrantWire, departure: Departure) -> Option<Role> {
        let member = self.wire.people.iter().any(|person| person.user_id == waiting.user_id && person.member);
        if !member {
            return None;
        }
        let added = match (&waiting.email, &waiting.added) {
            (Some(email), Some(added)) => Some(Added { email, device_id: crypto_id(added.device_id), signed_at_ms: added.at_ms, signature: added.signature.array()? }),
            _ => None,
        };
        let account_id = crypto_id(Uuid::parse_str(&waiting.user_id).ok()?);
        let role = Role::from_byte(waiting.role)?;
        self.roster.waiting_role(crypto_id(space), self.wire.space.epoch, &Waiting { account_id, role, added, not_before_ms: departure.at_ms, removed: departure.removed })
    }

    /// The latest epoch at which someone held a verified grant.
    pub fn last_grant(&self, user: &str) -> Option<u32> {
        let account = Uuid::parse_str(user).ok()?;
        self.roster.last_grant(crypto_id(account))
    }

    /// When someone holds no verified grant at the current epoch but held one before, the latest
    /// epoch they did: they were removed, left, or wait again after their keys changed.
    pub fn dropped_after(&self, user: &str) -> Option<u32> {
        let account = Uuid::parse_str(user).ok()?;
        self.roster.dropped_after(crypto_id(account), self.wire.space.epoch)
    }

    /// The certified keys of a device in the roster, and its account.
    pub fn device(&self, device: Uuid) -> Option<(Uuid, &DevicePublicKeys)> {
        let (account, keys) = self.roster.device(crypto_id(device))?;
        Some((Uuid::from_bytes(*account.as_bytes()), keys))
    }

    /// Every account that has owned the space, by id.
    pub fn owners(&self) -> Vec<String> {
        self.roster.owners().into_iter().map(|owner| Uuid::from_bytes(*owner.as_bytes()).to_string()).collect()
    }

    /// A person's name as the server lists it, or empty.
    pub fn name_of(&self, user: &str) -> String {
        self.wire.people.iter().find(|person| person.user_id == user).map(|person| person.name.clone()).unwrap_or_default()
    }

    /// A person's current published keys, when they verified.
    pub fn keys_of(&self, user: &str) -> Option<AccountPublicKeys> {
        self.histories.get(user).map(|history| history.current().0)
    }

    /// A person's current keys, to pin once this account (`me`, with keys `mine`) compared `code`
    /// with them: refused when it isn't the code for the keys listed now, since they changed again
    /// after the person looked. `None` when their keys didn't verify.
    pub fn keys_for_code(&self, me: Uuid, mine: &AccountPublicKeys, user: &str, code: &str) -> SyncResult<Option<AccountPublicKeys>> {
        let Some(keys) = self.keys_of(user) else { return Ok(None) };
        if safety_code(me, mine, user, &keys).as_deref() != Some(code) {
            return Err(SyncError::SafetyCodeChanged { name: self.name_of(user) });
        }
        Ok(Some(keys))
    }
}

/// A device certificate as crypto.md §1 encodes it, from the fields the server lists apart.
fn device_certificate(account: Id, device: Uuid, sign: &Bytes, enc: &Bytes, certified_at_ms: u64, signature: &Bytes) -> Option<Vec<u8>> {
    let keys = DevicePublicKeys { sign: SigningPublicKey::from_bytes(&sign.array()?).ok()?, enc: EncryptionPublicKey::from_bytes(&enc.array()?).ok()? };
    Some([account.as_bytes().as_slice(), crypto_id(device).as_bytes(), &keys.sign.to_bytes(), &keys.enc.to_bytes(), &certified_at_ms.to_be_bytes(), &signature.0].concat())
}

/// A grant as crypto.md §4 encodes it.
pub(crate) fn grant_bytes(space: Uuid, grant: &GrantRowWire) -> Option<Vec<u8>> {
    let member = Uuid::parse_str(&grant.user_id).ok()?;
    Some(
        [
            crypto_id(space).as_bytes().as_slice(),
            &grant.epoch.to_be_bytes(),
            crypto_id(member).as_bytes(),
            &[grant.role],
            crypto_id(grant.granted_by).as_bytes(),
            &grant.wrapped.0,
            &grant.signature.0,
        ]
        .concat(),
    )
}

/// The safety code two accounts compare (crypto.md §10), as twelve groups of five digits.
pub(crate) fn safety_code(me: Uuid, mine: &AccountPublicKeys, them: &str, theirs: &AccountPublicKeys) -> Option<String> {
    let them = Uuid::parse_str(them).ok()?;
    Some(SafetyCode::new(crypto_id(me), mine, crypto_id(them), theirs).to_string())
}

// ---------- Pinned contacts ---------- //

/// What this computer pinned for one person.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pinned {
    /// `sign_pk || enc_pk` as first seen, or as last confirmed.
    keys: Bytes,
    /// Their keys moved to ones that don't follow from the pin; nothing is wrapped for them
    /// until the person confirms.
    #[serde(default)]
    changed: bool,
}

/// Whether someone's keys can be trusted to wrap a key for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Contact {
    /// Pinned now, or reached from the pin through verified rotations.
    Trusted,
    /// Changed in a way that doesn't verify.
    Changed,
}

/// The pinned keys of the people this account shares with, per server and account (settings
/// key `server_contact_keys`). Nothing here is secret.
pub(crate) struct Contacts {
    db: Db,
}

impl Contacts {
    /// Contacts kept in `db`.
    pub fn new(db: Db) -> Self {
        Self { db }
    }

    /// Checks a person's verified keys against the pin: pins them on first sight, follows
    /// verified rotations quietly, and marks anything else changed. Saves only what changed.
    pub async fn check(&self, connection: &ServerConnection, user: &str, history: &AccountHistory) -> SyncResult<Contact> {
        let (current, _) = history.current();
        let mut all = self.load().await?;
        let book = all.entry(book_key(connection)).or_default();
        let entry = book.entry(user.to_string()).or_default();
        let before = entry.clone();
        let outcome = match pinned_keys(&entry.keys) {
            _ if entry.changed => Contact::Changed,
            Some(pinned) if pinned == current => Contact::Trusted,
            Some(pinned) if !history.reaches(&pinned) => {
                entry.changed = true;
                Contact::Changed
            }
            _ => {
                entry.keys = encode(&current);
                Contact::Trusted
            }
        };
        if *entry != before {
            self.db.set_json(CONTACTS_KEY, &all).await?;
        }
        Ok(outcome)
    }

    /// The keys pinned for each of `users` who has a pin, to check a roster against: a person
    /// whose keys changed without verifying keeps the pin they changed from, so nothing of theirs
    /// counts until the person confirms.
    pub async fn pins(&self, connection: &ServerConnection, users: impl Iterator<Item = &str>) -> SyncResult<Vec<(Id, AccountPublicKeys)>> {
        let all = self.load().await?;
        let Some(book) = all.get(&book_key(connection)) else { return Ok(Vec::new()) };
        Ok(users.filter_map(|user| Some((crypto_id(Uuid::parse_str(user).ok()?), pinned_keys(&book.get(user)?.keys)?))).collect())
    }

    /// Whether a person's keys are marked changed, without pinning anything.
    pub async fn changed(&self, connection: &ServerConnection, user: &str) -> SyncResult<bool> {
        Ok(self.load().await?.get(&book_key(connection)).and_then(|book| book.get(user)).is_some_and(|entry| entry.changed))
    }

    /// The person compared safety codes and confirmed: pin their current keys.
    pub async fn trust(&self, connection: &ServerConnection, user: &str, keys: &AccountPublicKeys) -> SyncResult<()> {
        let mut all = self.load().await?;
        all.entry(book_key(connection)).or_default().insert(user.to_string(), Pinned { keys: encode(keys), changed: false });
        Ok(self.db.set_json(CONTACTS_KEY, &all).await?)
    }

    /// Every book of pins.
    async fn load(&self) -> SyncResult<BTreeMap<String, BTreeMap<String, Pinned>>> {
        Ok(self.db.get_json(CONTACTS_KEY).await?.unwrap_or_default())
    }
}

// ---------- Pinned owners ---------- //

/// The account that owned each shared space at epoch 0, pinned the first time this computer
/// verified its roster, per server and account (settings key `server_space_owners`), and the
/// spaces this account stopped sharing (`server_stopped_spaces`). A space's first owner never
/// changes, so a roster naming another one is refused, and a stopped space never opens again, so
/// a server can't replay it to take the note back in. Nothing here is secret.
pub(crate) struct SpaceOwners {
    db: Db,
}

impl SpaceOwners {
    /// Owners kept in `db`.
    pub fn new(db: Db) -> Self {
        Self { db }
    }

    /// Pins `owner` as the space's first owner on first sight, and afterwards says whether it's
    /// the one pinned. A stopped space has none.
    pub async fn check(&self, connection: &ServerConnection, space: Uuid, owner: Id) -> SyncResult<bool> {
        if self.stopped(connection).await?.contains(&space) {
            tracing::warn!("the server listed a shared space this account stopped sharing; left out");
            return Ok(false);
        }
        let owner = Uuid::from_bytes(*owner.as_bytes()).to_string();
        let mut all: BTreeMap<String, BTreeMap<String, String>> = self.db.get_json(OWNERS_KEY).await?.unwrap_or_default();
        let book = all.entry(book_key(connection)).or_default();
        if let Some(pinned) = book.get(&space.to_string()) {
            return Ok(*pinned == owner);
        }
        book.insert(space.to_string(), owner);
        self.db.set_json(OWNERS_KEY, &all).await?;
        Ok(true)
    }

    /// This account stopped sharing `space`, on this computer or another of its own: it never
    /// opens here again, whatever the server lists.
    pub async fn stop(&self, connection: &ServerConnection, space: Uuid) -> SyncResult<()> {
        let mut all: BTreeMap<String, BTreeSet<Uuid>> = self.db.get_json(STOPPED_KEY).await?.unwrap_or_default();
        if all.entry(book_key(connection)).or_default().insert(space) {
            self.db.set_json(STOPPED_KEY, &all).await?;
        }
        Ok(())
    }

    /// Every space this account stopped sharing, as this computer knows.
    pub async fn stopped(&self, connection: &ServerConnection) -> SyncResult<BTreeSet<Uuid>> {
        let mut all: BTreeMap<String, BTreeSet<Uuid>> = self.db.get_json(STOPPED_KEY).await?.unwrap_or_default();
        Ok(all.remove(&book_key(connection)).unwrap_or_default())
    }
}

// ---------- Departures ---------- //

/// When one person was last removed from a space or had their role changed, as this computer
/// knows it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Departure {
    /// Unix milliseconds: a statement that added them signed before this doesn't count (§19).
    pub at_ms: u64,
    /// The epoch of their last grant when this computer removed them or saw they no longer held
    /// one.
    after_epoch: Option<u32>,
    /// This computer removed them after that grant, so it no longer speaks for them.
    #[serde(default)]
    pub removed: bool,
}

/// When each person was last removed from each space or had their role changed, per server and
/// account (settings key `server_share_departures`): this computer's own removals and role
/// changes, and the first time it saw someone no longer hold the key they held. So a server can't
/// bring someone back by listing a statement from before. Nothing here is secret.
pub(crate) struct Departures {
    db: Db,
}

impl Departures {
    /// Departures kept in `db`.
    pub fn new(db: Db) -> Self {
        Self { db }
    }

    /// When `user` was last removed from `space` or had their role changed, and whether this
    /// computer removed them after the grant they last held (`dropped_after`, the epoch of that
    /// grant, when the roster shows them without it). A drop this computer hadn't seen yet is
    /// noted now.
    pub async fn since(&self, connection: &ServerConnection, space: Uuid, user: &str, dropped_after: Option<u32>) -> SyncResult<Departure> {
        let mut all = self.load().await?;
        let entry = all.entry(book_key(connection)).or_default().entry(departure_key(space, user)).or_default();
        if dropped_after.is_none() || entry.after_epoch == dropped_after {
            return Ok(*entry);
        }
        *entry = Departure { at_ms: entry.at_ms.max(now_ms()), after_epoch: dropped_after, removed: false };
        let departure = *entry;
        self.db.set_json(DEPARTURES_KEY, &all).await?;
        Ok(departure)
    }

    /// This computer changed `user`'s role in `space` at `at_ms`.
    pub async fn record(&self, connection: &ServerConnection, space: Uuid, user: &str, at_ms: u64) -> SyncResult<()> {
        self.update(connection, space, user, |entry| entry.at_ms = entry.at_ms.max(at_ms)).await
    }

    /// This computer removed `user` from `space` at `at_ms`, after the grant they last held at
    /// `last_grant`.
    pub async fn removed(&self, connection: &ServerConnection, space: Uuid, user: &str, at_ms: u64, last_grant: Option<u32>) -> SyncResult<()> {
        self.update(connection, space, user, |entry| {
            entry.at_ms = entry.at_ms.max(at_ms);
            if last_grant.is_some() {
                entry.after_epoch = last_grant;
                entry.removed = true;
            }
        })
        .await
    }

    /// Changes one person's entry and keeps it.
    async fn update(&self, connection: &ServerConnection, space: Uuid, user: &str, change: impl FnOnce(&mut Departure)) -> SyncResult<()> {
        let mut all = self.load().await?;
        change(all.entry(book_key(connection)).or_default().entry(departure_key(space, user)).or_default());
        Ok(self.db.set_json(DEPARTURES_KEY, &all).await?)
    }

    /// Every book of departures.
    async fn load(&self) -> SyncResult<BTreeMap<String, BTreeMap<String, Departure>>> {
        Ok(self.db.get_json(DEPARTURES_KEY).await?.unwrap_or_default())
    }
}

/// One entry per space and person.
fn departure_key(space: Uuid, user: &str) -> String {
    format!("{space} {user}")
}

/// Now, in Unix milliseconds.
pub(crate) fn now_ms() -> u64 {
    u64::try_from(cilica_domain::now().timestamp_millis()).unwrap_or_default()
}

/// One book per server and account.
fn book_key(connection: &ServerConnection) -> String {
    format!("{} {}", connection.url, connection.account_id)
}

/// `sign_pk || enc_pk`.
fn encode(keys: &AccountPublicKeys) -> Bytes {
    Bytes([keys.sign.to_bytes(), keys.enc.to_bytes()].concat())
}

/// Keys pinned as `sign_pk || enc_pk`.
fn pinned_keys(bytes: &Bytes) -> Option<AccountPublicKeys> {
    let sign: [u8; 32] = bytes.0.get(..32)?.try_into().ok()?;
    let enc: [u8; 32] = bytes.0.get(32..64)?.try_into().ok()?;
    Some(AccountPublicKeys { sign: SigningPublicKey::from_bytes(&sign).ok()?, enc: EncryptionPublicKey::from_bytes(&enc).ok()? })
}

#[cfg(test)]
mod tests {
    use cilica_crypto::{AccountBundle, AccountKeys, SpaceKey};

    use super::*;
    use crate::connection::RemovalWire;
    use crate::sharing::testing::{Person, connection, roster, roster_wire};

    #[test]
    fn only_people_an_owner_added_get_the_key_at_no_more_than_their_role() {
        let space = Uuid::now_v7();
        let key = SpaceKey::generate();
        let (ann, mia, sam, eve) = (Person::new("ann@example.com"), Person::new("mia@example.com"), Person::new("sam@example.com"), Person::new("eve@example.com"));
        let grants = vec![ann.grant(space, 0, &key, &ann, Role::Owner), ann.grant(space, 0, &key, &mia, Role::Editor)];
        let listed = roster(space, 0, &[(&ann, true, 3), (&mia, true, 2), (&sam, true, 2), (&eve, true, 2)], grants);
        let role = |waiting: PendingGrantWire| listed.waiting_role(space, &waiting, Departure::default());

        // Added by the owner's device, at the role it signed
        assert_eq!(role(sam.waiting(space, 0, 2, Some(ann.added(space, &sam.email, Role::Editor)))), Some(Role::Editor));
        assert_eq!(role(sam.waiting(space, 0, 1, Some(ann.added(space, &sam.email, Role::Viewer)))), Some(Role::Viewer));

        // The server raising the role, moving the statement to someone else, or another note's
        assert_eq!(role(sam.waiting(space, 0, 2, Some(ann.added(space, &sam.email, Role::Viewer)))), None);
        assert_eq!(role(eve.waiting(space, 0, 2, Some(ann.added(space, &sam.email, Role::Editor)))), None);
        assert_eq!(role(sam.waiting(space, 0, 2, Some(ann.added(Uuid::now_v7(), &sam.email, Role::Editor)))), None);

        // Nobody added, added by a member who isn't the owner, or listed as owner
        assert_eq!(role(eve.waiting(space, 0, 2, None)), None);
        assert_eq!(role(eve.waiting(space, 0, 2, Some(mia.added(space, &eve.email, Role::Editor)))), None);
        let ann_as_owner = ann.added(space, &sam.email, Role::Editor);
        assert_eq!(role(sam.waiting(space, 0, 3, Some(ann_as_owner))), None);
    }

    #[test]
    fn someone_granted_before_waits_for_no_more_than_their_last_grant() {
        let space = Uuid::now_v7();
        let (old, new) = (SpaceKey::generate(), SpaceKey::generate());
        let (ann, mia, sam) = (Person::new("ann@example.com"), Person::new("mia@example.com"), Person::new("sam@example.com"));

        // Mia's keys changed, so the move to epoch 1 left her waiting; Sam was never granted
        let grants = vec![ann.grant(space, 0, &old, &ann, Role::Owner), ann.grant(space, 0, &old, &mia, Role::Viewer), ann.grant(space, 1, &new, &ann, Role::Owner)];
        let listed = roster(space, 1, &[(&ann, true, 3), (&mia, true, 2), (&sam, true, 2)], grants);
        assert_eq!(listed.waiting_role(space, &mia.waiting(space, 1, 2, None), Departure::default()), Some(Role::Viewer));
        assert_eq!(listed.waiting_role(space, &mia.waiting(space, 1, 2, None), Departure { removed: true, ..Departure::default() }), None, "removed here since");
        assert_eq!(listed.waiting_role(space, &sam.waiting(space, 1, 2, None), Departure::default()), None);

        // Removed by the server's say-so: not a member any more
        let grants = vec![ann.grant(space, 0, &old, &ann, Role::Owner), ann.grant(space, 0, &old, &mia, Role::Editor), ann.grant(space, 1, &new, &ann, Role::Owner)];
        let listed = roster(space, 1, &[(&ann, true, 3), (&mia, false, 2)], grants);
        assert_eq!(listed.waiting_role(space, &mia.waiting(space, 1, 2, Some(ann.added(space, &mia.email, Role::Editor))), Departure::default()), None);
    }

    #[test]
    fn a_previous_owners_statements_still_count_after_a_transfer() {
        let space = Uuid::now_v7();
        let (old, new) = (SpaceKey::generate(), SpaceKey::generate());
        let (ann, mia, sam) = (Person::new("ann@example.com"), Person::new("mia@example.com"), Person::new("sam@example.com"));
        let grants = vec![
            ann.grant(space, 0, &old, &ann, Role::Owner),
            ann.grant(space, 0, &old, &mia, Role::Editor),
            ann.grant(space, 1, &new, &mia, Role::Owner),
            ann.grant(space, 1, &new, &ann, Role::Editor),
        ];
        let listed = roster(space, 1, &[(&mia, true, 3), (&ann, true, 2), (&sam, true, 1)], grants);
        assert_eq!(listed.owner().as_deref(), Some(mia.user().as_str()));
        assert_eq!(listed.waiting_role(space, &sam.waiting(space, 1, 1, Some(ann.added(space, &sam.email, Role::Viewer))), Departure::default()), Some(Role::Viewer));
    }

    #[test]
    fn the_server_cant_list_the_owner_again_or_with_keys_of_its_own() {
        let space = Uuid::now_v7();
        let key = SpaceKey::generate();
        let (ann, mia, eve) = (Person::new("ann@example.com"), Person::new("mia@example.com"), Person::new("eve@example.com"));
        let grants = vec![ann.grant(space, 0, &key, &ann, Role::Owner), ann.grant(space, 0, &key, &mia, Role::Editor)];

        // Ann a second time, with keys and a device the server made, which says it added Eve
        let mut fake = Person::new("ann@example.com");
        fake.id = ann.id;
        let added = fake.added(space, &eve.email, Role::Editor);
        let people = [(&ann, true, 3), (&fake, true, 3), (&mia, true, 2), (&eve, true, 2)];
        assert!(VerifiedRoster::verify(space, roster_wire(0, &people, grants.clone()), &[]).is_none());

        // Ann once, with the server's keys: refused where her keys are pinned (her own computer,
        // or anyone who saw her before), so the fake device vouches for nobody
        let people = [(&fake, true, 3), (&mia, true, 2), (&eve, true, 2)];
        let pins = [(crypto_id(ann.id), ann.keys.public_keys())];
        let listed = VerifiedRoster::verify(space, roster_wire(0, &people, grants), &pins).unwrap();
        assert_eq!(listed.owner(), None);
        assert_eq!(listed.waiting_role(space, &eve.waiting(space, 0, 2, Some(added)), Departure::default()), None);
    }

    #[test]
    fn a_statement_from_before_a_removal_or_by_a_removed_owner_device_adds_nobody() {
        let space = Uuid::now_v7();
        let key = SpaceKey::generate();
        let (ann, sam) = (Person::new("ann@example.com"), Person::new("sam@example.com"));
        let grants = vec![ann.grant(space, 0, &key, &ann, Role::Owner)];
        let people = [(&ann, true, 3), (&sam, true, 2)];
        let waiting = || sam.waiting(space, 0, 2, Some(ann.added(space, &sam.email, Role::Editor)));
        let listed = roster(space, 0, &people, grants.clone());
        assert_eq!(listed.waiting_role(space, &waiting(), Departure::default()), Some(Role::Editor));
        assert_eq!(listed.waiting_role(space, &waiting(), Departure { at_ms: waiting().added.unwrap().at_ms + 1, ..Departure::default() }), None, "signed before Sam was last removed");

        // Ann's device signed its own removal: what it signed before still counts, but it adds nobody
        let mut wire = roster_wire(0, &people, grants);
        let removal = ann.device_keys.sign_removal(crypto_id(ann.device), crypto_id(ann.id), crypto_id(ann.device), 70);
        wire.people[0].devices[0].removal = Some(RemovalWire { device_id: ann.device, at_ms: 70, signature: Bytes(removal.signature().to_vec()) });
        let removed = VerifiedRoster::verify(space, wire, &[]).unwrap();
        assert_eq!(removed.owner().as_deref(), Some(ann.user().as_str()));
        assert_eq!(removed.waiting_role(space, &waiting(), Departure::default()), None);
    }

    #[tokio::test]
    async fn departures_note_this_computers_removals_and_the_first_sight_of_each_drop() {
        let departures = Departures::new(Db::open_in_memory().await.unwrap());
        let space = Uuid::now_v7();
        let server = connection();
        let since = |dropped_after: Option<u32>| departures.since(&server, space, "sam", dropped_after);
        assert_eq!(since(None).await.unwrap(), Departure::default());

        // A role changed here
        departures.record(&connection(), space, "sam", 40).await.unwrap();
        assert_eq!(since(None).await.unwrap().at_ms, 40);

        // Seen without the grant held at epoch 2: noted once, now
        let seen = since(Some(2)).await.unwrap();
        assert!(seen.at_ms >= now_ms() - 60_000 && !seen.removed);
        assert_eq!(since(Some(2)).await.unwrap(), seen);
        assert_eq!(departures.since(&connection(), Uuid::now_v7(), "sam", None).await.unwrap(), Departure::default(), "each space has its own");

        // An older change never moves it back
        departures.record(&connection(), space, "sam", 41).await.unwrap();
        assert_eq!(since(None).await.unwrap(), seen);

        // Removed here after their grant at epoch 3: that grant no longer speaks for them, until
        // they're seen without a later one
        departures.removed(&connection(), space, "sam", seen.at_ms + 5, Some(3)).await.unwrap();
        let removed = since(Some(3)).await.unwrap();
        assert_eq!((removed.at_ms, removed.removed), (seen.at_ms + 5, true));
        assert!(!since(Some(4)).await.unwrap().removed);
    }

    #[test]
    fn new_keys_are_confirmed_only_with_the_code_compared_for_them() {
        let (space, key) = (Uuid::now_v7(), SpaceKey::generate());
        let (ann, sam, eve) = (Person::new("ann@example.com"), Person::new("sam@example.com"), Person::new("eve@example.com"));
        let listed = roster(space, 0, &[(&ann, true, 3), (&sam, true, 2)], vec![ann.grant(space, 0, &key, &ann, Role::Owner), ann.grant(space, 0, &key, &sam, Role::Editor)]);
        let mine = ann.keys.public_keys();
        let code = safety_code(ann.id, &mine, &sam.user(), &sam.keys.public_keys()).unwrap();
        assert_eq!(listed.keys_for_code(ann.id, &mine, &sam.user(), &code).unwrap(), Some(sam.keys.public_keys()));
        let stale = safety_code(ann.id, &mine, &sam.user(), &AccountKeys::generate().public_keys()).unwrap();
        assert!(matches!(listed.keys_for_code(ann.id, &mine, &sam.user(), &stale), Err(SyncError::SafetyCodeChanged { .. })));
        assert_eq!(listed.keys_for_code(ann.id, &mine, &eve.user(), &code).unwrap(), None);
    }

    #[tokio::test]
    async fn pins_are_listed_for_the_people_asked_about() {
        let contacts = Contacts::new(Db::open_in_memory().await.unwrap());
        let (sam, eve) = (Uuid::now_v7(), Uuid::now_v7());
        let keys = AccountKeys::generate().public_keys();
        contacts.trust(&connection(), &sam.to_string(), &keys).await.unwrap();
        let (sam_text, eve_text) = (sam.to_string(), eve.to_string());
        let pins = contacts.pins(&connection(), [sam_text.as_str(), eve_text.as_str()].into_iter()).await.unwrap();
        assert_eq!(pins, vec![(crypto_id(sam), keys)]);
    }

    #[tokio::test]
    async fn contacts_pin_on_first_sight_follow_rotations_and_flag_unverified_changes() {
        let contacts = Contacts::new(Db::open_in_memory().await.unwrap());
        let account = Uuid::now_v7();
        let id = crypto_id(account);
        let first = AccountBundle::first(id, AccountKeys::generate(), None);
        let history = AccountHistory::verify(id, &[], &first.keys.public_keys(), 0).unwrap();
        assert_eq!(contacts.check(&connection(), "sam", &history).await.unwrap(), Contact::Trusted);

        // A rotation that verifies from the pin moves the pin on quietly
        let (second, statement) = first.rotate(id);
        let previous = [first.keys.public_keys().sign.to_bytes(), first.keys.public_keys().enc.to_bytes()].concat();
        let rotated = AccountHistory::verify(id, &[(statement.to_bytes(), previous)], &second.keys.public_keys(), 1).unwrap();
        assert_eq!(contacts.check(&connection(), "sam", &rotated).await.unwrap(), Contact::Trusted);

        // Keys that don't follow from the pin are flagged, and stay flagged until confirmed
        let other = AccountKeys::generate().public_keys();
        let swapped = AccountHistory::verify(id, &[], &other, 0).unwrap();
        assert_eq!(contacts.check(&connection(), "sam", &swapped).await.unwrap(), Contact::Changed);
        assert!(contacts.changed(&connection(), "sam").await.unwrap());
        assert_eq!(contacts.check(&connection(), "sam", &rotated).await.unwrap(), Contact::Changed);
        contacts.trust(&connection(), "sam", &other).await.unwrap();
        assert_eq!(contacts.check(&connection(), "sam", &swapped).await.unwrap(), Contact::Trusted);
    }

    #[tokio::test]
    async fn a_space_keeps_the_first_owner_this_computer_saw() {
        let owners = SpaceOwners::new(Db::open_in_memory().await.unwrap());
        let (space, other) = (Uuid::now_v7(), Uuid::now_v7());
        let (sam, eve) = (crypto_id(Uuid::now_v7()), crypto_id(Uuid::now_v7()));
        assert!(owners.check(&connection(), space, sam).await.unwrap());
        assert!(owners.check(&connection(), space, sam).await.unwrap());
        assert!(!owners.check(&connection(), space, eve).await.unwrap(), "another first owner is refused");
        assert!(owners.check(&connection(), space, sam).await.unwrap(), "and doesn't move the pin");
        assert!(owners.check(&connection(), other, eve).await.unwrap(), "each space has its own");
    }

    #[tokio::test]
    async fn a_space_this_account_stopped_sharing_never_opens_again() {
        let owners = SpaceOwners::new(Db::open_in_memory().await.unwrap());
        let (space, other) = (Uuid::now_v7(), Uuid::now_v7());
        let sam = crypto_id(Uuid::now_v7());
        assert!(owners.check(&connection(), space, sam).await.unwrap());
        owners.stop(&connection(), space).await.unwrap();
        owners.stop(&connection(), space).await.unwrap();
        assert!(!owners.check(&connection(), space, sam).await.unwrap(), "not even under the owner pinned");
        assert!(owners.check(&connection(), other, sam).await.unwrap());
        assert_eq!(owners.stopped(&connection()).await.unwrap(), BTreeSet::from([space]));
    }
}
