//! Assistant threads, turns, proposals, audit log, providers. Owner: AI agent.
//!
//! Every command here is part of the IPC contract in `src/ipc/bindings.ts`. Keep names, arguments and
//! return types as they are unless the orchestrator agrees to a change; replace the stub bodies.
//!
//! API keys live only in the OS keychain (service `app.cilica.desktop`). A model with a `key_id`
//! reads the entry `key:<key_id>`, and models with the same id share it; one without reads its
//! provider's entry (one per provider, or per server for OpenAI-compatible ones), as every model did
//! before keys were kept per model. Keys are read on demand by the provider's key loader and never
//! logged, stored in SQLite or sent over IPC; only their last 4 characters are shown.

use std::path::PathBuf;
use std::sync::Arc;

use cilica_agent::{Agent, BridgeConfig, DbNoteStore, ProviderSource};
use cilica_domain::*;
use cilica_llm::anthropic::AnthropicProvider;
use cilica_llm::claude_code::{self, ClaudeCodeTextProvider};
use cilica_llm::openai::OpenAiCompatProvider;
use cilica_llm::{KeyLoader, LlmError, Provider};
use cilica_store::Db;
use tauri::{AppHandle, Manager, State};

use crate::core::Core;

// ── Keys ─────────────────────────────────────────────────────────────────

/// In-memory copy of keychain answers, so each provider's key is read from the keychain at most once
/// per launch (every read can raise a macOS access prompt).
///
/// Only definite answers are cached: a key, or "no entry". A failed read (keychain locked, access
/// denied) is not cached, so the next use asks again instead of staying keyless until relaunch.
/// The cache lives only in process memory; it is never persisted, logged or sent over IPC.
struct KeyCache {
    /// Account name → `Some(key)` or `None` for a confirmed missing entry.
    entries: std::sync::Mutex<std::collections::HashMap<String, Option<String>>>,
}

impl KeyCache {
    /// An empty cache.
    fn new() -> Self {
        Self { entries: std::sync::Mutex::new(std::collections::HashMap::new()) }
    }

    /// Returns the cached answer for `account`, or calls `load` once and caches a definite result.
    /// `load` returns `Ok(Some)` for a key, `Ok(None)` for no entry and `Err` for a failed read.
    fn get_or_load(&self, account: &str, load: impl FnOnce() -> Result<Option<String>, ()>) -> Option<String> {
        // Serve a cached answer without touching the keychain
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = entries.get(account) {
            return cached.clone();
        }

        // Read once; cache only definite answers
        match load() {
            Ok(value) => {
                let value = value.filter(|k| !k.trim().is_empty());
                entries.insert(account.to_string(), value.clone());
                value
            }
            Err(()) => None,
        }
    }

    /// Records a value the app just wrote (`Some`) or removed (`None`), so no re-read is needed.
    fn put(&self, account: &str, value: Option<String>) {
        self.entries.lock().unwrap_or_else(|e| e.into_inner()).insert(account.to_string(), value);
    }
}

/// The process-wide key cache behind [`KeyStore`].
static KEY_CACHE: std::sync::LazyLock<KeyCache> = std::sync::LazyLock::new(KeyCache::new);

/// Keychain account every OpenAI-compatible server shared before keys were kept per server. Still
/// read when a server has no key of its own.
const SHARED_COMPAT_ACCOUNT: &str = "openai_compat";

/// The OS keychain, read through [`KeyCache`]. A model with a key id reads `key:<id>`; one without
/// reads its provider's entry: one for Anthropic, and one per server for OpenAI-compatible
/// providers, so OpenRouter and Groq can each have their key.
pub struct KeyStore;

impl KeyStore {
    /// Keychain account for a provider and its server, or `None` for providers that take no key.
    fn account(kind: ProviderKind, base_url: Option<&str>) -> Option<String> {
        match kind {
            ProviderKind::Anthropic => Some("anthropic".to_string()),
            ProviderKind::OpenaiCompat => Some(match base_url.and_then(host_of) {
                Some(host) => format!("{SHARED_COMPAT_ACCOUNT}:{host}"),
                None => SHARED_COMPAT_ACCOUNT.to_string(),
            }),
            ProviderKind::Ollama | ProviderKind::ClaudeCode | ProviderKind::Cilica => None,
        }
    }

    /// Keychain account a model reads: its key id's, else its provider's. `None` when it takes no key.
    fn model_account(model: &AiModel) -> Option<String> {
        let provider = Self::account(model.provider, model.server())?;
        Some(model.key().map_or(provider, |id| format!("key:{id}")))
    }

