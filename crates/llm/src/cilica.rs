//! Cilica's own models, through the signed-in server's AI gateway (plan §11).
//!
//! The agent keeps running here with its tools on local notes; the server only relays model
//! requests. It speaks the providers' own APIs, so each gateway model is reached with the client
//! for its protocol: [`AnthropicProvider`] for `anthropic`, [`OpenAiCompatProvider`] for `openai`,
//! pointed at the gateway and signed with the session and this device instead of a key.
//!
//! - The session token goes to the signed-in server's address only, and the gateway's HTTP client
//!   never follows a redirect, so it can't be sent anywhere else.
//! - The gateway's own refusals (`{ error: { code, message } }`) become [`GatewayRefusal`]s with
//!   copy for people: not in the plan, the month's allowance used, the server busy, and so on.
//! - `x-cilica-usage-warning` on a reply reaches the caller through a hook, so the app can say
//!   softly how much of the month is used. Nothing is ever cut off mid-reply on this side.

use std::fmt;
use std::sync::Arc;
use std::time::{Duration, Instant};

use cilica_domain::{GatewayModel, GatewayProtocol};
use futures::StreamExt;
use futures::future::BoxFuture;
use serde::Deserialize;
use tokio::sync::mpsc;

use crate::anthropic::AnthropicProvider;
use crate::http::{self, RetryPolicy, Target};
use crate::openai::OpenAiCompatProvider;
use crate::{CancellationToken, ChatRequest, ChatStream, LlmError, Provider};

/// What people call the provider in messages.
pub const NAME: &str = "Cilica";

/// The header carrying how much of the month's allowance is used, when 80% or more.
pub const USAGE_WARNING_HEADER: &str = "x-cilica-usage-warning";

/// How long the model list is trusted before it is fetched again.
const MODELS_TTL: Duration = Duration::from_secs(5 * 60);

// ---------- Access ---------- //

/// What every gateway request carries: the signed-in server, the session and this device.
/// `Debug` never shows the token.
#[derive(Clone)]
pub struct GatewayAccess {
    /// The signed-in server's address (`https://cloud.cilica.si`). Requests go here only.
    pub server_url: String,
    /// The session token.
    pub token: String,
    /// This computer's id in the account.
    pub device_id: String,
}

impl fmt::Debug for GatewayAccess {
    /// The address and device only.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GatewayAccess").field("server_url", &self.server_url).field("device_id", &self.device_id).finish_non_exhaustive()
    }
}

/// Loads access for each request (from the account and the keychain in the app). Fails with a
/// [`GatewayRefusal`] that says what to do when signed out or not set up.
pub type AccessLoader = Arc<dyn Fn() -> BoxFuture<'static, Result<GatewayAccess, LlmError>> + Send + Sync>;

/// Told the percent of the month's allowance used, whenever the gateway warns.
pub type UsageWarningHook = Arc<dyn Fn(u8) + Send + Sync>;

/// The gateway's two client APIs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GatewayApi {
    /// `{server}/api/v1/ai/anthropic` (`/v1/messages`, `/v1/models`).
    Anthropic,
    /// `{server}/api/v1/ai/openai/v1` (`/chat/completions`, `/models`).
    OpenAi,
}

impl GatewayApi {
    /// The API's root on the server.
    fn root(self) -> &'static str {
        match self {
            Self::Anthropic => "/api/v1/ai/anthropic",
            Self::OpenAi => "/api/v1/ai/openai/v1",
        }
    }
}

// ---------- Refusals ---------- //

