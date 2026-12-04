//! §20 The client side of OPAQUE (RFC 9807), the password protocol the server signs people in
//! with. The password never leaves the device: the server learns only that whoever is signing in
//! knows it, and the client gets a 64-byte export key the server never sees, which
//! [`crate::PasswordSecret`] turns into the key the account's bundle is sealed to.
//!
//! The suite must match the server's (`@serenity-kit/opaque`) byte for byte: Ristretto255 for the
//! OPRF and the key exchange, triple Diffie-Hellman with SHA-512, and Argon2id (t = 3,
//! m = 64 MiB, p = 4, an all-zero 16-byte salt) as the key stretching function, with no custom
//! identifiers. Messages are opaque-ke's serialization; callers base64url them for the wire.

use core::fmt;

use opaque_ke::argon2::{Algorithm, Argon2, Params, Version};
use opaque_ke::errors::InternalError;
use opaque_ke::generic_array::{ArrayLength, GenericArray};
use opaque_ke::ksf::Ksf;
use opaque_ke::{
    ClientLogin, ClientLoginFinishParameters, ClientRegistration,
    ClientRegistrationFinishParameters, CredentialResponse, Identifiers, RegistrationResponse,
};
use zeroize::Zeroizing;

use crate::primitives::rng;
use crate::{Error, PasswordSecret, Result};

// ---------- Suite ---------- //

/// Argon2id's cost: three passes over 64 MiB with four lanes (RFC 9106 §4, the second
/// recommendation, which the server's library calls "memory-constrained").
const ARGON2_T_COST: u32 = 3;
const ARGON2_M_COST_KIB: u32 = 1 << 16;
const ARGON2_P_COST: u32 = 4;

/// The OPAQUE cipher suite shared with the server.
struct Suite;

impl opaque_ke::CipherSuite for Suite {
    type OprfCs = opaque_ke::Ristretto255;
    type KeyExchange = opaque_ke::TripleDh<opaque_ke::Ristretto255, sha2_010::Sha512>;
    type Ksf = Stretch;
}

/// Argon2id with the suite's fixed cost, as the key stretching function. `Default` is how
/// opaque-ke builds it, so the cost lives here rather than at every call.
struct Stretch(Argon2<'static>);

impl Default for Stretch {
    fn default() -> Self {
        let params = Params::new(ARGON2_M_COST_KIB, ARGON2_T_COST, ARGON2_P_COST, None)
            .expect("the suite's Argon2 cost is valid");
        Self(Argon2::new(Algorithm::Argon2id, Version::V0x13, params))
    }
}

impl Ksf for Stretch {
    fn hash<L: ArrayLength<u8>>(
        &self,
        input: GenericArray<u8, L>,
    ) -> core::result::Result<GenericArray<u8, L>, InternalError> {
        self.0.hash(input)
    }
}

/// opaque-ke draws randomness through `rand_core` 0.6's traits; this hands it the crate's own
/// CSPRNG (the seeded one in tests, so vectors stay reproducible).
struct SuiteRng<R>(R);

impl<R: rand_core::CryptoRng> opaque_ke::rand::RngCore for SuiteRng<R> {
    fn next_u32(&mut self) -> u32 {
        self.0.next_u32()
    }

    fn next_u64(&mut self) -> u64 {
        self.0.next_u64()
    }

    fn fill_bytes(&mut self, dest: &mut [u8]) {
        self.0.fill_bytes(dest);
    }

    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> core::result::Result<(), opaque_ke::rand::Error> {
        self.0.fill_bytes(dest);
        Ok(())
    }
}

impl<R: rand_core::CryptoRng> opaque_ke::rand::CryptoRng for SuiteRng<R> {}

/// No custom identifiers: both sides default to the public keys, as the server does.
fn identifiers() -> Identifiers<'static> {
    Identifiers {
        client: None,
        server: None,
    }
}

// ---------- Registration ---------- //

/// A password being registered: the client's half between asking the server to evaluate the
/// blinded password and sending back the record it stores. Used by clients that set passwords;
/// the app itself only signs in, but the crate keeps both halves so they're tested together.
pub struct PasswordRegistration {
    state: ClientRegistration<Suite>,
    password: Zeroizing<Vec<u8>>,
}

impl PasswordRegistration {
    /// Starts registering `password`. Returns the state to keep and the registration request to
    /// send to the server.
    pub fn start(password: &str) -> Result<(Self, Vec<u8>)> {
        let password = Zeroizing::new(password.as_bytes().to_vec());
        let started = ClientRegistration::<Suite>::start(&mut SuiteRng(rng()), &password)
            .map_err(|_| Error::Password)?;
        let request = started.message.serialize().to_vec();
        Ok((
            Self {
                state: started.state,
                password,
            },
            request,
        ))
    }

