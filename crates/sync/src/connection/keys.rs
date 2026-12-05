//! The server's key directory, devices and spaces (docs/sync/server-api.md, "Keys and devices").
//!
//! Everything here is public keys, signatures and sealed values the server can't open. Bytes
//! travel as unpadded base64url. Secrets never pass through this module unsealed.

use base64ct::{Base64UrlUnpadded, Encoding};
use cilica_domain::Timestamp;
use reqwest::{Method, RequestBuilder};
use serde::de::{DeserializeOwned, IgnoredAny};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use uuid::Uuid;

use super::client::{ServerClient, SessionToken};
use crate::error::SyncResult;

// ---------- Bytes ---------- //

/// Bytes on the wire as unpadded base64url.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct Bytes(pub Vec<u8>);

impl Bytes {
    /// The bytes as a fixed-size array, or `None` when the length is wrong.
    pub fn array<const N: usize>(&self) -> Option<[u8; N]> {
        self.0.as_slice().try_into().ok()
    }
}

impl From<&[u8]> for Bytes {
    fn from(bytes: &[u8]) -> Self {
        Self(bytes.to_vec())
    }
}

impl From<Vec<u8>> for Bytes {
    fn from(bytes: Vec<u8>) -> Self {
        Self(bytes)
    }
}

impl Serialize for Bytes {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&Base64UrlUnpadded::encode_string(&self.0))
    }
}

impl<'de> Deserialize<'de> for Bytes {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        Base64UrlUnpadded::decode_vec(&text).map(Self).map_err(serde::de::Error::custom)
    }
}

// ---------- Wire types ---------- //

/// `GET /api/v1/keys`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeyStatusWire {
    pub account: Option<AccountKeysWire>,
    #[serde(default)]
    pub has_recovery: bool,
    #[serde(default)]
    pub devices: Vec<DeviceRecordWire>,
    /// Devices removed from the account, kept so what they wrote before can still be verified.
    #[serde(default)]
    pub removed_devices: Vec<RemovedDeviceWire>,
    /// How many passkeys can unlock the account (crypto.md §11).
    #[serde(default)]
    pub passkeys: u32,
    /// Whether the password unlocks the account (crypto.md §20).
    #[serde(default)]
    pub password_unlock: bool,
    /// A passkey that unlocked was removed where the keys couldn't be rotated: the next desktop
    /// device online moves the account to new keys.
    #[serde(default)]
    pub rotation_pending: bool,
    /// When the account last started over (deleted its notes and keys); a device that pinned
    /// older keys tells that from keys that changed underneath it.
    #[serde(default)]
    pub started_over_at: Option<Timestamp>,
}

/// The account's published public keys, with their generation and the rotations that led there
/// (crypto.md §15).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountKeysWire {
    pub sign_pk: Bytes,
    pub enc_pk: Bytes,
    #[serde(default)]
    pub generation: u32,
    #[serde(default)]
    pub rotations: Vec<RotationWire>,
}

/// One rotation statement and the keys it moved from (`sign_pk || enc_pk`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RotationWire {
    pub statement: Bytes,
    pub previous: Bytes,
}

impl AccountKeysWire {
    /// The rotations as `(statement, previous)` byte pairs, oldest first.
    pub fn rotation_pairs(&self) -> Vec<(Vec<u8>, Vec<u8>)> {
        self.rotations.iter().map(|rotation| (rotation.statement.0.clone(), rotation.previous.0.clone())).collect()
    }
}

/// A registered device in the key directory. `certificate` is the account's 64-byte signature.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeviceRecordWire {
    pub id: Uuid,
    pub name: String,
    pub platform: String,
    pub sign_pk: Bytes,
    pub enc_pk: Bytes,
    pub certificate: Bytes,
    pub certified_at_ms: u64,
    /// The account key generation that signed the certificate.
    #[serde(default)]
    pub generation: u32,
    pub created_at: Timestamp,
    pub last_seen_at: Timestamp,
}