    fn read(account: &str) -> Option<String> {
        KEY_CACHE.get_or_load(account, || crate::keychain::read(account).map_err(|_| ()))
    }

    /// The key, read from the keychain on first use and from memory after that. A server with no
    /// key of its own uses the one saved before keys were kept per server.
    pub fn get(kind: ProviderKind, base_url: Option<&str>) -> Option<String> {
        let account = Self::account(kind, base_url)?;
        Self::read(&account).or_else(|| (account != SHARED_COMPAT_ACCOUNT && kind == ProviderKind::OpenaiCompat).then(|| Self::read(SHARED_COMPAT_ACCOUNT)).flatten())
    }

    /// The key a model reads: its own (or shared) one, else its provider's.
    pub fn get_for(model: &AiModel) -> Option<String> {
        match model.key() {
            Some(_) => Self::read(&Self::model_account(model)?),
            None => Self::get(model.provider, model.server()),
        }
    }

    fn write(account: &str, key: &str) -> AppResult<()> {
        crate::keychain::write(account, key)
            .map_err(|_| AppError::unavailable("Cilica could not save the key in your keychain. Check that the keychain is unlocked and try again."))?;
        KEY_CACHE.put(account, Some(key.to_string()).filter(|k| !k.trim().is_empty()));
        Ok(())
    }

    fn delete(account: &str) -> AppResult<()> {
        crate::keychain::delete(account).map_err(|_| AppError::unavailable("Cilica could not remove the key from your keychain. Try again."))?;
        KEY_CACHE.put(account, None);
        Ok(())
    }

    /// Saves the key in the keychain and updates the cache.
    pub fn set(kind: ProviderKind, base_url: Option<&str>, key: &str) -> AppResult<()> {
        let account = Self::account(kind, base_url).ok_or_else(|| AppError::invalid("This provider doesn't use a key."))?;
        Self::write(&account, key)
    }

    /// Saves the key a model reads, for every model that shares it.
    pub fn set_for(model: &AiModel, key: &str) -> AppResult<()> {
        let account = Self::model_account(model).ok_or_else(|| AppError::invalid("This model doesn't use a key."))?;
        Self::write(&account, key)
    }

    /// Removes the key from the keychain and the cache, along with the shared one this server
    /// would otherwise fall back to.
    pub fn clear(kind: ProviderKind, base_url: Option<&str>) -> AppResult<()> {
        let Some(account) = Self::account(kind, base_url) else { return Ok(()) };
        let mut accounts = vec![account];
        if kind == ProviderKind::OpenaiCompat && accounts[0] != SHARED_COMPAT_ACCOUNT {
            accounts.push(SHARED_COMPAT_ACCOUNT.to_string());
        }
        for account in accounts {
            Self::delete(&account)?;
        }
        Ok(())
    }

    /// Removes the key a model reads.
    pub fn clear_for(model: &AiModel) -> AppResult<()> {
        match model.key() {
            Some(_) => Self::model_account(model).map_or(Ok(()), |account| Self::delete(&account)),
            None => Self::clear(model.provider, model.server()),
        }
    }

    /// Reads the model's key when a request needs it, so a key replaced meanwhile is used at once.
    fn loader(model: &AiModel) -> KeyLoader {
        let model = model.clone();
        Arc::new(move || KeyStore::get_for(&model))
    }

    /// Which added models read the same key, as groups of ids. Models that take no key are left out.
    fn sharing(models: &[AiModel]) -> std::collections::HashMap<String, Vec<String>> {
        let mut groups: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
        for model in models {
            if let Some(account) = Self::model_account(model) {
                groups.entry(account).or_default().push(model.id.clone());
            }
        }
        groups
    }
}

/// The last 4 characters of a key, so keys can be told apart without showing them.
fn key_hint(key: &str) -> Option<String> {
    let chars: Vec<char> = key.trim().chars().collect();
    (chars.len() >= 8).then(|| chars[chars.len() - 4..].iter().collect())
}

/// The host (and port) of a server address, lowercased: `https://OpenRouter.ai/api/v1` → `openrouter.ai`.
fn host_of(base_url: &str) -> Option<String> {
    let rest = base_url.trim();
    let rest = rest.split_once("://").map_or(rest, |(_, after)| after);
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default().rsplit('@').next().unwrap_or_default().to_lowercase();
    (!host.is_empty()).then_some(host)
}

// ── Providers ────────────────────────────────────────────────────────────

