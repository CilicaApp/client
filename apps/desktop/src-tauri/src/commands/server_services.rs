//! Cilica's own services on the signed-in server (docs/proposals/server-plan.md §11): the AI
//! gateway behind the assistant provider "Cilica", and the Cilica Cloud transcription engine.
//! The work lives in `cilica-llm` (`cilica::CilicaProvider`) and `cilica-stt`
//! (`cloud::cilica`); this module gives them the server, the session and this device from
//! `cilica_sync::Keys`, follows the account, and wires two commands.
//!
//! - Access is read fresh for every request, on the app's runtime, so a sign-out or a server
//!   change applies at once. The session token goes only to the signed-in server's address.
//! - Choosing either service is the person's explicit choice ([`choose_cilica_assistant`],
//!   [`choose_cilica_transcription`]); the engine or provider in use before is remembered. Signing
//!   out, or the server no longer offering it, switches back with a plain note.
//! - The server's usage warnings become one gentle toast per threshold, never an interruption.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use cilica_domain::*;
use cilica_llm::LlmError;
use cilica_llm::cilica::{AccessLoader, CilicaProvider, GatewayAccess, GatewayRefusal};
use cilica_stt::SttError;
use cilica_stt::cloud::cilica::{RelayAccess, RelayAccessLoader, RelayConfig};
use cilica_sync::{Account, Keys, ServiceAccess, SyncError};
use tauri::{AppHandle, Manager, State};

use crate::commands::recording::AreaSink;
use crate::core::Core;

// ---------- Offers ---------- //

/// Whether the signed-in server offers a service, as far as the app knows.
#[derive(Debug, Clone, PartialEq)]
enum Offer<T> {
    /// Signed in, but the server hasn't answered since the app started: change nothing.
    Unknown,
    /// Signed out, or the server doesn't offer it.
    No { signed_out: bool },
    Yes(T),
}

/// What the signed-in server offers, from the account's status.
#[derive(Debug, Clone, PartialEq)]
struct Offers {
    ai: Offer<Vec<GatewayModel>>,
    transcription: Offer<TranscriptionService>,
    /// The server's name, for notes.
    server: String,
}

impl Offers {
    /// What `status` says is on offer.
    fn of(status: &AccountStatus) -> Self {
        match status {
            AccountStatus::Local => Self { ai: Offer::No { signed_out: true }, transcription: Offer::No { signed_out: true }, server: String::new() },
            AccountStatus::SignedIn { connection, details: None, .. } => Self { ai: Offer::Unknown, transcription: Offer::Unknown, server: connection.server_name.clone() },
            AccountStatus::SignedIn { connection, details: Some(details), .. } => {
                let server = &details.server;
                let ai = match server.features.contains(&ServerFeature::Ai) && !server.ai_models.is_empty() {
                    true => Offer::Yes(server.ai_models.clone()),
                    false => Offer::No { signed_out: false },
                };
                let transcription = match (&server.transcription, server.features.contains(&ServerFeature::Transcription)) {
                    (Some(service), true) => Offer::Yes(service.clone()),
                    _ => Offer::No { signed_out: false },
                };
                Self { ai, transcription, server: connection.server_name.clone() }
            }
        }
    }
}

/// A plain note about a switch the app made, shown as a toast.
#[derive(Debug, Clone, PartialEq)]
struct SwitchNote {
    title: String,
    description: String,
    /// The settings page it concerns.
    page: &'static str,
}

