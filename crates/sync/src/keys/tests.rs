//! The keys service against a fake server that keeps state and checks signatures the way the
//! real one does (cilica-server `src/keys/keys.ts`), with in-memory databases and keychains.
//! Two or three [`Device`]s share one server, as two computers share an account.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64ct::{Base64UrlUnpadded, Encoding};
use cilica_crypto::{AccountBundle, AccountKeys, AccountPublicKeys, DeviceCertificate, PasskeySecret, RelayKey, RelayPurpose, DevicePublicKeys, EncryptionPublicKey, RecoverySecret, SigningPublicKey, SpaceEpoch, SpaceKeyGrant};
use cilica_domain::{AccountStatus, AppEvent, EncryptionStatus, EventSink, RecordingSink};
use cilica_store::Db;
use serde_json::{Value, json};
use uuid::Uuid;

use super::store::{Identity, KeyStore, SpaceKeys, crypto_id};
use super::*;
use crate::testing::{MemoryKeyVault, MemoryVault, MockServer, Reply, Request, allow_in_browser, capabilities, me};

/// The account every device signs in to.
const ACCOUNT: &str = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

// ---------- Fake server ---------- //

/// A registered device.
struct FakeDevice {
    id: Uuid,
    name: String,
    keys: DevicePublicKeys,
    signature: Vec<u8>,
    certified_at_ms: u64,
    session: Option<String>,
    revoked: bool,
    generation: u32,
}

/// A request to join.
struct FakeApproval {
    id: Uuid,
    session: String,
    device_id: Uuid,
    name: String,
    keys: DevicePublicKeys,
    status: &'static str,
    answer: Option<Value>,
}

/// A grant in the personal space.
struct FakeGrant {
    epoch: u32,
    wrapped: Vec<u8>,
    granted_by: Uuid,
    signature: Vec<u8>,
}

/// The personal space.
struct FakeSpace {
    id: Uuid,
    epoch: u32,
    grants: Vec<FakeGrant>,
    chain: Vec<(u32, Vec<u8>)>,
}

/// Everything the fake server keeps.
#[derive(Default)]
struct State {
    url: String,
    issued: u32,
    sessions: HashSet<String>,
    account: Option<AccountPublicKeys>,
    recovery: Option<Vec<u8>>,
    devices: Vec<FakeDevice>,
    approvals: Vec<FakeApproval>,
    space: Option<FakeSpace>,
    challenges: Vec<(Uuid, String, Vec<u8>)>,
    /// Rotation statements with the keys each moved from, and the generation now.
    rotations: Vec<(Vec<u8>, Vec<u8>)>,
    generation: u32,
    /// New keys sealed to each device: (device, generation, sealed).
    handoffs: Vec<(Uuid, u32, Vec<u8>)>,
    /// The account's passkeys.
    passkeys: Vec<FakePasskey>,
    /// Key relays: (id, sealed).
    relays: Vec<(Uuid, Option<Vec<u8>>)>,
    /// A passkey that unlocked was removed without a rotation.
    rotation_pending: bool,
    /// Whether the capabilities offer the passkey page.
    passkey_page: bool,
    /// When the account last started over.
    started_over_at: Option<&'static str>,
    /// Removed devices a dishonest server still lists as current.
    listed_anyway: Vec<Uuid>,
    /// How many more account rotations fail as if the server were briefly down.
    failing_rotations: u32,
}

/// One of the account's passkeys, with its certificate and wrap when it unlocks.
struct FakePasskey {
    id: String,
    credential_id: String,
    unlock: Option<(Vec<u8>, Vec<u8>)>,
}

/// The fake server and its state.
struct FakeServer {
    server: MockServer,
    state: Arc<Mutex<State>>,
}

impl FakeServer {
    /// Starts a fake server with no accounts set up.
    async fn start() -> Self {
        let state = Arc::new(Mutex::new(State::default()));
        let handler_state = Arc::clone(&state);
        let server = MockServer::start(move |request| handler_state.lock().unwrap().handle(request)).await;
        state.lock().unwrap().url = server.url.clone();
        Self { server, state }
    }

    /// The server's state, to inspect or tamper with.
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }
}