/// A device removed from the account. The server refuses anything new from it; its keys are
/// listed so what it wrote while it belonged to the account still verifies. When it was removed
/// (`revokedAt`) isn't read: trust comes from signatures, never from the server's clock. It counts
/// as removed only on a `removal` that verifies (crypto.md §21).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemovedDeviceWire {
    pub id: Uuid,
    pub name: String,
    pub sign_pk: Bytes,
    pub enc_pk: Bytes,
    pub certificate: Bytes,
    pub certified_at_ms: u64,
    #[serde(default)]
    pub generation: u32,
    /// The removing device's signed statement; `None` for removals made before statements.
    #[serde(default)]
    pub removal: Option<RemovalWire>,
}

/// A device's signed statement that it removed another (crypto.md §21), as the key directory
/// lists it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemovalWire {
    pub device_id: Uuid,
    pub at_ms: u64,
    pub signature: Bytes,
}

/// `DELETE /api/v1/devices/{id}`: this device's statement that it removes that one.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoveDeviceWire {
    pub at_ms: u64,
    pub signature: Bytes,
}

/// What a listed device's certificate covers, current or removed.
pub(crate) struct ListedKeys<'a> {
    pub id: Uuid,
    pub sign_pk: &'a Bytes,
    pub enc_pk: &'a Bytes,
    pub certificate: &'a Bytes,
    pub certified_at_ms: u64,
    pub generation: u32,
}

impl DeviceRecordWire {
    /// The keys and certificate to verify.
    pub fn listed(&self) -> ListedKeys<'_> {
        ListedKeys { id: self.id, sign_pk: &self.sign_pk, enc_pk: &self.enc_pk, certificate: &self.certificate, certified_at_ms: self.certified_at_ms, generation: self.generation }
    }
}

impl RemovedDeviceWire {
    /// The keys and certificate to verify.
    pub fn listed(&self) -> ListedKeys<'_> {
        ListedKeys { id: self.id, sign_pk: &self.sign_pk, enc_pk: &self.enc_pk, certificate: &self.certificate, certified_at_ms: self.certified_at_ms, generation: self.generation }
    }
}

/// A device as it introduces itself.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeviceWire {
    pub id: Uuid,
    pub name: String,
    pub platform: String,
    pub sign_pk: Bytes,
    pub enc_pk: Bytes,
}

/// A device with its certificate (the account's signature and when it was made).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CertifiedDeviceWire {
    #[serde(flatten)]
    pub device: DeviceWire,
    pub certificate: Bytes,
    pub certified_at_ms: u64,
}

/// `POST /api/v1/keys`: everything the first device publishes.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InitializeWire {
    pub sign_pk: Bytes,
    pub enc_pk: Bytes,
    pub recovery_wrap: Bytes,
    pub recovery_version: u8,
    pub device: CertifiedDeviceWire,
    pub personal_space: PersonalSpaceWire,
}

/// The personal space and its owner grant at epoch 0.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct PersonalSpaceWire {
    pub id: Uuid,
    pub grant: SealedGrantWire,
}

/// A grant's sealed key and the granting device's signature.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct SealedGrantWire {
    pub wrapped: Bytes,
    pub signature: Bytes,
}

/// `{ wrapped }`: the recovery wrap, with its version when sent.
#[derive(Debug, Serialize, Deserialize)]
struct WrappedWire {
    wrapped: Bytes,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    version: Option<u8>,
}

/// A new certificate for a device in an account rotation.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecertifiedWire {
    pub id: Uuid,
    pub certificate: Bytes,
    pub certified_at_ms: u64,
}

/// The new bundle sealed to one device.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HandoffOutWire {
    pub device_id: Uuid,
    pub sealed: Bytes,
}

/// The personal space's next epoch in an account rotation.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NextEpochWire {
    pub epoch: u32,
    pub grant: SealedGrantWire,
    pub wrapped_previous: Bytes,
}

