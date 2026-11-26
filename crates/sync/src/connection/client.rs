//! The HTTP client for one server: capabilities, device sign-in, the account and sign-out.
//!
//! Redirects are never followed: a server that moved says so, and a bearer token can never be
//! carried to another host. Every request has a timeout and says it is Cilica.

use std::fmt;
use std::time::Duration;

use cilica_domain::{Entitlements, ServerAccount, ServerInfo};
use reqwest::{Client, RequestBuilder, Response, StatusCode, header, redirect};
use serde::de::DeserializeOwned;
use serde_json::json;

use super::address::ServerAddress;
use super::wire::{CapabilitiesDocument, DeviceCodeWire, ErrorBody, MeWire, OAuthErrorWire, TokenWire};
use crate::error::{SyncError, SyncResult};

/// The client protocol this app speaks. A server says which range it accepts.
pub const PROTOCOL_VERSION: u32 = 1;

/// The OAuth client id the desktop app signs in with.
const CLIENT_ID: &str = "cilica-desktop";
/// The RFC 8628 grant type for polling.
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
/// Give up connecting after this long.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Give up on a whole request after this long.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// How long to wait between polls when the server doesn't say (RFC 8628 §3.2).
const DEFAULT_POLL_SECONDS: u32 = 5;

// ---------- Session token ---------- //

/// A session token. Kept out of logs and debug output, and never serialised: it goes from the
/// server to the OS keychain and into `Authorization` headers, nowhere else.
#[derive(Clone, PartialEq, Eq)]
pub struct SessionToken(String);

impl SessionToken {
    /// Wraps a token read from the keychain or the server.
    pub fn new(token: impl Into<String>) -> Self {
        Self(token.into())
    }

    /// The secret itself, for the keychain and the `Authorization` header only.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for SessionToken {
    /// Never prints the token.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SessionToken(…)")
    }
}

// ---------- Device sign-in types ---------- //

/// A device sign-in the server has started. `device_code` is a secret that stays in this crate.
#[derive(Clone)]
pub struct DeviceCode {
    pub(crate) device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub verification_uri_complete: String,
    /// How long the code lasts, in server seconds.
    pub expires_in: u32,
    /// How long to wait between polls, in server seconds.
    pub interval: u32,
}

impl fmt::Debug for DeviceCode {
    /// Leaves out the device code.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeviceCode").field("user_code", &self.user_code).field("expires_in", &self.expires_in).finish_non_exhaustive()
    }
}

/// One poll's answer while the person approves in the browser.
#[derive(Debug)]
pub enum TokenPoll {
    Granted(SessionToken),
    /// Not approved yet: wait `interval` and ask again.
    Pending,
    /// Polling too often: wait 5 seconds longer from now on.
    SlowDown,
}

// ---------- Client ---------- //

/// Talks to one server. Cheap to clone.
#[derive(Debug, Clone)]
pub struct ServerClient {
    address: ServerAddress,
    pub(super) http: Client,
}

impl ServerClient {
    /// A client for `address`, identifying as `Cilica/<version>`.
    pub fn new(address: ServerAddress) -> SyncResult<Self> {
        let http = Client::builder()
            .user_agent(format!("Cilica/{}", env!("CARGO_PKG_VERSION")))
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .redirect(redirect::Policy::none())
            .build()
            .map_err(|_| SyncError::Unreachable { host: address.host() })?;
        Ok(Self { address, http })
    }

    /// The server this client talks to.
    pub fn address(&self) -> &ServerAddress {
        &self.address
    }

    /// The server's public description, after checking this app can speak to it.
    pub async fn capabilities(&self) -> SyncResult<ServerInfo> {
        // Anything but a document at the well-known address is not a Cilica server
        let response = self.send(self.http.get(self.address.endpoint("/.well-known/cilica"))).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(self.not_a_server());
        }
        if !response.status().is_success() {
            return Err(self.failure(response).await);
        }
        let document: CapabilitiesDocument = response.json().await.map_err(|_| self.not_a_server())?;

