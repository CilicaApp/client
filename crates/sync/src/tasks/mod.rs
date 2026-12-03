//! Remote scheduled tasks (docs/proposals/server-plan.md §12): the person's tasks that the Cilica
//! server runs while every computer may be off.
//!
//! - **Handing over.** [`RemoteTasks`] (this computer's side) seals a task key to the server's
//!   task runner (crypto.md §9). The key holds the personal space's keys, so it opens every
//!   personal note: the runner reads only the task's scope, and the person is told that plainly
//!   before turning it on. The runner's published keys are pinned on first sight and a change is
//!   never followed without asking.
//! - **Running.** The runner ([`runner`]) opens the task key, pulls the personal space, keeps only
//!   what is in the task's scope in an in-memory database, and hands it to the agent. The server
//!   runs it as one process per job, so everything it read is gone when the job ends.
//! - **Results.** What the run proposed comes back as a [`TaskResult`]: sealed under the personal
//!   space key and signed by the runner, accepted from the runner for task runs only, then
//!   written here as this computer's own rows so it syncs like any run.

mod remote;
mod result;
pub mod runner;

#[cfg(test)]
mod e2e;
#[cfg(any(test, feature = "fixtures"))]
pub mod fixtures;
#[cfg(test)]
mod tests;

pub use remote::RemoteTasks;
pub use result::TaskResult;
