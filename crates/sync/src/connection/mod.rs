//! Talking to a server: addresses people type, the HTTP client, the server's JSON, and the key
//! directory's routes.

mod address;
mod client;
mod keys;
mod sync;
mod tasks;
mod wire;

pub(crate) use address::ServerAddress;
pub use client::SessionToken;
pub(crate) use client::{DeviceCode, ServerClient, TokenPoll};
pub(crate) use keys::*;
pub(crate) use tasks::*;