/// Builds providers from settings and keychain keys; supplies the Claude Code bridge config.
pub struct AppProviders {
    app: AppHandle,
    db: Db,
    db_path: PathBuf,
    data_dir: PathBuf,
}

/// A readable name for an OpenAI-compatible server.
fn compat_name(base_url: &str) -> &'static str {
    let u = base_url.to_lowercase();
    if u.contains("openrouter") {
        "OpenRouter"
    } else if u.contains("groq") {
        "Groq"
    } else if u.contains("api.openai.com") {
        "OpenAI"
    } else if u.contains(":1234") {
        "LM Studio"
    } else {
        "Your provider"
    }
}

fn is_local(base_url: &str) -> bool {
    let u = base_url.to_lowercase();
    u.contains("localhost") || u.contains("127.0.0.1") || u.contains("[::1]")
}

impl AppProviders {
    /// The provider for a model, reading its key from the keychain.
    fn build(&self, model: &AiModel) -> AppResult<Arc<dyn Provider>> {
        let key = KeyStore::get_for(model).is_some().then(|| KeyStore::loader(model));
        self.build_with(model, key)
    }

    /// The provider for a model with the given key. Anthropic needs a key; OpenAI-compatible
    /// servers do unless they run on this computer.
    fn build_with(&self, model: &AiModel, key: Option<KeyLoader>) -> AppResult<Arc<dyn Provider>> {
        Ok(match model.provider {
            ProviderKind::Anthropic => {
                // Fail fast with what to do, so turns, summaries and chips do not wait on the network.
                let key = key.ok_or_else(|| AppError::unavailable("Add your Anthropic API key in Settings › AI to use Cilica."))?;
                Arc::new(AnthropicProvider::new(key))
            }
            ProviderKind::OpenaiCompat => {
                let base = model
                    .server()
                    .ok_or_else(|| AppError::unavailable("Add the server address for your OpenAI-compatible provider in Settings › AI."))?
                    .to_string();
                // Local servers (LM Studio) work without a key; others need one.
                if key.is_none() && !is_local(&base) {
                    return Err(AppError::unavailable(format!("Add your {} API key in Settings › AI to use Cilica.", compat_name(&base))));
                }
                Arc::new(OpenAiCompatProvider::new(compat_name(&base), base, key))
            }
            ProviderKind::Ollama => Arc::new(OpenAiCompatProvider::ollama(model.server().map(str::to_string))),
            ProviderKind::ClaudeCode => {
                let binary = claude_code::find_binary()
                    .ok_or_else(|| AppError::unavailable("Claude Code is not installed. Install it or pick another model in Settings › AI."))?;
                Arc::new(ClaudeCodeTextProvider { binary, cwd: self.data_dir.join("claude-bridge") })
            }
            ProviderKind::Cilica => {
                let services = super::server_services::services(&self.app).ok_or_else(|| AppError::unavailable("Cilica is still starting. Try again in a moment."))?;
                Arc::new(services.assistant_provider()?)
            }
        })
    }
}

#[async_trait::async_trait]
impl ProviderSource for AppProviders {
    async fn ai_settings(&self) -> AiSettings {
        self.db.ai_settings().await.unwrap_or_default()
    }

    fn provider(&self, model: &AiModel) -> AppResult<Arc<dyn Provider>> {
        self.build(model)
    }

    fn bridge(&self) -> Option<BridgeConfig> {
        let exe = std::env::current_exe().ok()?;
        Some(BridgeConfig {
            binary: None,
            mcp_command: exe,
            mcp_args: vec![
                "--mcp".into(),
                "--db".into(),
                self.db_path.to_string_lossy().into_owned(),
                "--attachments".into(),
                self.data_dir.join(cilica_attachments::FOLDER).to_string_lossy().into_owned(),
            ],
            cwd: self.data_dir.join("claude-bridge"),
        })
    }
}

/// Managed state for this area.
pub struct AssistantState {
    pub agent: Agent,
    providers: Arc<AppProviders>,
}

/// The end-of-meeting summariser. The recording pipeline (Audio) asks for it when a meeting ends,
/// so it is looked up lazily rather than at setup.
pub fn summarizer(app: &AppHandle) -> std::sync::Arc<dyn MeetingSummarizer> {
    if let Some(state) = app.try_state::<AssistantState>() {
        return state.agent.summarizer();
    }
    struct Unavailable;
    #[async_trait::async_trait]
    impl MeetingSummarizer for Unavailable {
        async fn summarize_meeting(&self, _note_id: Id) -> AppResult<()> {
            Err(AppError::unavailable("Cilica is still starting. Try again in a moment."))
        }
    }
    std::sync::Arc::new(Unavailable)
}

