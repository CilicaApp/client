//! The server's JSON, exactly as it sends it, and its conversion to the app's domain types.
//! Unknown fields are ignored and missing optional ones defaulted, so a newer server still reads.

use std::collections::BTreeMap;

use cilica_domain::{
    AccountUsage, Entitlements, EntitlementState, GatewayModel, GatewayProtocol, OperatorLinks, PlanQuotas, PlanRef, RelayTransport, ServerAccount, ServerFeature,
    ServerInfo, SignInMethods, SignUpPolicy, Timestamp, TranscriptionService,
};
use serde::Deserialize;

use super::address::ServerAddress;

// ---------- Capabilities ---------- //

/// `GET /.well-known/cilica`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CapabilitiesDocument {
    pub name: String,
    #[serde(default)]
    pub version: String,
    pub protocol: Protocol,
    pub sign_in: SignInWire,
    pub sign_up: SignUpPolicy,
    #[serde(default)]
    pub features: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    pub links: LinksWire,
    #[serde(default)]
    pub limits: LimitsWire,
}

/// The protocol range a server speaks.
#[derive(Debug, Deserialize)]
pub(crate) struct Protocol {
    pub current: u32,
    pub minimum: u32,
}

/// Sign-in methods as the server names them.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SignInWire {
    #[serde(default)]
    pub password: bool,
    #[serde(default)]
    pub magic_link: bool,
    #[serde(default)]
    pub passkey: bool,
    #[serde(default)]
    pub social: Vec<String>,
}

/// Operator links; any may be missing.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct LinksWire {
    pub upgrade: Option<String>,
    pub billing: Option<String>,
    pub privacy: Option<String>,
    pub support: Option<String>,
}

/// Server limits.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LimitsWire {
    #[serde(default)]
    pub max_upload_bytes: f64,
}

impl CapabilitiesDocument {
    /// The app's view of the document. Links that aren't safe web addresses are dropped.
    pub fn into_info(self, address: &ServerAddress) -> ServerInfo {
        let safe = |link: Option<String>| link.filter(|l| ServerAddress::is_safe_link(l));
        let ai_models = self.features.get("ai").map(ai_models).unwrap_or_default();
        let transcription = self.features.get("transcription").and_then(transcription_service);
        let name = self.name.trim();
        ServerInfo {
            url: address.to_string(),
            name: if name.is_empty() { address.host() } else { name.to_string() },
            version: self.version,
            sign_in: SignInMethods {
                password: self.sign_in.password,
                magic_link: self.sign_in.magic_link,
                passkey: self.sign_in.passkey,
                social: self.sign_in.social,
            },
            sign_up: self.sign_up,
            features: features(self.features.into_iter().filter(|(_, v)| !v.is_null() && *v != serde_json::Value::Bool(false)).map(|(k, _)| k)),
            links: OperatorLinks {
                upgrade: safe(self.links.upgrade),
                billing: safe(self.links.billing),
                privacy: safe(self.links.privacy),
                support: safe(self.links.support),
            },
            max_upload_bytes: self.limits.max_upload_bytes,
            ai_models,
            transcription,
        }
    }
}

// ---------- Feature details ---------- //

/// One model in `features.ai.details.models` or `GET /api/v1/ai/models`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GatewayModelWire {
    pub id: String,
    pub display_name: String,
    pub protocol: GatewayProtocol,
    #[serde(default)]
    pub context_window: Option<f64>,
}

impl GatewayModelWire {
    /// The app's view of the model.
    pub fn into_domain(self) -> GatewayModel {
        let display_name = if self.display_name.trim().is_empty() { self.id.clone() } else { self.display_name.trim().to_string() };
        let context_window = self.context_window.filter(|n| n.is_finite() && *n > 0.0).map(|n| n.min(f64::from(u32::MAX)) as u32);
        GatewayModel { id: self.id, display_name, protocol: self.protocol, context_window }
    }
}

/// `features.transcription.details`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptionWire {
    provider: String,
    protocol: String,
    transport: RelayTransport,
    #[serde(default)]
    live_speakers: bool,
}