    /// Finishes with the server's registration response. Returns the record the server stores
    /// and the password's secret, which is what a later sign-in with the same password returns.
    pub fn finish(self, response: &[u8]) -> Result<(Vec<u8>, PasswordSecret)> {
        // Parse the server's answer and run the password through the stretch
        let response =
            RegistrationResponse::<Suite>::deserialize(response).map_err(|_| Error::Malformed)?;
        let stretch = Stretch::default();
        let finished = self
            .state
            .finish(
                &mut SuiteRng(rng()),
                &self.password,
                response,
                ClientRegistrationFinishParameters::new(identifiers(), Some(&stretch)),
            )
            .map_err(|_| Error::Password)?;

        // The record goes to the server; the export key stays here
        let record = finished.message.serialize().to_vec();
        Ok((record, PasswordSecret::from_export_key(&finished.export_key)?))
    }
}

impl fmt::Debug for PasswordRegistration {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PasswordRegistration(..)")
    }
}

// ---------- Sign in ---------- //

/// A password sign-in in progress: the client's half between the server's login response and
/// the finalization it checks.
pub struct PasswordLogin {
    state: ClientLogin<Suite>,
    password: Zeroizing<Vec<u8>>,
}

impl PasswordLogin {
    /// Starts signing in with `password`. Returns the state to keep and the login request to
    /// send to the server.
    pub fn start(password: &str) -> Result<(Self, Vec<u8>)> {
        let password = Zeroizing::new(password.as_bytes().to_vec());
        let started = ClientLogin::<Suite>::start(&mut SuiteRng(rng()), &password)
            .map_err(|_| Error::Password)?;
        let request = started.message.serialize().to_vec();
        Ok((
            Self {
                state: started.state,
                password,
            },
            request,
        ))
    }

    /// The sign-in's state between its two halves, for a caller that can't keep it in memory
    /// across the round trip (the web build's core keeps nothing between calls). It holds the
    /// blinding secret: keep it zeroized and give it back only with the same password.
    pub fn to_state(&self) -> Zeroizing<Vec<u8>> {
        Zeroizing::new(self.state.serialize().to_vec())
    }

    /// Picks a sign-in back up from [`Self::to_state`] and the password it started with. Fails
    /// with [`Error::Malformed`] for state that isn't a sign-in's.
    pub fn from_state(password: &str, state: &[u8]) -> Result<Self> {
        let state = ClientLogin::<Suite>::deserialize(state).map_err(|_| Error::Malformed)?;
        Ok(Self {
            state,
            password: Zeroizing::new(password.as_bytes().to_vec()),
        })
    }

    /// Finishes with the server's login response. Returns the finalization to send back and the
    /// password's secret. Fails with [`Error::Password`] when the password is wrong, or the
    /// account has none (the server answers unknown emails with a response that can't finish).
    pub fn finish(self, response: &[u8]) -> Result<(Vec<u8>, PasswordSecret)> {
        // Parse the server's answer; anything it can't make sense of is a failed sign-in
        let response =
            CredentialResponse::<Suite>::deserialize(response).map_err(|_| Error::Password)?;
        let stretch = Stretch::default();
        let finished = self
            .state
            .finish(
                &mut SuiteRng(rng()),
                &self.password,
                response,
                ClientLoginFinishParameters::new(None, identifiers(), Some(&stretch)),
            )
            .map_err(|_| Error::Password)?;

        // The finalization proves the password to the server; the export key stays here
        let finalization = finished.message.serialize().to_vec();
        Ok((finalization, PasswordSecret::from_export_key(&finished.export_key)?))
    }
}

impl fmt::Debug for PasswordLogin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PasswordLogin(..)")
    }
}

// ---------- A server, for tests ---------- //

/// The server's side of OPAQUE, as opaque-ke runs it, for tests to sign in against: registers
/// passwords by email and answers logins. Unknown emails get a response that can't finish, as on
/// the real server.
#[cfg(any(test, feature = "test-server"))]
pub struct PasswordServer {
    setup: opaque_ke::ServerSetup<Suite>,
    records: std::collections::HashMap<String, opaque_ke::ServerRegistration<Suite>>,
    logins: std::collections::HashMap<String, opaque_ke::ServerLogin<Suite>>,
}