/// Brings the settings in line with what's on offer: the transcription service's description
/// kept current, and either service given up (back to what was in use before) when signed out
/// or no longer offered. Returns a note for each switch.
fn reconcile(settings: &mut Settings, offers: &Offers) -> Vec<SwitchNote> {
    let mut notes = Vec::new();
    let why = |signed_out: bool, what: &str| match signed_out {
        true => "You signed out, so Cilica's own services aren't available.".to_string(),
        false => format!("{} doesn't offer {what} any more.", if offers.server.is_empty() { "The server" } else { &offers.server }),
    };

    // Transcription: keep the description fresh, or switch back
    let t = &mut settings.transcription;
    match &offers.transcription {
        Offer::Unknown => {}
        Offer::Yes(service) => t.cloud.relay = Some(Box::new(service.clone())),
        Offer::No { signed_out } => {
            t.cloud.relay = None;
            if t.engine == SttEngine::CilicaCloud {
                t.engine = t.engine_before_cilica.take().filter(|e| *e != SttEngine::CilicaCloud).unwrap_or_default();
                notes.push(SwitchNote {
                    title: format!("Transcription is back on {}", engine_name(t.engine)),
                    description: format!("{} Meetings are transcribed by {} again.", why(*signed_out, "cloud transcription"), engine_name(t.engine)),
                    page: "transcription",
                });
            }
        }
    }

    // The assistant: switch back when the models are gone
    let ai = &mut settings.ai;
    if let Offer::No { signed_out } = &offers.ai
        && ai.models.iter().any(|m| m.provider == ProviderKind::Cilica)
    {
        let was_in_use = ai.uses_cilica();
        ai.leave_cilica();
        let now = ai.standard().map_or(ProviderKind::Anthropic, |m| m.provider);
        if was_in_use {
            notes.push(SwitchNote {
                title: format!("Cilica is back on {}", provider_name(now)),
                description: format!("{} Check the models in Settings › AI.", why(*signed_out, "its own models")),
                page: "cilica",
            });
        }
    }
    notes
}

/// The model for answers and the fast one for titles and suggestions, from what the server
/// offers: the one asked for, else the one in use, else the first Claude model, else the first.
fn choose_models(models: &[GatewayModel], wanted: Option<&str>, current: &AiSettings) -> Option<(String, String)> {
    let offered = |id: &str| models.iter().any(|m| m.id == id);
    // The server model a choice uses now, when it's one of Cilica's still on offer
    let in_use = |model: Option<&AiModel>| model.filter(|m| m.provider == ProviderKind::Cilica && offered(&m.model)).map(|m| m.model.clone());
    let main = wanted
        .filter(|id| offered(id))
        .map(str::to_owned)
        .or_else(|| in_use(current.standard()))
        .or_else(|| models.iter().find(|m| m.protocol == GatewayProtocol::Anthropic).or(models.first()).map(|m| m.id.clone()))?;

    // A small model where the server has one: the name says so
    let small = |m: &&GatewayModel| {
        let name = format!("{} {}", m.id, m.display_name).to_lowercase();
        m.id != main && ["haiku", "mini", "fast", "small", "lite", "flash"].iter().any(|word| name.contains(word))
    };
    let fast = match in_use(current.small()).filter(|_| wanted.is_none()) {
        Some(fast) => fast,
        None => models.iter().find(small).map_or_else(|| main.clone(), |m| m.id.clone()),
    };
    Some((main, fast))
}

/// An engine's name in notes.
fn engine_name(engine: SttEngine) -> &'static str {
    match engine {
        SttEngine::WhisperLocal => "this computer",
        other => cilica_stt::cloud::display_name(other),
    }
}

/// A provider's name in notes.
fn provider_name(provider: ProviderKind) -> &'static str {
    match provider {
        ProviderKind::Anthropic => "Anthropic",
        ProviderKind::OpenaiCompat => "your OpenAI-compatible provider",
        ProviderKind::Ollama => "Ollama",
        ProviderKind::ClaudeCode => "Claude Code",
        ProviderKind::Cilica => "Cilica's own models",
    }
}

// ---------- Usage notices ---------- //

/// A metered service, for usage notices.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Metered {
    Ai,
    Transcription,
}

/// Which usage warnings were already shown this launch: one toast as each of 80%, 90% and 100%
/// of the month is first reached, per service.
#[derive(Default)]
struct UsageNotices {
    shown: HashMap<Metered, u8>,
}

impl UsageNotices {
    /// The threshold to announce for `percent`, once.
    fn announce(&mut self, service: Metered, percent: u8) -> Option<u8> {
        let threshold = [100, 90, 80].into_iter().find(|t| percent >= *t)?;
        let shown = self.shown.entry(service).or_default();
        if *shown >= threshold {
            return None;
        }
        *shown = threshold;
        Some(threshold)
    }
}

// ---------- ServerServices ---------- //

/// The signed-in server's own services, for the assistant and the recording pipeline.
pub struct ServerServices {
    keys: Arc<Keys>,
    events: Events,
    /// The account's latest status.
    status: Mutex<AccountStatus>,
    notices: Mutex<UsageNotices>,
}

impl ServerServices {
    // ---------- Access ---------- //