/// The models in the `ai` feature's details. Models this app can't read are skipped.
fn ai_models(feature: &serde_json::Value) -> Vec<GatewayModel> {
    let Some(models) = feature.pointer("/details/models").and_then(serde_json::Value::as_array) else { return Vec::new() };
    models.iter().filter_map(|model| serde_json::from_value::<GatewayModelWire>(model.clone()).ok()).map(GatewayModelWire::into_domain).collect()
}

/// The `transcription` feature's details, when the app can read them.
fn transcription_service(feature: &serde_json::Value) -> Option<TranscriptionService> {
    let details = feature.get("details")?;
    let wire: TranscriptionWire = serde_json::from_value(details.clone()).ok()?;
    let provider = wire.provider.trim();
    Some(TranscriptionService {
        provider: if provider.is_empty() { "the server's transcription service".into() } else { provider.to_string() },
        protocol: wire.protocol,
        transport: wire.transport,
        live_speakers: wire.live_speakers,
    })
}

// ---------- Device sign-in ---------- //

/// `POST /api/auth/device/code`.
#[derive(Debug, Deserialize)]
pub(crate) struct DeviceCodeWire {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub verification_uri_complete: Option<String>,
    pub expires_in: u32,
    /// Seconds between polls; RFC 8628 says 5 when absent.
    pub interval: Option<u32>,
}

/// `POST /api/auth/device/token` when the person has approved.
#[derive(Debug, Deserialize)]
pub(crate) struct TokenWire {
    pub access_token: String,
}

/// An OAuth-style error (`authorization_pending`, `slow_down`, …).
#[derive(Debug, Deserialize)]
pub(crate) struct OAuthErrorWire {
    pub error: String,
    pub error_description: Option<String>,
}

// ---------- Errors ---------- //

/// The error shapes the server uses: `/api/v1` sends `{ error: { code, message } }`, Better Auth
/// sends `{ message, code }` or the OAuth `{ error, error_description }`.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub(crate) enum ErrorBody {
    Api { error: ApiErrorWire },
    /// `error` is the OAuth code; it only tells this shape apart from the others.
    OAuth {
        #[serde(rename = "error")]
        _code: String,
        error_description: Option<String>,
    },
    Auth { message: String },
}

/// The inner object of an `/api/v1` error.
#[derive(Debug, Deserialize)]
pub(crate) struct ApiErrorWire {
    pub code: Option<String>,
    pub message: String,
}

impl ErrorBody {
    /// The machine-readable reason (`keys_exist`, `epoch_conflict`), when the API gave one.
    pub fn code(&self) -> Option<String> {
        match self {
            Self::Api { error } => error.code.clone(),
            Self::OAuth { .. } | Self::Auth { .. } => None,
        }
    }

    /// The sentence for people, when the server wrote one.
    pub fn message(self) -> Option<String> {
        let message = match self {
            Self::Api { error } => error.message,
            Self::OAuth { error_description, .. } => error_description?,
            Self::Auth { message } => message,
        };
        let message = message.trim().to_string();
        (!message.is_empty()).then_some(message)
    }
}

// ---------- Account ---------- //

/// `GET /api/v1/me`.
#[derive(Debug, Deserialize)]
pub(crate) struct MeWire {
    pub account: AccountWire,
    pub entitlements: EntitlementsWire,
    #[serde(default)]
    pub usage: Option<UsageWire>,
}

/// The usage part of `/me`: this period's metering.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageWire {
    pub period: PeriodWire,
    #[serde(default)]
    pub ai_credits: f64,
    #[serde(default)]
    pub transcription_seconds: f64,
    #[serde(default)]
    pub storage_bytes: f64,
}

/// A metering period.
#[derive(Debug, Deserialize)]
pub(crate) struct PeriodWire {
    pub start: Timestamp,
    pub end: Timestamp,
}

/// The account part of `/me`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountWire {
    pub id: String,
    pub email: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub email_verified: bool,
}

