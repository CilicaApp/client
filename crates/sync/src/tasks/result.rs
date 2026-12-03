//! What a server run hands back to its owner (crypto.md §9, Task results): the run and what it
//! proposed, as JSON, framed like every plaintext, sealed under the personal space key and signed
//! by the runner.

use std::collections::BTreeMap;

use cilica_crypto::{Envelope, RunnerIdentity, RunnerPublicIdentity, SpaceEpoch, SpaceKey};
use cilica_domain::{Id, Proposal, TaskRun};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::engine::{frame, unframe};
use crate::keys::crypto_id;

/// The result format version.
const VERSION: u32 = 1;

/// A server run's outcome for its owner.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskResult {
    pub v: u32,
    pub task_id: Id,
    /// The run as it finished (succeeded or failed, with its summary or error).
    pub run: TaskRun,
    /// What it proposed, every one pending.
    pub proposals: Vec<Proposal>,
}

impl TaskResult {
    /// A result in the current format.
    pub fn new(task_id: Id, run: TaskRun, proposals: Vec<Proposal>) -> Self {
        Self { v: VERSION, task_id, run, proposals }
    }

    /// Seals the result as the runner `runner_id` for its run, under the space key at `at`.
    pub fn seal(&self, identity: &RunnerIdentity, runner_id: Uuid, at: SpaceEpoch, key: &SpaceKey) -> Vec<u8> {
        let json = serde_json::to_vec(self).expect("a task result always serialises");
        identity.seal_result(crypto_id(runner_id), at, crypto_id(self.run.id), key, &frame(&json))
    }

    /// Opens a result the runner `runner_id` (with its pinned keys) wrote for `run_id` of `task_id`
    /// in `space_id`, with the space's keys by epoch. `None` unless the signature verifies, it
    /// decrypts, and it is the run and task it was sent as.
    pub(crate) fn open(bytes: &[u8], runner: &RunnerPublicIdentity, runner_id: Uuid, space_id: Uuid, run_id: Uuid, task_id: Uuid, keys: &BTreeMap<u32, SpaceKey>) -> Option<Self> {
        let envelope = Envelope::parse(bytes).ok()?;
        let key = keys.get(&envelope.header().epoch)?;
        let framed = runner.open_result(crypto_id(runner_id), &envelope, crypto_id(space_id), crypto_id(run_id), key).ok()?;
        let result: Self = serde_json::from_slice(&unframe(&framed)?).ok()?;
        let matches = result.v == VERSION && result.run.id == run_id && result.task_id == task_id && result.run.task_id == task_id;
        matches.then_some(result)
    }
}