    /// The server, session and device, read on the app's runtime (the gateway and the relay may
    /// ask from their own threads).
    async fn access(&self) -> Result<ServiceAccess, SyncError> {
        let keys = Arc::clone(&self.keys);
        tauri::async_runtime::spawn(async move { keys.service_access().await }).await.unwrap_or(Err(SyncError::NotSignedIn))
    }

    /// Access for the AI gateway.
    pub fn gateway_access(self: &Arc<Self>) -> AccessLoader {
        let services = Arc::clone(self);
        Arc::new(move || {
            let services = Arc::clone(&services);
            Box::pin(async move {
                let access = services.access().await.map_err(gateway_error)?;
                Ok(GatewayAccess { server_url: access.server_url, token: access.token.expose().to_string(), device_id: access.device_id.to_string() })
            })
        })
    }

    /// Cilica Cloud's relay for the service the server described, or `None` when signed out.
    pub fn relay(self: &Arc<Self>, service: TranscriptionService) -> Option<RelayConfig> {
        if matches!(*self.status(), AccountStatus::Local) {
            return None;
        }
        let services = Arc::clone(self);
        let access: RelayAccessLoader = Arc::new(move || {
            let services = Arc::clone(&services);
            Box::pin(async move {
                let access = services.access().await.map_err(relay_error)?;
                Ok(RelayAccess { server_url: access.server_url, token: access.token.expose().to_string(), device_id: access.device_id.to_string() })
            })
        });
        let warn = Arc::clone(self);
        Some(RelayConfig { access, service, upgrade_url: self.upgrade_url(), on_usage_warning: Some(Arc::new(move |p| warn.usage_warned(Metered::Transcription, p))) })
    }

    // ---------- The assistant ---------- //

    /// The assistant's provider through the gateway. Fails fast, saying what to do, when it
    /// can't work yet.
    pub fn assistant_provider(self: &Arc<Self>) -> AppResult<CilicaProvider> {
        if let Some(problem) = self.assistant_problem() {
            return Err(AppError::unavailable(problem));
        }
        let warn = Arc::clone(self);
        Ok(CilicaProvider::new(self.gateway_access())
            .with_upgrade_url(self.upgrade_url())
            .with_usage_warning(Arc::new(move |p| warn.usage_warned(Metered::Ai, p))))
    }

    /// Why Cilica's own models can't answer yet, or `None` when they can.
    pub fn assistant_problem(&self) -> Option<String> {
        let status = self.status();
        let AccountStatus::SignedIn { connection, details, .. } = &*status else {
            return Some("Sign in to a Cilica server in Settings › Account and sync to use Cilica's own models.".into());
        };
        if let Some(details) = details {
            if !details.server.features.contains(&ServerFeature::Ai) || details.server.ai_models.is_empty() {
                return Some(format!("{} doesn't offer its own models. Choose another provider.", connection.server_name));
            }
            if !details.entitlements.features.contains(&ServerFeature::Ai) {
                return Some(GatewayRefusal::NotIncluded { upgrade_url: details.server.links.upgrade.clone() }.to_string());
            }
        }
        (!matches!(self.keys.status(), EncryptionStatus::Ready { .. })).then(|| GatewayRefusal::DeviceNotSetUp.to_string())
    }

    /// The name the server gives one of its models, when it still offers it.
    pub fn model_name(&self, id: &str) -> Option<String> {
        let status = self.status();
        let AccountStatus::SignedIn { details: Some(details), .. } = &*status else { return None };
        details.server.ai_models.iter().find(|m| m.id == id).map(|m| m.display_name.clone())
    }

    // ---------- Following the account ---------- //

    /// Takes in a new account status and brings the settings in line with what's on offer.
    async fn follow(&self, db: &cilica_store::Db, status: AccountStatus) -> AppResult<()> {
        let offers = Offers::of(&status);
        *self.status() = status;

        // Change the settings only when something changed
        let mut settings = db.get_settings().await?;
        let before = settings.clone();
        let notes = reconcile(&mut settings, &offers);
        if settings != before {
            db.set_settings(&settings).await?;
            self.events.emit(AppEvent::SettingsChanged { settings: db.get_settings().await? });
        }
        for note in notes {
            self.events.emit(AppEvent::Toast {
                toast: ToastRequest {
                    kind: ToastKind::Action,
                    title: note.title,
                    description: Some(note.description),
                    action_label: Some("Open settings".into()),
                    action: Some(ToastAction::OpenSettings { page: note.page.into() }),
                },
            });
        }
        Ok(())
    }