/// A plan or add-on.
#[derive(Debug, Deserialize)]
pub(crate) struct PlanWire {
    pub id: String,
    pub name: String,
}

/// The entitlements part of `/me`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EntitlementsWire {
    pub plan: PlanWire,
    #[serde(default)]
    pub addons: Vec<PlanWire>,
    #[serde(default)]
    pub features: BTreeMap<String, bool>,
    #[serde(default)]
    pub quotas: QuotasWire,
    pub state: EntitlementState,
    pub valid_until: Option<Timestamp>,
}

/// Quotas; a missing one is unlimited.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QuotasWire {
    pub storage_bytes: Option<f64>,
    pub transcription_seconds_per_month: Option<f64>,
    pub ai_credits_per_month: Option<f64>,
    pub seats: Option<f64>,
    pub remote_tasks: Option<f64>,
}

impl MeWire {
    /// The app's view of the account and what it can use.
    pub fn into_domain(self) -> (ServerAccount, Entitlements) {
        let account = ServerAccount { id: self.account.id, email: self.account.email, name: self.account.name, email_verified: self.account.email_verified };
        let e = self.entitlements;
        let plan = |p: PlanWire| PlanRef { id: p.id, name: p.name };
        let entitlements = Entitlements {
            plan: plan(e.plan),
            addons: e.addons.into_iter().map(plan).collect(),
            features: features(e.features.into_iter().filter(|(_, on)| *on).map(|(k, _)| k)),
            quotas: PlanQuotas {
                storage_bytes: e.quotas.storage_bytes,
                transcription_seconds_per_month: e.quotas.transcription_seconds_per_month,
                ai_credits_per_month: e.quotas.ai_credits_per_month,
                seats: e.quotas.seats,
                remote_tasks: e.quotas.remote_tasks,
            },
            state: e.state,
            valid_until: e.valid_until,
            usage: self.usage.map(|u| AccountUsage {
                period_start: u.period.start,
                period_end: u.period.end,
                ai_credits: u.ai_credits,
                transcription_seconds: u.transcription_seconds,
                storage_bytes: u.storage_bytes,
            }),
        };
        (account, entitlements)
    }
}

// ---------- Helpers ---------- //