/// `POST /api/v1/keys/rotate` (crypto.md §15).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RotateAccountWire {
    pub statement: Bytes,
    pub devices: Vec<RecertifiedWire>,
    pub handoffs: Vec<HandoffOutWire>,
    pub recovery_wrap: Option<Bytes>,
    /// Every passkey that keeps unlocking, re-certified and re-wrapped under the new keys.
    pub passkeys: Vec<PasskeyRewrapWire>,
    /// The password's certificate and wrap under the new keys, when the password unlocks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<PasswordWrapWire>,
    pub personal_space: NextEpochWire,
}

/// A passkey's certificate and wrap under the new keys, in `RotateAccountWire`.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct PasskeyRewrapWire {
    pub id: String,
    pub certificate: Bytes,
    pub wrap: Bytes,
}

/// The password's certificate and the bundle sealed to its key: `PUT /api/v1/keys/password`, and
/// in `RotateAccountWire`. Only a device that holds the password sends an endorsement; a rotation
/// leaves the one the server keeps as it is.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct PasswordWrapWire {
    pub certificate: Bytes,
    pub wrap: Bytes,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endorsement: Option<EndorsementWire>,
}

/// The password's endorsement of the account's keys at a generation (crypto.md §20).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct EndorsementWire {
    pub generation: u32,
    pub signature: Bytes,
}

/// `GET /api/v1/keys/password`: what lets the password unlock (crypto.md §20).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PasswordUnlockWire {
    pub certificate: Bytes,
    pub wrap: Bytes,
    pub generation: u32,
    /// `None` for a password unlock set up before endorsements.
    #[serde(default)]
    pub endorsement: Option<EndorsementWire>,
}

/// `GET /api/v1/devices/current`.
#[derive(Debug, Deserialize)]
struct CurrentDeviceWire {
    #[allow(dead_code, reason = "read so a malformed answer fails; only the status matters")]
    id: Uuid,
}

/// One of the account's passkeys, from `GET /api/v1/keys/passkeys`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PasskeyWire {
    pub id: String,
    pub name: Option<String>,
    pub credential_id: String,
    pub created_at: Option<Timestamp>,
    /// Set when the passkey can unlock the account.
    pub unlock: Option<PasskeyUnlockWire>,
}

/// What lets a passkey unlock: its certified key, and when it last did.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PasskeyUnlockWire {
    pub certificate: Bytes,
    pub last_used_at: Option<Timestamp>,
}

/// `GET /api/v1/keys/passkeys`.
#[derive(Debug, Deserialize)]
struct PasskeysWire {
    passkeys: Vec<PasskeyWire>,
}

/// A key relay (crypto.md §18): `POST /api/v1/keys/relays` answers with its id.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RelayTicketWire {
    pub id: Uuid,
}

/// `GET /api/v1/keys/relays/{id}`: the sealed bundle once the other side put it there.
#[derive(Debug, Deserialize)]
pub(crate) struct RelayWire {
    pub sealed: Option<Bytes>,
}

/// `POST /api/v1/keys/relays`, filled from the start when this side sends the bundle.
#[derive(Debug, Serialize)]
struct NewRelayWire {
    #[serde(skip_serializing_if = "Option::is_none")]
    sealed: Option<Bytes>,
}

/// New keys sealed to this device, waiting.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct HandoffWire {
    pub generation: u32,
    pub sealed: Bytes,
}

/// `GET /api/v1/keys/handoff`.
#[derive(Debug, Deserialize)]
struct HandoffEnvelopeWire {
    handoff: Option<HandoffWire>,
}

/// `{ challenge }` from `POST /api/v1/devices/{id}/challenge`.
#[derive(Debug, Deserialize)]
struct ChallengeWire {
    challenge: Bytes,
}

/// `POST /api/v1/devices/{id}/rebind`.
#[derive(Debug, Serialize)]
struct RebindWire {
    challenge: Bytes,
    signature: Bytes,
}