#[cfg(any(test, feature = "test-server"))]
impl Default for PasswordServer {
    fn default() -> Self {
        Self {
            setup: opaque_ke::ServerSetup::new(&mut SuiteRng(rng())),
            records: Default::default(),
            logins: Default::default(),
        }
    }
}

#[cfg(any(test, feature = "test-server"))]
impl PasswordServer {
    /// Registers `password` for `email`, playing the client too. Returns the password's secret.
    pub fn register(&mut self, email: &str, password: &str) -> PasswordSecret {
        let (state, request) = PasswordRegistration::start(password).expect("registration starts");
        let request = opaque_ke::RegistrationRequest::deserialize(&request).expect("a request");
        let response = opaque_ke::ServerRegistration::start(&self.setup, request, email.as_bytes())
            .expect("the server answers")
            .message
            .serialize();
        let (record, secret) = state.finish(&response).expect("registration finishes");
        let upload = opaque_ke::RegistrationUpload::deserialize(&record).expect("a record");
        self.records
            .insert(email.into(), opaque_ke::ServerRegistration::finish(upload));
        secret
    }

    /// Answers a client's login request. Returns the login's id and the response.
    pub fn start_login(&mut self, email: &str, request: &[u8]) -> Result<(String, Vec<u8>)> {
        let request =
            opaque_ke::CredentialRequest::deserialize(request).map_err(|_| Error::Malformed)?;
        let started = opaque_ke::ServerLogin::start(
            &mut SuiteRng(rng()),
            &self.setup,
            self.records.get(email).cloned(),
            request,
            email.as_bytes(),
            opaque_ke::ServerLoginParameters::default(),
        )
        .map_err(|_| Error::Password)?;
        let id = format!("login-{}", self.logins.len());
        self.logins.insert(id.clone(), started.state);
        Ok((id, started.message.serialize().to_vec()))
    }

    /// Checks a client's finalization. Fails with [`Error::Password`] for a wrong password.
    pub fn finish_login(&mut self, login_id: &str, finalization: &[u8]) -> Result<()> {
        let state = self.logins.remove(login_id).ok_or(Error::Password)?;
        let finalization = opaque_ke::CredentialFinalization::deserialize(finalization)
            .map_err(|_| Error::Password)?;
        state
            .finish(finalization, opaque_ke::ServerLoginParameters::default())
            .map_err(|_| Error::Password)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Signs in with `password`; `Ok` only when both sides agree it was right.
    fn sign_in(server: &mut PasswordServer, email: &str, password: &str) -> Result<PasswordSecret> {
        let (state, request) = PasswordLogin::start(password)?;
        let (id, response) = server.start_login(email, &request)?;
        let (finalization, secret) = state.finish(&response)?;
        server.finish_login(&id, &finalization)?;
        Ok(secret)
    }

    #[test]
    fn the_right_password_gives_the_registered_export_key() {
        let mut server = PasswordServer::default();
        let registered = server.register("ada@example.com", "correct horse battery staple");
        let signed_in = sign_in(&mut server, "ada@example.com", "correct horse battery staple").unwrap();
        assert_eq!(registered.export_key(), signed_in.export_key());
    }

    #[test]
    fn a_wrong_password_or_no_account_fails_the_same_way() {
        let mut server = PasswordServer::default();
        assert_eq!(sign_in(&mut server, "ada@example.com", "anything at all").unwrap_err(), Error::Password);
        server.register("ada@example.com", "correct horse battery staple");
        assert_eq!(
            sign_in(&mut server, "ada@example.com", "correct horse battery stapler").unwrap_err(),
            Error::Password
        );
    }

    #[test]
    fn a_sign_in_picks_up_from_its_state() {
        let mut server = PasswordServer::default();
        let registered = server.register("ada@example.com", "correct horse battery staple");
        let (state, request) = PasswordLogin::start("correct horse battery staple").unwrap();
        let (id, response) = server.start_login("ada@example.com", &request).unwrap();
        let resumed = PasswordLogin::from_state("correct horse battery staple", &state.to_state()).unwrap();
        let (finalization, secret) = resumed.finish(&response).unwrap();
        server.finish_login(&id, &finalization).unwrap();
        assert_eq!(registered.export_key(), secret.export_key());
        assert_eq!(PasswordLogin::from_state("x", &[1; 3]).unwrap_err(), Error::Malformed);
    }

    #[test]
    fn garbage_from_the_server_is_a_failed_sign_in() {
        let (state, _) = PasswordLogin::start("correct horse battery staple").unwrap();
        assert_eq!(state.finish(&[0; 10]).unwrap_err(), Error::Password);
    }
}