        // Refuse a server outside the protocol range this app speaks
        if document.protocol.minimum > PROTOCOL_VERSION {
            return Err(SyncError::AppTooOld);
        }
        if document.protocol.current < PROTOCOL_VERSION {
            return Err(SyncError::ServerTooOld);
        }
        Ok(document.into_info(&self.address))
    }

    /// Starts a device sign-in (RFC 8628) and returns the code to show and the page to open.
    pub async fn start_device_sign_in(&self) -> SyncResult<DeviceCode> {
        let request = self.http.post(self.address.endpoint("/api/auth/device/code")).json(&json!({ "client_id": CLIENT_ID }));
        let wire: DeviceCodeWire = self.read(self.send(request).await?).await?;

        // Only open pages that are web pages on a safe host
        let complete = wire.verification_uri_complete.unwrap_or_else(|| format!("{}?user_code={}", wire.verification_uri, wire.user_code));
        if !ServerAddress::is_safe_link(&wire.verification_uri) || !ServerAddress::is_safe_link(&complete) {
            return Err(self.unexpected());
        }
        Ok(DeviceCode {
            device_code: wire.device_code,
            user_code: wire.user_code,
            verification_uri: wire.verification_uri,
            verification_uri_complete: complete,
            expires_in: wire.expires_in,
            interval: wire.interval.filter(|i| *i > 0).unwrap_or(DEFAULT_POLL_SECONDS),
        })
    }

    /// Asks once whether the person has approved the sign-in.
    pub async fn poll_device_token(&self, code: &DeviceCode) -> SyncResult<TokenPoll> {
        let request = self.http.post(self.address.endpoint("/api/auth/device/token")).json(&json!({
            "grant_type": DEVICE_GRANT,
            "device_code": code.device_code,
            "client_id": CLIENT_ID,
        }));
        let response = self.send(request).await?;

        // Approved: the body carries the token
        if response.status().is_success() {
            let token: TokenWire = response.json().await.map_err(|_| self.unexpected())?;
            return Ok(TokenPoll::Granted(SessionToken::new(token.access_token)));
        }

        // Not yet, or not at all: the OAuth error says which
        let status = response.status();
        let bytes = response.bytes().await.map_err(|e| self.transport(e))?;
        match serde_json::from_slice::<OAuthErrorWire>(&bytes) {
            Ok(e) => match e.error.as_str() {
                "authorization_pending" => Ok(TokenPoll::Pending),
                "slow_down" => Ok(TokenPoll::SlowDown),
                "expired_token" => Err(SyncError::SignInExpired),
                "access_denied" => Err(SyncError::SignInDenied),
                _ => Err(e.error_description.map(|message| SyncError::Server { status: status.as_u16(), code: None, message }).unwrap_or_else(|| self.unexpected())),
            },
            Err(_) => Err(self.status_failure(status, &bytes)),
        }
    }

    /// The signed-in account and what it can use. A 401 means the session has ended.
    pub async fn me(&self, token: &SessionToken) -> SyncResult<(ServerAccount, Entitlements)> {
        let request = self.http.get(self.address.endpoint("/api/v1/me")).bearer_auth(token.expose());
        let me: MeWire = self.read(self.send(request).await?).await?;
        Ok(me.into_domain())
    }

    /// Ends the session on the server. A session that has already ended counts as signed out.
    pub async fn sign_out(&self, token: &SessionToken) -> SyncResult<()> {
        let request = self.http.post(self.address.endpoint("/api/auth/sign-out")).bearer_auth(token.expose()).json(&json!({}));
        let response = self.send(request).await?;
        if response.status().is_success() || response.status() == StatusCode::UNAUTHORIZED {
            return Ok(());
        }
        Err(self.failure(response).await)
    }

    // ---------- Requests and failures ---------- //

    /// Sends a request asking for JSON. A redirect becomes an error naming where it pointed.
    pub(super) async fn send(&self, request: RequestBuilder) -> SyncResult<Response> {
        let response = request.header(header::ACCEPT, "application/json").send().await.map_err(|e| self.transport(e))?;
        if response.status().is_redirection() {
            let to = response
                .headers()
                .get(header::LOCATION)
                .and_then(|l| l.to_str().ok())
                .and_then(|l| url::Url::parse(&self.address.endpoint("/")).ok()?.join(l).ok())
                .map(|u| u.origin().ascii_serialization())
                .filter(|o| o != "null");
            return Err(match to {
                Some(to) => SyncError::Redirected { to },
                None => self.unexpected(),
            });
        }
        Ok(response)
    }

    /// Reads a successful JSON body, or turns the response into the error it carries.
    pub(super) async fn read<T: DeserializeOwned>(&self, response: Response) -> SyncResult<T> {
        if !response.status().is_success() {
            return Err(self.failure(response).await);
        }
        response.json().await.map_err(|_| self.unexpected())
    }

    /// The error a failed response stands for.
    pub(super) async fn failure(&self, response: Response) -> SyncError {
        let status = response.status();
        match response.bytes().await {
            Ok(bytes) => self.status_failure(status, &bytes),
            Err(e) => self.transport(e),
        }
    }

    /// The error for a status and body: 401 ends the session, otherwise the server's own words.
    fn status_failure(&self, status: StatusCode, body: &[u8]) -> SyncError {
        if status == StatusCode::UNAUTHORIZED {
            return SyncError::SessionEnded;
        }
        let parsed = serde_json::from_slice::<ErrorBody>(body).ok();
        let code = parsed.as_ref().and_then(ErrorBody::code);
        match parsed.and_then(ErrorBody::message) {
            Some(message) => SyncError::Server { status: status.as_u16(), code, message },
            None if status.is_server_error() => SyncError::Server {
                status: status.as_u16(),
                code,
                message: format!("{} had a problem (error {}). Try again in a moment.", self.address.host(), status.as_u16()),
            },
            None => self.unexpected(),
        }
    }

    /// A network failure: timed out, or unreachable.
    fn transport(&self, error: reqwest::Error) -> SyncError {
        let host = self.address.host();
        if error.is_timeout() { SyncError::TimedOut { host } } else { SyncError::Unreachable { host } }
    }

    /// The server sent something this app can't read.
    pub(crate) fn unexpected(&self) -> SyncError {
        SyncError::UnexpectedResponse { host: self.address.host() }
    }

    /// The address answered, but isn't a Cilica server.
    fn not_a_server(&self) -> SyncError {
        SyncError::NotACilicaServer { host: self.address.host() }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::testing::{MockServer, Reply, capabilities};

    /// A client for the mock server.
    fn client(server: &MockServer) -> ServerClient {
        ServerClient::new(ServerAddress::parse(&server.url).unwrap()).unwrap()
    }

    #[tokio::test]
    async fn reads_capabilities_from_the_well_known_address() {
        let server = MockServer::start(|_| Reply::json(200, capabilities(1, 1))).await;
        let info = client(&server).capabilities().await.unwrap();
        assert_eq!(info.name, "Test server");
        assert_eq!(info.url, server.url);
        assert_eq!(server.requests()[0].path, "/.well-known/cilica");
    }

    #[tokio::test]
    async fn refuses_servers_outside_the_protocol_range() {
        let newer = MockServer::start(|_| Reply::json(200, capabilities(3, 2))).await;
        let error = client(&newer).capabilities().await.unwrap_err();
        assert_eq!(error.to_string(), "This server needs a newer version of Cilica. Update Cilica, then try again.");

        let older = MockServer::start(|_| Reply::json(200, capabilities(0, 0))).await;
        let error = client(&older).capabilities().await.unwrap_err();
        assert!(error.to_string().starts_with("This server is too old for this version of Cilica."));
    }

    #[tokio::test]
    async fn something_else_at_the_address_is_not_a_cilica_server() {
        let missing = MockServer::start(|_| Reply::json(404, json!({}))).await;
        assert!(matches!(client(&missing).capabilities().await, Err(SyncError::NotACilicaServer { .. })));

        let page = MockServer::start(|_| Reply { status: 200, headers: vec![("content-type".into(), "text/html".into())], body: "<html></html>".into() }).await;
        assert!(matches!(client(&page).capabilities().await, Err(SyncError::NotACilicaServer { .. })));
    }

    #[tokio::test]
    async fn never_follows_a_redirect() {
        let moved = MockServer::start(|_| Reply::with_header(301, "location", "https://elsewhere.example.com/.well-known/cilica")).await;
        let error = client(&moved).capabilities().await.unwrap_err();
        assert!(matches!(&error, SyncError::Redirected { to } if to == "https://elsewhere.example.com"), "{error:?}");
        assert_eq!(moved.requests().len(), 1);
    }

    #[tokio::test]
    async fn passes_on_the_servers_own_words() {
        let busy = MockServer::start(|_| Reply::json(429, json!({ "error": { "code": "rate_limited", "message": "Too many requests. Wait a moment and try again." } }))).await;
        assert_eq!(client(&busy).capabilities().await.unwrap_err().to_string(), "Too many requests. Wait a moment and try again.");

        let broken = MockServer::start(|_| Reply::json(502, json!({}))).await;
        assert!(client(&broken).capabilities().await.unwrap_err().to_string().contains("had a problem (error 502)"));
    }

    #[tokio::test]
    async fn a_401_from_me_means_the_session_ended() {
        let server = MockServer::start(|_| Reply::json(401, json!({ "error": { "code": "unauthorized", "message": "Sign in to continue." } }))).await;
        let error = client(&server).me(&SessionToken::new("old")).await.unwrap_err();
        assert!(matches!(error, SyncError::SessionEnded));
        assert_eq!(server.requests()[0].header("authorization"), Some("Bearer old"));
    }

    #[tokio::test]
    async fn an_unreachable_server_is_named() {
        let unreachable = ServerClient::new(ServerAddress::parse("http://127.0.0.1:9").unwrap()).unwrap();
        let error = unreachable.capabilities().await.unwrap_err();
        assert!(error.is_transient());
        assert!(error.to_string().contains("127.0.0.1:9"));
    }

    #[test]
    fn a_token_never_shows_in_debug_output() {
        assert_eq!(format!("{:?}", SessionToken::new("secret")), "SessionToken(…)");
    }
}