    // ---------- Helpers ---------- //

    /// The operator's upgrade page, when set.
    fn upgrade_url(&self) -> Option<String> {
        match &*self.status() {
            AccountStatus::SignedIn { details: Some(details), .. } => details.server.links.upgrade.clone(),
            _ => None,
        }
    }

    /// The server warned that `percent` of the month is used: a gentle note, once per threshold.
    fn usage_warned(&self, service: Metered, percent: u8) {
        let Some(threshold) = self.notices.lock().unwrap_or_else(|e| e.into_inner()).announce(service, percent) else {
            return;
        };
        let (what, page, carries_on) = match service {
            Metered::Ai => ("Cilica usage", "cilica", "Replies already started always finish."),
            Metered::Transcription => ("Cilica Cloud transcription", "transcription", "A meeting already being transcribed always finishes."),
        };
        let title = match threshold {
            100 => format!("You've used all of this month's {what}"),
            _ => format!("You've used {percent}% of this month's {what}"),
        };
        self.events.emit(AppEvent::Toast {
            toast: ToastRequest {
                kind: ToastKind::Action,
                title,
                description: Some(format!("{carries_on} It renews on {}.", allowance_renewal_day(now()))),
                action_label: Some("See usage".into()),
                action: Some(ToastAction::OpenSettings { page: page.into() }),
            },
        });
    }

    /// The account's latest status. A panic elsewhere never makes it unusable.
    fn status(&self) -> MutexGuard<'_, AccountStatus> {
        self.status.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// A failure to get access, for the assistant.
fn gateway_error(error: SyncError) -> LlmError {
    match error {
        SyncError::NotSignedIn => GatewayRefusal::SignedOut.into(),
        SyncError::SessionEnded => GatewayRefusal::SessionEnded.into(),
        SyncError::Locked => GatewayRefusal::DeviceNotSetUp.into(),
        other => LlmError::Unavailable(other.to_string()),
    }
}

/// A failure to get access, for transcription.
fn relay_error(error: SyncError) -> SttError {
    match error {
        SyncError::NotSignedIn => SttError::Refused(cilica_stt::cloud::cilica::SIGNED_OUT.into()),
        SyncError::SessionEnded => SttError::Refused("Your session on the server has ended. Sign in again in Settings › Account and sync, then start recording again.".into()),
        SyncError::Locked => SttError::Refused("This computer can't open your notes yet. Unlock it in Settings › Account and sync, then start recording again.".into()),
        other => SttError::Refused(other.to_string()),
    }
}

/// The services, once set up.
pub fn services(app: &AppHandle) -> Option<Arc<ServerServices>> {
    app.try_state::<Arc<ServerServices>>().map(|s| Arc::clone(s.inner()))
}

// ---------- Setup ---------- //

/// Builds the services beside the account and keys (call after `encryption::setup`) and has
/// them follow every `account_changed`.
pub fn setup(app: &AppHandle, core: &Core) -> AppResult<()> {
    let account = Arc::clone(app.state::<Arc<Account>>().inner());
    let keys = Arc::clone(app.state::<Arc<Keys>>().inner());
    let events: Events = Arc::new(AreaSink { inner: core.events.clone(), app: app.clone() });
    let services = Arc::new(ServerServices { keys, events, status: Mutex::new(AccountStatus::Local), notices: Mutex::default() });

    // Follow the account, one change at a time in order
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<AccountStatus>();
    core.on_event(move |event| {
        if let AppEvent::AccountChanged { status } = event {
            let _ = tx.send(status.clone());
        }
    });
    let (follower, db) = (Arc::clone(&services), core.db.clone());
    tauri::async_runtime::spawn(async move {
        // Where things stand at launch, then each change
        if let Ok(status) = account.status().await
            && let Err(error) = follower.follow(&db, status).await
        {
            tracing::warn!(message = %error.message, "could not check the server's services at launch");
        }
        while let Some(status) = rx.recv().await {
            if let Err(error) = follower.follow(&db, status).await {
                tracing::warn!(message = %error.message, "could not follow the account's services");
            }
        }
    });
    app.manage(services);
    Ok(())
}

// ---------- Commands ---------- //

type Svc<'a> = State<'a, Arc<ServerServices>>;

/// Use Cilica's own models for the assistant (the person chose it), with `model` if given. The
/// models chosen before are remembered and come back on sign-out.
#[tauri::command]
#[specta::specta]
pub async fn choose_cilica_assistant(core: State<'_, Core>, services: Svc<'_>, model: Option<String>) -> AppResult<Settings> {
    // What the server offers
    let models = match Offers::of(&services.status()).ai {
        Offer::Yes(models) => models,
        Offer::Unknown => {
            return Err(AppError::unavailable("Cilica is still checking with the server. Try again in a moment."));
        }
        Offer::No { .. } => {
            return Err(AppError::unavailable(services.assistant_problem().unwrap_or_else(|| "The server doesn't offer its own models.".into())));
        }
    };

    // Switch, remembering the models in use
    let mut settings = core.db.get_settings().await?;
    let (main, fast) = choose_models(&models, model.as_deref(), &settings.ai).ok_or_else(|| AppError::unavailable("The server doesn't offer any models right now."))?;
    settings.ai.choose_cilica(&main, &fast);
    save(&core, settings).await
}

/// Use Cilica Cloud for transcription (the person confirmed sending audio to the provider behind
/// it). The engine in use before is remembered and comes back on sign-out.
#[tauri::command]
#[specta::specta]
pub async fn choose_cilica_transcription(core: State<'_, Core>, services: Svc<'_>) -> AppResult<Settings> {
    let service = match Offers::of(&services.status()).transcription {
        Offer::Yes(service) => service,
        Offer::Unknown => {
            return Err(AppError::unavailable("Cilica is still checking with the server. Try again in a moment."));
        }
        Offer::No { signed_out: true } => {
            return Err(AppError::unavailable("Sign in to a Cilica server in Settings › Account and sync to use Cilica Cloud."));
        }
        Offer::No { signed_out: false } => {
            return Err(AppError::unavailable("This server doesn't offer cloud transcription."));
        }
    };
    let mut settings = core.db.get_settings().await?;
    let t = &mut settings.transcription;
    if t.engine != SttEngine::CilicaCloud {
        t.engine_before_cilica = Some(t.engine);
    }
    t.engine = SttEngine::CilicaCloud;
    t.cloud.relay = Some(Box::new(service));
    save(&core, settings).await
}

/// Saves the settings and tells everyone.
async fn save(core: &Core, settings: Settings) -> AppResult<Settings> {
    core.db.set_settings(&settings).await?;
    let saved = core.db.get_settings().await?;
    core.events.emit(AppEvent::SettingsChanged { settings: saved.clone() });
    Ok(saved)
}

// ---------- Tests ---------- //

#[cfg(test)]
mod tests {
    use super::*;

