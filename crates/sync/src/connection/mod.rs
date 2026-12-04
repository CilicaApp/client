//! Talking to a server: addresses people type, the HTTP client, password sign-in, the server's
//! JSON, and the key directory's routes.

mod address;
mod client;
mod keys;
mod password;
mod sync;
mod tasks;
mod wire;

pub(crate) use address::ServerAddress;
pub use client::SessionToken;
pub(crate) use client::{ServerClient, SignInPage};
pub(crate) use keys::*;
pub(crate) use password::{CodeKind, PasswordSession, TwoFactorCookie};
pub(crate) use tasks::*;