impl State {
    /// Answers one request.
    fn handle(&mut self, request: &Request) -> Reply {
        let segments: Vec<&str> = request.path.trim_start_matches('/').split('/').collect();
        let method = request.method.as_str();

        // Public routes and signing in
        match (method, segments.as_slice()) {
            ("GET", [".well-known", "cilica"]) => {
                let mut document = capabilities(1, 1);
                if self.passkey_page {
                    document["features"]["passkeyUnlock"] = json!({});
                }
                return Reply::json(200, document);
            }
            ("POST", ["api", "auth", "desktop", "token"]) => {
                self.issued += 1;
                let token = format!("token-{}", self.issued);
                self.sessions.insert(token.clone());
                return Reply::json(200, json!({ "access_token": token, "token_type": "Bearer" }));
            }
            _ => {}
        }

        // Everything else needs a live session
        let Some(token) = request.header("authorization").and_then(|h| h.strip_prefix("Bearer ")).filter(|t| self.sessions.contains(*t)).map(str::to_string) else {
            return error(401, "unauthorized", "Sign in to continue.");
        };
        let device = request.header("x-cilica-device").and_then(|d| Uuid::parse_str(d).ok());
        let bound = device.filter(|id| self.devices.iter().any(|d| d.id == *id && !d.revoked && d.session.as_deref() == Some(token.as_str())));
        let body = request.json();

        match (method, segments.as_slice()) {
            ("GET", ["api", "v1", "me"]) => {
                let mut me = me();
                me["account"]["id"] = json!(ACCOUNT);
                Reply::json(200, me)
            }
            ("POST", ["api", "auth", "sign-out"]) => {
                self.sessions.remove(&token);
                Reply::json(200, json!({ "success": true }))
            }
            ("GET", ["api", "v1", "keys"]) => Reply::json(200, self.status()),
            ("POST", ["api", "v1", "keys"]) => self.initialize(&token, &body),
            ("GET", ["api", "v1", "keys", "recovery"]) => match &self.recovery {
                Some(wrapped) => Reply::json(200, json!({ "wrapped": b64(wrapped) })),
                None => error(404, "not_found", "This account has no recovery key set up."),
            },
            ("PUT", ["api", "v1", "keys", "recovery"]) if bound.is_some() => {
                self.recovery = Some(unb64(&body["wrapped"]));
                ok()
            }
            ("POST", ["api", "v1", "devices", "recovered"]) => match self.certified(&body) {
                Some(device) => {
                    self.devices.push(FakeDevice { session: Some(token), ..device });
                    Reply::json(201, json!({ "ok": true }))
                }
                None => error(400, "bad_certificate", "This device's certificate isn't signed by the account's key."),
            },
            ("POST", ["api", "v1", "devices", "approvals"]) => {
                let id = cilica_domain::new_id();
                self.approvals.retain(|a| a.session != token);
                self.approvals.push(FakeApproval {
                    id,
                    session: token,
                    device_id: uuid(&body["id"]),
                    name: body["name"].as_str().unwrap().into(),
                    keys: device_keys(&body),
                    status: "pending",
                    answer: None,
                });
                Reply::json(201, json!({ "id": id, "expiresAt": "2999-01-01T00:00:00.000Z" }))
            }
            ("GET", ["api", "v1", "devices", "approvals"]) if bound.is_some() => {
                let approvals: Vec<Value> = self
                    .approvals
                    .iter()
                    .filter(|a| a.status == "pending")
                    .map(|a| {
                        json!({
                            "id": a.id, "deviceId": a.device_id, "name": a.name, "platform": "macos",
                            "signPk": b64(&a.keys.sign.to_bytes()), "encPk": b64(&a.keys.enc.to_bytes()),
                            "expiresAt": "2999-01-01T00:00:00.000Z", "createdAt": "2026-11-26T00:00:00.000Z",
                        })
                    })
                    .collect();
                Reply::json(200, json!({ "approvals": approvals }))
            }
            ("DELETE", ["api", "v1", "devices", "approvals", id]) => {
                self.approvals.retain(|a| !(a.id.to_string() == *id && a.session == token));
                Reply::with_header(204, "x-done", "1")
            }
            ("GET", ["api", "v1", "devices", "approvals", id, "result"]) => {
                let Some(index) = self.approvals.iter().position(|a| a.id.to_string() == *id && a.session == token) else {
                    return error(404, "not_found", "That request has ended. Start adding this device again.");
                };
                match self.approvals[index].status {
                    "approved" => Reply::json(200, self.approvals.remove(index).answer.unwrap()),
                    status => Reply::json(200, json!({ "status": status })),
                }
            }
            ("POST", ["api", "v1", "devices", "approvals", id, "approve"]) if bound.is_some() => self.approve(id, &body),
            ("POST", ["api", "v1", "devices", "approvals", id, "deny"]) if bound.is_some() => {
                if let Some(approval) = self.approvals.iter_mut().find(|a| a.id.to_string() == *id) {
                    approval.status = "denied";
                }
                ok()
            }
            ("POST", ["api", "v1", "devices", id, "challenge"]) => {
                let challenge = vec![7u8; 40];
                self.challenges.push((Uuid::parse_str(id).unwrap(), token, challenge.clone()));
                Reply::json(200, json!({ "challenge": b64(&challenge) }))
            }
            ("POST", ["api", "v1", "devices", id, "rebind"]) => self.rebind(id, &token, &body),
            ("DELETE", ["api", "v1", "devices", id]) if bound.is_some() => {
                let Some(device) = self.devices.iter_mut().find(|d| d.id.to_string() == *id && !d.revoked) else {
                    return error(404, "not_found", "That device isn't on this account.");
                };
                device.revoked = true;
                if let Some(session) = device.session.take() {
                    self.sessions.remove(&session);
                }
                ok()
            }
            ("GET", ["api", "v1", "spaces"]) if bound.is_some() => Reply::json(200, self.spaces()),
            ("POST", ["api", "v1", "spaces", _, "rotate"]) if bound.is_some() => self.rotate(&body, bound.unwrap_or_default()),
            ("POST", ["api", "v1", "keys", "rotate"]) if bound.is_some() => self.rotate_account(&body, bound.unwrap_or_default()),
            ("GET", ["api", "v1", "keys", "handoff"]) if bound.is_some() => {
                let handoff = self.handoffs.iter().filter(|(d, _, _)| Some(*d) == bound).max_by_key(|(_, g, _)| *g);
                Reply::json(200, json!({ "handoff": handoff.map(|(_, g, sealed)| json!({ "generation": g, "sealed": b64(sealed) })) }))
            }
            ("DELETE", ["api", "v1", "keys", "handoff", generation]) if bound.is_some() => {
                let generation: u32 = generation.parse().unwrap();
                self.handoffs.retain(|(d, g, _)| !(Some(*d) == bound && *g <= generation));
                Reply::with_header(204, "x-done", "1")
            }
            ("GET", ["api", "v1", "keys", "passkeys"]) => Reply::json(200, json!({ "passkeys": self.passkeys.iter().map(|p| json!({
                "id": p.id, "name": "iCloud Keychain", "credentialId": p.credential_id, "createdAt": "2026-11-26T00:00:00.000Z", "backedUp": true,
                "unlock": p.unlock.as_ref().map(|(certificate, _)| json!({ "publicKey": "", "certificate": b64(certificate), "generation": self.generation, "lastUsedAt": null })),
            })).collect::<Vec<_>>() })),
            ("DELETE", ["api", "v1", "keys", "passkeys", id]) => {
                let Some(index) = self.passkeys.iter().position(|p| p.id == *id) else {
                    return error(404, "not_found", "That passkey isn't on this account.");
                };
                let removed = self.passkeys.remove(index);
                self.rotation_pending |= removed.unlock.is_some();
                ok()
            }
            ("POST", ["api", "v1", "keys", "relays"]) => {
                let id = cilica_domain::new_id();
                self.relays.push((id, body["sealed"].as_str().map(|_| unb64(&body["sealed"]))));
                Reply::json(201, json!({ "id": id, "expiresAt": "2026-11-26T00:10:00.000Z" }))
            }
            ("PUT", ["api", "v1", "keys", "relays", id]) => match self.relays.iter_mut().find(|(r, _)| r.to_string() == *id) {
                Some((_, Some(_))) => error(409, "relay_filled", "Already filled."),
                Some((_, sealed)) => {
                    *sealed = Some(unb64(&body["sealed"]));
                    ok()
                }
                None => error(404, "not_found", "That relay has ended."),
            },
            ("GET", ["api", "v1", "keys", "relays", id]) => match self.relays.iter().find(|(r, _)| r.to_string() == *id) {
                Some((_, sealed)) => Reply::json(200, json!({ "sealed": sealed.as_ref().map(|s| b64(s)), "expiresAt": "2026-11-26T00:10:00.000Z" })),
                None => error(404, "not_found", "That relay has ended."),
            },
            ("DELETE", ["api", "v1", "keys", "relays", id]) => {
                self.relays.retain(|(r, _)| r.to_string() != *id);
                Reply::with_header(204, "x-done", "1")
            }
            _ if device.is_some() && bound.is_none() => error(403, "forbidden", "This device isn't set up for this account, or was removed. Sign in again on it."),
            _ => error(404, "not_found", "Not found."),
        }
    }

    /// `GET /api/v1/keys`.
    fn status(&self) -> Value {
        let devices: Vec<Value> = self
            .devices
            .iter()
            .filter(|d| !d.revoked || self.listed_anyway.contains(&d.id))
            .map(|d| {
                json!({
                    "id": d.id, "name": d.name, "platform": "macos",
                    "signPk": b64(&d.keys.sign.to_bytes()), "encPk": b64(&d.keys.enc.to_bytes()),
                    "certificate": b64(&d.signature), "certifiedAtMs": d.certified_at_ms, "generation": d.generation,
                    "createdAt": "2026-11-26T00:00:00.000Z", "lastSeenAt": "2026-11-26T00:00:00.000Z",
                })
            })
            .collect();
        let removed: Vec<Value> = self
            .devices
            .iter()
            .filter(|d| d.revoked && !self.listed_anyway.contains(&d.id))
            .map(|d| {
                json!({
                    "id": d.id, "name": d.name,
                    "signPk": b64(&d.keys.sign.to_bytes()), "encPk": b64(&d.keys.enc.to_bytes()),
                    "certificate": b64(&d.signature), "certifiedAtMs": d.certified_at_ms, "generation": d.generation,
                    "revokedAt": "2026-11-26T00:00:00.000Z",
                })
            })
            .collect();
        json!({
            "account": self.account.map(|a| json!({
                "signPk": b64(&a.sign.to_bytes()), "encPk": b64(&a.enc.to_bytes()), "generation": self.generation,
                "rotations": self.rotations.iter().map(|(statement, previous)| json!({ "statement": b64(statement), "previous": b64(previous) })).collect::<Vec<_>>(),
            })),
            "hasRecovery": self.recovery.is_some(),
            "passkeys": self.passkeys.iter().filter(|p| p.unlock.is_some()).count(),
            "rotationPending": self.rotation_pending,
            "startedOverAt": self.started_over_at,
            "devices": devices,
            "removedDevices": removed,
        })
    }

    /// `POST /api/v1/keys`: the certificate must verify under the posted account key.
    fn initialize(&mut self, token: &str, body: &Value) -> Reply {
        if self.account.is_some() {
            return error(409, "keys_exist", "Encryption is already set up for this account.");
        }
        let account = AccountPublicKeys {
            sign: SigningPublicKey::from_bytes(&unb64(&body["signPk"]).try_into().unwrap()).unwrap(),
            enc: EncryptionPublicKey::from_bytes(&unb64(&body["encPk"]).try_into().unwrap()).unwrap(),
        };
        self.account = Some(account);
        let Some(device) = self.certified(&body["device"]) else {
            self.account = None;
            return error(400, "bad_certificate", "This device's certificate isn't signed by the account's key.");
        };
        let grant = &body["personalSpace"]["grant"];
        self.space = Some(FakeSpace {
            id: uuid(&body["personalSpace"]["id"]),
            epoch: 0,
            grants: vec![FakeGrant { epoch: 0, wrapped: unb64(&grant["wrapped"]), granted_by: device.id, signature: unb64(&grant["signature"]) }],
            chain: Vec::new(),
        });
        self.recovery = Some(unb64(&body["recoveryWrap"]));
        self.devices.push(FakeDevice { session: Some(token.into()), ..device });
        Reply::json(201, json!({ "ok": true }))
    }