/// The gateway turned a request down. Each says what happened and what to do next.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum GatewayRefusal {
    /// The plan doesn't include the AI add-on. `upgrade_url` is the operator's upgrade page.
    #[error("{}", not_included(upgrade_url.as_deref()))]
    NotIncluded { upgrade_url: Option<String> },
    /// This month's allowance is used up. `renews_on` reads "1 December".
    #[error("You've used this month's Cilica allowance. It renews on {renews_on}. Until then, choose another provider in Settings › AI.")]
    QuotaExceeded { renews_on: String },
    /// Too many requests this minute.
    #[error("Cilica's server is busy right now. Try again in a minute.")]
    Busy,
    /// Too many replies at once for the account.
    #[error("Cilica is already answering in other conversations. Wait for one to finish, then try again.")]
    TooManyActive,
    /// The provider behind the server isn't answering.
    #[error("The server's AI provider isn't answering right now. Try again in a minute.")]
    Unavailable,
    /// The provider turned down the server's own key.
    #[error("The server's AI provider turned down the server's key, so Cilica can't answer right now. Tell whoever runs your server.")]
    KeyRefused,
    /// The model isn't offered any more.
    #[error("The server doesn't offer “{model}” any more. Pick another model in Settings › AI.")]
    ModelGone { model: String },
    /// The request carried tools the provider would run. Cilica never sends those.
    #[error("The server only relays tools Cilica runs itself. Try again, and if it keeps happening, tell whoever runs your server.")]
    UnsupportedTool,
    /// The conversation is larger than the server takes.
    #[error("This conversation is too large to send. Start a new one, or ask about fewer images.")]
    TooLarge,
    /// The session ended (signed out elsewhere, expired).
    #[error("Your session on the server has ended. Sign in again in Settings › Account and sync.")]
    SessionEnded,
    /// The app isn't signed in to a server.
    #[error("Sign in to a Cilica server in Settings › Account and sync to use Cilica's own models, or choose another provider in Settings › AI.")]
    SignedOut,
    /// This computer isn't set up for the account (or was removed from it).
    #[error("This computer isn't set up for your account yet. Set it up in Settings › Account and sync, then try again.")]
    DeviceNotSetUp,
    /// The server answered with a redirect. Cilica never follows one with the session.
    #[error("The server tried to send Cilica to another address, which Cilica never follows. Tell whoever runs your server.")]
    Redirected,
}

/// The not-included copy, with the upgrade page when the operator set one.
fn not_included(upgrade_url: Option<&str>) -> String {
    match upgrade_url {
        Some(url) => format!("Cilica's own models aren't included in your plan. Add them at {}, or choose another provider in Settings › AI.", readable_url(url)),
        None => "Cilica's own models aren't included in your plan on this server. Choose another provider in Settings › AI.".into(),
    }
}

/// An address as people read it: `https://cilica.si/upgrade` → `cilica.si/upgrade`.
fn readable_url(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    rest.trim_end_matches('/')
}

impl GatewayRefusal {
    /// Worth trying again after a pause.
    pub fn is_retryable(&self) -> bool {
        matches!(self, Self::Busy | Self::TooManyActive | Self::Unavailable)
    }

    /// Something the person has to change (plan, sign-in, setup) rather than wait out.
    pub fn needs_action(&self) -> bool {
        matches!(self, Self::NotIncluded { .. } | Self::QuotaExceeded { .. } | Self::SessionEnded | Self::SignedOut | Self::DeviceNotSetUp)
    }
}

/// The day this month's allowance renews: the first of next month, in UTC as the server meters.
pub fn renewal_day() -> String {
    cilica_domain::allowance_renewal_day(cilica_domain::now())
}

/// The gateway's error body.
#[derive(Deserialize)]
struct ErrorBody {
    error: ErrorDetail,
}

/// The inner object of a gateway error. Upstream errors that pass through have no `code`.
#[derive(Deserialize)]
struct ErrorDetail {
    code: Option<String>,
}

// ---------- Gateway ---------- //

/// What the provider clients share when they talk to the gateway: where to send requests and how
/// to sign them, how to read its refusals, and where usage warnings go.
#[derive(Clone)]
pub(crate) struct Gateway {
    access: AccessLoader,
    api: GatewayApi,
    on_usage_warning: Option<UsageWarningHook>,
    upgrade_url: Option<String>,
}