/// Known feature names in a stable order; names this app doesn't know yet are skipped.
fn features(names: impl Iterator<Item = String>) -> Vec<ServerFeature> {
    let mut out: Vec<ServerFeature> = names
        .filter_map(|name| match name.as_str() {
            "sync" => Some(ServerFeature::Sync),
            "backup" => Some(ServerFeature::Backup),
            "webEditor" => Some(ServerFeature::WebEditor),
            "sharing" => Some(ServerFeature::Sharing),
            "linkSharing" => Some(ServerFeature::LinkSharing),
            "collaboration" => Some(ServerFeature::Collaboration),
            "transcription" => Some(ServerFeature::Transcription),
            "ai" => Some(ServerFeature::Ai),
            "remoteTasks" => Some(ServerFeature::RemoteTasks),
            "passkeyUnlock" => Some(ServerFeature::PasskeyUnlock),
            _ => None,
        })
        .collect();
    out.sort();
    out.dedup();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_capabilities_document_and_drops_unsafe_links() {
        let doc: CapabilitiesDocument = serde_json::from_str(
            r#"{"name":"Home server","version":"0.1.0","protocol":{"current":1,"minimum":1},
            "signIn":{"password":true,"magicLink":false,"passkey":true,"social":[]},
            "signUp":"invite","features":{"sync":{},"ai":{"details":{"models":["x"]}},"teleport":{}},
            "links":{"upgrade":"https://example.com/up","support":"javascript:alert(1)"},
            "limits":{"maxUploadBytes":536870912},"extra":true}"#,
        )
        .unwrap();
        let info = doc.into_info(&ServerAddress::parse("example.com").unwrap());
        assert_eq!(info.name, "Home server");
        assert_eq!(info.url, "https://example.com");
        assert_eq!(info.features, vec![ServerFeature::Sync, ServerFeature::Ai]);
        assert_eq!(info.links.upgrade.as_deref(), Some("https://example.com/up"));
        assert_eq!(info.links.support, None);
        assert_eq!(info.sign_up, SignUpPolicy::Invite);
        assert!(info.ai_models.is_empty(), "models the app can't read are skipped");
        assert_eq!(info.transcription, None);
    }

    #[test]
    fn reads_the_ai_models_and_the_transcription_service() {
        let doc: CapabilitiesDocument = serde_json::from_str(
            r#"{"name":"Cloud","protocol":{"current":1,"minimum":1},"signIn":{},"signUp":"open",
            "features":{"ai":{"details":{"models":[{"id":"sonnet","displayName":"Claude Sonnet","protocol":"anthropic"},
            {"id":"qwen","displayName":"","protocol":"openai"},{"id":"odd","displayName":"Odd","protocol":"grpc"}]}},
            "transcription":{"details":{"provider":"Soniox","protocol":"soniox","transport":"stream","liveSpeakers":true}}}}"#,
        )
        .unwrap();
        let info = doc.into_info(&ServerAddress::parse("example.com").unwrap());
        assert_eq!(info.ai_models.len(), 2);
        assert_eq!(info.ai_models[0].protocol, GatewayProtocol::Anthropic);
        assert_eq!(info.ai_models[1].display_name, "qwen");
        let service = info.transcription.unwrap();
        assert_eq!(service.provider, "Soniox");
        assert_eq!(service.transport, RelayTransport::Stream);
        assert!(service.live_speakers);
    }

    #[test]
    fn reads_usage_from_me() {
        let me: MeWire = serde_json::from_str(
            r#"{"account":{"id":"u1","email":"a@b.c"},"entitlements":{"plan":{"id":"p","name":"P"},"state":"active","validUntil":null},
            "usage":{"period":{"key":"2026-11","start":"2026-11-01T00:00:00.000Z","end":"2026-12-01T00:00:00.000Z"},"aiCredits":120,"transcriptionSeconds":3600,"storageBytes":5}}"#,
        )
        .unwrap();
        let (_, entitlements) = me.into_domain();
        let usage = entitlements.usage.unwrap();
        assert_eq!(usage.ai_credits, 120.0);
        assert_eq!(usage.transcription_seconds, 3600.0);
        assert_eq!(usage.period_end.to_rfc3339(), "2026-12-01T00:00:00+00:00");
    }

    #[test]
    fn reads_me_with_missing_quotas_as_unlimited() {
        let me: MeWire = serde_json::from_str(
            r#"{"account":{"id":"u1","email":"a@b.c","name":"A","emailVerified":true},
            "entitlements":{"plan":{"id":"free","name":"Free"},"addons":[],"features":{"sync":true,"ai":false},
            "quotas":{"storageBytes":1000},"state":"grace","validUntil":"2026-12-01T00:00:00.000Z"}}"#,
        )
        .unwrap();
        let (account, entitlements) = me.into_domain();
        assert_eq!(account.email, "a@b.c");
        assert_eq!(entitlements.features, vec![ServerFeature::Sync]);
        assert_eq!(entitlements.quotas.storage_bytes, Some(1000.0));
        assert_eq!(entitlements.quotas.seats, None);
        assert_eq!(entitlements.state, EntitlementState::Grace);
        assert!(entitlements.valid_until.is_some());
    }

    #[test]
    fn finds_the_message_in_each_error_shape() {
        let read = |s: &str| serde_json::from_str::<ErrorBody>(s).unwrap().message();
        assert_eq!(read(r#"{"error":{"code":"x","message":"Nope.","requestId":"r"}}"#).as_deref(), Some("Nope."));
        assert_eq!(read(r#"{"error":"access_denied","error_description":"Denied."}"#).as_deref(), Some("Denied."));
        assert_eq!(read(r#"{"message":"Invite only.","code":"X"}"#).as_deref(), Some("Invite only."));
        assert_eq!(read(r#"{"error":"slow_down"}"#), None);
    }
}