    /// `POST …/approve`: the certificate must cover exactly the keys the request came with.
    fn approve(&mut self, id: &str, body: &Value) -> Reply {
        let account = self.account.unwrap();
        let Some(approval) = self.approvals.iter_mut().find(|a| a.id.to_string() == id && a.status == "pending") else {
            return error(404, "not_found", "That request has ended. Ask the new device to try again.");
        };
        let signature = unb64(&body["certificate"]);
        let certified_at_ms = body["certifiedAtMs"].as_u64().unwrap();
        if !certificate_verifies(&account, approval.device_id, &approval.keys, certified_at_ms, &signature) {
            return error(400, "bad_certificate", "This device's certificate isn't signed by the account's key.");
        }
        approval.status = "approved";
        approval.answer = Some(json!({ "status": "approved", "sealedAccountKeys": body["sealedAccountKeys"], "certificate": body["certificate"], "certifiedAtMs": certified_at_ms }));
        let device = FakeDevice { id: approval.device_id, name: approval.name.clone(), keys: approval.keys, signature, certified_at_ms, session: Some(approval.session.clone()), revoked: false, generation: self.generation };
        self.devices.push(device);
        ok()
    }

    /// `POST …/rebind`: a challenge issued for this device and session, signed by the device.
    fn rebind(&mut self, id: &str, token: &str, body: &Value) -> Reply {
        let challenge: [u8; 40] = unb64(&body["challenge"]).try_into().unwrap();
        let signature: [u8; 64] = unb64(&body["signature"]).try_into().unwrap();
        if !self.challenges.iter().any(|(d, t, c)| d.to_string() == id && t == token && c.as_slice() == challenge) {
            return error(400, "bad_request", "That challenge has expired. Ask for a new one.");
        }
        let Some(device) = self.devices.iter_mut().find(|d| d.id.to_string() == id && !d.revoked) else {
            return error(404, "not_found", "This device was removed from the account.");
        };
        if !device.keys.verifies_rebind(crypto_id(device.id), &challenge, &signature) {
            return error(403, "forbidden", "This device couldn't prove it holds its key.");
        }
        device.session = Some(token.into());
        ok()
    }

    /// `GET /api/v1/spaces`: the newest grant.
    fn spaces(&self) -> Value {
        let space = self.space.as_ref().unwrap();
        let grant = space.grants.iter().max_by_key(|g| g.epoch).unwrap();
        json!({ "spaces": [{
            "spaceId": space.id, "epoch": grant.epoch, "role": 3, "wrapped": b64(&grant.wrapped),
            "grantedBy": grant.granted_by, "signature": b64(&grant.signature),
            "kind": "personal", "currentEpoch": space.epoch, "ownerId": ACCOUNT,
        }] })
    }

    /// `POST …/rotate`: exactly one epoch on, granted by the calling device.
    fn rotate(&mut self, body: &Value, granter: Uuid) -> Reply {
        let space = self.space.as_mut().unwrap();
        let epoch = u32::try_from(body["epoch"].as_u64().unwrap()).unwrap();
        if epoch != space.epoch + 1 {
            return error(409, "epoch_conflict", "Someone else changed this space's key at the same time. Sync and try again.");
        }
        let grant = &body["grants"][0];
        assert_eq!(grant["userId"], json!(ACCOUNT));
        space.epoch = epoch;
        space.grants.push(FakeGrant { epoch, wrapped: unb64(&grant["wrapped"]), granted_by: granter, signature: unb64(&grant["signature"]) });
        space.chain.push((epoch, unb64(&body["wrappedPrevious"])));
        ok()
    }

    /// `POST /api/v1/keys/rotate`: the statement signed by the current and new keys, a new
    /// certificate for every current device, keys for every other one, and the personal space's
    /// next epoch, as the real server checks them. Certificates and keys for removed devices are
    /// kept too, as a dishonest server would.
    fn rotate_account(&mut self, body: &Value, actor: Uuid) -> Reply {
        if self.failing_rotations > 0 {
            self.failing_rotations -= 1;
            return error(503, "unavailable", "The server is busy. Try again in a moment.");
        }
        let current = self.account.unwrap();
        let aid = crypto_id(Uuid::parse_str(ACCOUNT).unwrap());
        let Ok(statement) = cilica_crypto::AccountRotation::from_bytes(&unb64(&body["statement"])) else {
            return error(400, "bad_rotation", "Malformed.");
        };
        let Ok(next) = statement.verify(aid, &current, self.generation) else {
            return error(400, "bad_rotation", "The account's new keys aren't signed by its current keys.");
        };
        let live: Vec<Uuid> = self.devices.iter().filter(|d| !d.revoked).map(|d| d.id).collect();
        let certificates = body["devices"].as_array().unwrap();
        let handoffs = body["handoffs"].as_array().unwrap();
        let has = |list: &[Value], key: &str, id: Uuid| list.iter().any(|entry| uuid(&entry[key]) == id);
        if live.iter().any(|id| !has(certificates, "id", *id) || (*id != actor && !has(handoffs, "deviceId", *id))) {
            return error(400, "bad_rotation", "Every device on the account needs the new keys.");
        }
        for certificate in certificates {
            let id = uuid(&certificate["id"]);
            let device = self.devices.iter().find(|d| d.id == id).unwrap();
            if !certificate_verifies(&next, id, &device.keys, certificate["certifiedAtMs"].as_u64().unwrap(), &unb64(&certificate["certificate"])) {
                return error(400, "bad_certificate", "A certificate isn't signed by the new key.");
            }
        }
        // Accept: keys, certificates, handoffs, recovery, the personal space
        self.rotations.push((unb64(&body["statement"]), [current.sign.to_bytes(), current.enc.to_bytes()].concat()));
        self.generation = statement.generation();
        self.account = Some(next);
        for certificate in certificates {
            let device = self.devices.iter_mut().find(|d| d.id == uuid(&certificate["id"])).unwrap();
            device.signature = unb64(&certificate["certificate"]);
            device.certified_at_ms = certificate["certifiedAtMs"].as_u64().unwrap();
            device.generation = self.generation;
        }
        for handoff in handoffs {
            self.handoffs.push((uuid(&handoff["deviceId"]), self.generation, unb64(&handoff["sealed"])));
        }
        self.recovery = body["recoveryWrap"].as_str().map(|_| unb64(&body["recoveryWrap"]));

        // Passkeys listed keep unlocking under certificates the new key signed; the rest stop
        let kept = body["passkeys"].as_array().unwrap();
        for passkey in &mut self.passkeys {
            passkey.unlock = kept.iter().find(|k| k["id"] == json!(passkey.id)).map(|k| {
                let certificate = unb64(&k["certificate"]);
                cilica_crypto::PasskeyCertificate::verify(&certificate, aid, &passkey.credential_id, &next).expect("the new key certified the passkey");
                (certificate, unb64(&k["wrap"]))
            });
        }
        self.rotation_pending = false;
        let personal = &body["personalSpace"];
        let space = self.space.as_mut().unwrap();
        let epoch = u32::try_from(personal["epoch"].as_u64().unwrap()).unwrap();
        assert_eq!(epoch, space.epoch + 1);
        space.epoch = epoch;
        space.grants.push(FakeGrant { epoch, wrapped: unb64(&personal["grant"]["wrapped"]), granted_by: actor, signature: unb64(&personal["grant"]["signature"]) });
        space.chain.push((epoch, unb64(&personal["wrappedPrevious"])));
        Reply::json(200, json!({ "generation": self.generation }))
    }

    /// A device from a request body with its certificate, when that verifies under the
    /// account's key.
    fn certified(&self, body: &Value) -> Option<FakeDevice> {
        let device = FakeDevice {
            id: uuid(&body["id"]),
            name: body["name"].as_str()?.to_string(),
            keys: device_keys(body),
            signature: unb64(&body["certificate"]),
            certified_at_ms: body["certifiedAtMs"].as_u64()?,
            session: None,
            revoked: false,
            generation: self.generation,
        };
        certificate_verifies(&self.account?, device.id, &device.keys, device.certified_at_ms, &device.signature).then_some(device)
    }
}

/// Whether a certificate's signature verifies for exactly these fields, as the server checks it.
fn certificate_verifies(account: &AccountPublicKeys, device_id: Uuid, keys: &DevicePublicKeys, certified_at_ms: u64, signature: &[u8]) -> bool {
    let aid = crypto_id(Uuid::parse_str(ACCOUNT).unwrap());
    DeviceCertificate::verify(&certificate_bytes(aid, crypto_id(device_id), keys, certified_at_ms, signature), aid, account).is_ok()
}

/// A device's public keys from a request body.
fn device_keys(body: &Value) -> DevicePublicKeys {
    DevicePublicKeys {
        sign: SigningPublicKey::from_bytes(&unb64(&body["signPk"]).try_into().unwrap()).unwrap(),
        enc: EncryptionPublicKey::from_bytes(&unb64(&body["encPk"]).try_into().unwrap()).unwrap(),
    }
}

