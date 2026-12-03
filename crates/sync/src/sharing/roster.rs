//! Checking a shared space's roster (crypto.md §17) and pinning the people in it (§17, Pinned
//! contacts) and its first owner: every account's keys through its rotations, its certified
//! devices, the grants that say who may do what at each epoch, and the links and guests an owner
//! vouched for.

use std::collections::{BTreeMap, HashMap};

use cilica_crypto::{AccountHistory, AccountPublicKeys, DevicePublicKeys, EncryptionPublicKey, Id, Role, Roster, RosterPerson, SafetyCode, SigningPublicKey};
use cilica_domain::ServerConnection;
use cilica_store::Db;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::wire::{GrantRowWire, RosterWire};
use crate::connection::Bytes;
use crate::error::SyncResult;
use crate::keys::{account_history_of, crypto_id};

/// The settings-table key for pinned contacts.
const CONTACTS_KEY: &str = "server_contact_keys";

/// The settings-table key for each space's pinned first owner.
const OWNERS_KEY: &str = "server_space_owners";

// ---------- Verified rosters ---------- //

/// A roster that verified, with what the share dialog and the key wrapping need.
pub(crate) struct VerifiedRoster {
    pub roster: Roster,
    pub wire: RosterWire,
    /// Each person's verified keys, by account id.
    pub histories: HashMap<String, AccountHistory>,
    /// Each certified device's keys and account.
    pub devices: HashMap<Uuid, (String, DevicePublicKeys)>,
}

impl VerifiedRoster {
    /// Checks everything the server listed for `space`, keeping only what verifies.
    pub fn verify(space: Uuid, wire: RosterWire) -> Self {
        let space_id = crypto_id(space);
        let mut histories = HashMap::new();
        let mut devices = HashMap::new();
        let mut people = Vec::new();
        for person in &wire.people {
            let Ok(account) = Uuid::parse_str(&person.user_id) else { continue };
            let Some(history) = person.keys.as_ref().and_then(|keys| account_history_of(crypto_id(account), keys)) else { continue };
            let listed: Vec<(Id, Vec<u8>, u32)> = person
                .devices
                .iter()
                .filter_map(|device| {
                    let bytes = device_certificate(crypto_id(account), device.id, &device.sign_pk, &device.enc_pk, device.certified_at_ms, &device.certificate)?;
                    let keys = history.certify(&bytes, device.generation)?;
                    devices.insert(device.id, (person.user_id.clone(), keys));
                    Some((crypto_id(device.id), bytes, device.generation))
                })
                .collect();
            people.push(RosterPerson { account_id: crypto_id(account), history: history.clone(), devices: listed });
            histories.insert(person.user_id.clone(), history);
        }
        let grants: Vec<Vec<u8>> = wire.grants.iter().filter_map(|grant| grant_bytes(space, grant)).collect();
        let links: Vec<(Id, Vec<Vec<u8>>)> = wire.links.iter().map(|link| (crypto_id(link.id), link.certificates.iter().map(|c| c.0.clone()).collect())).collect();
        let guests: Vec<Vec<u8>> = wire.guests.iter().map(|guest| guest.certificate.0.clone()).collect();
        let roster = Roster::build(space_id, &people, &grants, &links, &guests);
        Self { roster, wire, histories, devices }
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
    /// with the role that grant says (never the role the server lists).
    pub fn members_at(&self, epoch: u32) -> BTreeMap<String, Role> {
        self.wire
            .people
            .iter()
            .filter(|person| person.member)
            .filter_map(|person| {
                let account = Uuid::parse_str(&person.user_id).ok()?;
                Some((person.user_id.clone(), self.roster.role(crypto_id(account), epoch)?))
            })
            .collect()
    }

    /// A person's name as the server lists it, or empty.
    pub fn name_of(&self, user: &str) -> String {
        self.wire.people.iter().find(|person| person.user_id == user).map(|person| person.name.clone()).unwrap_or_default()
    }

    /// A person's current published keys, when they verified.
    pub fn keys_of(&self, user: &str) -> Option<AccountPublicKeys> {
        self.histories.get(user).map(|history| history.current().0)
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
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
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
    /// verified rotations quietly, and marks anything else changed.
    pub async fn check(&self, connection: &ServerConnection, user: &str, history: &AccountHistory) -> SyncResult<Contact> {
        let (current, _) = history.current();
        let mut all = self.load().await?;
        let book = all.entry(book_key(connection)).or_default();
        let entry = book.entry(user.to_string()).or_default();
        let outcome = match pinned_keys(&entry.keys) {
            _ if entry.changed => Contact::Changed,
            None => {
                entry.keys = encode(&current);
                Contact::Trusted
            }
            Some(pinned) if pinned == current => Contact::Trusted,
            Some(pinned) if (0..=history.current().1).any(|generation| history.includes(&pinned, generation)) => {
                entry.keys = encode(&current);
                Contact::Trusted
            }
            Some(_) => {
                entry.changed = true;
                Contact::Changed
            }
        };
        self.db.set_json(CONTACTS_KEY, &all).await?;
        Ok(outcome)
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
/// verified its roster, per server and account (settings key `server_space_owners`). A space's
/// first owner never changes, so a roster naming another one is refused. Nothing here is secret.
pub(crate) struct SpaceOwners {
    db: Db,
}

impl SpaceOwners {
    /// Owners kept in `db`.
    pub fn new(db: Db) -> Self {
        Self { db }
    }

    /// Pins `owner` as the space's first owner on first sight, and afterwards says whether it's
    /// the one pinned.
    pub async fn check(&self, connection: &ServerConnection, space: Uuid, owner: Id) -> SyncResult<bool> {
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
    use cilica_crypto::{AccountBundle, AccountKeys};

    use super::*;

    /// A connection to pin contacts under.
    fn connection() -> ServerConnection {
        ServerConnection { url: "https://example.com".into(), server_name: "Example".into(), account_id: "me".into(), account_email: "me@example.com".into(), signed_in_at: cilica_domain::now() }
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
}