/// The assistant service, for other areas (the scheduler).
pub fn agent(app: &AppHandle) -> Option<Agent> {
    app.try_state::<AssistantState>().map(|s| s.agent.clone())
}

/// Called once at startup, after the database is open. Create this area's services here and
/// register them with `app.manage(...)`.
pub fn setup(app: &AppHandle, core: &Core) -> AppResult<()> {
    let providers = Arc::new(AppProviders { app: app.clone(), db: core.db.clone(), db_path: core.data_dir.join("cilica.db"), data_dir: core.data_dir.clone() });
    let agent = Agent::new(core.db.clone(), Arc::new(DbNoteStore(core.db.clone())), core.events.clone(), providers.clone());
    // Models that can see images may look at the ones in notes (`view_images`).
    agent.set_image_store(cilica_attachments::ImageStore::new(core.data_dir.join(cilica_attachments::FOLDER)));
    // Settings › AI › Delete conversations after: at launch, then every hour.
    let housekeeper = agent.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            match housekeeper.delete_old_threads().await {
                Ok(0) => {}
                Ok(count) => tracing::info!(count, "deleted old conversations"),
                Err(error) => tracing::warn!(message = %error.message, "could not delete old conversations"),
            }
            tokio::time::sleep(std::time::Duration::from_secs(60 * 60)).await;
        }
    });
    app.manage(AssistantState { agent, providers });
    Ok(())
}

/// `cilica-desktop --mcp --db <path> …`: serve Cilica's tools over stdio for the Claude Code bridge.
/// Returns the process exit code. Called from `main` before the app starts.
pub fn run_mcp_server() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let parsed = match cilica_mcp::parse_args(&args) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("cilica --mcp: {e}");
            return 2;
        }
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("cilica --mcp: {e}");
            return 1;
        }
    };
    match runtime.block_on(cilica_mcp::run_stdio(parsed)) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("cilica --mcp: {e}");
            1
        }
    }
}

// ── Commands ─────────────────────────────────────────────────────────────

/// Whether Cilica, with the provider and model chosen now, can look at the images in notes.
/// When it can't, it still reads any text found in them.
#[tauri::command]
#[specta::specta]
pub async fn assistant_image_support(state: State<'_, AssistantState>) -> AppResult<AssistantImageSupport> {
    Ok(state.agent.image_support().await)
}

/// Newest first.
#[tauri::command]
#[specta::specta]
pub async fn list_threads(state: State<'_, AssistantState>) -> AppResult<Vec<Thread>> {
    state.agent.list_threads().await
}

#[tauri::command]
#[specta::specta]
pub async fn create_thread(state: State<'_, AssistantState>) -> AppResult<Thread> {
    state.agent.create_thread().await
}

#[tauri::command]
#[specta::specta]
pub async fn delete_thread(state: State<'_, AssistantState>, thread_id: Id) -> AppResult<()> {
    state.agent.delete_thread(thread_id).await
}

#[tauri::command]
#[specta::specta]
pub async fn get_thread_messages(state: State<'_, AssistantState>, thread_id: Id) -> AppResult<Vec<Message>> {
    state.agent.get_thread_messages(thread_id).await
}

/// Start an assistant turn. Returns the turn id at once; progress streams as Assistant events.
#[tauri::command]
#[specta::specta]
pub async fn send_message(state: State<'_, AssistantState>, thread_id: Id, text: String, view: ViewContext, options: TurnOptions) -> AppResult<Id> {
    state.agent.send_message(thread_id, text, view, options).await
}

/// Keep an answer (the bookmark under it), or stop keeping it. A conversation with a kept answer
/// is never cleared by Delete conversations after.
#[tauri::command]
#[specta::specta]
pub async fn set_message_kept(state: State<'_, AssistantState>, message_id: Id, kept: bool) -> AppResult<()> {
    state.agent.set_message_kept(message_id, kept).await
}

/// Two things you might ask after the newest answer in a conversation. Empty when suggestions
/// are off. Costs one small model call: ask once per answer.
#[tauri::command]
#[specta::specta]
pub async fn get_follow_ups(state: State<'_, AssistantState>, thread_id: Id) -> AppResult<Vec<String>> {
    state.agent.get_follow_ups(thread_id).await
}

#[tauri::command]
#[specta::specta]
pub async fn cancel_turn(state: State<'_, AssistantState>, turn_id: Id) -> AppResult<()> {
    state.agent.cancel_turn(turn_id);
    Ok(())
}

