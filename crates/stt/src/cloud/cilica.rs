//! Cilica Cloud: transcription through the signed-in Cilica server (plan §11).
//!
//! The server relays to the provider its admin set up, putting its own key on the connection, so
//! the app keeps speaking that provider's protocol exactly as it does with the person's own key:
//!
//! - Live streams (Soniox, Deepgram, AssemblyAI): before each connection the app asks the server
//!   for a one-minute ticket (`POST /api/v1/transcribe/ticket`, signed with the session and this
//!   device), then opens the provider's own engine against `/api/v1/transcribe/stream` with the
//!   ticket where the provider's key would go ([`Relayed`]). Only the ticket travels on the socket.
//! - File providers (OpenAI and compatible): each utterance goes to `/api/v1/transcribe/file`,
//!   signed with the session and this device ([`file_endpoint`]).
//!
//! The session token goes to the signed-in server's address only, and the server's HTTP client
//! never follows a redirect. Refusals (not in the plan, the month's allowance used, too many
//! streams, the provider down) become copy that says what to do. Nothing here ever ends a
//! meeting early: a usage warning only reaches the app through a hook.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use cilica_domain::TranscriptionService;
use futures::future::BoxFuture;
use serde::Deserialize;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use super::assemblyai::AssemblyAi;
use super::deepgram::Deepgram;
use super::link::Emitter;
use super::soniox::Soniox;
use super::ws::Protocol;
use crate::{SttError, SttResult};

/// What people call the engine in messages.
pub const NAME: &str = "Cilica Cloud";

/// The header carrying how much of the month's allowance is used, when 80% or more.
const USAGE_WARNING_HEADER: &str = "x-cilica-usage-warning";

/// What to say when the app isn't signed in to a server that offers transcription.
pub const SIGNED_OUT: &str = "Cilica Cloud needs you to be signed in to a Cilica server that offers transcription. Sign in in Settings › Account and sync, or choose another engine in Settings › Transcription.";

// ---------- Access ---------- //

/// What every request to the server carries: the signed-in server, the session and this device.
/// `Debug` never shows the token.
#[derive(Clone)]
pub struct RelayAccess {
    /// The signed-in server's address (`https://cloud.cilica.si`). Requests go here only.
    pub server_url: String,
    /// The session token.
    pub token: String,
    /// This computer's id in the account.
    pub device_id: String,
}

impl fmt::Debug for RelayAccess {
    /// The address and device only.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RelayAccess").field("server_url", &self.server_url).field("device_id", &self.device_id).finish_non_exhaustive()
    }
}

/// Loads access when a stream needs it (from the account and the keychain in the app). Fails
/// with an error that says what to do when signed out or not set up.
pub type RelayAccessLoader = Arc<dyn Fn() -> BoxFuture<'static, SttResult<RelayAccess>> + Send + Sync>;

/// Told the percent of the month's allowance used, whenever the server warns.
pub type UsageWarningHook = Arc<dyn Fn(u8) + Send + Sync>;

/// What Cilica Cloud needs from the app.
#[derive(Clone)]
pub struct RelayConfig {
    pub access: RelayAccessLoader,
    /// The server's service as it last described it: who does the work and how it's reached.
    pub service: TranscriptionService,
    /// The operator's upgrade page, named when the plan doesn't include transcription.
    pub upgrade_url: Option<String>,
    pub on_usage_warning: Option<UsageWarningHook>,
}

impl RelayConfig {
    /// The provider's name for messages ("Soniox").
    fn provider(&self) -> &str {
        &self.service.provider
    }
}

// ---------- Server ---------- //

/// The server's HTTP side: tickets, file uploads and their refusals.
#[derive(Clone)]
pub(crate) struct RelayServer {
    config: RelayConfig,
    http: reqwest::Client,
}

/// A stream ticket and what to speak with it.
#[derive(Debug, Clone)]
pub(crate) struct Ticket {
    /// Goes where the provider's key would.
    pub ticket: String,
    /// The provider protocol: `soniox`, `deepgram` or `assemblyai`.
    pub protocol: String,
    /// `wss://…/api/v1/transcribe/stream` on the signed-in server.
    pub stream_url: String,
}