impl Gateway {
    /// The signed-in server's API root, with the session and this device as headers.
    pub async fn target(&self) -> Result<Target, LlmError> {
        let access = (self.access)().await?;
        let root = access.server_url.trim_end_matches('/');
        Ok(Target {
            base_url: format!("{root}{}", self.api.root()),
            headers: vec![("authorization", format!("Bearer {}", access.token)), ("x-cilica-device", access.device_id)],
        })
    }

    /// Passes a usage warning on, when the reply carries one.
    pub fn read_headers(&self, headers: &reqwest::header::HeaderMap) {
        let percent = headers.get(USAGE_WARNING_HEADER).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<f64>().ok());
        if let (Some(percent), Some(hook)) = (percent, &self.on_usage_warning)
            && percent.is_finite()
        {
            hook(percent.clamp(0.0, 100.0).round() as u8);
        }
    }

    /// The gateway's own refusal for an error reply, or `None` for an upstream error passed
    /// through as the provider sent it.
    pub fn refusal(&self, status: u16, body: &str, model: &str) -> Option<LlmError> {
        let code = serde_json::from_str::<ErrorBody>(body).ok().and_then(|b| b.error.code).unwrap_or_default();
        let refusal = match (status, code.as_str()) {
            (300..=399, _) => GatewayRefusal::Redirected,
            (401, _) => GatewayRefusal::SessionEnded,
            // Upstream 403s become 502s at the gateway, so a 403 is about this device
            (403, _) => GatewayRefusal::DeviceNotSetUp,
            (402, "quota_exceeded") => GatewayRefusal::QuotaExceeded { renews_on: renewal_day() },
            (402, _) => GatewayRefusal::NotIncluded { upgrade_url: self.upgrade_url.clone() },
            (429, "too_many_active") => GatewayRefusal::TooManyActive,
            (429, "rate_limited") => GatewayRefusal::Busy,
            (502, "upstream_key_refused") => GatewayRefusal::KeyRefused,
            (502 | 503, "upstream_unavailable") => GatewayRefusal::Unavailable,
            (400, "unknown_model" | "wrong_protocol") => GatewayRefusal::ModelGone { model: model.to_string() },
            (400, "unsupported_tool") => GatewayRefusal::UnsupportedTool,
            (413, _) => GatewayRefusal::TooLarge,
            _ => return None,
        };
        Some(LlmError::Cilica(refusal))
    }

    /// The error for a failed reply: the gateway's refusal, or the provider's error by status.
    pub fn status_error(&self, status: u16, body: &str, model: &str) -> LlmError {
        self.refusal(status, body, model).unwrap_or_else(|| http::status_error(NAME, model, status, body))
    }
}

// ---------- Model directory ---------- //

/// The models the gateway offers, fetched on first use and again when one asked for is missing
/// or the list is old.
struct ModelDirectory {
    gateway: Gateway,
    http: reqwest::Client,
    cached: tokio::sync::Mutex<Option<(Instant, Vec<GatewayModel>)>>,
}

/// `GET /api/v1/ai/models`.
#[derive(Deserialize)]
struct ModelsWire {
    models: Vec<ModelWire>,
}

/// One model as the gateway lists it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelWire {
    id: String,
    #[serde(default)]
    display_name: String,
    protocol: String,
    #[serde(default)]
    context_window: Option<f64>,
}

impl ModelDirectory {
    /// The list, from memory while fresh.
    async fn list(&self, fresh: bool) -> Result<Vec<GatewayModel>, LlmError> {
        let mut cached = self.cached.lock().await;
        if !fresh && let Some((at, models)) = cached.as_ref() && at.elapsed() < MODELS_TTL {
            return Ok(models.clone());
        }
        let models = self.fetch().await?;
        *cached = Some((Instant::now(), models.clone()));
        Ok(models)
    }

    /// One model by id, fetching the list again once when it isn't there.
    async fn find(&self, id: &str) -> Result<GatewayModel, LlmError> {
        for fresh in [false, true] {
            if let Some(model) = self.list(fresh).await?.into_iter().find(|m| m.id == id) {
                return Ok(model);
            }
        }
        Err(LlmError::Cilica(GatewayRefusal::ModelGone { model: id.to_string() }))
    }

