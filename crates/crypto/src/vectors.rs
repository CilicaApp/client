//! Test vectors: deterministic randomness, and the JSON vectors in `tests/vectors/`.

use std::cell::RefCell;
use std::convert::Infallible;
use std::path::PathBuf;

use chacha20::ChaCha20Rng;
use rand_core::{Rng, SeedableRng, TryCryptoRng, TryRng};
use serde_json::{Value, json};

use crate::{
    AccountBundle, AccountRotation, DeviceRemoval, GuestCertificate, LinkCertificate, MemberStatement, SpaceRecordKey, email_hash, link_session_message,
    AccountKeys, AccountPublicKeys, BlobKey, CHUNK_SIZE, DeviceCertificate, DeviceKeys, Envelope,
    EnvelopeHeader, Id, Kind, LinkSecret, PasskeyCertificate, PasskeySecret, PasswordCertificate, PasswordEndorsement, PasswordSecret, RelayKey, RelayPurpose, passkey_prf_salt, REBIND_CHALLENGE_LEN, RecoverySecret, Role,
    RunnerIdentity, RunnerKeys, RunnerPublicKey, SafetyCode, SpaceEpoch, SpaceKey, SpaceKeyGrant, TaskKey,
};

// ---------- Deterministic randomness ---------- //

thread_local! {
    /// The seeded generator for this test thread, if any.
    static SEEDED: RefCell<Option<ChaCha20Rng>> = const { RefCell::new(None) };
}

/// Makes every draw on this thread come from ChaCha20 seeded with `seed`, until [`unseed`].
pub(crate) fn seed(seed: [u8; 32]) {
    SEEDED.with(|rng| *rng.borrow_mut() = Some(ChaCha20Rng::from_seed(seed)));
}

/// Returns this thread to the OS generator.
pub(crate) fn unseed() {
    SEEDED.with(|rng| *rng.borrow_mut() = None);
}

/// The test build's randomness: the seeded generator if this thread has one, else the OS.
pub(crate) fn rng() -> TestRng {
    TestRng
}

/// A handle on this thread's test randomness.
pub(crate) struct TestRng;

impl TryRng for TestRng {
    type Error = Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Infallible> {
        let mut bytes = [0u8; 4];
        self.try_fill_bytes(&mut bytes)?;
        Ok(u32::from_le_bytes(bytes))
    }

    fn try_next_u64(&mut self) -> Result<u64, Infallible> {
        let mut bytes = [0u8; 8];
        self.try_fill_bytes(&mut bytes)?;
        Ok(u64::from_le_bytes(bytes))
    }

    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Infallible> {
        SEEDED.with(|seeded| match seeded.borrow_mut().as_mut() {
            Some(rng) => rng.fill_bytes(dst),
            None => getrandom::fill(dst).expect("the OS provides randomness"),
        });
        Ok(())
    }
}

impl TryCryptoRng for TestRng {}

// ---------- Vectors ---------- //

/// Set to regenerate the files in `tests/vectors/` instead of checking them.
const UPDATE_ENV: &str = "CILICA_UPDATE_VECTORS";

/// Every vector file, embedded so the check also runs where there's no file system.
const FILES: &[(&str, &str)] = &[
    (
        "device_certificate",
        include_str!("../tests/vectors/device_certificate.json"),
    ),
    (
        "account_keys_to_device",
        include_str!("../tests/vectors/account_keys_to_device.json"),
    ),
    ("recovery", include_str!("../tests/vectors/recovery.json")),
    (
        "space_key_grant",
        include_str!("../tests/vectors/space_key_grant.json"),
    ),
    (
        "epoch_chain",
        include_str!("../tests/vectors/epoch_chain.json"),
    ),
    ("link", include_str!("../tests/vectors/link.json")),
    ("envelope", include_str!("../tests/vectors/envelope.json")),
    ("blob", include_str!("../tests/vectors/blob.json")),
    ("task_key", include_str!("../tests/vectors/task_key.json")),
    (
        "task_result",
        include_str!("../tests/vectors/task_result.json"),
    ),
    (
        "safety_code",
        include_str!("../tests/vectors/safety_code.json"),
    ),
    (
        "device_rebind",
        include_str!("../tests/vectors/device_rebind.json"),
    ),
    ("record_id", include_str!("../tests/vectors/record_id.json")),
    ("account_bundle", include_str!("../tests/vectors/account_bundle.json")),
    ("account_rotation", include_str!("../tests/vectors/account_rotation.json")),
    ("recovery_v2", include_str!("../tests/vectors/recovery_v2.json")),
    ("space_record_id", include_str!("../tests/vectors/space_record_id.json")),
    ("link_identity", include_str!("../tests/vectors/link_identity.json")),
    ("passkey", include_str!("../tests/vectors/passkey.json")),
    ("relay", include_str!("../tests/vectors/relay.json")),
    ("password", include_str!("../tests/vectors/password.json")),
    ("password_endorsed", include_str!("../tests/vectors/password_endorsed.json")),
    ("member_statement", include_str!("../tests/vectors/member_statement.json")),
    ("device_removal", include_str!("../tests/vectors/device_removal.json")),
];

