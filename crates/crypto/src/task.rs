//! §9 Task keys: the space keys a remote task may read, sealed to the server's task runner; the
//! runner's identity; the scope tag that binds a task key to the scope it was given for; and the
//! signed results the runner writes back for the owner.

use core::fmt;
use std::collections::BTreeMap;

use zeroize::Zeroizing;

use crate::encoding::Reader;
use crate::keys::EncryptionPublicKey;
use crate::primitives::{hkdf, hpke_open, hpke_seal, random_secret, sha256, x25519_public};
use crate::{DeviceKeys, DevicePublicKeys, Envelope, EnvelopeHeader, Error, Id, Kind, Result, SigningPublicKey, SpaceEpoch, SpaceKey};

/// HPKE info prefix for a task key.
const CONTEXT: &[u8] = b"cilica/task-key/v1";

/// Hash prefix for a runner key id.
const KEY_ID_CONTEXT: &[u8] = b"cilica/runner-key-id/v1";

/// HKDF info prefix for a scope tag.
const SCOPE_CONTEXT: &[u8] = b"cilica/task-scope/v1";

/// Length of one entry: `space_id(16) || epoch(u32) || key(32)`.
const ENTRY_LEN: usize = 16 + 4 + 32;

// ---------- Runner keys ---------- //

/// The task runner's X25519 key pair. Held only by the runner.
pub struct RunnerKeys(Zeroizing<[u8; 32]>);

impl RunnerKeys {
    /// Creates a runner key pair.
    pub fn generate() -> Self {
        Self(random_secret())
    }

    /// Restores the runner's secret.
    pub fn from_bytes(bytes: &[u8; 32]) -> Self {
        Self(Zeroizing::new(*bytes))
    }

    /// The raw secret, for the runner's sealed storage. Handle with care.
    pub fn to_bytes(&self) -> Zeroizing<[u8; 32]> {
        self.0.clone()
    }

    /// The public key the server publishes for clients to seal task keys to.
    pub fn public_key(&self) -> RunnerPublicKey {
        RunnerPublicKey(
            EncryptionPublicKey::from_bytes(&x25519_public(&self.0))
                .expect("a key derived from a secret is never low order"),
        )
    }

    /// Opens a task key sealed to this runner for `task_id`. Fails with [`Error::TaskKey`].
    pub fn open_task_key(&self, task_id: Id, sealed: &[u8]) -> Result<TaskKey> {
        let info = info(task_id, &self.public_key());
        let plaintext = hpke_open(&self.0, &info, sealed).ok_or(Error::TaskKey)?;
        TaskKey::decode(&plaintext).ok_or(Error::TaskKey)
    }
}

impl fmt::Debug for RunnerKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("RunnerKeys(..)")
    }
}

/// The task runner's published X25519 key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunnerPublicKey(EncryptionPublicKey);

impl RunnerPublicKey {
    /// Parses the runner's published key, rejecting low-order points.
    pub fn from_bytes(bytes: &[u8; 32]) -> Result<Self> {
        Ok(Self(EncryptionPublicKey::from_bytes(bytes)?))
    }

    /// The 32-byte key.
    pub fn to_bytes(&self) -> [u8; 32] {
        self.0.to_bytes()
    }

    /// The key's 8-byte id: the first 8 bytes of SHA-256(`"cilica/runner-key-id/v1"` || key).
    pub fn key_id(&self) -> [u8; 8] {
        let digest = sha256(&[KEY_ID_CONTEXT, self.0.as_bytes()]);
        let mut id = [0u8; 8];
        id.copy_from_slice(&digest[..8]);
        id
    }
}

// ---------- Runner identity ---------- //

/// The task runner's whole identity: the X25519 key task keys are sealed to, and an Ed25519 key
/// that signs the results it writes back. Serialized like device keys, as
/// `sign_seed(32) || enc_secret(32)`. Held only by the runner (sealed under the server's master
/// key at rest).
pub struct RunnerIdentity(DeviceKeys);

impl RunnerIdentity {
    /// Creates a runner identity.
    pub fn generate() -> Self {
        Self(DeviceKeys::generate())
    }

    /// Restores an identity from `sign_seed(32) || enc_secret(32)`.
    pub fn from_bytes(bytes: &[u8; 64]) -> Self {
        Self(DeviceKeys::from_bytes(bytes))
    }

    /// `sign_seed(32) || enc_secret(32)`, for the runner's sealed storage. Handle with care.
    pub fn to_bytes(&self) -> Zeroizing<[u8; 64]> {
        self.0.to_bytes()
    }

    /// The public half the server publishes.
    pub fn public(&self) -> RunnerPublicIdentity {
        let keys = self.0.public_keys();
        RunnerPublicIdentity { enc: RunnerPublicKey(keys.enc), sign: keys.sign }
    }

    /// Opens a task key sealed to this runner for `task_id`. Fails with [`Error::TaskKey`].
    pub fn open_task_key(&self, task_id: Id, sealed: &[u8]) -> Result<TaskKey> {
        RunnerKeys::from_bytes(self.0.enc_secret()).open_task_key(task_id, sealed)
    }

    /// Seals a run's result for the owner: an envelope of kind [`Kind::TaskResult`] for `run_id`
    /// in the space and epoch `at`, encrypted under that epoch's key and signed by this runner as
    /// `runner_id`.
    pub fn seal_result(&self, runner_id: Id, at: SpaceEpoch, run_id: Id, key: &SpaceKey, plaintext: &[u8]) -> Vec<u8> {
        let header = EnvelopeHeader { kind: Kind::TaskResult, space_id: at.space_id, epoch: at.epoch, object_id: run_id, author_device_id: runner_id };
        self.0.seal_envelope(&header, key, plaintext)
    }
}