/// `POST /api/v1/transcribe/ticket`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TicketWire {
    ticket: String,
    protocol: String,
    #[serde(default)]
    usage_warning_percent: Option<f64>,
}

/// The server's error body.
#[derive(Deserialize)]
struct ErrorBody {
    error: ErrorDetail,
}

/// The inner object of a server error.
#[derive(Deserialize)]
struct ErrorDetail {
    code: Option<String>,
}

impl RelayServer {
    /// The server for `config`. Its client never follows a redirect, so the session stays put.
    pub fn new(config: RelayConfig) -> Self {
        let http = reqwest::Client::builder()
            .user_agent(concat!("Cilica/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(120))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_default();
        Self { config, http }
    }

    /// Access, with the headers that sign a request to the server.
    pub async fn signed(&self) -> SttResult<(RelayAccess, Vec<(&'static str, String)>)> {
        let access = (self.config.access)().await?;
        let headers = vec![("authorization", format!("Bearer {}", access.token)), ("x-cilica-device", access.device_id.clone())];
        Ok((access, headers))
    }

    /// A fresh ticket for one stream.
    pub async fn ticket(&self) -> SttResult<Ticket> {
        let (access, headers) = self.signed().await?;
        let root = access.server_url.trim_end_matches('/');
        let mut request = self.http.post(format!("{root}/api/v1/transcribe/ticket"));
        for (name, value) in headers {
            request = request.header(name, value);
        }
        let response = request.send().await.map_err(|_| SttError::Network(NAME.into()))?;
        let status = response.status().as_u16();
        if !response.status().is_success() {
            let body = response.bytes().await.unwrap_or_default();
            return Err(self.refusal(status, &body).unwrap_or_else(|| SttError::Provider(format!("{NAME} answered with an error ({status}). Try again in a moment."))));
        }
        let wire: TicketWire = response.json().await.map_err(|_| SttError::Provider(format!("{NAME} sent a reply Cilica could not read.")))?;
        if let (Some(percent), Some(hook)) = (wire.usage_warning_percent, &self.config.on_usage_warning)
            && percent.is_finite()
        {
            hook(percent.clamp(0.0, 100.0).round() as u8);
        }
        Ok(Ticket { ticket: wire.ticket, protocol: wire.protocol, stream_url: stream_url(root) })
    }

    /// Passes a usage warning on, when a reply carries one.
    pub fn read_headers(&self, headers: &reqwest::header::HeaderMap) {
        let percent = headers.get(USAGE_WARNING_HEADER).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<f64>().ok());
        if let (Some(percent), Some(hook)) = (percent, &self.config.on_usage_warning)
            && percent.is_finite()
        {
            hook(percent.clamp(0.0, 100.0).round() as u8);
        }
    }

    /// The server's own refusal for a status and body, or `None` when it isn't one.
    pub fn refusal(&self, status: u16, body: &[u8]) -> Option<SttError> {
        let code = serde_json::from_slice::<ErrorBody>(body).ok().and_then(|b| b.error.code).unwrap_or_default();
        let provider = self.config.provider();
        let again = "then start recording again";
        Some(match (status, code.as_str()) {
            (300..=399, _) => SttError::Refused(format!("The server tried to send {NAME} to another address, which Cilica never follows. Tell whoever runs your server.")),
            (401, _) => SttError::Refused(format!("Your session on the server has ended. Sign in again in Settings › Account and sync, {again}.")),
            (403, _) => SttError::Refused(format!("This computer isn't set up for your account yet. Set it up in Settings › Account and sync, {again}.")),
            (402, "quota_exceeded") => SttError::Refused(format!(
                "You've used this month's {NAME} transcription. It renews on {}. Until then, choose another engine in Settings › Transcription.",
                cilica_domain::allowance_renewal_day(cilica_domain::now())
            )),
            (402, _) => SttError::Refused(match &self.config.upgrade_url {
                Some(url) => format!("{NAME} transcription isn't included in your plan. Add it at {}, or choose another engine in Settings › Transcription.", readable_url(url)),
                None => format!("{NAME} transcription isn't included in your plan on this server. Choose another engine in Settings › Transcription."),
            }),
            (409, _) => SttError::Refused(format!("The server changed how it transcribes. Open Settings › Transcription to pick up the change, {again}.")),
            (429, "too_many_active") => SttError::Provider(format!("{NAME} is already transcribing two streams for your account. Stop the other recording, {again}.")),
            (429, _) => SttError::Provider(format!("{NAME} is busy right now. Try again in a minute.")),
            (502, "upstream_key_refused") => key_refused(provider),
            (502 | 503, _) => SttError::Provider(format!("{provider} isn't answering the server right now. Try again in a minute, or switch to this computer in Settings › Transcription.")),
            (413, _) => SttError::Provider(format!("A part of the recording was too large for {NAME}. Some of the transcript may be missing.")),
            _ => return None,
        })
    }
}

/// The provider turned down the server's key: the server's admin has to fix it.
fn key_refused(provider: &str) -> SttError {
    SttError::Refused(format!("{provider} turned down the server's key, so {NAME} can't transcribe right now. Tell whoever runs your server."))
}

/// The stream address on the server: `https://x` → `wss://x/api/v1/transcribe/stream`.
fn stream_url(root: &str) -> String {
    let socket = match root.split_once("://") {
        Some(("http", rest)) => format!("ws://{rest}"),
        Some((_, rest)) => format!("wss://{rest}"),
        None => format!("wss://{root}"),
    };
    format!("{socket}/api/v1/transcribe/stream")
}

/// An address as people read it: `https://cilica.si/upgrade` → `cilica.si/upgrade`.
fn readable_url(url: &str) -> &str {
    url.split_once("://").map_or(url, |(_, rest)| rest).trim_end_matches('/')
}

// ---------- Relayed streams ---------- //

/// A provider engine that can be pointed at the relay, with a ticket in place of its key.
pub(crate) trait Relayable: Protocol {
    /// The protocol name the server uses for it.
    const PROTOCOL: &'static str;
    /// Connects to `url` with `credential` where the key would go.
    fn point_at(&mut self, url: String, credential: String);
}

impl Relayable for Soniox {
    const PROTOCOL: &'static str = "soniox";
    fn point_at(&mut self, url: String, credential: String) {
        (self.url, self.key) = (url, credential);
    }
}

impl Relayable for Deepgram {
    const PROTOCOL: &'static str = "deepgram";
    fn point_at(&mut self, url: String, credential: String) {
        (self.url, self.key) = (url, credential);
    }
}

impl Relayable for AssemblyAi {
    const PROTOCOL: &'static str = "assemblyai";
    fn point_at(&mut self, url: String, credential: String) {
        (self.url, self.key) = (url, credential);
    }
}

/// A provider's engine speaking through the relay: a fresh ticket before every connection
/// (reconnects included, since tickets last a minute), the provider's protocol unchanged, and
/// errors that name the server where the person's own key would have been the problem.
pub(crate) struct Relayed<P> {
    inner: P,
    server: RelayServer,
    /// The ticket already fetched to choose the engine, used for the first connection.
    first: Option<Ticket>,
}

impl<P: Relayable> Relayed<P> {
    /// `inner` through `server`, starting with `first`.
    pub fn new(inner: P, server: RelayServer, first: Ticket) -> Self {
        Self { inner, server, first: Some(first) }
    }

    /// Errors about the key are the server's key here.
    fn relay_error(&self, error: SttError) -> SttError {
        match error {
            SttError::Auth(_) | SttError::NotAllowed(_) | SttError::MissingKey(_) => key_refused(self.server.config.provider()),
            other => other,
        }
    }
}

impl<P: Relayable> Protocol for Relayed<P> {
    fn name(&self) -> &str {
        NAME
    }

    /// A ticket for this connection, for the same provider as before.
    async fn prepare(&mut self) -> SttResult<()> {
        let ticket = match self.first.take() {
            Some(ticket) => ticket,
            None => self.server.ticket().await?,
        };
        if ticket.protocol != P::PROTOCOL {
            return Err(SttError::Refused(format!(
                "The server switched {NAME} to another service during the meeting. Stop and start recording again to use it."
            )));
        }
        self.inner.point_at(ticket.stream_url, ticket.ticket);
        Ok(())
    }

    fn request(&self) -> SttResult<(String, Vec<(&'static str, String)>)> {
        self.inner.request()
    }

    fn start(&self) -> Vec<Message> {
        self.inner.start()
    }

    fn end(&mut self) -> Vec<Message> {
        self.inner.end()
    }

    fn keepalive(&self) -> Option<Message> {
        self.inner.keepalive()
    }

    fn on_text(&mut self, text: &str, offset_ms: u32, out: &Emitter) -> SttResult<bool> {
        self.inner.on_text(text, offset_ms, out).map_err(|e| self.relay_error(e))
    }

    fn flush(&mut self, out: &Emitter) {
        self.inner.flush(out);
    }

    fn on_close(&self, code: CloseCode, reason: &str) -> Option<SttError> {
        self.inner.on_close(code, reason).map(|e| self.relay_error(e))
    }

    fn on_refused(&self, status: u16, body: &[u8]) -> Option<SttError> {
        match status {
            // The ticket was just made: an expired one means the clocks disagree
            401 => Some(SttError::Refused(format!("{NAME} didn't accept the stream's ticket. Check this computer's clock, then start recording again."))),
            _ => self.server.refusal(status, body),
        }
    }
}

// ---------- File uploads ---------- //

/// Where each utterance goes for a file provider, signed for the server.
pub(crate) struct FileEndpoint {
    pub url: String,
    pub headers: Vec<(&'static str, String)>,
    pub server: RelayServer,
}

/// The file endpoint on the signed-in server.
pub(crate) async fn file_endpoint(server: RelayServer) -> SttResult<FileEndpoint> {
    let (access, headers) = server.signed().await?;
    let url = format!("{}/api/v1/transcribe/file", access.server_url.trim_end_matches('/'));
    Ok(FileEndpoint { url, headers, server })
}

// ---------- Tests ---------- //

#[cfg(test)]
mod tests {
    use super::*;

    /// A server for `service` at an address that isn't used.
    fn server(upgrade_url: Option<&str>) -> RelayServer {
        let access: RelayAccessLoader = Arc::new(|| Box::pin(async { Err(SttError::Provider(SIGNED_OUT.into())) }));
        let service = TranscriptionService { provider: "Soniox".into(), protocol: "soniox".into(), transport: cilica_domain::RelayTransport::Stream, live_speakers: true };
        RelayServer::new(RelayConfig { access, service, upgrade_url: upgrade_url.map(str::to_owned), on_usage_warning: None })
    }

    /// The error for a gateway refusal with `code`.
    fn refusal(server: &RelayServer, status: u16, code: &str) -> String {
        server.refusal(status, format!(r#"{{"error":{{"code":"{code}","message":"x"}}}}"#).as_bytes()).unwrap().to_string()
    }

    #[test]
    fn stream_addresses_follow_the_server() {
        assert_eq!(stream_url("https://cloud.cilica.si"), "wss://cloud.cilica.si/api/v1/transcribe/stream");
        assert_eq!(stream_url("http://127.0.0.1:3000"), "ws://127.0.0.1:3000/api/v1/transcribe/stream");
    }

    #[test]
    fn refusals_say_what_to_do() {
        let with_link = server(Some("https://cilica.si/upgrade"));
        assert_eq!(
            refusal(&with_link, 402, "not_included"),
            "Cilica Cloud transcription isn't included in your plan. Add it at cilica.si/upgrade, or choose another engine in Settings › Transcription."
        );
        let own = server(None);
        assert!(refusal(&own, 402, "not_included").ends_with("Choose another engine in Settings › Transcription."));
        assert!(refusal(&own, 402, "quota_exceeded").contains("It renews on 1 "));
        assert!(refusal(&own, 409, "wrong_transport").contains("Settings › Transcription"));
        assert!(refusal(&own, 429, "too_many_active").contains("two streams"));
        assert!(refusal(&own, 503, "upstream_unavailable").starts_with("Soniox isn't answering"));
        assert!(refusal(&own, 502, "upstream_key_refused").starts_with("Soniox turned down the server's key"));
        assert!(own.refusal(500, b"{}").is_none());
    }
}