/// Regenerating every vector with the same seeds gives the committed bytes, and every
/// committed vector opens to its plaintext through the public API.
#[test]
fn vectors_match_and_open() {
    // Regenerate, or compare against the committed files
    let update = std::env::var_os(UPDATE_ENV).is_some();
    for (name, committed) in FILES {
        let generated = format!("{:#}\n", generate(name));
        if update {
            let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join(format!("tests/vectors/{name}.json"));
            std::fs::write(path, &generated).expect("write vector");
        } else {
            assert_eq!(
                &generated, committed,
                "{name}.json differs; a layout change needs a new version (set {UPDATE_ENV} only for new vectors)"
            );
        }
    }

    // Open what's committed, as another implementation would
    if !update {
        for (name, committed) in FILES {
            check(name, &serde_json::from_str(committed).expect("valid JSON"));
        }
    }
}

// ---------- Fixed inputs ---------- //

/// A fixed identifier filled with `byte`.
fn id(byte: u8) -> Id {
    Id::from_bytes([byte; 16])
}

/// The plaintext pattern for large blob vectors: byte `i` is `i % 251`.
fn pattern(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i % 251) as u8).collect()
}

/// Lowercase hex.
fn hex(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(bytes)
}

/// Bytes from a hex field of a vector.
fn bytes(vector: &Value, field: &str) -> Vec<u8> {
    hex::decode(vector[field].as_str().expect("hex field")).expect("valid hex")
}

/// A fixed-size array from a hex field of a vector.
fn array<const N: usize>(vector: &Value, field: &str) -> [u8; N] {
    bytes(vector, field).try_into().expect("field length")
}

/// A 16-byte id from a hex field of a vector.
fn id_field(vector: &Value, field: &str) -> Id {
    Id::from_bytes(array(vector, field))
}

/// A `u32` field of a vector.
fn u32_field(vector: &Value, field: &str) -> u32 {
    u32::try_from(vector[field].as_u64().expect("number field")).expect("u32 field")
}

/// Account keys from their 64-byte hex field.
fn account_keys(vector: &Value, field: &str) -> AccountKeys {
    AccountKeys::from_bytes(&array(vector, field))
}

// ---------- Generation ---------- //