/// Three or four suggested prompts for the current view. Cached per note.
#[tauri::command]
#[specta::specta]
pub async fn get_prompt_chips(state: State<'_, AssistantState>, view: ViewContext) -> AppResult<Vec<PromptChip>> {
    state.agent.get_prompt_chips(&view).await
}

/// One short line about the user's week, or nothing. Ask at most once a day.
#[tauri::command]
#[specta::specta]
pub async fn get_week_line(state: State<'_, AssistantState>) -> AppResult<Option<String>> {
    state.agent.get_week_line().await
}

#[tauri::command]
#[specta::specta]
pub async fn list_proposals(state: State<'_, AssistantState>, status: Option<ProposalStatus>) -> AppResult<Vec<Proposal>> {
    state.agent.list_proposals(status).await
}

#[tauri::command]
#[specta::specta]
pub async fn get_proposal(state: State<'_, AssistantState>, proposal_id: Id) -> AppResult<Proposal> {
    state.agent.get_proposal(proposal_id).await
}

/// Apply a pending proposal. For EditNote, `final_md` is the body after the user accepted only some hunks; `None` applies the whole change.
#[tauri::command]
#[specta::specta]
pub async fn apply_proposal(state: State<'_, AssistantState>, proposal_id: Id, final_md: Option<String>) -> AppResult<Proposal> {
    state.agent.apply_proposal(proposal_id, final_md).await
}

#[tauri::command]
#[specta::specta]
pub async fn dismiss_proposal(state: State<'_, AssistantState>, proposal_id: Id) -> AppResult<Proposal> {
    state.agent.dismiss_proposal(proposal_id).await
}

/// The audit log, newest first.
#[tauri::command]
#[specta::specta]
pub async fn list_ai_actions(state: State<'_, AssistantState>, limit: u32, offset: u32) -> AppResult<Vec<AiAction>> {
    state.agent.list_ai_actions(limit, offset).await
}

#[tauri::command]
#[specta::specta]
pub async fn undo_ai_action(state: State<'_, AssistantState>, action_id: Id) -> AppResult<AiAction> {
    state.agent.undo_ai_action(action_id).await
}

/// Undo every applied action of a turn as one step. Returns how many were undone.
#[tauri::command]
#[specta::specta]
pub async fn undo_turn(state: State<'_, AssistantState>, turn_id: Id) -> AppResult<u32> {
    state.agent.undo_turn(turn_id).await
}

/// What each Ollama server has installed, asked once per server while statuses are worked out.
/// `None` means the server did not answer.
#[derive(Default)]
struct OllamaTags(std::collections::HashMap<String, Option<Vec<String>>>);

impl OllamaTags {
    async fn installed(&mut self, root: &str) -> Option<&[String]> {
        if !self.0.contains_key(root) {
            let manager = cilica_llm::ollama::OllamaManager::new(Arc::new(NullSink));
            self.0.insert(root.to_string(), manager.installed(root).await.ok());
        }
        self.0.get(root).and_then(|tags| tags.as_deref())
    }
}

/// Who serves a model, as people know it.
fn provider_name(model: &AiModel) -> &'static str {
    match model.provider {
        ProviderKind::Anthropic => "Anthropic",
        ProviderKind::OpenaiCompat => model.server().map_or("Your provider", compat_name),
        ProviderKind::Ollama => "Ollama",
        ProviderKind::ClaudeCode => "Claude Code",
        ProviderKind::Cilica => "Cilica",
    }
}

