//! Shared spaces for tests: people with account keys and one certified device, and rosters as the
//! server lists them, verified the way [`VerifiedRoster::verify`] verifies a real one.

use base64ct::{Base64UrlUnpadded, Encoding};
use cilica_crypto::plaintext::frame;
use cilica_crypto::{AccountKeys, DeviceKeys, EnvelopeHeader, Kind, Role, SpaceEpoch, SpaceKey};
use cilica_domain::ServerConnection;
use serde_json::{Value, json};
use uuid::Uuid;

use super::roster::VerifiedRoster;
use super::wire::{PendingGrantWire, RosterWire, StatementWire};
use crate::keys::crypto_id;

/// When every test device was certified.
const CERTIFIED_AT_MS: u64 = 7;

/// An account with one device its keys certified.
pub(super) struct Person {
    pub id: Uuid,
    pub email: String,
    pub keys: AccountKeys,
    pub device: Uuid,
    pub device_keys: DeviceKeys,
}

impl Person {
    /// Someone new, reached at `email`.
    pub fn new(email: &str) -> Self {
        Self { id: Uuid::now_v7(), email: email.into(), keys: AccountKeys::generate(), device: Uuid::now_v7(), device_keys: DeviceKeys::generate() }
    }

    /// The same account with keys that don't follow from this one's, and a new device: what a
    /// server swapping someone's keys would list.
    pub fn swapped(&self) -> Self {
        Self { id: self.id, email: self.email.clone(), keys: AccountKeys::generate(), device: Uuid::now_v7(), device_keys: DeviceKeys::generate() }
    }

    /// This person's id as text, as the server lists it.
    pub fn user(&self) -> String {
        self.id.to_string()
    }

    /// This person in a roster: still a `member` or not, with the role the server says.
    fn wire(&self, member: bool, role: u8) -> Value {
        let (keys, device) = (self.keys.public_keys(), self.device_keys.public_keys());
        let certificate = self.keys.certify_device(crypto_id(self.id), crypto_id(self.device), &device, CERTIFIED_AT_MS);
        json!({
            "userId": self.user(),
            "name": self.email,
            "email": self.email,
            "member": member,
            "role": role,
            "hasKey": true,
            "keys": { "signPk": b64(&keys.sign.to_bytes()), "encPk": b64(&keys.enc.to_bytes()), "generation": 0, "rotations": [] },
            "devices": [{
                "id": self.device,
                "signPk": b64(&device.sign.to_bytes()),
                "encPk": b64(&device.enc.to_bytes()),
                "certificate": b64(&certificate.signature()),
                "certifiedAtMs": CERTIFIED_AT_MS,
                "generation": 0,
            }],
        })
    }

    /// A grant of `key` at `epoch` this person's device signs for `to`, as the roster lists it.
    pub fn grant(&self, space: Uuid, epoch: u32, key: &SpaceKey, to: &Person, role: Role) -> Value {
        let grant = self.device_keys.grant_space_key(crypto_id(self.device), key, SpaceEpoch::new(crypto_id(space), epoch), crypto_id(to.id), &to.keys.public_keys(), role);
        json!({
            "userId": to.user(),
            "epoch": epoch,
            "role": role as u8,
            "grantedBy": self.device,
            "wrapped": b64(grant.wrapped()),
            "signature": b64(&grant.signature()),
        })
    }

    /// A body update for `note` this person's device seals under `key` at `epoch`.
    pub fn update(&self, space: Uuid, epoch: u32, key: &SpaceKey, note: Uuid, text: &str) -> Vec<u8> {
        let header = EnvelopeHeader { kind: Kind::DocumentUpdate, space_id: crypto_id(space), epoch, object_id: crypto_id(note), author_device_id: crypto_id(self.device) };
        self.device_keys.seal_envelope(&header, key, &frame(text.as_bytes()))
    }

    /// A note record for `note` (no fields) this person's device seals under `key` at `epoch`, as
    /// record `id`.
    pub fn record(&self, space: Uuid, epoch: u32, key: &SpaceKey, id: Uuid, collection: &str, note: Uuid) -> Vec<u8> {
        let header = EnvelopeHeader { kind: Kind::Record, space_id: crypto_id(space), epoch, object_id: crypto_id(id), author_device_id: crypto_id(self.device) };
        let payload = json!({ "v": 1, "collection": collection, "id": note.to_string(), "fields": {}, "deleted": null });
        self.device_keys.seal_envelope(&header, key, &frame(payload.to_string().as_bytes()))
    }

    /// This person's device saying it added `email` to `space` with `role` (crypto.md §19).
    pub fn added(&self, space: Uuid, email: &str, role: Role) -> StatementWire {
        let statement = self.device_keys.sign_member(crypto_id(self.device), crypto_id(space), email, role, CERTIFIED_AT_MS).expect("a role below owner");
        StatementWire { device_id: self.device, at_ms: CERTIFIED_AT_MS, signature: statement.signature().as_slice().into() }
    }

    /// This person waiting for the key at `epoch` with the role the server lists, and the
    /// statement it kept, if any.
    pub fn waiting(&self, space: Uuid, epoch: u32, role: u8, added: Option<StatementWire>) -> PendingGrantWire {
        PendingGrantWire { space_id: space, user_id: self.user(), role, epoch, email: Some(self.email.clone()), added }
    }
}

/// A space at `epoch` with `people` (each still a member or not, with the role the server lists)
/// and `grants`, verified.
pub(super) fn roster(space: Uuid, epoch: u32, people: &[(&Person, bool, u8)], grants: Vec<Value>) -> VerifiedRoster {
    VerifiedRoster::verify(space, roster_wire(epoch, people, grants), &[]).expect("a roster that lists everyone once")
}

/// A space at `epoch` as the server lists it, unverified.
pub(super) fn roster_wire(epoch: u32, people: &[(&Person, bool, u8)], grants: Vec<Value>) -> RosterWire {
    let owner = people.iter().find(|(_, _, role)| *role == 3).map(|(person, _, _)| person.user()).unwrap_or_default();
    let wire = json!({
        "space": { "ownerId": owner, "epoch": epoch },
        "role": 3,
        "people": people.iter().map(|(person, member, role)| person.wire(*member, *role)).collect::<Vec<_>>(),
        "grants": grants,
        "link": null,
    });
    serde_json::from_value(wire).expect("a roster as the server lists it")
}

/// A connection to pin contacts and owners under.
pub(super) fn connection() -> ServerConnection {
    ServerConnection { url: "https://example.com".into(), server_name: "Example".into(), account_id: "me".into(), account_email: "me@example.com".into(), signed_in_at: cilica_domain::now() }
}

/// Unpadded base64url, as the server writes bytes.
fn b64(bytes: &[u8]) -> String {
    Base64UrlUnpadded::encode_string(bytes)
}