    /// Asks the server. Models in a protocol this app doesn't speak are left out.
    async fn fetch(&self) -> Result<Vec<GatewayModel>, LlmError> {
        let target = self.gateway.target().await?;
        // The list sits beside the two API roots: `{server}/api/v1/ai/models`
        let root = target.base_url.trim_end_matches(self.gateway.api.root());
        let response = target.sign(self.http.get(format!("{root}/api/v1/ai/models"))).send().await.map_err(|e| http::transport_error(NAME, &e))?;
        let status = response.status().as_u16();
        if !response.status().is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(self.gateway.status_error(status, &body, ""));
        }
        let wire: ModelsWire = response.json().await.map_err(|_| LlmError::Protocol("the server's model list could not be read".into()))?;
        Ok(wire.models.into_iter().filter_map(ModelWire::into_domain).collect())
    }
}

impl ModelWire {
    /// The app's view of the model, or `None` for a protocol it doesn't speak.
    fn into_domain(self) -> Option<GatewayModel> {
        let protocol = match self.protocol.as_str() {
            "anthropic" => GatewayProtocol::Anthropic,
            "openai" => GatewayProtocol::Openai,
            _ => return None,
        };
        let display_name = if self.display_name.trim().is_empty() { self.id.clone() } else { self.display_name.trim().to_string() };
        let context_window = self.context_window.filter(|n| n.is_finite() && *n > 0.0).map(|n| n.min(f64::from(u32::MAX)) as u32);
        Some(GatewayModel { id: self.id, display_name, protocol, context_window })
    }
}

// ---------- CilicaProvider ---------- //

/// Cilica's own models through the signed-in server. Each request goes to the client for its
/// model's protocol.
pub struct CilicaProvider {
    anthropic: Arc<AnthropicProvider>,
    openai: Arc<OpenAiCompatProvider>,
    directory: Arc<ModelDirectory>,
}

impl CilicaProvider {
    /// The provider, reaching the gateway with `access`.
    pub fn new(access: AccessLoader) -> Self {
        Self::build(access, None, None, RetryPolicy::default())
    }

    /// Tells `hook` whenever the gateway warns about the month's usage.
    pub fn with_usage_warning(self, hook: UsageWarningHook) -> Self {
        self.rebuild(|gateway| gateway.on_usage_warning = Some(hook.clone()))
    }

    /// The operator's upgrade page, named when the plan doesn't include the models.
    pub fn with_upgrade_url(self, url: Option<String>) -> Self {
        self.rebuild(|gateway| gateway.upgrade_url = url.clone())
    }

    /// Retries with `retry` (tests use no waiting).
    pub fn with_retry(self, retry: RetryPolicy) -> Self {
        let gateway = self.directory.gateway.clone();
        Self::build(gateway.access, gateway.on_usage_warning, gateway.upgrade_url, retry)
    }

    /// The models on offer, fresh from the server.
    pub async fn models(&self) -> Result<Vec<GatewayModel>, LlmError> {
        self.directory.list(true).await
    }

    /// The three clients sharing one gateway setup.
    fn build(access: AccessLoader, on_usage_warning: Option<UsageWarningHook>, upgrade_url: Option<String>, retry: RetryPolicy) -> Self {
        let gateway = |api| Gateway { access: access.clone(), api, on_usage_warning: on_usage_warning.clone(), upgrade_url: upgrade_url.clone() };
        Self {
            anthropic: Arc::new(AnthropicProvider::via_gateway(gateway(GatewayApi::Anthropic)).with_retry(retry)),
            openai: Arc::new(OpenAiCompatProvider::via_gateway(gateway(GatewayApi::OpenAi)).with_retry(retry)),
            directory: Arc::new(ModelDirectory { gateway: gateway(GatewayApi::Anthropic), http: http::client(false), cached: tokio::sync::Mutex::new(None) }),
        }
    }