/// An added model as the UI shows it: its names, and whether it can answer now.
async fn status_of(app: &AppHandle, model: &AiModel, shares_key_with: Vec<String>, ollama: &mut OllamaTags, claude_code: &mut Option<ClaudeCodeStatus>) -> AiModelStatus {
    let key = KeyStore::get_for(model);
    let has_key = key.is_some();
    let services = (model.provider == ProviderKind::Cilica).then(|| super::server_services::services(app)).flatten();
    let problem = match model.provider {
        ProviderKind::Anthropic => (!has_key).then(|| "Add your Anthropic API key to use this model.".to_string()),
        ProviderKind::OpenaiCompat => match model.server() {
            None => Some("Add the server address for this model.".to_string()),
            Some(url) if !has_key && !is_local(url) => Some(format!("Add your {} API key to use this model.", compat_name(url))),
            Some(_) => None,
        },
        ProviderKind::Ollama => {
            // Ready only when Ollama answers and has the model.
            let root = cilica_llm::ollama::root_url(model.server());
            match ollama.installed(&root).await {
                None => Some("Ollama is not running. Start it, then try again.".to_string()),
                Some(tags) if !tags.iter().any(|t| t == &model.model || *t == format!("{}:latest", model.model)) => {
                    Some("This model is not downloaded. Download it under Local models.".to_string())
                }
                Some(_) => None,
            }
        }
        ProviderKind::Cilica => match &services {
            None => Some("Cilica is still starting. Try again in a moment.".to_string()),
            Some(services) => services.assistant_problem(),
        },
        ProviderKind::ClaudeCode => {
            if claude_code.is_none() {
                *claude_code = Some(claude_code::detect(None).await);
            }
            match claude_code.as_ref().map(|s| (s.installed, s.signed_in)) {
                Some((true, true)) => None,
                Some((true, false)) => Some("Claude Code is not signed in. Run `claude` once in a terminal to sign in.".to_string()),
                _ => Some("Claude Code is not installed.".to_string()),
            }
        }
    };
    // A server model goes by the name its server gives it
    let name = services.and_then(|s| s.model_name(&model.model)).unwrap_or_else(|| Agent::model_name(model));
    AiModelStatus {
        id: model.id.clone(),
        provider: model.provider,
        model: model.model.clone(),
        base_url: model.base_url.clone(),
        // "Claude" is said by the provider name beside it, unless you named it yourself.
        name: name.strip_prefix("Claude ").filter(|_| model.provider == ProviderKind::Anthropic && model.custom_name().is_none()).map(str::to_string).unwrap_or(name),
        provider_name: provider_name(model).to_string(),
        on_device: model.provider == ProviderKind::Ollama && cilica_llm::ollama::is_local_root(&cilica_llm::ollama::root_url(model.server()))
            || model.provider == ProviderKind::OpenaiCompat && model.server().is_some_and(is_local),
        has_key,
        key_hint: key.as_deref().and_then(key_hint),
        shares_key_with,
        ready: problem.is_none(),
        problem,
    }
}

/// Every added model, in the order of Settings › AI, with whether each can answer now.
#[tauri::command]
#[specta::specta]
pub async fn get_ai_models(state: State<'_, AssistantState>) -> AppResult<Vec<AiModelStatus>> {
    let settings = state.providers.ai_settings().await;
    let (mut ollama, mut claude_code) = (OllamaTags::default(), None);
    let groups = KeyStore::sharing(&settings.models);
    let mut out = Vec::with_capacity(settings.models.len());
    for model in &settings.models {
        let others = KeyStore::model_account(model)
            .and_then(|account| groups.get(&account))
            .map(|ids| ids.iter().filter(|id| **id != model.id).cloned().collect())
            .unwrap_or_default();
        out.push(status_of(&state.providers.app, model, others, &mut ollama, &mut claude_code).await);
    }
    Ok(out)
}

// ── Note summaries ───────────────────────────────────────────────────────

/// The editor left a note. `opened_at` is the note's `updated_at` when it opened. If it changed
/// meanwhile and Summarise notes you change is on, the small model writes its preview summary in
/// the background. Returns at once.
#[tauri::command]
#[specta::specta]
pub async fn note_left(state: State<'_, AssistantState>, note_id: Id, opened_at: Timestamp) -> AppResult<()> {
    state.agent.note_left(note_id, opened_at);
    Ok(())
}

/// How many notes Summarise existing notes would send, and how a run is going.
#[tauri::command]
#[specta::specta]
pub async fn get_gist_status(state: State<'_, AssistantState>) -> AppResult<GistStatus> {
    state.agent.gist_status().await
}

/// Summarise every note that has no summary yet, one after another. Progress arrives as
/// `gist_progress` events.
#[tauri::command]
#[specta::specta]
pub async fn start_gist_backfill(state: State<'_, AssistantState>) -> AppResult<GistStatus> {
    state.agent.start_gist_backfill().await
}

/// Stop summarising existing notes. Summaries already written stay.
#[tauri::command]
#[specta::specta]
pub async fn cancel_gist_backfill(state: State<'_, AssistantState>) -> AppResult<()> {
    state.agent.cancel_gist_backfill();
    Ok(())
}