/// An API error reply.
fn error(status: u16, code: &str, message: &str) -> Reply {
    Reply::json(status, json!({ "error": { "code": code, "message": message, "requestId": "r" } }))
}

/// `{ ok: true }`.
fn ok() -> Reply {
    Reply::json(200, json!({ "ok": true }))
}

/// Unpadded base64url.
fn b64(bytes: &[u8]) -> String {
    Base64UrlUnpadded::encode_string(bytes)
}

/// Bytes from an unpadded base64url JSON string.
fn unb64(value: &Value) -> Vec<u8> {
    Base64UrlUnpadded::decode_vec(value.as_str().unwrap()).unwrap()
}

/// A UUID from a JSON string.
fn uuid(value: &Value) -> Uuid {
    Uuid::parse_str(value.as_str().unwrap()).unwrap()
}

// ---------- Devices ---------- //

/// One computer: its own database, keychain and services.
struct Device {
    account: Arc<Account>,
    keys: Arc<Keys>,
    db: Db,
    vault: Arc<MemoryKeyVault>,
    sessions: Arc<MemoryVault>,
    events: Arc<RecordingSink>,
}

impl Device {
    /// A computer named `name`, signed in to `server`.
    async fn signed_in(server: &FakeServer, name: &str) -> Self {
        let db = Db::open_in_memory().await.unwrap();
        let device = Self::open(db, Arc::new(MemoryKeyVault::default()), Arc::new(MemoryVault::default()), name);
        device.sign_in(server).await;
        device
    }

    /// The app on a computer with this database and keychain.
    fn open(db: Db, vault: Arc<MemoryKeyVault>, sessions: Arc<MemoryVault>, name: &str) -> Self {
        let events = Arc::new(RecordingSink::default());
        let sink: Arc<dyn EventSink> = events.clone();
        let account = Account::new(db.clone(), sessions.clone(), Arc::clone(&sink));
        let this_device = ThisDevice { name: name.into(), platform: "macos".into() };
        let timing = Timing { approvals: Duration::from_millis(30), result: Duration::from_millis(20) };
        let keys = Keys::with_timing(Arc::clone(&account), db.clone(), vault.clone(), sink, this_device, timing);
        Self { account, keys, db, vault, sessions, events }
    }

    /// The same computer after the app quit and started again: this run stops, and the next one
    /// starts from the same database, keychain and session.
    fn restarted(&self) -> Self {
        self.keys.lock_down(Phase::Off);
        Self::open(self.db.clone(), self.vault.clone(), self.sessions.clone(), &self.keys.this_device.name)
    }