    /// A model offered through `protocol`.
    fn model(id: &str, protocol: GatewayProtocol) -> GatewayModel {
        GatewayModel { id: id.into(), display_name: id.into(), protocol, context_window: None }
    }

    /// A Soniox relay.
    fn soniox() -> TranscriptionService {
        TranscriptionService { provider: "Soniox".into(), protocol: "soniox".into(), transport: RelayTransport::Stream, live_speakers: true }
    }

    /// Offers with both services on.
    fn offering() -> Offers {
        Offers { ai: Offer::Yes(vec![model("sonnet", GatewayProtocol::Anthropic)]), transcription: Offer::Yes(soniox()), server: "Cilica Cloud".into() }
    }

    /// Nothing on offer.
    fn signed_out() -> Offers {
        Offers { ai: Offer::No { signed_out: true }, transcription: Offer::No { signed_out: true }, server: String::new() }
    }

    /// Settings using both services, after Soniox and Ollama.
    fn using_both() -> Settings {
        let mut settings = Settings::default();
        settings.transcription.engine = SttEngine::CilicaCloud;
        settings.transcription.engine_before_cilica = Some(SttEngine::Soniox);
        settings.transcription.cloud.relay = Some(Box::new(soniox()));
        let qwen = settings.ai.add(AiModel::new(ProviderKind::Ollama, "qwen3:8b", None));
        settings.ai.model_id = qwen.clone();
        settings.ai.small_model_id = qwen;
        settings.ai.choose_cilica("sonnet", "sonnet");
        settings
    }

