//! Talking to a server: addresses people type, the HTTP client and the server's JSON.

mod address;
mod client;
mod wire;

pub(crate) use address::ServerAddress;
pub use client::SessionToken;
pub(crate) use client::{DeviceCode, ServerClient, TokenPoll};