/// Generates one vector file's contents from fixed inputs and randomness seeded with
/// SHA-256 of the file's name.
fn generate(name: &str) -> Value {
    seed(crate::primitives::sha256(&[name.as_bytes()]));
    let vector = match name {
        "device_certificate" => {
            let account = AccountKeys::generate();
            let device = DeviceKeys::generate();
            let cert =
                account.certify_device(id(1), id(2), &device.public_keys(), 1_700_000_000_000);
            json!({
                "account_keys": hex(*account.to_bytes()),
                "account_id": hex(id(1).as_bytes()),
                "device_keys": hex(*device.to_bytes()),
                "device_id": hex(id(2).as_bytes()),
                "created_at_ms": 1_700_000_000_000u64,
                "certificate": hex(cert.to_bytes()),
            })
        }
        "account_keys_to_device" => {
            let account = AccountKeys::generate();
            let device = DeviceKeys::generate();
            let cert = account.certify_device(id(1), id(2), &device.public_keys(), 0);
            json!({
                "account_keys": hex(*account.to_bytes()),
                "account_id": hex(id(1).as_bytes()),
                "device_keys": hex(*device.to_bytes()),
                "device_id": hex(id(2).as_bytes()),
                "sealed": hex(account.seal_to_device(&cert).expect("own certificate")),
            })
        }
        "recovery" => {
            let account = AccountKeys::generate();
            let secret = RecoverySecret::generate();
            json!({
                "account_keys": hex(*account.to_bytes()),
                "account_id": hex(id(1).as_bytes()),
                "recovery_code": secret.to_code().as_str(),
                "wrap": hex(account.wrap_for_recovery(id(1), &secret)),
            })
        }
        "space_key_grant" => {
            let granter = DeviceKeys::generate();
            let member = AccountKeys::generate();
            let key = SpaceKey::generate();
            let at = SpaceEpoch::new(id(3), 7);
            let grant = granter.grant_space_key(
                id(2),
                &key,
                at,
                id(1),
                &member.public_keys(),
                Role::Editor,
            );
            json!({
                "granter_device_keys": hex(*granter.to_bytes()),
                "granter_device_id": hex(id(2).as_bytes()),
                "member_account_keys": hex(*member.to_bytes()),
                "member_account_id": hex(id(1).as_bytes()),
                "space_id": hex(id(3).as_bytes()),
                "epoch": 7,
                "role": Role::Editor as u8,
                "space_key": hex(*key.to_bytes()),
                "grant": hex(grant.to_bytes()),
            })
        }
        "epoch_chain" => {
            let previous = SpaceKey::generate();
            let current = SpaceKey::generate();
            let at = SpaceEpoch::new(id(3), 8);
            json!({
                "space_id": hex(id(3).as_bytes()),
                "epoch": 8,
                "key": hex(*current.to_bytes()),
                "previous_key": hex(*previous.to_bytes()),
                "link": hex(current.chain_previous(at, &previous)),
            })
        }
        "link" => {
            let secret = LinkSecret::generate();
            let key = SpaceKey::generate();
            let at = SpaceEpoch::new(id(3), 2);
            json!({
                "link_secret_fragment": secret.to_fragment().as_str(),
                "space_id": hex(id(3).as_bytes()),
                "epoch": 2,
                "link_id": hex(id(4).as_bytes()),
                "space_key": hex(*key.to_bytes()),
                "wrap": hex(secret.wrap_space_key(at, id(4), &key)),
            })
        }
        "envelope" => {
            let device = DeviceKeys::generate();
            let key = SpaceKey::generate();
            let header = EnvelopeHeader {
                kind: Kind::DocumentUpdate,
                space_id: id(3),
                epoch: 5,
                object_id: id(5),
                author_device_id: id(2),
            };
            let plaintext = b"Notes from Tuesday's call";
            json!({
                "device_keys": hex(*device.to_bytes()),
                "kind": Kind::DocumentUpdate as u8,
                "space_id": hex(id(3).as_bytes()),
                "epoch": 5,
                "object_id": hex(id(5).as_bytes()),
                "author_device_id": hex(id(2).as_bytes()),
                "space_key": hex(*key.to_bytes()),
                "plaintext": hex(plaintext),
                "envelope": hex(device.seal_envelope(&header, &key, plaintext)),
            })
        }
        "blob" => {
            let key = BlobKey::generate();
            let small = |plaintext: &[u8]| {
                json!({
                    "plaintext": hex(plaintext),
                    "ciphertext": hex(key.seal(id(6), plaintext).expect("small blob")),
                })
            };
            let large = |len: usize| {
                let ciphertext = key.seal(id(6), &pattern(len)).expect("small blob");
                json!({
                    "plaintext_pattern_len": len,
                    "ciphertext_len": ciphertext.len(),
                    "ciphertext_head": hex(&ciphertext[..64]),
                    "ciphertext_sha256": hex(crate::primitives::sha256(&[&ciphertext])),
                })
            };
            json!({
                "blob_key": hex(*key.to_bytes()),
                "blob_id": hex(id(6).as_bytes()),
                "chunk_size": CHUNK_SIZE,
                "small": [small(b""), small(b"hello")],
                "large": [large(CHUNK_SIZE), large(2 * CHUNK_SIZE + 100)],
            })
        }
        "task_key" => {
            let runner = RunnerKeys::generate();
            let mut task_key = TaskKey::default();
            let entries = [
                (SpaceEpoch::new(id(3), 1), SpaceKey::generate()),
                (SpaceEpoch::new(id(7), 0), SpaceKey::generate()),
            ];
            for (at, key) in &entries {
                task_key.insert(*at, key.clone());
            }
            json!({
                "runner_secret": hex(*runner.to_bytes()),
                "runner_public_key": hex(runner.public_key().to_bytes()),
                "runner_key_id": hex(runner.public_key().key_id()),
                "task_id": hex(id(8).as_bytes()),
                "entries": entries.iter().map(|(at, key)| json!({
                    "space_id": hex(at.space_id.as_bytes()),
                    "epoch": at.epoch,
                    "key": hex(*key.to_bytes()),
                })).collect::<Vec<_>>(),
                "sealed": hex(task_key.seal(id(8), &runner.public_key())),
            })
        }
        "task_result" => {
            let runner = RunnerIdentity::generate();
            let public = runner.public();
            let at = SpaceEpoch::new(id(3), 2);
            let key = SpaceKey::generate();
            let mut task_key = TaskKey::default();
            task_key.insert(SpaceEpoch::new(id(3), 1), SpaceKey::generate());
            task_key.insert(at, key.clone());
            let scope = br#"{"type":"category","category_id":"019a7c3e-5b1d-7c2a-9f00-1234567890ab"}"#;
            let plaintext = br#"{"v":1}"#;
            json!({
                "runner_identity": hex(*runner.to_bytes()),
                "runner_id": hex(id(4).as_bytes()),
                "runner_enc_pk": hex(public.enc.to_bytes()),
                "runner_sign_pk": hex(public.sign.to_bytes()),
                "runner_key_id": hex(public.key_id()),
                "task_id": hex(id(8).as_bytes()),
                "task_key_entries": task_key.iter().map(|(at, key)| json!({
                    "space_id": hex(at.space_id.as_bytes()),
                    "epoch": at.epoch,
                    "key": hex(*key.to_bytes()),
                })).collect::<Vec<_>>(),
                "scope": String::from_utf8(scope.to_vec()).unwrap(),
                "scope_tag": hex(task_key.scope_tag(id(8), scope).unwrap()),
                "run_id": hex(id(9).as_bytes()),
                "space_id": hex(at.space_id.as_bytes()),
                "epoch": at.epoch,
                "plaintext": hex(plaintext),
                "sealed": hex(runner.seal_result(id(4), at, id(9), &key, plaintext)),
            })
        }
        "safety_code" => {
            let a = AccountKeys::generate().public_keys();
            let b = AccountKeys::generate().public_keys();
            json!({
                "a_account_id": hex(id(1).as_bytes()),
                "a_sign_pk": hex(a.sign.to_bytes()),
                "a_enc_pk": hex(a.enc.to_bytes()),
                "b_account_id": hex(id(9).as_bytes()),
                "b_sign_pk": hex(b.sign.to_bytes()),
                "b_enc_pk": hex(b.enc.to_bytes()),
                "code": SafetyCode::new(id(1), &a, id(9), &b).to_string(),
            })
        }
        "device_rebind" => {
            let device = DeviceKeys::generate();
            let mut challenge = [0u8; REBIND_CHALLENGE_LEN];
            challenge[..8].copy_from_slice(&1_700_000_000_000u64.to_be_bytes());
            challenge[8..].fill(0x5a);
            json!({
                "device_keys": hex(*device.to_bytes()),
                "device_id": hex(id(2).as_bytes()),
                "challenge": hex(challenge),
                "signature": hex(device.sign_rebind(id(2), &challenge)),
            })
        }
        "record_id" => {
            let account = AccountKeys::generate();
            json!({
                "account_keys": hex(*account.to_bytes()),
                "account_id": hex(id(1).as_bytes()),
                "collection": "note",
                "local_id": "019a7c3e-5b1d-7c2a-9f00-1234567890ab",
                "record_id": hex(account.record_id(id(1), "note", "019a7c3e-5b1d-7c2a-9f00-1234567890ab").as_bytes()),
            })
        }
        "account_bundle" => {
            let secret = RecoverySecret::generate();
            let bundle = AccountBundle::first(id(1), AccountKeys::generate(), Some(secret.public_key(id(1))));
            let device = DeviceKeys::generate();
            let cert = bundle.keys.certify_device(id(1), id(2), &device.public_keys(), 1_700_000_000_000);
            json!({
                "account_id": hex(id(1).as_bytes()),
                "device_id": hex(id(2).as_bytes()),
                "device_keys": hex(*device.to_bytes()),
                "bundle": hex(&*bundle.to_bytes()),
                "certificate": hex(cert.to_bytes()),
                "sealed": hex(bundle.seal_to_device(&cert).expect("certified")),
            })
        }
        "account_rotation" => {
            let first = AccountBundle::first(id(1), AccountKeys::generate(), None);
            let (next, statement) = first.rotate(id(1));
            json!({
                "account_id": hex(id(1).as_bytes()),
                "previous_keys": hex(*first.keys.to_bytes()),
                "next_bundle": hex(&*next.to_bytes()),
                "statement": hex(statement.to_bytes()),
            })
        }
        "recovery_v2" => {
            let secret = RecoverySecret::generate();
            let first = AccountBundle::first(id(1), AccountKeys::generate(), Some(secret.public_key(id(1))));
            let (next, _) = first.rotate(id(1));
            json!({
                "account_id": hex(id(1).as_bytes()),
                "recovery_code": secret.to_code().as_str(),
                "recovery_pk": hex(secret.public_key(id(1)).to_bytes()),
                "bundle": hex(&*next.to_bytes()),
                "wrap": hex(next.wrap_for_recovery(id(1)).expect("knows the recovery key")),
            })
        }
        "space_record_id" => {
            let key = SpaceKey::generate();
            json!({
                "space_id": hex(id(3).as_bytes()),
                "epoch_zero_key": hex(*key.to_bytes()),
                "collection": "note",
                "local_id": "019a7c3e-5b1d-7c2a-9f00-1234567890ab",
                "record_id": hex(SpaceRecordKey::derive(id(3), &key).record_id(id(3), "note", "019a7c3e-5b1d-7c2a-9f00-1234567890ab").as_bytes()),
            })
        }
        "passkey" => {
            let prf = PasskeySecret::from_prf(&[7; 32]);
            let bundle = AccountBundle::first(id(1), AccountKeys::generate(), None);
            let credential = "S2V5LWJvdW5kIGNyZWRlbnRpYWw";
            let cert = bundle.keys.certify_passkey(id(1), credential, prf.public_key(id(1)), 1_700_000_000_000);
            json!({
                "account_id": hex(id(1).as_bytes()),
                "prf_salt": hex(passkey_prf_salt()),
                "prf_output": hex([7u8; 32]),
                "credential_id": credential,
                "passkey_pk": hex(prf.public_key(id(1)).to_bytes()),
                "certificate": hex(cert.to_bytes()),
                "bundle": hex(&*bundle.to_bytes()),
                "wrap": hex(bundle.wrap_for_passkey(id(1), &cert)),
            })
        }
        "password" => {
            // Set up before endorsements: the legacy key, which unlocks without one
            let secret = PasswordSecret::from_export_key(&[5; 64]).expect("64 bytes");
            let bundle = AccountBundle::first(id(1), AccountKeys::generate(), None);
            let cert = bundle.keys.certify_password(id(1), secret.legacy_public_key(id(1)), 1_700_000_000_000);
            json!({
                "account_id": hex(id(1).as_bytes()),
                "export_key": hex([5u8; 64]),
                "password_pk": hex(secret.legacy_public_key(id(1)).to_bytes()),
                "certificate": hex(cert.to_bytes()),
                "bundle": hex(&*bundle.to_bytes()),
                "wrap": hex(bundle.wrap_for_password(id(1), &cert)),
            })
        }
        "password_endorsed" => {
            let secret = PasswordSecret::from_export_key(&[5; 64]).expect("64 bytes");
            let bundle = AccountBundle::first(id(1), AccountKeys::generate(), None);
            let cert = bundle.keys.certify_password(id(1), secret.public_key(id(1)), 1_700_000_000_000);
            let endorsement = secret.endorse(id(1), &bundle.keys.public_keys(), bundle.generation);
            json!({
                "account_id": hex(id(1).as_bytes()),
                "export_key": hex([5u8; 64]),
                "password_pk": hex(secret.public_key(id(1)).to_bytes()),
                "certificate": hex(cert.to_bytes()),
                "bundle": hex(&*bundle.to_bytes()),
                "wrap": hex(bundle.wrap_for_password(id(1), &cert)),
                "endorsement_generation": endorsement.generation,
                "endorsement": hex(endorsement.signature),
            })
        }
        "relay" => {
            let key = RelayKey::generate();
            let bundle = AccountBundle::first(id(1), AccountKeys::generate(), None);
            json!({
                "account_id": hex(id(1).as_bytes()),
                "relay_id": hex(id(9).as_bytes()),
                "relay_key": hex(*key.to_bytes()),
                "bundle": hex(&*bundle.to_bytes()),
                "unlock": hex(key.seal_bundle(id(1), id(9), RelayPurpose::Unlock, &bundle)),
                "add_passkey": hex(key.seal_bundle(id(1), id(9), RelayPurpose::AddPasskey, &bundle)),
            })
        }
        "link_identity" => {
            let owner = DeviceKeys::generate();
            let secret = LinkSecret::generate();
            let key = SpaceKey::generate();
            let link = secret.signing_key(id(3));
            let guest = DeviceKeys::generate();
            json!({
                "space_id": hex(id(3).as_bytes()),
                "link_id": hex(id(4).as_bytes()),
                "epoch": 2,
                "link_secret_fragment": secret.to_fragment().as_str(),
                "owner_device_id": hex(id(2).as_bytes()),
                "owner_device_keys": hex(*owner.to_bytes()),
                "link_sign_pk": hex(link.public_key().to_bytes()),
                "link_certificate": hex(owner.certify_link(id(2), id(3), id(4), Role::Editor, &link.public_key()).to_bytes()),
                "guest_id": hex(id(7).as_bytes()),
                "guest_keys": hex(*guest.to_bytes()),
                "guest_certificate": hex(link.certify_guest(id(3), id(4), id(7), &guest.public_keys().sign, 1_700_000_000_000).to_bytes()),
                "challenge": hex([9u8; 40]),
                "session_signature": hex(link.sign_session(id(4), &[9u8; 40])),
                "space_key": hex(*key.to_bytes()),
                "sealed_secret": hex(secret.seal_for_members(SpaceEpoch::new(id(3), 2), id(4), &key)),
            })
        }
        "member_statement" => {
            let owner = DeviceKeys::generate();
            let email = " Sam.Lee@Example.com ";
            let statement = owner.sign_member(id(2), id(3), email, Role::Editor, 1_700_000_000_000).expect("editors can be added");
            json!({
                "space_id": hex(id(3).as_bytes()),
                "email": email,
                "email_hash": hex(email_hash(email)),
                "role": Role::Editor as u8,
                "signer_device_id": hex(id(2).as_bytes()),
                "signer_device_keys": hex(*owner.to_bytes()),
                "signed_at_ms": statement.signed_at_ms(),
                "signature": hex(statement.signature()),
            })
        }
        "device_removal" => {
            let signer = DeviceKeys::generate();
            let removal = signer.sign_removal(id(2), id(1), id(3), 1_700_000_000_000);
            json!({
                "account_id": hex(id(1).as_bytes()),
                "device_id": hex(id(3).as_bytes()),
                "signer_device_id": hex(id(2).as_bytes()),
                "signer_device_keys": hex(*signer.to_bytes()),
                "signed_at_ms": removal.signed_at_ms(),
                "signature": hex(removal.signature()),
            })
        }
        other => panic!("no generator for {other}"),
    };
    unseed();
    vector
}