    #[test]
    fn signing_out_switches_back_to_what_was_in_use_with_a_note() {
        let mut settings = using_both();
        let notes = reconcile(&mut settings, &signed_out());
        assert_eq!(settings.transcription.engine, SttEngine::Soniox);
        assert_eq!(settings.transcription.engine_before_cilica, None);
        assert_eq!(settings.transcription.cloud.relay, None);
        let standard = settings.ai.standard().unwrap();
        assert_eq!((standard.provider, standard.model.as_str()), (ProviderKind::Ollama, "qwen3:8b"));
        assert_eq!(settings.ai.small().unwrap().model, "qwen3:8b");
        assert!(settings.ai.models.iter().all(|m| m.provider != ProviderKind::Cilica));
        assert_eq!(notes.len(), 2);
        assert_eq!(notes[0].title, "Transcription is back on Soniox");
        assert!(notes[0].description.starts_with("You signed out"));
        assert_eq!(notes[1].title, "Cilica is back on Ollama");
    }

    #[test]
    fn with_nothing_remembered_it_falls_back_to_the_defaults() {
        let mut settings = using_both();
        settings.transcription.engine_before_cilica = None;
        settings.ai.before_cilica = None;
        let offers = Offers { ai: Offer::No { signed_out: false }, transcription: Offer::No { signed_out: false }, server: "Home".into() };
        let notes = reconcile(&mut settings, &offers);
        assert_eq!(settings.transcription.engine, SttEngine::WhisperLocal);
        assert_eq!(settings.ai.standard().unwrap().provider, ProviderKind::Anthropic);
        assert_eq!(notes[0].title, "Transcription is back on this computer");
        assert!(notes[0].description.starts_with("Home doesn't offer cloud transcription any more."));
    }

    #[test]
    fn nothing_changes_while_unknown_or_offered_except_the_description() {
        let mut settings = using_both();
        let before = settings.clone();
        let unknown = Offers { ai: Offer::Unknown, transcription: Offer::Unknown, server: "Cilica Cloud".into() };
        assert!(reconcile(&mut settings, &unknown).is_empty());
        assert_eq!(settings, before);

        let mut offers = offering();
        offers.transcription = Offer::Yes(TranscriptionService { provider: "Deepgram".into(), ..soniox() });
        assert!(reconcile(&mut settings, &offers).is_empty());
        assert_eq!(settings.transcription.engine, SttEngine::CilicaCloud);
        assert_eq!(settings.transcription.cloud.relay.as_ref().unwrap().provider, "Deepgram");

        // Someone using their own engine is never switched
        let mut own = Settings::default();
        own.transcription.engine = SttEngine::Deepgram;
        assert!(reconcile(&mut own, &signed_out()).is_empty());
        assert_eq!(own.transcription.engine, SttEngine::Deepgram);
    }

    #[test]
    fn models_are_chosen_from_what_the_server_offers() {
        let models = vec![model("llama", GatewayProtocol::Openai), model("sonnet", GatewayProtocol::Anthropic), model("haiku", GatewayProtocol::Anthropic)];
        let current = AiSettings::default();
        assert_eq!(choose_models(&models, None, &current), Some(("sonnet".into(), "haiku".into())));
        assert_eq!(choose_models(&models, Some("llama"), &current), Some(("llama".into(), "haiku".into())));
        assert_eq!(choose_models(&models, Some("gone"), &current), Some(("sonnet".into(), "haiku".into())));
        let only = vec![model("one", GatewayProtocol::Openai)];
        assert_eq!(choose_models(&only, None, &current), Some(("one".into(), "one".into())));
        assert_eq!(choose_models(&[], None, &current), None);
    }

    #[test]
    fn usage_is_announced_once_per_threshold() {
        let mut notices = UsageNotices::default();
        assert_eq!(notices.announce(Metered::Ai, 79), None);
        assert_eq!(notices.announce(Metered::Ai, 81), Some(80));
        assert_eq!(notices.announce(Metered::Ai, 85), None);
        assert_eq!(notices.announce(Metered::Transcription, 85), Some(80), "each service on its own");
        assert_eq!(notices.announce(Metered::Ai, 93), Some(90));
        assert_eq!(notices.announce(Metered::Ai, 100), Some(100));
        assert_eq!(notices.announce(Metered::Ai, 100), None);
    }

    #[test]
    fn offers_come_from_the_server_and_the_status() {
        assert_eq!(Offers::of(&AccountStatus::Local), signed_out());
    }
}