    /// The same provider with its gateway setup changed by `change`.
    fn rebuild(self, change: impl Fn(&mut Gateway)) -> Self {
        let mut gateway = self.directory.gateway.clone();
        change(&mut gateway);
        let retry = self.anthropic.retry();
        Self::build(gateway.access, gateway.on_usage_warning, gateway.upgrade_url, retry)
    }
}

#[async_trait::async_trait]
impl Provider for CilicaProvider {
    fn display_name(&self) -> &str {
        NAME
    }

    /// Finds the model's protocol, then streams through that protocol's client.
    fn stream(&self, request: ChatRequest, cancel: CancellationToken) -> ChatStream {
        let (tx, rx) = mpsc::channel(64);
        let (anthropic, openai, directory) = (self.anthropic.clone(), self.openai.clone(), self.directory.clone());
        tokio::spawn(async move {
            // Which API the model is reached through
            let found = tokio::select! {
                found = directory.find(&request.model) => found,
                _ = cancel.cancelled() => Err(LlmError::Cancelled),
            };
            let model = match found {
                Ok(model) => model,
                Err(error) => {
                    let _ = tx.send(Err(error)).await;
                    return;
                }
            };

            // Relay that client's stream
            let mut inner = match model.protocol {
                GatewayProtocol::Anthropic => anthropic.stream(request, cancel),
                GatewayProtocol::Openai => openai.stream(request, cancel),
            };
            while let Some(item) = inner.next().await {
                if tx.send(item).await.is_err() {
                    break;
                }
            }
        });
        crate::receiver_stream(rx)
    }

    /// Lists the models: free, and checks the session, the device and the plan's access to them.
    async fn verify(&self) -> Result<(), LlmError> {
        match self.directory.list(true).await?.is_empty() {
            false => Ok(()),
            true => Err(LlmError::Unavailable("The server doesn't offer any models right now. Try again later, or choose another provider in Settings › AI.".into())),
        }
    }

    /// Claude models see images; others go by their names.
    async fn sees_images(&self, model: &str) -> bool {
        match self.directory.find(model).await {
            Ok(m) if m.protocol == GatewayProtocol::Anthropic => true,
            Ok(m) => crate::vision::name_sees_images(&m.id) || crate::vision::name_sees_images(&m.display_name),
            Err(_) => false,
        }
    }
}

/// The models the signed-in server offers, for Settings.
pub async fn list_models(access: AccessLoader) -> Result<Vec<GatewayModel>, LlmError> {
    CilicaProvider::new(access).models().await
}

