//! The app's connection to a Cilica server (docs/proposals/server-plan.md): server addresses and
//! capabilities, signing in through the browser, the account and its plan, signing out. The sync
//! engine will live here too.
//!
//! No `tauri` here: the shell wires [`Account`] to commands, keeps the token in the OS keychain
//! through a [`SessionVault`], and the UI hears about changes through `cilica_domain::EventSink`.

mod account;
mod connection;
mod error;
#[cfg(test)]
mod testing;

pub use account::{Account, SessionVault, VaultError};
pub use connection::SessionToken;
pub use error::{SyncError, SyncResult};
