//! §9 Task keys: the space keys in a remote task's scope, sealed to the server's task runner.

use core::fmt;
use std::collections::BTreeMap;

use zeroize::Zeroizing;

use crate::encoding::Reader;
use crate::keys::EncryptionPublicKey;
use crate::primitives::{hpke_open, hpke_seal, random_secret, sha256, x25519_public};
use crate::{Error, Id, Result, SpaceEpoch, SpaceKey};

/// HPKE info prefix for a task key.
const CONTEXT: &[u8] = b"cilica/task-key/v1";

/// Hash prefix for a runner key id.
const KEY_ID_CONTEXT: &[u8] = b"cilica/runner-key-id/v1";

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