/// Store an API key in the OS keychain and check it against the server it is for (`base_url`,
/// for an OpenAI-compatible provider). A rejected key is an error and is not kept. `Some(note)`
/// means the key is saved but could not be checked just now.
#[tauri::command]
#[specta::specta]
pub async fn set_provider_key(state: State<'_, AssistantState>, kind: ProviderKind, base_url: Option<String>, key: String) -> AppResult<Option<String>> {
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err(AppError::invalid("Paste a key first."));
    }
    let server = base_url.as_deref();
    KeyStore::set(kind, server, &key)?;
    let Ok(provider) = state.providers.build(&AiModel::new(kind, "", base_url.clone())) else { return Ok(None) };
    Ok(match tokio::time::timeout(std::time::Duration::from_secs(15), provider.verify()).await {
        Ok(Ok(())) => None,
        Ok(Err(e @ LlmError::Auth { .. })) => {
            // A rejected key is not kept.
            KeyStore::clear(kind, server)?;
            return Err(e.into());
        }
        Ok(Err(e)) => Some(format!("Saved. {e}")),
        Err(_) => Some("Saved. Cilica could not check the key just now.".into()),
    })
}

/// Check a model's key against its server and, when the server accepts it, save it in the
/// keychain for that model and every model sharing its key. The model need not be added yet, so
/// a new model's key is checked before the model is. A rejected key is an error and nothing is
/// saved. `Some(note)` means the key is saved but could not be checked just now.
#[tauri::command]
#[specta::specta]
pub async fn set_model_key(state: State<'_, AssistantState>, model: AiModel, key: String) -> AppResult<Option<String>> {
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err(AppError::invalid("Paste a key first."));
    }
    let candidate = key.clone();
    let provider = state.providers.build_with(&model, Some(Arc::new(move || Some(candidate.clone()))))?;
    let note = match tokio::time::timeout(std::time::Duration::from_secs(15), provider.verify()).await {
        Ok(Ok(())) => None,
        Ok(Err(e @ LlmError::Auth { .. })) => return Err(e.into()),
        Ok(Err(e)) => Some(format!("Saved. {e}")),
        Err(_) => Some("Saved. Cilica could not check the key just now.".into()),
    };
    KeyStore::set_for(&model, &key)?;
    Ok(note)
}

/// Remove the key a model reads from the keychain. Call it once no added model reads that key.
#[tauri::command]
#[specta::specta]
pub async fn clear_model_key(model: AiModel) -> AppResult<()> {
    KeyStore::clear_for(&model)
}

#[tauri::command]
#[specta::specta]
pub async fn clear_provider_key(kind: ProviderKind, base_url: Option<String>) -> AppResult<()> {
    KeyStore::clear(kind, base_url.as_deref())
}