/// A space the account belongs to, with its newest grant.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SpaceWire {
    pub space_id: Uuid,
    pub epoch: u32,
    pub role: u8,
    pub wrapped: Bytes,
    pub granted_by: Uuid,
    pub signature: Bytes,
    pub kind: String,
    pub current_epoch: u32,
    pub owner_id: String,
}

/// `GET /api/v1/spaces`.
#[derive(Debug, Deserialize)]
struct SpacesWire {
    spaces: Vec<SpaceWire>,
}

/// One link of a space's epoch chain: the previous epoch's key, encrypted under `epoch`'s.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChainLinkWire {
    pub epoch: u32,
    pub wrapped_previous: Bytes,
}

/// `GET /api/v1/spaces/{id}/chain`.
#[derive(Debug, Deserialize)]
struct ChainWire {
    chain: Vec<ChainLinkWire>,
}

/// A member's grant in a rotation.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemberGrantWire {
    pub user_id: String,
    pub role: u8,
    pub wrapped: Bytes,
    pub signature: Bytes,
}

// ---------- Caller ---------- //

/// Who is calling: the session, and for device routes this device's id (`X-Cilica-Device`).
#[derive(Clone, Copy)]
pub(crate) struct Caller<'a> {
    pub token: &'a SessionToken,
    pub device: Option<Uuid>,
}

impl<'a> Caller<'a> {
    /// A signed-in caller that isn't (yet) a registered device.
    pub fn session(token: &'a SessionToken) -> Self {
        Self { token, device: None }
    }

    /// A registered device calling as itself.
    pub fn device(token: &'a SessionToken, device: Uuid) -> Self {
        Self { token, device: Some(device) }
    }
}

// ---------- Requests ---------- //

impl ServerClient {
    /// The account's published keys, whether it has a recovery wrap, and its devices.
    pub(crate) async fn key_status(&self, caller: Caller<'_>) -> SyncResult<KeyStatusWire> {
        self.call(Method::GET, "/api/v1/keys", caller, None::<&()>).await
    }

    /// Publishes the account's keys from its first device.
    pub(crate) async fn initialize_keys(&self, caller: Caller<'_>, body: &InitializeWire) -> SyncResult<()> {
        self.call::<IgnoredAny>(Method::POST, "/api/v1/keys", caller, Some(body)).await.map(drop)
    }

    /// Answers when `caller`'s device is attached to this session; a 403 means it needs a rebind
    /// (crypto.md §12), a 404 or 403 for a removed device is settled by the key directory.
    pub(crate) async fn current_device(&self, caller: Caller<'_>) -> SyncResult<()> {
        self.call::<CurrentDeviceWire>(Method::GET, "/api/v1/devices/current", caller, None::<&()>).await.map(drop)
    }

