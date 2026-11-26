//! The app's connection to a Cilica server (docs/proposals/server-plan.md): server addresses and
//! capabilities, signing in through the browser, the account and its plan, signing out, and the
//! account's end-to-end encryption keys and devices. The sync engine will live here too.
//!
//! No `tauri` here: the shell wires [`Account`] and [`Keys`] to commands, keeps the token and the
//! keys in the OS keychain through a [`SessionVault`] and a [`KeyVault`], and the UI hears about
//! changes through `cilica_domain::EventSink`.

mod account;
mod connection;
mod error;
mod keys;
#[cfg(test)]
mod testing;

pub use account::{Account, SessionVault, VaultError};
pub use connection::SessionToken;
pub use error::{SyncError, SyncResult};
pub use keys::{KeyEntry, KeyVault, Keys, ThisDevice};