#[tauri::command]
#[specta::specta]
pub async fn detect_claude_code() -> AppResult<ClaudeCodeStatus> {
    Ok(claude_code::detect(None).await)
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use cilica_domain::ProviderKind;

    use cilica_domain::AiModel;

    use super::{KeyCache, KeyStore, host_of, key_hint};

    /// OpenAI-compatible keys are kept per server host; other providers ignore the server.
    #[test]
    fn keeps_a_key_account_per_server() {
        let account = |kind, url| KeyStore::account(kind, url);
        assert_eq!(account(ProviderKind::OpenaiCompat, Some("https://OpenRouter.ai/api/v1")).as_deref(), Some("openai_compat:openrouter.ai"));
        assert_eq!(account(ProviderKind::OpenaiCompat, Some("https://api.groq.com/openai/v1/")).as_deref(), Some("openai_compat:api.groq.com"));
        assert_eq!(account(ProviderKind::OpenaiCompat, Some("localhost:1234/v1")).as_deref(), Some("openai_compat:localhost:1234"));
        assert_eq!(account(ProviderKind::OpenaiCompat, None).as_deref(), Some("openai_compat"));
        assert_eq!(account(ProviderKind::OpenaiCompat, Some("  ")).as_deref(), Some("openai_compat"));
        assert_eq!(account(ProviderKind::Anthropic, Some("https://example.com")).as_deref(), Some("anthropic"));
        assert_eq!(account(ProviderKind::Ollama, None), None);
        assert_eq!(host_of("https://user:pw@Host.example:8080/v1?x=1").as_deref(), Some("host.example:8080"));
    }

    /// A model with a key id reads its own entry; one without reads its provider's, so models
    /// added before keys were kept per model keep working. Models that take no key have none.
    #[test]
    fn a_model_reads_its_own_key_or_its_providers() {
        let mut claude = AiModel::new(ProviderKind::Anthropic, "claude-sonnet-5-5", None);
        assert_eq!(KeyStore::model_account(&claude).as_deref(), Some("anthropic"));
        claude.key_id = Some("k1".into());
        assert_eq!(KeyStore::model_account(&claude).as_deref(), Some("key:k1"));
        claude.key_id = Some("  ".into());
        assert_eq!(KeyStore::model_account(&claude).as_deref(), Some("anthropic"));

        let groq = AiModel::new(ProviderKind::OpenaiCompat, "llama-3.3-70b", Some("https://api.groq.com/openai/v1".into()));
        assert_eq!(KeyStore::model_account(&groq).as_deref(), Some("openai_compat:api.groq.com"));

        let mut local = AiModel::new(ProviderKind::Ollama, "qwen3:8b", None);
        local.key_id = Some("k1".into());
        assert_eq!(KeyStore::model_account(&local), None);
    }

    /// Models with the same key id, or none on the same provider, are told they share a key.
    #[test]
    fn groups_models_that_read_the_same_key() {
        let with_key = |id: &str, key: Option<&str>| {
            let mut m = AiModel::new(ProviderKind::Anthropic, "claude-haiku-5-5", None);
            m.id = id.into();
            m.key_id = key.map(Into::into);
            m
        };
        let models = vec![with_key("a", None), with_key("b", None), with_key("c", Some("k1")), with_key("d", Some("k1")), with_key("e", Some("k2")), AiModel::new(ProviderKind::Ollama, "qwen3:8b", None)];
        let groups = KeyStore::sharing(&models);
        assert_eq!(groups.get("anthropic"), Some(&vec!["a".to_string(), "b".to_string()]));
        assert_eq!(groups.get("key:k1"), Some(&vec!["c".to_string(), "d".to_string()]));
        assert_eq!(groups.get("key:k2"), Some(&vec!["e".to_string()]));
        assert_eq!(groups.len(), 3);
    }

    /// Only the last 4 characters are shown, and only for a key long enough to keep the rest hidden.
    #[test]
    fn hints_at_a_key_by_its_last_four_characters() {
        assert_eq!(key_hint(" sk-ant-api03-abcd1234 ").as_deref(), Some("1234"));
        assert_eq!(key_hint("short"), None);
        assert_eq!(key_hint("sk-ant-é€ab").as_deref(), Some("é€ab"));
    }

    /// A found key is read once and then served from memory.
    #[test]
    fn reads_a_key_once() {
        let cache = KeyCache::new();
        let reads = Cell::new(0);
        let load = || {
            reads.set(reads.get() + 1);
            Ok(Some("sk-test".to_string()))
        };
        assert_eq!(cache.get_or_load("anthropic", load), Some("sk-test".into()));
        assert_eq!(cache.get_or_load("anthropic", load), Some("sk-test".into()));
        assert_eq!(reads.get(), 1);
    }

    /// A confirmed missing entry is cached too, so a keyless launch doesn't keep asking.
    #[test]
    fn caches_a_missing_entry() {
        let cache = KeyCache::new();
        let reads = Cell::new(0);
        let load = || {
            reads.set(reads.get() + 1);
            Ok(None)
        };
        assert_eq!(cache.get_or_load("anthropic", load), None);
        assert_eq!(cache.get_or_load("anthropic", load), None);
        assert_eq!(reads.get(), 1);
    }

    /// A failed read (denied, locked) is retried on next use instead of sticking.
    #[test]
    fn retries_after_a_failed_read() {
        let cache = KeyCache::new();
        assert_eq!(cache.get_or_load("anthropic", || Err(())), None);
        assert_eq!(cache.get_or_load("anthropic", || Ok(Some("sk-test".into()))), Some("sk-test".into()));
    }

    /// A blank key counts as no key.
    #[test]
    fn treats_a_blank_key_as_missing() {
        let cache = KeyCache::new();
        assert_eq!(cache.get_or_load("anthropic", || Ok(Some("  ".into()))), None);
    }

    /// Writes from Settings replace the cached answer without a keychain read.
    #[test]
    fn put_overrides_the_cached_answer() {
        let cache = KeyCache::new();
        assert_eq!(cache.get_or_load("anthropic", || Ok(None)), None);
        cache.put("anthropic", Some("sk-new".into()));
        assert_eq!(cache.get_or_load("anthropic", || panic!("should not read")), Some("sk-new".into()));
        cache.put("anthropic", None);
        assert_eq!(cache.get_or_load("anthropic", || panic!("should not read")), None);
    }

    /// Accounts are cached independently.
    #[test]
    fn keeps_accounts_apart() {
        let cache = KeyCache::new();
        cache.put("anthropic", Some("sk-a".into()));
        assert_eq!(cache.get_or_load("openai_compat", || Ok(Some("sk-o".into()))), Some("sk-o".into()));
        assert_eq!(cache.get_or_load("anthropic", || panic!("should not read")), Some("sk-a".into()));
    }
}
