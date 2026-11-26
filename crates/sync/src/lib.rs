//! The app's connection to a Cilica server (docs/proposals/server-plan.md): server addresses and
//! capabilities, signing in through the browser, the account and its plan, signing out, and the
//! account's end-to-end encryption keys and devices, and the [`SyncEngine`] that keeps notes and
//! everything that follows the person in step with the account's encrypted copy.
//!
//! No `tauri` here: the shell wires [`Account`], [`Keys`] and [`SyncEngine`] to commands, keeps the token and the
//! keys in the OS keychain through a [`SessionVault`] and a [`KeyVault`], and the UI hears about
//! changes through `cilica_domain::EventSink`.

mod account;
mod connection;
mod engine;
mod error;
mod keys;
pub mod proto;
mod sharing;
pub mod tasks;
#[cfg(test)]
mod testing;

pub use account::{Account, SessionVault, VaultError};
pub use connection::SessionToken;
pub use engine::SyncEngine;
pub use error::{SyncError, SyncResult};
pub use keys::{KeyEntry, KeyVault, Keys, ServiceAccess, ThisDevice};
pub use sharing::Sharing;
pub use tasks::{RemoteTasks, TaskResult};