// ---------- Checking ---------- //

/// Opens a committed vector with the public API and checks it against its inputs.
fn check(name: &str, v: &Value) {
    match name {
        "device_certificate" => {
            let account = account_keys(v, "account_keys").public_keys();
            let cert = DeviceCertificate::verify(
                &bytes(v, "certificate"),
                id_field(v, "account_id"),
                &account,
            )
            .expect("certificate verifies");
            let device = DeviceKeys::from_bytes(&array(v, "device_keys"));
            assert_eq!(cert.keys(), &device.public_keys());
            assert_eq!(cert.device_id(), id_field(v, "device_id"));
            assert_eq!(cert.created_at_ms(), v["created_at_ms"].as_u64().unwrap());
        }
        "account_keys_to_device" => {
            let expected = account_keys(v, "account_keys");
            let device = DeviceKeys::from_bytes(&array(v, "device_keys"));
            let opened = device
                .open_account_keys(
                    id_field(v, "account_id"),
                    id_field(v, "device_id"),
                    &bytes(v, "sealed"),
                    &expected.public_keys(),
                )
                .expect("account keys open");
            assert_eq!(*opened.to_bytes(), *expected.to_bytes());
        }
        "recovery" => {
            let expected = account_keys(v, "account_keys");
            let secret = RecoverySecret::from_code(v["recovery_code"].as_str().unwrap())
                .expect("code parses");
            let opened = secret
                .open_account_keys(
                    id_field(v, "account_id"),
                    &bytes(v, "wrap"),
                    &expected.public_keys(),
                )
                .expect("recovery opens");
            assert_eq!(*opened.to_bytes(), *expected.to_bytes());
        }
        "space_key_grant" => {
            let granter = DeviceKeys::from_bytes(&array(v, "granter_device_keys")).public_keys();
            let member = account_keys(v, "member_account_keys");
            let grant = SpaceKeyGrant::from_bytes(&bytes(v, "grant")).expect("grant parses");
            assert_eq!(grant.granter_device_id(), id_field(v, "granter_device_id"));
            let at = SpaceEpoch::new(id_field(v, "space_id"), u32_field(v, "epoch"));
            let (key, role) = grant
                .open(at, id_field(v, "member_account_id"), &member, &granter)
                .expect("grant opens");
            assert_eq!(*key.to_bytes(), array::<32>(v, "space_key"));
            assert_eq!(role as u8, v["role"].as_u64().unwrap() as u8);
        }
        "epoch_chain" => {
            let key = SpaceKey::from_bytes(&array(v, "key"));
            let at = SpaceEpoch::new(id_field(v, "space_id"), u32_field(v, "epoch"));
            let previous = key
                .open_previous(at, &bytes(v, "link"))
                .expect("chain opens");
            assert_eq!(*previous.to_bytes(), array::<32>(v, "previous_key"));
        }
        "link" => {
            let secret = LinkSecret::from_fragment(v["link_secret_fragment"].as_str().unwrap())
                .expect("fragment parses");
            let at = SpaceEpoch::new(id_field(v, "space_id"), u32_field(v, "epoch"));
            let key = secret
                .open_space_key(at, id_field(v, "link_id"), &bytes(v, "wrap"))
                .expect("link opens");
            assert_eq!(*key.to_bytes(), array::<32>(v, "space_key"));
        }
        "envelope" => {
            let author = DeviceKeys::from_bytes(&array(v, "device_keys")).public_keys();
            let sealed = bytes(v, "envelope");
            let envelope = Envelope::parse(&sealed).expect("envelope parses");
            assert_eq!(envelope.header().epoch, u32_field(v, "epoch"));
            assert_eq!(
                envelope.header().author_device_id,
                id_field(v, "author_device_id")
            );
            let key = SpaceKey::from_bytes(&array(v, "space_key"));
            let plaintext = envelope
                .open(
                    Kind::DocumentUpdate,
                    id_field(v, "space_id"),
                    id_field(v, "object_id"),
                    &author,
                    &key,
                )
                .expect("envelope opens");
            assert_eq!(plaintext, bytes(v, "plaintext"));
        }
        "blob" => {
            let key = BlobKey::from_bytes(&array(v, "blob_key"));
            let blob_id = id_field(v, "blob_id");
            for case in v["small"].as_array().unwrap() {
                let opened = key
                    .open(blob_id, &bytes(case, "ciphertext"))
                    .expect("blob opens");
                assert_eq!(opened, bytes(case, "plaintext"));
            }
        }
        "task_key" => {
            let runner = RunnerKeys::from_bytes(&array(v, "runner_secret"));
            let published = RunnerPublicKey::from_bytes(&array(v, "runner_public_key")).unwrap();
            assert_eq!(runner.public_key(), published);
            assert_eq!(published.key_id(), array::<8>(v, "runner_key_id"));
            let task_key = runner
                .open_task_key(id_field(v, "task_id"), &bytes(v, "sealed"))
                .expect("task key opens");
            let entries = v["entries"].as_array().unwrap();
            assert_eq!(task_key.iter().count(), entries.len());
            for entry in entries {
                let at = SpaceEpoch::new(id_field(entry, "space_id"), u32_field(entry, "epoch"));
                assert_eq!(
                    *task_key.get(at).expect("entry present").to_bytes(),
                    array::<32>(entry, "key")
                );
            }
        }
        "task_result" => {
            let runner = RunnerIdentity::from_bytes(&array(v, "runner_identity"));
            let public = runner.public();
            assert_eq!(public.enc.to_bytes(), array::<32>(v, "runner_enc_pk"));
            assert_eq!(public.sign.to_bytes(), array::<32>(v, "runner_sign_pk"));
            assert_eq!(public.key_id(), array::<8>(v, "runner_key_id"));
            let mut task_key = TaskKey::default();
            for entry in v["task_key_entries"].as_array().unwrap() {
                let at = SpaceEpoch::new(id_field(entry, "space_id"), u32_field(entry, "epoch"));
                task_key.insert(at, SpaceKey::from_bytes(&zeroize::Zeroizing::new(array(entry, "key"))));
            }
            let scope = v["scope"].as_str().unwrap().as_bytes();
            assert_eq!(task_key.scope_tag(id_field(v, "task_id"), scope).unwrap(), array::<32>(v, "scope_tag"));
            let space = id_field(v, "space_id");
            let sealed = bytes(v, "sealed");
            let envelope = Envelope::parse(&sealed).expect("result parses");
            let at = SpaceEpoch::new(space, envelope.header().epoch);
            let key = task_key.get(at).expect("key for the result's epoch");
            let opened = public
                .open_result(id_field(v, "runner_id"), &envelope, space, id_field(v, "run_id"), key)
                .expect("result opens");
            assert_eq!(opened, bytes(v, "plaintext"));
        }
        "safety_code" => {
            let keys = |side: &str| AccountPublicKeys {
                sign: crate::SigningPublicKey::from_bytes(&array(v, &format!("{side}_sign_pk")))
                    .unwrap(),
                enc: crate::EncryptionPublicKey::from_bytes(&array(v, &format!("{side}_enc_pk")))
                    .unwrap(),
            };
            let (a_id, b_id) = (id_field(v, "a_account_id"), id_field(v, "b_account_id"));
            let code = v["code"].as_str().unwrap();
            assert_eq!(
                SafetyCode::new(a_id, &keys("a"), b_id, &keys("b")).to_string(),
                code
            );
            assert_eq!(
                SafetyCode::new(b_id, &keys("b"), a_id, &keys("a")).to_string(),
                code
            );
        }
        "device_rebind" => {
            let device = DeviceKeys::from_bytes(&array(v, "device_keys")).public_keys();
            assert!(device.verifies_rebind(
                id_field(v, "device_id"),
                &array(v, "challenge"),
                &array(v, "signature"),
            ));
        }
        "record_id" => {
            let account = AccountKeys::from_bytes(&array(v, "account_keys"));
            let id = account.record_id(
                id_field(v, "account_id"),
                v["collection"].as_str().unwrap(),
                v["local_id"].as_str().unwrap(),
            );
            assert_eq!(hex(id.as_bytes()), v["record_id"].as_str().unwrap());
        }
        "account_bundle" => {
            let bundle = AccountBundle::from_bytes(&bytes(v, "bundle")).expect("bundle parses");
            let device = DeviceKeys::from_bytes(&array(v, "device_keys"));
            let opened = device
                .open_account_bundle(id_field(v, "account_id"), id_field(v, "device_id"), &bytes(v, "sealed"), &bundle.keys.public_keys(), 0)
                .expect("bundle opens");
            assert_eq!(hex(&*opened.to_bytes()), v["bundle"].as_str().unwrap());
            DeviceCertificate::verify(&bytes(v, "certificate"), id_field(v, "account_id"), &bundle.keys.public_keys()).expect("certificate verifies");
        }
        "account_rotation" => {
            let previous = account_keys(v, "previous_keys").public_keys();
            let next = AccountBundle::from_bytes(&bytes(v, "next_bundle")).expect("bundle parses");
            let statement = AccountRotation::from_bytes(&bytes(v, "statement")).expect("statement parses");
            assert_eq!(statement.verify(id_field(v, "account_id"), &previous, 0).expect("statement verifies"), next.keys.public_keys());
            assert_eq!(statement.generation(), 1);
        }
        "recovery_v2" => {
            let secret = RecoverySecret::from_code(v["recovery_code"].as_str().unwrap()).expect("code parses");
            let account = id_field(v, "account_id");
            assert_eq!(hex(secret.public_key(account).to_bytes()), v["recovery_pk"].as_str().unwrap());
            let bundle = AccountBundle::from_bytes(&bytes(v, "bundle")).expect("bundle parses");
            let opened = secret.open_bundle(account, &bytes(v, "wrap"), &bundle.keys.public_keys(), bundle.generation).expect("wrap opens");
            assert_eq!(hex(&*opened.to_bytes()), v["bundle"].as_str().unwrap());
        }
        "space_record_id" => {
            let key = SpaceRecordKey::derive(id_field(v, "space_id"), &SpaceKey::from_bytes(&array(v, "epoch_zero_key")));
            let record = key.record_id(id_field(v, "space_id"), v["collection"].as_str().unwrap(), v["local_id"].as_str().unwrap());
            assert_eq!(hex(record.as_bytes()), v["record_id"].as_str().unwrap());
        }
        "passkey" => {
            let account = id_field(v, "account_id");
            assert_eq!(hex(passkey_prf_salt()), v["prf_salt"].as_str().unwrap());
            let prf = PasskeySecret::from_prf(&array(v, "prf_output"));
            assert_eq!(hex(prf.public_key(account).to_bytes()), v["passkey_pk"].as_str().unwrap());
            let bundle = AccountBundle::from_bytes(&bytes(v, "bundle")).expect("bundle parses");
            let expected = bundle.keys.public_keys();
            let cert = PasskeyCertificate::verify(&bytes(v, "certificate"), account, v["credential_id"].as_str().unwrap(), &expected).expect("certificate verifies");
            assert_eq!(cert.public_key(), prf.public_key(account));
            let opened = prf.open_bundle(account, &bytes(v, "wrap"), &expected, bundle.generation).expect("wrap opens");
            assert_eq!(hex(&*opened.to_bytes()), v["bundle"].as_str().unwrap());
        }
        "password" => {
            let account = id_field(v, "account_id");
            let secret = PasswordSecret::from_export_key(&bytes(v, "export_key")).expect("64 bytes");
            assert_eq!(hex(secret.legacy_public_key(account).to_bytes()), v["password_pk"].as_str().unwrap());
            let bundle = AccountBundle::from_bytes(&bytes(v, "bundle")).expect("bundle parses");
            let expected = bundle.keys.public_keys();
            let cert = PasswordCertificate::verify(&bytes(v, "certificate"), account, &expected).expect("certificate verifies");
            let opened = secret.open_bundle(account, &cert, &bytes(v, "wrap"), &expected, bundle.generation, None).expect("wrap opens");
            assert_eq!(hex(&*opened.bundle.to_bytes()), v["bundle"].as_str().unwrap());
            assert!(!opened.current);
        }
        "password_endorsed" => {
            let account = id_field(v, "account_id");
            let secret = PasswordSecret::from_export_key(&bytes(v, "export_key")).expect("64 bytes");
            assert_eq!(hex(secret.public_key(account).to_bytes()), v["password_pk"].as_str().unwrap());
            let bundle = AccountBundle::from_bytes(&bytes(v, "bundle")).expect("bundle parses");
            let expected = bundle.keys.public_keys();
            let cert = PasswordCertificate::verify(&bytes(v, "certificate"), account, &expected).expect("certificate verifies");
            let endorsement = PasswordEndorsement { generation: v["endorsement_generation"].as_u64().unwrap() as u32, signature: array(v, "endorsement") };
            assert_eq!(secret.endorse(account, &expected, endorsement.generation), endorsement);
            let opened = secret.open_bundle(account, &cert, &bytes(v, "wrap"), &expected, bundle.generation, Some((&endorsement, &expected))).expect("wrap opens");
            assert_eq!(hex(&*opened.bundle.to_bytes()), v["bundle"].as_str().unwrap());
            assert!(opened.current);
            assert_eq!(secret.open_bundle(account, &cert, &bytes(v, "wrap"), &expected, bundle.generation, None).unwrap_err(), crate::Error::PasswordEndorsement);
        }
        "relay" => {
            let (account, relay) = (id_field(v, "account_id"), id_field(v, "relay_id"));
            let key = RelayKey::from_bytes(&array(v, "relay_key"));
            let bundle = AccountBundle::from_bytes(&bytes(v, "bundle")).expect("bundle parses");
            for (field, purpose) in [("unlock", RelayPurpose::Unlock), ("add_passkey", RelayPurpose::AddPasskey)] {
                let opened = key.open_bundle(account, relay, purpose, &bytes(v, field), &bundle.keys.public_keys(), bundle.generation).expect("relay opens");
                assert_eq!(hex(&*opened.to_bytes()), v["bundle"].as_str().unwrap());
            }
        }
        "link_identity" => {
            let (space, link_id) = (id_field(v, "space_id"), id_field(v, "link_id"));
            let secret = LinkSecret::from_fragment(v["link_secret_fragment"].as_str().unwrap()).expect("fragment parses");
            assert_eq!(hex(secret.signing_key(space).public_key().to_bytes()), v["link_sign_pk"].as_str().unwrap());
            let owner = DeviceKeys::from_bytes(&array(v, "owner_device_keys")).public_keys();
            let cert = LinkCertificate::from_bytes(&bytes(v, "link_certificate")).expect("link certificate parses");
            let (role, link_key) = cert.verify(space, &owner).expect("link certificate verifies");
            assert_eq!(role, Role::Editor);
            let guest = GuestCertificate::from_bytes(&bytes(v, "guest_certificate")).expect("guest certificate parses");
            let guest_key = guest.verify(space, link_id, &link_key).expect("guest certificate verifies");
            assert_eq!(guest_key, DeviceKeys::from_bytes(&array(v, "guest_keys")).public_keys().sign);
            assert!(link_key.verifies(&link_session_message(link_id, &bytes(v, "challenge")), &array(v, "session_signature")));
            let at = SpaceEpoch::new(space, u32_field(v, "epoch"));
            let opened = LinkSecret::open_for_member(at, link_id, &SpaceKey::from_bytes(&array(v, "space_key")), &bytes(v, "sealed_secret")).expect("sealed secret opens");
            assert_eq!(*opened.to_fragment(), *secret.to_fragment());
        }
        "member_statement" => {
            let email = v["email"].as_str().unwrap();
            assert_eq!(hex(email_hash(email)), v["email_hash"].as_str().unwrap());
            assert_eq!(hex(email_hash("sam.lee@example.com")), v["email_hash"].as_str().unwrap());
            let role = Role::from_byte(u8::try_from(v["role"].as_u64().unwrap()).unwrap()).unwrap();
            let statement = MemberStatement::new(id_field(v, "space_id"), email, role, id_field(v, "signer_device_id"), v["signed_at_ms"].as_u64().unwrap(), array(v, "signature")).expect("statement parses");
            statement.verify(&DeviceKeys::from_bytes(&array(v, "signer_device_keys")).public_keys().sign).expect("statement verifies");
        }
        "device_removal" => {
            let removal = DeviceRemoval::new(id_field(v, "account_id"), id_field(v, "device_id"), id_field(v, "signer_device_id"), v["signed_at_ms"].as_u64().unwrap(), array(v, "signature"));
            removal.verify(&DeviceKeys::from_bytes(&array(v, "signer_device_keys")).public_keys().sign).expect("removal verifies");
        }
        other => panic!("no checker for {other}"),
    }
}