    /// Signs in, playing the browser, and waits for it.
    async fn sign_in(&self, server: &FakeServer) {
        let before = self.sign_ins();
        let started = self.account.start_sign_in(&server.server.url, "Test Mac").await.unwrap();
        allow_in_browser(&started.url).await;
        for _ in 0..500 {
            if self.sign_ins() > before {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("the sign-in never finished");
    }

    /// How many sign-ins have finished.
    fn sign_ins(&self) -> usize {
        self.events.0.lock().unwrap().iter().filter(|e| matches!(e, AppEvent::SignInFinished { error: None, .. })).count()
    }

    /// Waits until the status matches.
    async fn wait_for(&self, wanted: impl Fn(&EncryptionStatus) -> bool) -> EncryptionStatus {
        for _ in 0..400 {
            let status = self.keys.status();
            if wanted(&status) {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("the status never arrived; it is {:?}", self.keys.status());
    }

    /// The keys kept in this computer's keychain.
    fn kept(&self, server: &FakeServer) -> Option<(Identity, SpaceKeys)> {
        KeyStore::new(self.vault.clone()).load(&server.server.url, Uuid::parse_str(ACCOUNT).unwrap()).unwrap()
    }

    /// Every event that carried a status or a list.
    fn events(&self) -> Vec<AppEvent> {
        self.events.0.lock().unwrap().clone()
    }
}

/// The first device on a fresh server, set up, with its recovery key.
async fn first_device(server: &FakeServer) -> (Device, String) {
    let device = Device::signed_in(server, "Studio").await;
    assert_eq!(device.keys.refresh().await.unwrap(), EncryptionStatus::NeedsSetUp);
    let recovery = device.keys.set_up().await.unwrap();
    (device, recovery.code)
}

/// A removed device grants itself the personal space's next key, sealed to `to`, and the server
/// passes it on as the newest grant.
fn plant_grant(server: &FakeServer, removed: &Identity, to: &AccountPublicKeys) {
    let mut state = server.state();
    let space = state.space.as_mut().unwrap();
    let epoch = space.epoch + 1;
    let at = SpaceEpoch::new(crypto_id(space.id), epoch);
    let grant = removed.device.grant_space_key(removed.device(), &cilica_crypto::SpaceKey::generate(), at, removed.account(), to, cilica_crypto::Role::Owner);
    space.epoch = epoch;
    space.grants.push(FakeGrant { epoch, wrapped: grant.wrapped().to_vec(), granted_by: removed.device_id, signature: grant.signature().to_vec() });
}

/// The account's private keys as the first device keeps them.
fn account_keys(device: &Device, server: &FakeServer) -> AccountKeys {
    AccountKeys::from_bytes(&device.kept(server).unwrap().0.bundle.keys.to_bytes())
}

// ---------- First device ---------- //

#[tokio::test]
async fn the_first_device_publishes_keys_the_server_accepts() {
    let server = FakeServer::start().await;
    let (device, code) = first_device(&server).await;
    assert_eq!(device.keys.status(), EncryptionStatus::Ready { recovery_key_saved: false });

    // The server registered the device: its certificate verified under the account key
    let (identity, spaces) = device.kept(&server).unwrap();
    let state = server.state();
    assert_eq!(state.account, Some(identity.bundle.keys.public_keys()));
    assert_eq!(state.devices.len(), 1);
    assert_eq!(state.devices[0].id, identity.device_id);
    assert_eq!(state.devices[0].name, "Studio");

    // The personal grant is signed by the device and opens to the cached space key
    let space = state.space.as_ref().unwrap();
    let grant = &space.grants[0];
    let encoded = [crypto_id(space.id).as_bytes().as_slice(), &0u32.to_be_bytes(), crypto_id(identity.account_id).as_bytes(), &[3], crypto_id(grant.granted_by).as_bytes(), &grant.wrapped, &grant.signature].concat();
    let (key, role) = SpaceKeyGrant::from_bytes(&encoded).unwrap().open(SpaceEpoch::new(crypto_id(space.id), 0), identity.account(), &identity.bundle.keys, &identity.device.public_keys()).unwrap();
    assert_eq!(role, cilica_crypto::Role::Owner);
    assert_eq!(*key.to_bytes(), *spaces[&space.id].key.to_bytes());

    // The recovery key shown opens the recovery wrap to the same account keys
    let opened = RecoverySecret::from_code(&code).unwrap().open_bundle(identity.account(), state.recovery.as_ref().unwrap(), &identity.bundle.keys.public_keys(), 0).unwrap();
    assert_eq!(*opened.to_bytes(), *identity.bundle.to_bytes());

    // Nothing secret went out in an event
    let secret = Base64UrlUnpadded::encode_string(identity.bundle.keys.to_bytes().as_ref());
    assert!(device.events().iter().all(|e| !format!("{e:?}").contains(&secret) && !format!("{e:?}").contains(&code)));
}

#[tokio::test]
async fn confirming_the_recovery_key_marks_it_saved() {
    let server = FakeServer::start().await;
    let (device, _) = first_device(&server).await;
    assert_eq!(device.keys.confirm_recovery_key().await.unwrap(), EncryptionStatus::Ready { recovery_key_saved: true });

    // A new one replaces the server's wrap and is unsaved until confirmed
    let old = server.state().recovery.clone();
    let code = device.keys.new_recovery_key().await.unwrap().code;
    assert_ne!(server.state().recovery, old);
    assert_eq!(device.keys.status(), EncryptionStatus::Ready { recovery_key_saved: false });
    let account = account_keys(&device, &server);
    let aid = crypto_id(Uuid::parse_str(ACCOUNT).unwrap());
    assert!(RecoverySecret::from_code(&code).unwrap().open_bundle(aid, server.state().recovery.as_ref().unwrap(), &account.public_keys(), 0).is_ok());
    assert!(device.keys.recovery_key_file(&code).await.unwrap().contains(&code));
}

// ---------- Adding a device ---------- //

#[tokio::test]
async fn a_new_device_is_approved_by_the_first() {
    let server = FakeServer::start().await;
    let (first, _) = first_device(&server).await;

    // The new device asks, and shows a pairing code
    let laptop = Device::signed_in(&server, "Laptop").await;
    assert_eq!(laptop.keys.refresh().await.unwrap(), EncryptionStatus::NeedsUnlock { has_recovery_key: true, has_passkey: false, problem: None });
    let EncryptionStatus::AwaitingApproval { pairing_code, .. } = laptop.keys.request_approval().await.unwrap() else { panic!("not waiting") };

    // The first device sees the request with the same code
    for _ in 0..200 {
        if !first.keys.approvals().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let requests = first.keys.approvals();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].name, "Laptop");
    assert_eq!(requests[0].pairing_code, pairing_code);
    assert!(first.events().iter().any(|e| matches!(e, AppEvent::DeviceApprovalsChanged { requests } if requests.len() == 1)));

    // Approving hands over the account keys, sealed to the laptop
    assert!(first.keys.approve(&requests[0].id).await.unwrap().is_empty());
    laptop.wait_for(|s| matches!(s, EncryptionStatus::Ready { recovery_key_saved: true })).await;
    assert_eq!(*account_keys(&laptop, &server).to_bytes(), *account_keys(&first, &server).to_bytes());

    // The laptop learns the personal space key right after unlocking, and both list each other
    for _ in 0..200 {
        if !laptop.kept(&server).unwrap().1.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(laptop.kept(&server).unwrap().1.len(), 1);
    let devices = laptop.keys.devices().await.unwrap();
    assert_eq!(devices.len(), 2);
    assert!(devices.iter().all(|d| d.verified));
    assert!(devices[0].this_device && devices[0].name == "Laptop");
}

#[tokio::test]
async fn a_denied_device_stays_locked_and_says_why() {
    let server = FakeServer::start().await;
    let (first, _) = first_device(&server).await;
    let laptop = Device::signed_in(&server, "Laptop").await;
    laptop.keys.refresh().await.unwrap();
    laptop.keys.request_approval().await.unwrap();

    for _ in 0..200 {
        if !first.keys.approvals().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    first.keys.deny(&first.keys.approvals()[0].id).await.unwrap();
    let status = laptop.wait_for(|s| matches!(s, EncryptionStatus::NeedsUnlock { problem: Some(_), .. })).await;
    assert_eq!(status, EncryptionStatus::NeedsUnlock { has_recovery_key: true, has_passkey: false, problem: Some(SyncError::ApprovalDenied.to_string()) });
    assert!(laptop.kept(&server).is_none());
}

#[tokio::test]
async fn cancelling_a_request_ends_it_on_the_server() {
    let server = FakeServer::start().await;
    let (first, _) = first_device(&server).await;
    let laptop = Device::signed_in(&server, "Laptop").await;
    laptop.keys.refresh().await.unwrap();
    laptop.keys.request_approval().await.unwrap();
    assert_eq!(server.state().approvals.len(), 1);

    // The other device stops being offered it
    let status = laptop.keys.cancel_approval().await.unwrap();
    assert_eq!(status, EncryptionStatus::NeedsUnlock { has_recovery_key: true, has_passkey: false, problem: None });
    assert!(server.state().approvals.is_empty());
    assert_eq!(server.server.requests().iter().filter(|r| r.method == "DELETE" && r.path.starts_with("/api/v1/devices/approvals/")).count(), 1);
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(first.keys.approvals().is_empty());
}

#[tokio::test]
async fn approved_keys_that_are_not_the_accounts_are_refused() {
    let server = FakeServer::start().await;
    let (_first, _) = first_device(&server).await;
    let laptop = Device::signed_in(&server, "Laptop").await;
    laptop.keys.refresh().await.unwrap();
    laptop.keys.request_approval().await.unwrap();

    // The server approves on its own, sealing keys of its own choosing
    let impostor = AccountKeys::generate();
    {
        let mut state = server.state();
        let approval = &mut state.approvals[0];
        let certificate = impostor.certify_device(crypto_id(Uuid::parse_str(ACCOUNT).unwrap()), crypto_id(approval.device_id), &approval.keys, 1);
        let sealed = impostor.seal_to_device(&certificate).unwrap();
        approval.status = "approved";
        approval.answer = Some(json!({ "status": "approved", "sealedAccountKeys": b64(&sealed), "certificate": b64(&certificate.signature()), "certifiedAtMs": 1 }));
    }
    let status = laptop.wait_for(|s| matches!(s, EncryptionStatus::NeedsUnlock { problem: Some(_), .. })).await;
    let EncryptionStatus::NeedsUnlock { problem: Some(problem), .. } = status else { unreachable!() };
    assert!(problem.starts_with("Cilica couldn't verify the keys"), "{problem}");
    assert!(laptop.kept(&server).is_none());
}

// ---------- Recovery ---------- //

#[tokio::test]
async fn the_recovery_key_unlocks_a_new_device() {
    let server = FakeServer::start().await;
    let (first, code) = first_device(&server).await;
    let spare = Device::signed_in(&server, "Spare").await;
    spare.keys.refresh().await.unwrap();

    // A typo is caught here; another account's key doesn't open the wrap
    assert!(matches!(spare.keys.recover("ABCD-EFGH").await, Err(SyncError::RecoveryKeyTypo)));
    let other = RecoverySecret::generate().to_code();
    assert!(matches!(spare.keys.recover(&other).await, Err(SyncError::WrongRecoveryKey)));

    // The right key, typed loosely, unlocks and registers the device
    let typed = code.to_lowercase().replace('-', " ");
    assert_eq!(spare.keys.recover(&typed).await.unwrap(), EncryptionStatus::Ready { recovery_key_saved: true });
    assert_eq!(*account_keys(&spare, &server).to_bytes(), *account_keys(&first, &server).to_bytes());
    assert_eq!(server.state().devices.len(), 2);
    assert_eq!(spare.kept(&server).unwrap().1.len(), 1);
}

// ---------- Trust ---------- //

#[tokio::test]
async fn changed_account_keys_stop_everything() {
    let server = FakeServer::start().await;
    let (first, _) = first_device(&server).await;
    let laptop = Device::signed_in(&server, "Laptop").await;
    laptop.keys.refresh().await.unwrap();

    // The server swaps in keys of its own
    server.state().account = Some(AccountKeys::generate().public_keys());
    let changed = EncryptionStatus::KeysChanged { server_name: "Test server".into() };
    assert_eq!(first.keys.refresh().await.unwrap(), changed);
    assert_eq!(laptop.keys.refresh().await.unwrap(), changed);

    // Nothing that uses keys works, and the laptop can't be talked into sending a request
    assert!(matches!(first.keys.new_recovery_key().await, Err(SyncError::KeysChanged { .. })));
    assert_eq!(laptop.keys.request_approval().await.unwrap(), changed);

    // Forgetting the keys altogether doesn't fool it either
    server.state().account = None;
    assert_eq!(laptop.keys.refresh().await.unwrap(), changed);
}

#[tokio::test]
async fn a_started_over_account_says_so_and_makes_way_for_new_keys() {
    let server = FakeServer::start().await;
    let (first, _) = first_device(&server).await;

    // The account starts over from a browser: no keys, no devices, and the server says when
    {
        let mut state = server.state();
        state.account = None;
        state.recovery = None;
        state.devices.clear();
        state.space = None;
        state.started_over_at = Some("2026-11-30T09:00:00Z");
    }
    let status = first.keys.refresh().await.unwrap();
    assert!(matches!(&status, EncryptionStatus::StartedOver { server_name, .. } if server_name == "Test server"), "{status:?}");
    assert!(matches!(first.keys.new_recovery_key().await, Err(_)));

    // Continuing forgets the old keys here and makes way for new ones
    assert_eq!(first.keys.start_fresh().await.unwrap(), EncryptionStatus::NeedsSetUp);
    assert!(first.kept(&server).is_none());
    first.keys.set_up().await.unwrap();
    assert!(matches!(first.keys.refresh().await.unwrap(), EncryptionStatus::Ready { .. }));
}

#[tokio::test]
async fn starting_fresh_does_nothing_unless_the_account_started_over() {
    let server = FakeServer::start().await;
    let (first, _) = first_device(&server).await;
    server.state().account = Some(AccountKeys::generate().public_keys());
    let changed = EncryptionStatus::KeysChanged { server_name: "Test server".into() };
    assert_eq!(first.keys.refresh().await.unwrap(), changed);
    assert_eq!(first.keys.start_fresh().await.unwrap(), changed);
    assert!(first.kept(&server).is_some());
}

// ---------- Signing in again ---------- //

#[tokio::test]
async fn signing_in_again_rebinds_the_device() {
    let server = FakeServer::start().await;
    let (device, _) = first_device(&server).await;
    let device_id = device.kept(&server).unwrap().0.device_id;

    // Sign out (the server ends the session), sign in again with a new one
    device.account.sign_out().await.unwrap();
    device.keys.account_changed(&AccountStatus::Local);
    assert_eq!(device.keys.status(), EncryptionStatus::Off);
    device.sign_in(&server).await;

    // The device proves it holds its key and is attached to the new session
    assert!(matches!(device.keys.refresh().await.unwrap(), EncryptionStatus::Ready { .. }));
    let state = server.state();
    assert_eq!(state.devices[0].session.as_deref(), Some("token-2"));
    assert_eq!(state.challenges.len(), 1);
    assert_eq!(state.challenges[0].0, device_id);
}

// ---------- Removing a device ---------- //

#[tokio::test]
async fn removing_a_device_rotates_the_account_keys_and_the_others_follow() {
    let server = FakeServer::start().await;
    let (first, code) = first_device(&server).await;
    let spare = Device::signed_in(&server, "Spare").await;
    spare.keys.refresh().await.unwrap();
    spare.keys.recover(&code).await.unwrap();
    let laptop = Device::signed_in(&server, "Laptop").await;
    laptop.keys.refresh().await.unwrap();
    laptop.keys.recover(&code).await.unwrap();
    let spare_identity = spare.kept(&server).unwrap().0;
    let old_key = first.kept(&server).unwrap().1.values().next().unwrap().key.clone();
    let old_keys = first.kept(&server).unwrap().0.bundle.keys.public_keys();
    let record_id = first.kept(&server).unwrap().0.bundle.record_key.record_id("note", "a");

    // The first device can't remove itself, but can remove the spare
    let own = first.kept(&server).unwrap().0.device_id.to_string();
    assert!(matches!(first.keys.remove_device(&own).await, Err(SyncError::ThisDevice)));
    let devices = first.keys.remove_device(&spare_identity.device_id.to_string()).await.unwrap();
    assert_eq!(devices.len(), 2);

    // The account moved to generation 1, signed by its old keys, and record ids carry on
    let (first_identity, cached) = first.kept(&server).unwrap();
    let new_keys = first_identity.bundle.keys.public_keys();
    assert_eq!(first_identity.bundle.generation, 1);
    assert_ne!(new_keys, old_keys);
    assert_eq!(first_identity.bundle.record_key.record_id("note", "a"), record_id);
    let (published, generation) = {
        let state = server.state();
        assert!(state.devices.iter().filter(|d| !d.revoked).all(|d| d.generation == 1));
        (state.account.unwrap(), state.generation)
    };
    assert_eq!((published, generation), (new_keys, 1));

    // The personal space moved to epoch 1, granted to the new keys and chained to epoch 0
    let (space_id, link) = {
        let state = server.state();
        let space = state.space.as_ref().unwrap();
        assert_eq!(space.epoch, 1);
        (space.id, space.chain[0].1.clone())
    };
    let previous = cached[&space_id].key.open_previous(SpaceEpoch::new(crypto_id(space_id), 1), &link).unwrap();
    assert_eq!(*previous.to_bytes(), *old_key.to_bytes());

    // The recovery key still works: the wrap was made again for the new keys
    let wrap = server.state().recovery.clone().unwrap();
    let opened = RecoverySecret::from_code(&code).unwrap().open_bundle(first_identity.account(), &wrap, &new_keys, 1).unwrap();
    assert_eq!(*opened.to_bytes(), *first_identity.bundle.to_bytes());

    // The laptop collects the new keys sealed to it and opens the new epoch
    assert!(matches!(laptop.keys.refresh().await.unwrap(), EncryptionStatus::Ready { .. }));
    let (laptop_identity, laptop_spaces) = laptop.kept(&server).unwrap();
    assert_eq!(laptop_identity.bundle.keys.public_keys(), new_keys);
    assert_eq!(laptop_spaces[&space_id].epoch, 1);
    assert!(server.state().handoffs.is_empty(), "collected once");

    // The removed device holds only the old keys: they open nothing new and certify nothing
    // anyone accepts
    let session = laptop.account.session().await.unwrap();
    let state_grant = server.state().space.as_ref().unwrap().grants.iter().find(|g| g.epoch == 1).map(|g| (g.wrapped.clone(), g.signature.clone(), g.granted_by)).unwrap();
    let encoded = [crypto_id(space_id).as_bytes().as_slice(), &1u32.to_be_bytes(), crypto_id(first_identity.account_id).as_bytes(), &[3], crypto_id(state_grant.2).as_bytes(), &state_grant.0, &state_grant.1].concat();
    let grant = SpaceKeyGrant::from_bytes(&encoded).unwrap();
    assert!(grant.open(SpaceEpoch::new(crypto_id(space_id), 1), spare_identity.account(), &spare_identity.bundle.keys, &first_identity.device.public_keys()).is_err());
    let forged = spare_identity.bundle.keys.certify_device(spare_identity.account(), crypto_id(Uuid::now_v7()), &cilica_crypto::DeviceKeys::generate().public_keys(), 1);
    assert!(DeviceCertificate::verify(&forged.to_bytes(), spare_identity.account(), &new_keys).is_err());
    let (_, rotation) = spare_identity.bundle.rotate(spare_identity.account());
    assert!(rotation.verify(spare_identity.account(), &new_keys, 1).is_err(), "a removed device can't rotate the account");
    drop(session);

    // The spare's session ended: it signs out, and signing in again finds it removed
    spare.keys.refresh().await.unwrap();
    assert!(matches!(spare.account.status().await.unwrap(), AccountStatus::Local));
    spare.sign_in(&server).await;
    let status = spare.keys.refresh().await.unwrap();
    assert_eq!(status, EncryptionStatus::NeedsUnlock { has_recovery_key: true, has_passkey: false, problem: Some(SyncError::DeviceRemoved.to_string()) });
    assert!(spare.kept(&server).is_none());
}

#[tokio::test]
async fn a_removed_device_still_verifies_but_is_not_listed_or_trusted_to_grant() {
    let server = FakeServer::start().await;
    let (first, code) = first_device(&server).await;
    let spare = Device::signed_in(&server, "Spare").await;
    spare.keys.refresh().await.unwrap();
    spare.keys.recover(&code).await.unwrap();
    let spare_identity = spare.kept(&server).unwrap().0;
    first.keys.remove_device(&spare_identity.device_id.to_string()).await.unwrap();

    // Settings lists only current devices; sync still knows the removed one's keys
    let listed = first.keys.devices().await.unwrap();
    assert_eq!(listed.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), ["Studio"]);
    let session = first.account.session().await.unwrap();
    let known = KeySource::devices(&*first.keys, &session).await.unwrap();
    assert_eq!(known.current.len(), 1);
    assert_eq!(known.removed.get(&spare_identity.device_id).map(|d| d.name.as_str()), Some("Spare"));
    assert_eq!(known.author(&spare_identity.device_id), Some(&spare_identity.device.public_keys()));

    // A removed device listed with a certificate that doesn't verify is left out
    server.state().devices.iter_mut().find(|d| d.id == spare_identity.device_id).unwrap().signature[0] ^= 1;
    assert!(KeySource::devices(&*first.keys, &session).await.unwrap().removed.is_empty());
    server.state().devices.iter_mut().find(|d| d.id == spare_identity.device_id).unwrap().signature[0] ^= 1;

    // The removed device grants itself a key at a new epoch, and the server passes it on
    plant_grant(&server, &spare_identity, &spare_identity.bundle.keys.public_keys());

    // A device unlocking now refuses that key
    let third = Device::signed_in(&server, "Laptop").await;
    third.keys.refresh().await.unwrap();
    assert_eq!(third.keys.recover(&code).await.unwrap(), EncryptionStatus::Ready { recovery_key_saved: true });
    assert!(third.kept(&server).unwrap().1.is_empty(), "no key from a removed device");
    let session = third.account.session().await.unwrap();
    assert!(matches!(KeySource::personal(&*third.keys, &session).await, Err(SyncError::Unverified { .. })));
}

#[tokio::test]
async fn a_rotation_leaves_out_a_removed_device_the_server_still_lists() {
    let server = FakeServer::start().await;
    let (first, code) = first_device(&server).await;
    let spare = Device::signed_in(&server, "Spare").await;
    spare.keys.refresh().await.unwrap();
    spare.keys.recover(&code).await.unwrap();
    let spare_identity = spare.kept(&server).unwrap().0;

    // The server removes the spare but goes on listing it as one of the account's devices
    server.state().listed_anyway.push(spare_identity.device_id);
    first.keys.remove_device(&spare_identity.device_id.to_string()).await.unwrap();

    // The account moved to new keys without certifying the spare again or sealing them to it
    {
        let state = server.state();
        assert_eq!(state.generation, 1);
        assert_eq!(state.devices.iter().find(|d| d.id == spare_identity.device_id).unwrap().generation, 0);
        assert!(!state.handoffs.iter().any(|(device, _, _)| *device == spare_identity.device_id));
    }

    // Listed, but not trusted: what it wrote before still opens, nothing else
    let listed = first.keys.devices().await.unwrap();
    assert!(listed.iter().any(|d| d.name == "Spare" && !d.verified));
    let session = first.account.session().await.unwrap();
    let known = KeySource::devices(&*first.keys, &session).await.unwrap();
    assert!(!known.current.contains_key(&spare_identity.device_id));
    assert_eq!(known.author(&spare_identity.device_id), Some(&spare_identity.device.public_keys()));

    // It grants the personal space's next key to the account's new public keys
    let published = server.state().account.unwrap();
    plant_grant(&server, &spare_identity, &published);

    // A device that never saw the removal refuses it: the spare's certificate is of an older
    // generation, so it can't grant anything now
    let laptop = Device::signed_in(&server, "Laptop").await;
    laptop.keys.refresh().await.unwrap();
    assert_eq!(laptop.keys.recover(&code).await.unwrap(), EncryptionStatus::Ready { recovery_key_saved: true });
    assert!(laptop.kept(&server).unwrap().1.is_empty(), "no key from a removed device");
    let session = laptop.account.session().await.unwrap();
    assert!(matches!(KeySource::personal(&*laptop.keys, &session).await, Err(SyncError::Unverified { .. })));
}

#[tokio::test]
async fn a_removed_device_is_never_trusted_again_even_before_the_keys_change() {
    let server = FakeServer::start().await;
    let (first, code) = first_device(&server).await;
    let spare = Device::signed_in(&server, "Spare").await;
    spare.keys.refresh().await.unwrap();
    spare.keys.recover(&code).await.unwrap();
    let spare_identity = spare.kept(&server).unwrap().0;

    // The rotation after the removal fails, and the server goes on listing the spare
    {
        let mut state = server.state();
        state.listed_anyway.push(spare_identity.device_id);
        state.failing_rotations = u32::MAX;
    }
    first.keys.remove_device(&spare_identity.device_id.to_string()).await.unwrap();
    assert_eq!(server.state().generation, 0);

    // Its certificate is still of the current generation; only this computer's record of the
    // removal keeps it out
    let session = first.account.session().await.unwrap();
    let known = KeySource::devices(&*first.keys, &session).await.unwrap();
    assert!(!known.current.contains_key(&spare_identity.device_id));
    assert!(first.keys.devices().await.unwrap().iter().any(|d| d.name == "Spare" && !d.verified));

    // It grants the personal space's next key to the keys it still holds: refused
    plant_grant(&server, &spare_identity, &spare_identity.bundle.keys.public_keys());
    assert!(matches!(KeySource::personal(&*first.keys, &session).await, Err(SyncError::Unverified { .. })));

    // It asks to join again under its old id: never approved
    let keys = spare_identity.device.public_keys();
    server.state().approvals.push(FakeApproval { id: Uuid::now_v7(), session: "elsewhere".into(), device_id: spare_identity.device_id, name: "Spare".into(), keys, status: "pending", answer: None });
    let request = loop {
        if let Some(request) = first.keys.approvals().into_iter().next() {
            break request;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    };
    assert!(matches!(first.keys.approve(&request.id).await, Err(SyncError::Unverified { .. })));
    assert!(server.state().approvals.iter().all(|a| a.status == "pending"));
}

#[tokio::test]
async fn a_rotation_tried_again_after_a_restart_still_leaves_out_the_removed_device() {
    let server = FakeServer::start().await;
    let (first, code) = first_device(&server).await;
    let spare = Device::signed_in(&server, "Spare").await;
    spare.keys.refresh().await.unwrap();
    spare.keys.recover(&code).await.unwrap();
    let spare_id = spare.kept(&server).unwrap().0.device_id;

    // The rotation after the removal fails, and the server goes on listing the spare
    {
        let mut state = server.state();
        state.listed_anyway.push(spare_id);
        state.failing_rotations = u32::MAX;
    }
    first.keys.remove_device(&spare_id.to_string()).await.unwrap();

    // After a restart the server answers again, and the rotation goes through without the spare
    let first = first.restarted();
    server.state().failing_rotations = 0;
    first.keys.refresh().await.unwrap();
    wait_for_generation(&server, 1).await;
    let state = server.state();
    assert_eq!(state.devices.iter().find(|d| d.id == spare_id).unwrap().generation, 0);
    assert!(!state.handoffs.iter().any(|(device, _, _)| *device == spare_id));
}

#[tokio::test]
async fn keys_for_another_account_are_not_used() {
    let server = FakeServer::start().await;
    let device = Device::signed_in(&server, "Studio").await;

    // Keys left by another account on this computer are cleared, not used
    let other = Identity { server: server.server.url.clone(), account_id: Uuid::now_v7(), device_id: Uuid::now_v7(), device: cilica_crypto::DeviceKeys::generate(), bundle: cilica_crypto::AccountBundle::first(cilica_crypto::Id::from_bytes([0; 16]), AccountKeys::generate(), None) };
    KeyStore::new(device.vault.clone()).save(&other, &SpaceKeys::new()).unwrap();
    assert_eq!(device.keys.refresh().await.unwrap(), EncryptionStatus::NeedsSetUp);
    assert!(device.vault.0.lock().unwrap().is_empty());
}

// ---------- Server-backed services ---------- //

#[tokio::test]
async fn services_get_access_only_once_this_computer_is_set_up() {
    let server = FakeServer::start().await;
    let device = Device::signed_in(&server, "Studio").await;

    // Signed in but not set up: the server would refuse this device
    assert_eq!(device.keys.refresh().await.unwrap(), EncryptionStatus::NeedsSetUp);
    assert!(matches!(device.keys.service_access().await, Err(SyncError::Locked)));

    // Set up: the server, the session and this device's id, with the token kept out of Debug
    device.keys.set_up().await.unwrap();
    let access = device.keys.service_access().await.unwrap();
    let identity = device.kept(&server).unwrap().0;
    assert_eq!(access.server_url, server.server.url);
    assert_eq!(access.device_id, identity.device_id);
    assert!(!access.token.expose().is_empty());
    assert!(!format!("{access:?}").contains(access.token.expose()));

    // Signed out: nothing
    device.account.sign_out().await.unwrap();
    assert!(matches!(device.keys.service_access().await, Err(SyncError::NotSignedIn)));
}

// ---------- Passkeys ---------- //

/// The account's id as the crypto layouts take it.
fn aid() -> cilica_crypto::Id {
    crypto_id(Uuid::parse_str(ACCOUNT).unwrap())
}

/// Adds a passkey that unlocks, as a browser does once it holds the account's bundle: certified by
/// the account key and given the bundle sealed to the key the passkey's PRF output derives.
fn add_passkey(server: &FakeServer, bundle: &AccountBundle, id: &str, prf: [u8; 32]) {
    let credential = format!("credential-{id}");
    let certificate = bundle.keys.certify_passkey(aid(), &credential, PasskeySecret::from_prf(&prf).public_key(aid()), 1);
    let wrap = bundle.wrap_for_passkey(aid(), &certificate);
    server.state().passkeys.push(FakePasskey { id: id.into(), credential_id: credential, unlock: Some((certificate.to_bytes(), wrap)) });
}

/// The relay id and secret in a page link's fragment after `#<mode>=`.
fn relay_in(url: &str, mode: &str) -> (Uuid, RelayKey) {
    let (_, fragment) = url.split_once(&format!("#{mode}=")).expect("the link names the relay");
    let (id, secret) = fragment.split_once('.').unwrap();
    let secret: [u8; 32] = Base64UrlUnpadded::decode_vec(secret).unwrap().try_into().unwrap();
    (Uuid::parse_str(id).unwrap(), RelayKey::from_bytes(&secret))
}

/// What the browser does on `/unlock#unlock=…`: touches the passkey, opens the bundle sealed to it
/// and seals that into the relay. `bundle` replaces what the passkey opens, to play a bad server.
fn browser_unlocks(server: &FakeServer, url: &str, prf: [u8; 32], bundle: Option<AccountBundle>) {
    let (relay, key) = relay_in(url, "unlock");
    let mut state = server.state();
    let bundle = bundle.unwrap_or_else(|| {
        let wrap = state.passkeys.iter().find_map(|p| p.unlock.as_ref().map(|(_, wrap)| wrap.clone())).unwrap();
        PasskeySecret::from_prf(&prf).open_bundle(aid(), &wrap, &state.account.unwrap(), state.generation).unwrap()
    });
    let sealed = key.seal_bundle(aid(), crypto_id(relay), RelayPurpose::Unlock, &bundle);
    state.relays.iter_mut().find(|(id, _)| *id == relay).expect("the relay is waiting").1 = Some(sealed);
}

/// Waits for the fake server to reach `generation`.
async fn wait_for_generation(server: &FakeServer, generation: u32) {
    for _ in 0..400 {
        if server.state().generation == generation {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("the account never reached generation {generation}");
}

#[tokio::test]
async fn a_new_device_unlocks_with_a_passkey_in_the_browser() {
    let server = FakeServer::start().await;
    server.state().passkey_page = true;
    let (first, _) = first_device(&server).await;
    add_passkey(&server, &first.kept(&server).unwrap().0.bundle, "one", [1; 32]);

    // The new device offers the passkey and opens the page with a relay waiting
    let laptop = Device::signed_in(&server, "Laptop").await;
    assert_eq!(laptop.keys.refresh().await.unwrap(), EncryptionStatus::NeedsUnlock { has_recovery_key: true, has_passkey: true, problem: None });
    let url = laptop.keys.unlock_with_passkey().await.unwrap();
    assert!(url.starts_with(&format!("{}/unlock#unlock=", server.server.url)));
    assert!(matches!(laptop.keys.status(), EncryptionStatus::AwaitingPasskey { .. }));
    assert_eq!(laptop.keys.passkey_page().as_deref().map(String::as_str), Some(url.as_str()));

    // The browser hands the keys over, and the laptop certifies and registers itself
    browser_unlocks(&server, &url, [1; 32], None);
    laptop.wait_for(|s| matches!(s, EncryptionStatus::Ready { recovery_key_saved: true })).await;
    assert_eq!(*account_keys(&laptop, &server).to_bytes(), *account_keys(&first, &server).to_bytes());
    assert_eq!(server.state().devices.len(), 2);
    assert!(server.state().relays.is_empty());

    // The relay's secret never went out in an event
    let (_, secret) = url.split_once('.').unwrap();
    let secret = secret.rsplit_once('.').map_or(secret, |(_, last)| last);
    assert!(laptop.events().iter().all(|e| !format!("{e:?}").contains(secret)));
}

#[tokio::test]
async fn the_passkey_way_needs_a_passkey_and_the_page() {
    let server = FakeServer::start().await;
    let (first, _) = first_device(&server).await;
    add_passkey(&server, &first.kept(&server).unwrap().0.bundle, "one", [1; 32]);

    // A server without the page doesn't offer it
    let laptop = Device::signed_in(&server, "Laptop").await;
    assert_eq!(laptop.keys.refresh().await.unwrap(), EncryptionStatus::NeedsUnlock { has_recovery_key: true, has_passkey: false, problem: None });
    assert!(matches!(laptop.keys.unlock_with_passkey().await, Err(SyncError::PasskeyUnavailable { .. })));
}

#[tokio::test]
async fn cancelling_the_passkey_ends_the_relay() {
    let server = FakeServer::start().await;
    server.state().passkey_page = true;
    let (first, _) = first_device(&server).await;
    add_passkey(&server, &first.kept(&server).unwrap().0.bundle, "one", [1; 32]);
    let laptop = Device::signed_in(&server, "Laptop").await;
    laptop.keys.refresh().await.unwrap();
    laptop.keys.unlock_with_passkey().await.unwrap();
    assert_eq!(server.state().relays.len(), 1);

    let status = laptop.keys.cancel_approval().await.unwrap();
    assert_eq!(status, EncryptionStatus::NeedsUnlock { has_recovery_key: true, has_passkey: true, problem: None });
    assert!(server.state().relays.is_empty());
    assert!(laptop.keys.passkey_page().is_none());
}

#[tokio::test]
async fn relayed_keys_that_are_not_the_accounts_are_refused() {
    let server = FakeServer::start().await;
    server.state().passkey_page = true;
    let (first, _) = first_device(&server).await;
    add_passkey(&server, &first.kept(&server).unwrap().0.bundle, "one", [1; 32]);
    let laptop = Device::signed_in(&server, "Laptop").await;
    laptop.keys.refresh().await.unwrap();
    let url = laptop.keys.unlock_with_passkey().await.unwrap();

    // Someone else's keys, sealed with the right relay secret, still don't unlock
    browser_unlocks(&server, &url, [1; 32], Some(AccountBundle::first(aid(), AccountKeys::generate(), None)));
    let status = laptop.wait_for(|s| matches!(s, EncryptionStatus::NeedsUnlock { problem: Some(_), .. })).await;
    let EncryptionStatus::NeedsUnlock { problem: Some(problem), .. } = status else { unreachable!() };
    assert!(problem.contains("couldn't verify"));
    assert!(laptop.kept(&server).is_none());
}

#[tokio::test]
async fn adding_a_passkey_hands_the_bundle_to_the_browser() {
    let server = FakeServer::start().await;
    server.state().passkey_page = true;
    let (first, _) = first_device(&server).await;
    let url = first.keys.add_passkey().await.unwrap();

    // Only the link's secret opens what waits in the relay, and only as an added passkey
    let (relay, key) = relay_in(&url, "add");
    let sealed = server.state().relays.iter().find(|(id, _)| *id == relay).unwrap().1.clone().unwrap();
    let expected = first.kept(&server).unwrap().0.bundle;
    let opened = key.open_bundle(aid(), crypto_id(relay), RelayPurpose::AddPasskey, &sealed, &expected.keys.public_keys(), 0).unwrap();
    assert_eq!(*opened.to_bytes(), *expected.to_bytes());
    assert!(key.open_bundle(aid(), crypto_id(relay), RelayPurpose::Unlock, &sealed, &expected.keys.public_keys(), 0).is_err());
}

#[tokio::test]
async fn removing_a_passkey_that_unlocks_rotates_and_rewraps_the_others() {
    let server = FakeServer::start().await;
    let (first, _) = first_device(&server).await;
    let bundle = first.kept(&server).unwrap().0.bundle;
    add_passkey(&server, &bundle, "a", [1; 32]);
    add_passkey(&server, &bundle, "b", [2; 32]);
    let listed = first.keys.passkeys().await.unwrap();
    assert_eq!(listed.len(), 2);
    assert!(listed.iter().all(|p| p.unlocks && p.verified));

    // Removing one moves the account on; the other opens the new keys, the removed one is gone
    let left = first.keys.remove_passkey("a").await.unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(server.state().generation, 1);
    let renewed = first.kept(&server).unwrap().0.bundle;
    let state = server.state();
    let wrap = &state.passkeys[0].unlock.as_ref().unwrap().1;
    let opened = PasskeySecret::from_prf(&[2; 32]).open_bundle(aid(), wrap, &renewed.keys.public_keys(), 1).unwrap();
    assert_eq!(*opened.to_bytes(), *renewed.to_bytes());
    assert!(!state.rotation_pending);
}

#[tokio::test]
async fn a_passkey_the_account_never_certified_is_flagged_and_never_rewrapped() {
    let server = FakeServer::start().await;
    let (first, _) = first_device(&server).await;
    add_passkey(&server, &first.kept(&server).unwrap().0.bundle, "good", [1; 32]);
    add_passkey(&server, &AccountBundle::first(aid(), AccountKeys::generate(), None), "forged", [9; 32]);

    let listed = first.keys.passkeys().await.unwrap();
    assert!(!listed.iter().find(|p| p.id == "forged").unwrap().verified);

    // A rotation gives the forged one nothing
    first.keys.remove_passkey("good").await.unwrap();
    assert!(server.state().passkeys.iter().all(|p| p.unlock.is_none()));
}

#[tokio::test]
async fn a_passkey_removed_elsewhere_rotates_at_the_next_check() {
    let server = FakeServer::start().await;
    let (first, _) = first_device(&server).await;
    add_passkey(&server, &first.kept(&server).unwrap().0.bundle, "one", [1; 32]);

    // The web editor removed it and couldn't rotate; this computer does it next time it looks
    {
        let mut state = server.state();
        state.passkeys.clear();
        state.rotation_pending = true;
    }
    first.keys.refresh().await.unwrap();
    wait_for_generation(&server, 1).await;
    assert!(!server.state().rotation_pending);
}