// ---------- Tests ---------- //

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::http::test_server::{Canned, serve};
    use crate::{ChatMessage, StreamEvent, complete};

    /// Access to a fake gateway at `url`.
    fn access(url: &str) -> AccessLoader {
        let url = url.to_string();
        Arc::new(move || {
            let access = GatewayAccess { server_url: url.clone(), token: "session-token".into(), device_id: "0193a1b2-0000-7000-8000-000000000001".into() };
            Box::pin(async move { Ok(access) })
        })
    }

    /// The gateway's model list with one model per protocol.
    fn models() -> Canned {
        Canned::json(
            200,
            r#"{"models":[{"id":"cilica-sonnet","displayName":"Claude Sonnet","protocol":"anthropic","contextWindow":200000},
            {"id":"open-model","displayName":"Open model","protocol":"openai","contextWindow":null},{"id":"x","displayName":"X","protocol":"grpc"}]}"#,
        )
    }

    const ANTHROPIC_REPLY: &str = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":3}}}\n\n\
        event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n\
        event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello\"}}\n\n\
        event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n\
        event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":1}}\n\n\
        event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";

    const OPENAI_REPLY: &str = "data: {\"choices\":[{\"delta\":{\"content\":\"Hi\"}}]}\n\n\
        data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n\
        data: [DONE]\n\n";

    /// A request for `model`.
    fn request(model: &str) -> ChatRequest {
        ChatRequest::new(model, "system", vec![ChatMessage::user("Hi")])
    }

    #[tokio::test]
    async fn routes_each_model_to_its_protocol_with_the_session_and_device() {
        let (url, seen) = serve(vec![models(), Canned::sse(ANTHROPIC_REPLY), Canned::sse(OPENAI_REPLY)]).await;
        let provider = CilicaProvider::new(access(&url)).with_retry(RetryPolicy::immediate(0));

        let (text, _) = complete(&provider, request("cilica-sonnet"), CancellationToken::new()).await.unwrap();
        assert_eq!(text, "Hello");
        let (text, _) = complete(&provider, request("open-model"), CancellationToken::new()).await.unwrap();
        assert_eq!(text, "Hi");

        let seen = seen.lock().unwrap();
        assert!(seen[0].starts_with("GET /api/v1/ai/models "));
        assert!(seen[1].starts_with("POST /api/v1/ai/anthropic/v1/messages "));
        assert!(seen[2].starts_with("POST /api/v1/ai/openai/v1/chat/completions "));
        for request in seen.iter() {
            let lower = request.to_lowercase();
            assert!(lower.contains("authorization: bearer session-token"));
            assert!(lower.contains("x-cilica-device: 0193a1b2-0000-7000-8000-000000000001"));
            assert!(!lower.contains("x-api-key"), "the session goes in one header only");
        }
        // The gateway's id goes as the model, and Claude fallbacks are tried for unknown names
        assert!(seen[1].contains("\"model\":\"cilica-sonnet\""));
        assert!(seen[1].contains("\"fallbacks\":\"default\""));
    }

    #[tokio::test]
    async fn remembers_a_gateway_model_without_fallbacks() {
        let refused = Canned::json(400, r#"{"type":"error","error":{"type":"invalid_request_error","message":"fallbacks: not supported for this model"}}"#);
        let (url, seen) = serve(vec![models(), refused, Canned::sse(ANTHROPIC_REPLY), Canned::sse(ANTHROPIC_REPLY)]).await;
        let provider = CilicaProvider::new(access(&url)).with_retry(RetryPolicy::immediate(0));
        complete(&provider, request("cilica-sonnet"), CancellationToken::new()).await.unwrap();
        complete(&provider, request("cilica-sonnet"), CancellationToken::new()).await.unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 4);
        assert!(!seen[2].contains("fallbacks") && !seen[3].contains("fallbacks"), "asked once, then remembered");
    }

    #[tokio::test]
    async fn gateway_refusals_read_as_plain_copy() {
        let refusal = |status: u16, code: &str| Canned::json(status, &format!(r#"{{"error":{{"code":"{code}","message":"Server words."}}}}"#));
        let (url, _) = serve(vec![
            models(),
            refusal(402, "not_included"),
            refusal(402, "quota_exceeded"),
            refusal(502, "upstream_key_refused"),
            refusal(403, "forbidden"),
        ])
        .await;
        let provider = CilicaProvider::new(access(&url)).with_upgrade_url(Some("https://cilica.si/upgrade".into())).with_retry(RetryPolicy::immediate(0));
        let ask = || complete(&provider, request("cilica-sonnet"), CancellationToken::new());

        let not_included = ask().await.unwrap_err();
        assert_eq!(not_included.to_string(), "Cilica's own models aren't included in your plan. Add them at cilica.si/upgrade, or choose another provider in Settings › AI.");
        let quota = ask().await.unwrap_err();
        assert!(matches!(&quota, LlmError::Cilica(GatewayRefusal::QuotaExceeded { .. })));
        assert!(quota.to_string().contains(&format!("It renews on {}.", renewal_day())));
        assert_eq!(ask().await.unwrap_err(), LlmError::Cilica(GatewayRefusal::KeyRefused));
        assert_eq!(ask().await.unwrap_err(), LlmError::Cilica(GatewayRefusal::DeviceNotSetUp));
    }

    #[tokio::test]
    async fn a_busy_server_is_retried_after_its_hint() {
        let mut busy = Canned::json(503, r#"{"error":{"code":"upstream_unavailable","message":"Down."}}"#);
        busy.headers.push(("retry-after".into(), "0".into()));
        let (url, seen) = serve(vec![models(), busy, Canned::sse(ANTHROPIC_REPLY)]).await;
        let provider = CilicaProvider::new(access(&url)).with_retry(RetryPolicy::immediate(2));
        let (text, _) = complete(&provider, request("cilica-sonnet"), CancellationToken::new()).await.unwrap();
        assert_eq!(text, "Hello");
        assert_eq!(seen.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn usage_warnings_reach_the_hook() {
        let mut reply = Canned::sse(ANTHROPIC_REPLY);
        reply.headers.push((USAGE_WARNING_HEADER.into(), "85".into()));
        let (url, _) = serve(vec![models(), reply]).await;
        let warned = Arc::new(Mutex::new(Vec::new()));
        let hook = warned.clone();
        let provider = CilicaProvider::new(access(&url)).with_usage_warning(Arc::new(move |p| hook.lock().unwrap().push(p))).with_retry(RetryPolicy::immediate(0));
        let mut stream = provider.stream(request("cilica-sonnet"), CancellationToken::new());
        while let Some(event) = stream.next().await {
            if matches!(event.unwrap(), StreamEvent::Done(_)) {
                break;
            }
        }
        assert_eq!(*warned.lock().unwrap(), vec![85]);
    }

    #[tokio::test]
    async fn redirects_are_never_followed_with_the_session() {
        let mut moved = Canned::json(307, "");
        moved.headers.push(("location".into(), "https://elsewhere.example/steal".into()));
        let (url, seen) = serve(vec![moved]).await;
        let provider = CilicaProvider::new(access(&url));
        assert_eq!(provider.verify().await.unwrap_err(), LlmError::Cilica(GatewayRefusal::Redirected));
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn unknown_models_and_image_support_come_from_the_list() {
        let (url, _) = serve(vec![models(), models()]).await;
        let provider = CilicaProvider::new(access(&url));
        assert!(provider.sees_images("cilica-sonnet").await);
        assert!(!provider.sees_images("open-model").await);
        let models = provider.models().await.unwrap();
        assert_eq!(models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["cilica-sonnet", "open-model"]);
        assert_eq!(models[0].context_window, Some(200_000));
    }

    /// Against a real Cilica server: `CILICA_E2E='{"url":…,"token":…,"device":…}'` for a ready
    /// account on a plan with AI (see docs/architecture.md › Server-backed services).
    #[tokio::test]
    #[ignore = "needs a running Cilica server"]
    async fn live_gateway() {
        let e2e: serde_json::Value = serde_json::from_str(&std::env::var("CILICA_E2E").unwrap()).unwrap();
        let access: AccessLoader = {
            let access = GatewayAccess { server_url: e2e["url"].as_str().unwrap().into(), token: e2e["token"].as_str().unwrap().into(), device_id: e2e["device"].as_str().unwrap().into() };
            Arc::new(move || {
                let access = access.clone();
                Box::pin(async move { Ok(access) })
            })
        };
        let warned = Arc::new(Mutex::new(Vec::new()));
        let hook = warned.clone();
        let provider = CilicaProvider::new(access).with_usage_warning(Arc::new(move |p| hook.lock().unwrap().push(p)));
        let models = provider.models().await.unwrap();
        let model = models[0].id.clone();
        provider.verify().await.unwrap();
        // Spend past the allowance: replies keep finishing, then the next is refused with copy
        let mut refused = None;
        for _ in 0..4 {
            match complete(&provider, request(&model), CancellationToken::new()).await {
                Ok(_) => {}
                Err(error) => {
                    refused = Some(error);
                    break;
                }
            }
        }
        println!("models: {models:?}\nwarnings: {:?}\nrefused: {refused:?}", warned.lock().unwrap());
        assert!(matches!(refused, Some(LlmError::Cilica(GatewayRefusal::QuotaExceeded { .. }))));
    }

    #[test]
    fn the_renewal_day_is_the_first_of_a_month() {
        assert!(renewal_day().starts_with("1 "));
        assert_eq!(readable_url("https://cilica.si/upgrade/"), "cilica.si/upgrade");
    }
}