impl fmt::Debug for RunnerIdentity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("RunnerIdentity(..)")
    }
}

/// The runner's published keys. Clients pin them on first sight and warn when they change.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunnerPublicIdentity {
    /// Task keys are sealed to this key.
    pub enc: RunnerPublicKey,
    /// Task results are signed with this key.
    pub sign: SigningPublicKey,
}

impl RunnerPublicIdentity {
    /// The runner key id (§9), from the encryption key.
    pub fn key_id(&self) -> [u8; 8] {
        self.enc.key_id()
    }

    /// Verifies and opens a task result: an envelope of kind [`Kind::TaskResult`] for `run_id` in
    /// `space_id`, written by this runner as `runner_id`, under `key` (the space key for the
    /// envelope's epoch, which the caller found from its header). The signature is checked before
    /// anything is decrypted. Fails with [`Error::Envelope`].
    pub fn open_result(&self, runner_id: Id, envelope: &Envelope<'_>, space_id: Id, run_id: Id, key: &SpaceKey) -> Result<Vec<u8>> {
        if envelope.header().author_device_id != runner_id {
            return Err(Error::Envelope);
        }
        let author = DevicePublicKeys { sign: self.sign, enc: self.enc.0 };
        envelope.open(Kind::TaskResult, space_id, run_id, &author, key)
    }
}

/// `"cilica/task-key/v1" || task_id || runner_key_id(8)`.
fn info(task_id: Id, runner: &RunnerPublicKey) -> Vec<u8> {
    [CONTEXT, task_id.as_bytes(), &runner.key_id()].concat()
}

// ---------- Task keys ---------- //

/// The space keys a task may read, one per space and epoch.
///
/// Sealed as `count(u32) || count × (space_id(16) || epoch(u32) || key(32))`, ordered by space
/// and epoch.
#[derive(Default, Clone)]
pub struct TaskKey {
    keys: BTreeMap<SpaceEpoch, SpaceKey>,
}

impl TaskKey {
    /// Adds the key for a space at an epoch, replacing any key already there.
    pub fn insert(&mut self, at: SpaceEpoch, key: SpaceKey) {
        self.keys.insert(at, key);
    }

    /// The key for a space at an epoch, if the task may read it.
    pub fn get(&self, at: SpaceEpoch) -> Option<&SpaceKey> {
        self.keys.get(&at)
    }

    /// Every space and epoch in scope, with its key.
    pub fn iter(&self) -> impl Iterator<Item = (SpaceEpoch, &SpaceKey)> {
        self.keys.iter().map(|(at, key)| (*at, key))
    }

    /// The newest epoch held for `space_id`, with its key.
    pub fn newest(&self, space_id: Id) -> Option<(SpaceEpoch, &SpaceKey)> {
        self.keys.iter().rev().find(|(at, _)| at.space_id == space_id).map(|(at, key)| (*at, key))
    }

    /// The scope tag for `task_id` and its scope (the task's `scope_json` bytes as the owner
    /// wrote them): `HKDF-SHA256(ikm = newest key of the first space in the task key, salt =
    /// task_id, info = "cilica/task-scope/v1" || scope)`. The owner registers it with the task
    /// key, and the runner refuses a run whose task no longer has that scope. Only holders of the
    /// space key can make or check it, so the server learns nothing from it. `None` for an empty
    /// task key.
    pub fn scope_tag(&self, task_id: Id, scope: &[u8]) -> Option<[u8; 32]> {
        let first = self.keys.keys().next()?.space_id;
        let (_, key) = self.newest(first)?;
        let info = [SCOPE_CONTEXT, scope].concat();
        Some(*hkdf(key.as_bytes(), task_id.as_bytes(), &info))
    }

    /// HPKE-seals the task key to the runner for `task_id`. Returns `enc(32) || ciphertext`.
    pub fn seal(&self, task_id: Id, runner: &RunnerPublicKey) -> Vec<u8> {
        hpke_seal(runner.0.as_bytes(), &info(task_id, runner), &self.encode())
    }

    /// The plaintext layout, in a buffer sized up front so no copy is left behind.
    fn encode(&self) -> Zeroizing<Vec<u8>> {
        let count = u32::try_from(self.keys.len()).expect("fewer than 2^32 spaces in scope");
        let mut out = Zeroizing::new(Vec::with_capacity(4 + self.keys.len() * ENTRY_LEN));
        out.extend_from_slice(&count.to_be_bytes());
        for (at, key) in &self.keys {
            out.extend_from_slice(&at.to_bytes());
            out.extend_from_slice(key.as_bytes());
        }
        out
    }

    /// Parses the plaintext layout, rejecting a wrong count or a repeated space and epoch.
    fn decode(plaintext: &[u8]) -> Option<Self> {
        let mut reader = Reader::new(plaintext);
        let count = usize::try_from(reader.u32().ok()?).ok()?;
        if plaintext.len() - 4 != count.checked_mul(ENTRY_LEN)? {
            return None;
        }
        let mut task_key = Self::default();
        for _ in 0..count {
            let at = SpaceEpoch::new(reader.id().ok()?, reader.u32().ok()?);
            let key = SpaceKey::from_bytes(&Zeroizing::new(reader.array().ok()?));
            if task_key.keys.insert(at, key).is_some() {
                return None;
            }
        }
        Some(task_key)
    }
}

impl fmt::Debug for TaskKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_list().entries(self.keys.keys()).finish()
    }
}