    /// The password's certificate and wrap, or `None` when the password doesn't unlock.
    pub(crate) async fn password_unlock(&self, caller: Caller<'_>) -> SyncResult<Option<PasswordUnlockWire>> {
        match self.call(Method::GET, "/api/v1/keys/password", caller, None::<&()>).await {
            Ok(wire) => Ok(Some(wire)),
            Err(error) if error.has_status(404) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Lets the password unlock, or replaces what it unlocks with.
    pub(crate) async fn set_password_unlock(&self, caller: Caller<'_>, body: &PasswordWrapWire) -> SyncResult<()> {
        let mut request = self.http.request(Method::PUT, self.address().endpoint("/api/v1/keys/password")).bearer_auth(caller.token.expose()).json(body);
        if let Some(device) = caller.device {
            request = request.header("x-cilica-device", device.to_string());
        }
        let response = self.send(request).await?;
        if response.status().is_success() {
            return Ok(());
        }
        Err(self.failure(response).await)
    }

    /// Stops the password unlocking; the server marks the account for a rotation.
    pub(crate) async fn remove_password_unlock(&self, caller: Caller<'_>) -> SyncResult<()> {
        self.call_empty(Method::DELETE, "/api/v1/keys/password", caller).await
    }

    /// The account keys wrapped by the recovery secret.
    pub(crate) async fn recovery_wrap(&self, caller: Caller<'_>) -> SyncResult<Vec<u8>> {
        let wire: WrappedWire = self.call(Method::GET, "/api/v1/keys/recovery", caller, None::<&()>).await?;
        Ok(wire.wrapped.0)
    }

    /// Replaces the recovery wrap after a new recovery key is made.
    pub(crate) async fn replace_recovery_wrap(&self, caller: Caller<'_>, wrapped: &[u8]) -> SyncResult<()> {
        let body = WrappedWire { wrapped: wrapped.into(), version: Some(2) };
        self.call::<IgnoredAny>(Method::PUT, "/api/v1/keys/recovery", caller, Some(&body)).await.map(drop)
    }

    /// Registers a device that unlocked the account with the recovery key and certified itself.
    pub(crate) async fn register_recovered(&self, caller: Caller<'_>, device: &CertifiedDeviceWire) -> SyncResult<()> {
        self.call::<IgnoredAny>(Method::POST, "/api/v1/devices/recovered", caller, Some(device)).await.map(drop)
    }

    /// A fresh challenge for re-attaching `device` to this session.
    pub(crate) async fn rebind_challenge(&self, caller: Caller<'_>, device: Uuid) -> SyncResult<Vec<u8>> {
        let wire: ChallengeWire = self.call(Method::POST, &format!("/api/v1/devices/{device}/challenge"), caller, Some(&serde_json::json!({}))).await?;
        Ok(wire.challenge.0)
    }

    /// Re-attaches `device` to this session with its signature over the challenge.
    pub(crate) async fn rebind(&self, caller: Caller<'_>, device: Uuid, challenge: &[u8], signature: &[u8]) -> SyncResult<()> {
        let body = RebindWire { challenge: challenge.into(), signature: signature.into() };
        self.call::<IgnoredAny>(Method::POST, &format!("/api/v1/devices/{device}/rebind"), caller, Some(&body)).await.map(drop)
    }

    /// Removes a device from the account and ends its session, with the acting device's signed
    /// statement that it did.
    pub(crate) async fn remove_device(&self, caller: Caller<'_>, device: Uuid, removal: &RemoveDeviceWire) -> SyncResult<()> {
        self.call::<IgnoredAny>(Method::DELETE, &format!("/api/v1/devices/{device}"), caller, Some(removal)).await.map(drop)
    }

    /// The spaces the account belongs to, each with its newest grant.
    pub(crate) async fn spaces(&self, caller: Caller<'_>) -> SyncResult<Vec<SpaceWire>> {
        let wire: SpacesWire = self.call(Method::GET, "/api/v1/spaces", caller, None::<&()>).await?;
        Ok(wire.spaces)
    }

    /// A space's epoch chain, for reading what older keys encrypted.
    pub(crate) async fn space_chain(&self, caller: Caller<'_>, space: Uuid) -> SyncResult<Vec<ChainLinkWire>> {
        let wire: ChainWire = self.call(Method::GET, &format!("/api/v1/spaces/{space}/chain"), caller, None::<&()>).await?;
        Ok(wire.chain)
    }

    /// Moves the account to new keys after a device was removed.
    pub(crate) async fn rotate_account(&self, caller: Caller<'_>, body: &RotateAccountWire) -> SyncResult<()> {
        self.call::<IgnoredAny>(Method::POST, "/api/v1/keys/rotate", caller, Some(body)).await.map(drop)
    }

    /// The account's passkeys, and which of them unlock it.
    pub(crate) async fn passkeys(&self, caller: Caller<'_>) -> SyncResult<Vec<PasskeyWire>> {
        let wire: PasskeysWire = self.call(Method::GET, "/api/v1/keys/passkeys", caller, None::<&()>).await?;
        Ok(wire.passkeys)
    }

    /// Removes a passkey: it no longer signs in or unlocks.
    pub(crate) async fn remove_passkey(&self, caller: Caller<'_>, id: &str) -> SyncResult<()> {
        let id: String = url_segment(id);
        self.call_empty(Method::DELETE, &format!("/api/v1/keys/passkeys/{id}"), caller).await
    }

    /// Starts a key relay, filled from the start when `sealed` is given.
    pub(crate) async fn create_relay(&self, caller: Caller<'_>, sealed: Option<&[u8]>) -> SyncResult<Uuid> {
        let body = NewRelayWire { sealed: sealed.map(Into::into) };
        let wire: RelayTicketWire = self.call(Method::POST, "/api/v1/keys/relays", caller, Some(&body)).await?;
        Ok(wire.id)
    }

    /// Fills an empty relay.
    pub(crate) async fn fill_relay(&self, caller: Caller<'_>, id: Uuid, sealed: &[u8]) -> SyncResult<()> {
        let body = NewRelayWire { sealed: Some(sealed.into()) };
        self.call::<IgnoredAny>(Method::PUT, &format!("/api/v1/keys/relays/{id}"), caller, Some(&body)).await.map(drop)
    }

    /// A relay's sealed bundle, once the browser put it there.
    pub(crate) async fn relay(&self, caller: Caller<'_>, id: Uuid) -> SyncResult<RelayWire> {
        self.call(Method::GET, &format!("/api/v1/keys/relays/{id}"), caller, None::<&()>).await
    }

    /// Ends a relay. One that already ended is fine.
    pub(crate) async fn end_relay(&self, caller: Caller<'_>, id: Uuid) -> SyncResult<()> {
        match self.call_empty(Method::DELETE, &format!("/api/v1/keys/relays/{id}"), caller).await {
            Err(error) if error.has_status(404) => Ok(()),
            result => result,
        }
    }

    /// New keys sealed to this device after a rotation, if any wait.
    pub(crate) async fn handoff(&self, caller: Caller<'_>) -> SyncResult<Option<HandoffWire>> {
        let wire: HandoffEnvelopeWire = self.call(Method::GET, "/api/v1/keys/handoff", caller, None::<&()>).await?;
        Ok(wire.handoff)
    }

    /// This device stored the keys of `generation`.
    pub(crate) async fn collected_handoff(&self, caller: Caller<'_>, generation: u32) -> SyncResult<()> {
        self.call_empty(Method::DELETE, &format!("/api/v1/keys/handoff/{generation}"), caller).await
    }

    /// Sends a request with no body whose answer has none either (204).
    pub(crate) async fn call_empty(&self, method: Method, path: &str, caller: Caller<'_>) -> SyncResult<()> {
        let mut request = self.http.request(method, self.address().endpoint(path)).bearer_auth(caller.token.expose());
        if let Some(device) = caller.device {
            request = request.header("x-cilica-device", device.to_string());
        }
        let response = self.send(request).await?;
        if response.status().is_success() {
            return Ok(());
        }
        Err(self.failure(response).await)
    }

    /// Sends one JSON request as `caller` and reads the JSON answer.
    pub(crate) async fn call<T: DeserializeOwned>(&self, method: Method, path: &str, caller: Caller<'_>, body: Option<&impl Serialize>) -> SyncResult<T> {
        let mut request: RequestBuilder = self.http.request(method, self.address().endpoint(path)).bearer_auth(caller.token.expose());
        if let Some(device) = caller.device {
            request = request.header("x-cilica-device", device.to_string());
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        self.read(self.send(request).await?).await
    }
}

/// A path segment with everything but base64url characters and hyphens dropped, so an id can't
/// change the path it's put in.
fn url_segment(id: &str) -> String {
    id.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bytes_are_unpadded_base64url() {
        let json = serde_json::to_string(&Bytes(vec![0xfb, 0xff])).unwrap();
        assert_eq!(json, "\"-_8\"");
        assert_eq!(serde_json::from_str::<Bytes>(&json).unwrap(), Bytes(vec![0xfb, 0xff]));
        assert!(serde_json::from_str::<Bytes>("\"+/8=\"").is_err());
    }
}
