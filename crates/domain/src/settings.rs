use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::{ProviderKind, TranscriptionService};

/// The theme: which palette and pixel scene the window wears. Each one has a light and a dark
/// version; [`ColorScheme`] picks between them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum ThemeMode {
    /// Cilica's own colours, with no scene.
    #[default]
    Plain,
    /// The pixel ridgeline: dawn in light, night with stars in dark.
    Ridgeline,
    /// Plum and lilac over a violet ridgeline.
    Dusk,
    /// Sage and green over a pine forest.
    Pines,
    /// Sand and rust over desert buttes.
    Mesa,
    /// Sea-glass and cobalt over a headland and a lighthouse.
    Ocean,
    /// Steel and indigo over a skyline: glass by day, lit windows by night.
    City,
    /// Living: the ridgeline through the day, by the clock.
    AllDay,
    /// Living: the pine forest through the year, by the month.
    FourSeasons,
    /// Living: the ridgeline with a star for every note.
    NightSky,
    /// Living: deep water far from land, where rare things pass through.
    OpenWater,
}

/// Light or dark, for whichever theme is chosen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum ColorScheme {
    /// Follows the computer. All day and Open water follow the clock instead, and Night sky stays
    /// dark.
    #[default]
    Auto,
    Light,
    Dark,
}

/// A theme as any build has stored it. Before light and dark became a setting of their own, each
/// theme was one or the other, so the old names carry a scheme with them.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum StoredTheme {
    Plain,
    Ridgeline,
    Tide,
    Dusk,
    Pines,
    Mesa,
    Ocean,
    City,
    AllDay,
    FourSeasons,
    NightSky,
    OpenWater,
    System,
    Light,
    Dark,
    RidgelineDawn,
    RidgelineNight,
    OceanNight,
}

impl StoredTheme {
    /// The theme, the scheme it has when none is stored beside it, and whether this is a name only
    /// an older build writes. Such a name arrives from a device that has not updated, and means
    /// its scheme whatever is stored beside it.
    fn split(self) -> (ThemeMode, ColorScheme, bool) {
        use ColorScheme::{Auto, Dark, Light};
        match self {
            Self::Plain => (ThemeMode::Plain, Auto, false),
            Self::System => (ThemeMode::Plain, Auto, true),
            Self::Light => (ThemeMode::Plain, Light, true),
            Self::Dark => (ThemeMode::Plain, Dark, true),
            Self::Ridgeline => (ThemeMode::Ridgeline, Auto, false),
            Self::RidgelineDawn => (ThemeMode::Ridgeline, Light, true),
            Self::RidgelineNight => (ThemeMode::Ridgeline, Dark, true),
            Self::OceanNight => (ThemeMode::Ocean, Dark, true),
            // Tide went when Ocean covered the same ground; it reads as Ocean by day.
            Self::Tide => (ThemeMode::Ocean, Light, true),
            Self::Dusk => (ThemeMode::Dusk, Dark, false),
            Self::Pines => (ThemeMode::Pines, Light, false),
            Self::Mesa => (ThemeMode::Mesa, Light, false),
            Self::Ocean => (ThemeMode::Ocean, Light, false),
            Self::City => (ThemeMode::City, Auto, false),
            Self::AllDay => (ThemeMode::AllDay, Auto, false),
            Self::FourSeasons => (ThemeMode::FourSeasons, Auto, false),
            Self::NightSky => (ThemeMode::NightSky, Auto, false),
            Self::OpenWater => (ThemeMode::OpenWater, Auto, false),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum NoteFont {
    #[default]
    Sans,
    Serif,
    Mono,
}

/// What Home shows when no note is open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum HomeFace {
    /// A different one each visit.
    #[default]
    Random,
    /// Your most repeated filler phrase. Took over from the word of the week, so a kept "word"
    /// still reads as this.
    #[serde(alias = "word")]
    Tics,
    Overheard,
    Talk,
    Pace,
    Silence,
    OwnWords,
    Writing,
    Questions,
    Overtime,
    SlowDecision,
    Monologue,
    BareNote,
    MidSentence,
    Spelling,
    Ghostwriter,
    Undos,
    /// This week's swear jar filling up.
    SwearJar,
    /// A stack of coins for each person in this week's meetings.
    WhosPaying,
    /// The empty jar, after a week with coins in it.
    CleanWeek,
    Doodle,
}

#[derive(Debug, Clone, PartialEq, Serialize, Type)]
#[serde(default)]
pub struct AppearanceSettings {
    pub theme: ThemeMode,
    /// Light or dark, for whichever theme is chosen.
    pub scheme: ColorScheme,
    /// When false every glass layer paints its opaque ground.
    pub transparency: bool,
    pub note_font: NoteFont,
    /// Under a theme with a scene, set note titles and headings in the serif.
    pub scene_headings: bool,
    pub home_face: HomeFace,
}

impl AppearanceSettings {
    /// Whether the window is dark. `None` follows the system: the UI sets the base itself for the
    /// themes that turn with the clock.
    pub fn is_dark(&self) -> Option<bool> {
        match self.scheme {
            ColorScheme::Light => Some(false),
            ColorScheme::Dark => Some(true),
            ColorScheme::Auto if self.theme == ThemeMode::NightSky => Some(true),
            ColorScheme::Auto => None,
        }
    }
}

/// Appearance as stored: every field optional, and the theme under any name it has had.
#[derive(Deserialize)]
struct StoredAppearance {
    theme: Option<StoredTheme>,
    scheme: Option<ColorScheme>,
    transparency: Option<bool>,
    note_font: Option<NoteFont>,
    scene_headings: Option<bool>,
    home_face: Option<HomeFace>,
}

impl<'de> Deserialize<'de> for AppearanceSettings {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let stored = StoredAppearance::deserialize(deserializer)?;
        let defaults = Self::default();
        let (theme, kept, old_name) =
            stored.theme.map_or((defaults.theme, defaults.scheme, false), StoredTheme::split);
        Ok(Self {
            theme,
            scheme: if old_name { kept } else { stored.scheme.unwrap_or(kept) },
            transparency: stored.transparency.unwrap_or(defaults.transparency),
            note_font: stored.note_font.unwrap_or(defaults.note_font),
            scene_headings: stored.scene_headings.unwrap_or(defaults.scene_headings),
            home_face: stored.home_face.unwrap_or(defaults.home_face),
        })
    }
}

impl Default for AppearanceSettings {
    fn default() -> Self {
        Self {
            theme: ThemeMode::Plain,
            scheme: ColorScheme::Auto,
            transparency: true,
            note_font: NoteFont::Sans,
            scene_headings: true,
            home_face: HomeFace::Random,
        }
    }
}

/// What to do when a meeting app is seen holding the mic.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum DetectMode {
    /// Show an action toast with Record.
    #[default]
    AskFirst,
    AutoStart,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct RecordingSettings {
    /// "Listening for meetings".
    pub auto_detect: bool,
    pub detect_mode: DetectMode,
    /// Display names of apps that count as meetings.
    pub meeting_apps: Vec<String>,
    /// `None` follows the system default input.
    pub input_device_id: Option<String>,
    /// Audio files older than this are removed. 0 keeps them for ever.
    pub audio_retention_days: u32,
    /// The one-time consent notice has been shown.
    pub consent_notice_seen: bool,
}

impl Default for RecordingSettings {
    fn default() -> Self {
        Self {
            auto_detect: true,
            detect_mode: DetectMode::AskFirst,
            meeting_apps: [
                "Zoom",
                "Microsoft Teams",
                "Google Meet",
                "Slack",
                "WhatsApp",
                "FaceTime",
                "Webex",
                "Discord",
                "Around",
            ]
            .map(String::from)
            .to_vec(),
            input_device_id: None,
            audio_retention_days: 30,
            consent_notice_seen: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum SttEngine {
    #[default]
    WhisperLocal,
    Deepgram,
    Soniox,
    AssemblyAi,
    OpenAi,
    /// Any service with an OpenAI-compatible `/audio/transcriptions` endpoint.
    OpenAiCompatible,
    /// The signed-in Cilica server's cloud transcription, which relays to the provider its admin
    /// set up (named in [`CloudSttSettings::relay`]).
    CilicaCloud,
}

impl SttEngine {
    /// Audio goes to a third party.
    pub fn is_cloud(self) -> bool {
        self != SttEngine::WhisperLocal
    }

    /// The service can say who is speaking while the meeting is live. Cilica Cloud depends on
    /// the server's provider: see [`TranscriptionSettings::service_live_speakers`].
    pub fn has_live_speakers(self) -> bool {
        matches!(
            self,
            SttEngine::Soniox | SttEngine::Deepgram | SttEngine::AssemblyAi
        )
    }
}

/// Who tells speakers apart while the meeting is live.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum SpeakerSource {
    /// Cilica, on this computer, from their voices: works with every engine, costs nothing and
    /// keeps the audio here. A line shows "Pending" until Cilica is sure who said it.
    #[default]
    Local,
    /// The cloud transcription service (only where [`SttEngine::has_live_speakers`]).
    Service,
    /// Nobody: the microphone is "You" and the call is "Others".
    Off,
}

/// The voice model used for live speakers unless the person picks another.
pub const DEFAULT_SPEAKER_MODEL: &str = "campplus";

/// Settings for cloud engines that need more than a key.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct CloudSttSettings {
    /// Base URL of an OpenAI-compatible service, e.g. "https://api.groq.com/openai/v1".
    pub base_url: Option<String>,
    /// Model name for the OpenAI-compatible service (other providers use their own default).
    pub model: Option<String>,
    /// Cilica Cloud: the signed-in server's transcription service as it last described it (who
    /// does the work, how the app reaches it, whether it labels speakers live). Kept current by
    /// the app while signed in; `None` when no server offers one.
    pub relay: Option<Box<TranscriptionService>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct TranscriptionSettings {
    pub engine: SttEngine,
    /// Id of the local Whisper model to use (see `SttModel`).
    pub model_id: String,
    /// ISO 639-1 code, or `None` to detect.
    pub language: Option<String>,
    /// When the meeting ends, transcribe the whole recording again, carefully, with Whisper
    /// Large v3 Turbo on this computer (if it is downloaded), replacing the live transcript.
    /// Only with the local engine: a cloud service's transcript is kept as it is.
    pub refine_after_meeting: bool,
    /// Who labels speakers while the meeting is live.
    pub speaker_source: SpeakerSource,
    /// Id of the voice model Cilica tells speakers apart with on this computer (see
    /// `SpeakerModel`).
    pub speaker_model: String,
    /// Name speakers whose voice sounds like a Saved person, live (with live labels) and after
    /// the meeting. Voiceprints stay on the person's devices, synced end-to-end encrypted when
    /// sync is on.
    pub recognise_voices: bool,
    pub cloud: CloudSttSettings,
    /// The engine in use before the person chose Cilica Cloud, restored when they sign out or
    /// the server stops offering it.
    pub engine_before_cilica: Option<SttEngine>,
}

impl TranscriptionSettings {
    /// Who actually labels speakers live: the service only where it can, otherwise this
    /// computer.
    pub fn speaker_labels(&self) -> SpeakerSource {
        match self.speaker_source {
            SpeakerSource::Service if !self.service_live_speakers() => SpeakerSource::Local,
            source => source,
        }
    }

    /// The chosen engine can say who is speaking while the meeting is live. For Cilica Cloud
    /// that follows the provider behind the server.
    pub fn service_live_speakers(&self) -> bool {
        match self.engine {
            SttEngine::CilicaCloud => self.cloud.relay.as_ref().is_some_and(|relay| relay.live_speakers),
            engine => engine.has_live_speakers(),
        }
    }
}

impl Default for TranscriptionSettings {
    fn default() -> Self {
        Self {
            engine: SttEngine::WhisperLocal,
            model_id: "large-v3-turbo-q5_0".into(),
            language: None,
            refine_after_meeting: true,
            speaker_source: SpeakerSource::Local,
            speaker_model: DEFAULT_SPEAKER_MODEL.into(),
            recognise_voices: true,
            cloud: CloudSttSettings::default(),
            engine_before_cilica: None,
        }
    }
}

/// A model the user added in Settings › AI: where it runs and what the provider calls it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AiModel {
    /// Stable id the standard and small choices point at. Never shown.
    pub id: String,
    pub provider: ProviderKind,
    /// The name as the provider lists it. Empty for Claude Code, which picks its own.
    pub model: String,
    /// The server, for OpenAI-compatible and Ollama providers. `None` is the provider's default.
    pub base_url: Option<String>,
    /// The name you gave it in Settings › AI. `None` (or blank) shows the provider's name for it.
    #[serde(default)]
    pub name: Option<String>,
    /// Which keychain key it reads: models with the same id share one key. `None` reads the
    /// provider's key (one per provider and server), the one saved before keys were kept per
    /// model, so models added before then keep working without moving a key.
    #[serde(default)]
    pub key_id: Option<String>,
}

impl AiModel {
    /// A model with a fresh id.
    pub fn new(provider: ProviderKind, model: impl Into<String>, base_url: Option<String>) -> Self {
        Self { id: uuid::Uuid::now_v7().to_string(), provider, model: model.into(), base_url, name: None, key_id: None }
    }

    /// The name you gave it, when it is not blank.
    pub fn custom_name(&self) -> Option<&str> {
        self.name.as_deref().map(str::trim).filter(|n| !n.is_empty())
    }

    /// The key id it reads, when it has its own (or shared) key rather than the provider's.
    pub fn key(&self) -> Option<&str> {
        self.key_id.as_deref().map(str::trim).filter(|k| !k.is_empty())
    }

    /// The server address, when one is set.
    pub fn server(&self) -> Option<&str> {
        self.base_url.as_deref().map(str::trim).filter(|u| !u.is_empty())
    }

    /// Whether this is the same model on the same server as `other`, whatever their ids.
    pub fn same_as(&self, other: &AiModel) -> bool {
        self.provider == other.provider && self.model == other.model && self.server() == other.server()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Type)]
pub struct AiSettings {
    /// Every model the user added. Never empty once loaded.
    pub models: Vec<AiModel>,
    /// The standard model: the assistant and meeting notes. An id in [`Self::models`].
    pub model_id: String,
    /// The small model: titles, snippets, prompt chips and note summaries. An id in
    /// [`Self::models`].
    pub small_model_id: String,
    /// Promote the Edit tier to auto-apply (still versioned). Destructive can never be promoted.
    pub auto_apply_edits: bool,
    /// Conversations with no new message for this many days are deleted. 0 keeps them for ever.
    pub conversation_retention_days: u32,
    /// Suggest up to 3 things to do with the open note while Cilica is idle (prompt chips).
    /// Off: Cilica only calls the model when you ask it something.
    pub suggestions: bool,
    /// When you leave a note you changed, the small model writes a one-line summary for its
    /// hover preview. Off: no summaries are written unless you ask for them in Settings › AI.
    pub note_summaries: bool,
    /// The standard and small choices in use before the person chose Cilica's own models,
    /// restored when they sign out or the server stops offering them.
    pub before_cilica: Option<AiChoice>,
}

/// Which added models the standard and small choices point at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AiChoice {
    pub model_id: String,
    pub small_model_id: String,
}

const DEFAULT_MODEL: &str = "claude-sonnet-5-5";
const DEFAULT_SMALL_MODEL: &str = "claude-haiku-5-5";

impl Default for AiSettings {
    fn default() -> Self {
        let model = |id: &str, name: &str| AiModel { id: id.into(), provider: ProviderKind::Anthropic, model: name.into(), base_url: None, name: None, key_id: None };
        Self {
            models: vec![model("standard", DEFAULT_MODEL), model("small", DEFAULT_SMALL_MODEL)],
            model_id: "standard".into(),
            small_model_id: "small".into(),
            auto_apply_edits: false,
            conversation_retention_days: 7,
            suggestions: true,
            note_summaries: true,
            before_cilica: None,
        }
    }
}

impl AiSettings {
    /// The model for the assistant and meeting notes: the chosen one, or the first added when the
    /// choice no longer exists. `None` only when no model is added at all.
    pub fn standard(&self) -> Option<&AiModel> {
        self.find(&self.model_id).or_else(|| self.models.first())
    }

    /// The model for small tasks. Follows the standard model when its own choice no longer exists.
    pub fn small(&self) -> Option<&AiModel> {
        self.find(&self.small_model_id).or_else(|| self.standard())
    }

    fn find(&self, id: &str) -> Option<&AiModel> {
        self.models.iter().find(|m| m.id == id)
    }

    /// Add `model` unless the same model on the same server is already there. Returns the id to
    /// point a choice at.
    pub fn add(&mut self, model: AiModel) -> String {
        if let Some(existing) = self.models.iter().find(|m| m.same_as(&model)) {
            return existing.id.clone();
        }
        let id = model.id.clone();
        self.models.push(model);
        id
    }

    /// Whether the standard model is one of Cilica's own, from the signed-in server.
    pub fn uses_cilica(&self) -> bool {
        self.standard().is_some_and(|m| m.provider == ProviderKind::Cilica)
    }

    /// Switches both choices to Cilica's own `model` and `small` (server model ids), replacing any
    /// Cilica models added before. The choices in use before are remembered for [`Self::leave_cilica`].
    pub fn choose_cilica(&mut self, model: &str, small: &str) {
        if !self.uses_cilica() {
            self.before_cilica = Some(AiChoice { model_id: self.model_id.clone(), small_model_id: self.small_model_id.clone() });
        }
        self.models.retain(|m| m.provider != ProviderKind::Cilica);
        self.model_id = self.add(AiModel::new(ProviderKind::Cilica, model, None));
        self.small_model_id = self.add(AiModel::new(ProviderKind::Cilica, small, None));
    }

    /// Removes Cilica's own models. A choice that pointed at one goes back to what it was before
    /// Cilica's, or to the first model left; the defaults come back when nothing else is left.
    pub fn leave_cilica(&mut self) {
        let is_cilica = |id: &str| self.find(id).is_some_and(|m| m.provider == ProviderKind::Cilica);
        let (standard_was, small_was) = (is_cilica(&self.model_id), is_cilica(&self.small_model_id));
        self.models.retain(|m| m.provider != ProviderKind::Cilica);
        if let Some(before) = self.before_cilica.take() {
            if standard_was {
                self.model_id = before.model_id;
            }
            if small_was {
                self.small_model_id = before.small_model_id;
            }
        }
        if self.models.is_empty() {
            let defaults = AiSettings::default();
            self.models = defaults.models;
            self.model_id = defaults.model_id;
            self.small_model_id = defaults.small_model_id;
        }
    }

    /// The Ollama server Cilica manages local models on: the first added Ollama model's, or
    /// `None` for the default one on this computer.
    pub fn ollama_server(&self) -> Option<&str> {
        self.models.iter().filter(|m| m.provider == ProviderKind::Ollama).find_map(AiModel::server)
    }
}

/// Settings as stored: the current shape, or the one from before models were a list (one
/// provider and model for the assistant, `fast_*` for small tasks).
#[derive(Deserialize)]
#[serde(default)]
struct StoredAiSettings {
    models: Vec<AiModel>,
    model_id: String,
    small_model_id: String,
    auto_apply_edits: bool,
    conversation_retention_days: u32,
    suggestions: bool,
    note_summaries: bool,
    before_cilica: Option<AiChoice>,
    provider: ProviderKind,
    model: String,
    fast_model: String,
    base_url: Option<String>,
    fast_provider: Option<ProviderKind>,
    fast_base_url: Option<String>,
}

impl Default for StoredAiSettings {
    fn default() -> Self {
        let d = AiSettings::default();
        Self {
            models: Vec::new(),
            model_id: d.model_id,
            small_model_id: d.small_model_id,
            auto_apply_edits: d.auto_apply_edits,
            conversation_retention_days: d.conversation_retention_days,
            suggestions: d.suggestions,
            note_summaries: d.note_summaries,
            before_cilica: None,
            provider: ProviderKind::Anthropic,
            model: DEFAULT_MODEL.into(),
            fast_model: DEFAULT_SMALL_MODEL.into(),
            base_url: None,
            fast_provider: None,
            fast_base_url: None,
        }
    }
}

impl From<StoredAiSettings> for AiSettings {
    fn from(s: StoredAiSettings) -> Self {
        let mut ai = AiSettings {
            models: s.models,
            model_id: s.model_id,
            small_model_id: s.small_model_id,
            auto_apply_edits: s.auto_apply_edits,
            conversation_retention_days: s.conversation_retention_days,
            suggestions: s.suggestions,
            note_summaries: s.note_summaries,
            before_cilica: s.before_cilica,
        };
        if ai.models.is_empty() {
            // The old shape. A Claude-only provider with a model left over from another provider
            // (for example "qwen3:8b" after switching from Ollama) gets the default Claude model.
            let fitted = |provider: ProviderKind, model: String, default: &str| {
                let claude_only = matches!(provider, ProviderKind::Anthropic | ProviderKind::ClaudeCode);
                if claude_only && !is_claude_model(&model) { default.to_string() } else { model }
            };
            let small_provider = s.fast_provider.unwrap_or(s.provider);
            let small_url = if s.fast_provider.is_some() { s.fast_base_url } else { s.base_url.clone() };
            let standard = AiModel { id: "standard".into(), provider: s.provider, model: fitted(s.provider, s.model, DEFAULT_MODEL), base_url: s.base_url, name: None, key_id: None };
            let small = AiModel { id: "small".into(), provider: small_provider, model: fitted(small_provider, s.fast_model, DEFAULT_SMALL_MODEL), base_url: small_url, name: None, key_id: None };
            ai.model_id = ai.add(standard);
            ai.small_model_id = ai.add(small);
        }
        ai
    }
}

impl<'de> Deserialize<'de> for AiSettings {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        StoredAiSettings::deserialize(deserializer).map(Into::into)
    }
}

fn is_claude_model(model: &str) -> bool {
    let m = model.trim().to_ascii_lowercase();
    m.starts_with("claude") || matches!(m.as_str(), "opus" | "sonnet" | "haiku" | "fable")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum ReadySound {
    #[default]
    Chime,
    Bloom,
    Ready,
    Glass,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct SoundSettings {
    pub enabled: bool,
    pub recording_start_stop: bool,
    pub notes_ready: bool,
    pub notes_ready_sound: ReadySound,
    pub interface_sounds: bool,
}

impl Default for SoundSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            recording_start_stop: true,
            notes_ready: true,
            notes_ready_sound: ReadySound::Chime,
            interface_sounds: false,
        }
    }
}

/// Settings › Swear jar: what counts, and whether the jar shows itself.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct SwearJarSettings {
    /// Off stops counting and hides the jar and its faces.
    pub enabled: bool,
    /// Everyone who speaks in a meeting.
    pub transcripts: bool,
    /// Words you type into notes.
    pub notes: bool,
    /// Damn, bloody, crap and friends.
    pub mild: bool,
    /// Show the jar when a coin goes in. Off still counts.
    pub popup: bool,
    /// What each swear would cost, in hundredths of the local currency. 0 is off.
    pub price_cents: u32,
    /// A soft clink when a coin lands, never while recording.
    pub clink: bool,
}

impl Default for SwearJarSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            transcripts: true,
            notes: true,
            mild: true,
            popup: true,
            price_cents: 100,
            clink: false,
        }
    }
}

/// Settings › General › Writing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct WritingSettings {
    /// Underline misspelt words in notes, titles and the assistant box, using the system's checker.
    pub check_spelling: bool,
    /// Resize photos larger than 2560 px on their longest side when they're added.
    pub shrink_large_images: bool,
    /// Read the text in note images on this device so search and Cilica can find it.
    pub find_text_in_images: bool,
}

impl Default for WritingSettings {
    fn default() -> Self {
        Self {
            check_spelling: true,
            shrink_large_images: false,
            find_text_in_images: true,
        }
    }
}

/// Settings › Account and sync, for this computer.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct SyncSettings {
    /// Send this computer's meeting recordings to the server too. Off by default: they are large
    /// and count toward the account's storage. Notes and transcripts sync either way.
    pub back_up_recordings: bool,
}

/// App updates from GitHub Releases.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct UpdateSettings {
    /// Download and install new versions in the background; they apply on the next restart.
    pub auto_install: bool,
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self { auto_install: true }
    }
}

/// Settings › Tabs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct TabSettings {
    /// Keep notes open as tabs in a bar along the bottom of the window.
    pub enabled: bool,
    /// A note you only look at borrows one shared preview tab instead of getting its own.
    pub preview: bool,
    /// Tabs you only looked at move to Earlier once you have not opened them for a while.
    pub earlier: bool,
    /// How long a tab you only looked at stays in the bar before it moves to Earlier.
    pub earlier_after_minutes: u32,
    /// How long a tab stays in Earlier before it is let go. 0 keeps it until you close it.
    pub forget_after_minutes: u32,
    /// Show a preview of the note when you rest the pointer on its tab.
    pub peek: bool,
    /// Tell Cilica which notes you have open, so "my tabs" means something to it.
    pub share_with_cilica: bool,
    /// Experimental: keep separate sets of tabs (desks) and switch between them.
    pub desks: bool,
}

impl Default for TabSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            preview: true,
            earlier: true,
            earlier_after_minutes: 180,
            forget_after_minutes: 7 * 24 * 60,
            peek: true,
            share_with_cilica: true,
            desks: false,
        }
    }
}

/// Everything in Settings. Stored as one JSON document; secrets live in the OS keychain, never here.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct Settings {
    pub appearance: AppearanceSettings,
    pub recording: RecordingSettings,
    pub transcription: TranscriptionSettings,
    pub ai: AiSettings,
    pub sounds: SoundSettings,
    pub swear_jar: SwearJarSettings,
    pub writing: WritingSettings,
    pub tabs: TabSettings,
    /// Overrides of the default keybinds: action id → accelerator ("Mod+Shift+R").
    pub keybinds: BTreeMap<String, String>,
    pub launch_at_login: bool,
    /// Keep Cilica's own words clean: its quips lose the swearing and the swear jar goes away
    /// entirely. Notes, transcripts and anything else you or other people wrote or said stay as they are.
    pub safe_for_work: bool,
    pub onboarding_done: bool,
    pub updates: UpdateSettings,
    pub sync: SyncSettings,
    /// Settings › Achievements.
    pub achievements: crate::AchievementSettings,
}

impl Settings {
    /// Whether the swear jar counts and shows itself: on in Settings › Swear jar, and not hidden by
    /// Safe for work.
    pub fn swear_jar_on(&self) -> bool {
        self.swear_jar.enabled && !self.safe_for_work
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_theme_stored_under_an_old_name_keeps_its_light_or_dark() {
        let read = |json: &str| serde_json::from_str::<AppearanceSettings>(json).unwrap();
        let old = read(r#"{"theme":"ridgeline_night","transparency":false}"#);
        assert_eq!((old.theme, old.scheme), (ThemeMode::Ridgeline, ColorScheme::Dark));
        assert!(!old.transparency);
        assert_eq!(old.is_dark(), Some(true));
        let pair = |json: &str| (read(json).theme, read(json).scheme);
        assert_eq!(pair(r#"{"theme":"system"}"#), (ThemeMode::Plain, ColorScheme::Auto));
        assert_eq!(pair(r#"{"theme":"light"}"#), (ThemeMode::Plain, ColorScheme::Light));
        assert_eq!(pair(r#"{"theme":"ocean_night"}"#), (ThemeMode::Ocean, ColorScheme::Dark));
        assert_eq!(pair(r#"{"theme":"mesa"}"#), (ThemeMode::Mesa, ColorScheme::Light));
        assert_eq!(pair(r#"{"theme":"dusk"}"#), (ThemeMode::Dusk, ColorScheme::Dark));
        // Once a scheme is stored it wins over what the name used to mean.
        assert_eq!(pair(r#"{"theme":"mesa","scheme":"dark"}"#), (ThemeMode::Mesa, ColorScheme::Dark));
        assert_eq!(pair(r#"{"theme":"pines","scheme":"auto"}"#), (ThemeMode::Pines, ColorScheme::Auto));
        assert_eq!(pair(r#"{"theme":"tide"}"#), (ThemeMode::Ocean, ColorScheme::Light));
        // A name only an older build writes came from a device that has not updated.
        assert_eq!(pair(r#"{"theme":"dark","scheme":"auto"}"#), (ThemeMode::Plain, ColorScheme::Dark));
        assert_eq!(read("{}"), AppearanceSettings::default());
    }

    #[test]
    fn the_window_follows_the_scheme_and_night_sky_is_dark_unless_told() {
        let with = |theme, scheme| AppearanceSettings { theme, scheme, ..Default::default() };
        assert_eq!(with(ThemeMode::Plain, ColorScheme::Auto).is_dark(), None);
        assert_eq!(with(ThemeMode::AllDay, ColorScheme::Auto).is_dark(), None);
        assert_eq!(with(ThemeMode::NightSky, ColorScheme::Auto).is_dark(), Some(true));
        assert_eq!(with(ThemeMode::NightSky, ColorScheme::Light).is_dark(), Some(false));
        assert_eq!(serde_json::to_string(&ThemeMode::OpenWater).unwrap(), "\"open_water\"");
    }

    #[test]
    fn a_kept_word_face_reads_as_verbal_tics() {
        let face: HomeFace = serde_json::from_str("\"word\"").unwrap();
        assert_eq!(face, HomeFace::Tics);
        assert_eq!(serde_json::to_string(&HomeFace::Tics).unwrap(), "\"tics\"");
    }

    #[test]
    fn settings_saved_before_safe_for_work_existed_keep_swearing() {
        let settings: Settings = serde_json::from_str(r#"{"launch_at_login":true}"#).unwrap();
        assert!(!settings.safe_for_work);
        assert!(settings.swear_jar_on());
    }

    #[test]
    fn safe_for_work_puts_the_swear_jar_away() {
        let settings = Settings {
            safe_for_work: true,
            ..Settings::default()
        };
        assert!(settings.swear_jar.enabled);
        assert!(!settings.swear_jar_on());
    }

    #[test]
    fn tabs_are_off_until_turned_on_and_desks_stay_experimental() {
        let settings: Settings = serde_json::from_str(r#"{"launch_at_login":true}"#).unwrap();
        assert!(!settings.tabs.enabled);
        assert!(!settings.tabs.desks);
        assert!(settings.tabs.preview);
        assert_eq!(settings.tabs.earlier_after_minutes, 180);
    }

    #[test]
    fn settings_saved_before_writing_existed_check_spelling() {
        let settings: Settings = serde_json::from_str(r#"{"launch_at_login":true}"#).unwrap();
        assert!(settings.writing.check_spelling);
    }
}

#[cfg(test)]
mod ai_model_tests {
    use super::*;

    fn old(json: &str) -> AiSettings {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn the_defaults_are_two_claude_models() {
        let ai = AiSettings::default();
        assert_eq!(ai.standard().unwrap().model, "claude-sonnet-5-5");
        assert_eq!(ai.small().unwrap().model, "claude-haiku-5-5");
        assert_eq!(serde_json::from_str::<AiSettings>("{}").unwrap(), ai);
    }

    #[test]
    fn settings_from_before_the_model_list_become_models() {
        let ai = old(r#"{"provider":"anthropic","model":"claude-opus-5-5","fast_model":"claude-haiku-5-5","auto_apply_edits":true}"#);
        assert_eq!(ai.models.len(), 2);
        assert_eq!(ai.standard().unwrap().model, "claude-opus-5-5");
        assert_eq!(ai.small().unwrap().provider, ProviderKind::Anthropic);
        assert!(ai.auto_apply_edits);
        assert!(ai.note_summaries);
    }

    #[test]
    fn an_old_small_model_keeps_its_own_provider_and_server() {
        let ai = old(
            r#"{"provider":"openai_compat","model":"gpt-5","base_url":"https://openrouter.ai/api/v1","fast_provider":"ollama","fast_model":"qwen3:4b","fast_base_url":null}"#,
        );
        let standard = ai.standard().unwrap();
        assert_eq!((standard.provider, standard.server()), (ProviderKind::OpenaiCompat, Some("https://openrouter.ai/api/v1")));
        let small = ai.small().unwrap();
        assert_eq!((small.provider, small.model.as_str(), small.server()), (ProviderKind::Ollama, "qwen3:4b", None));

        // Without a provider of its own, the small model ran on the assistant's server.
        let ai = old(r#"{"provider":"openai_compat","model":"gpt-5","base_url":"https://openrouter.ai/api/v1","fast_model":"gpt-5-mini"}"#);
        assert_eq!(ai.small().unwrap().server(), Some("https://openrouter.ai/api/v1"));
    }

    #[test]
    fn one_old_model_for_both_jobs_is_added_once() {
        let ai = old(r#"{"provider":"ollama","model":"qwen3:8b","fast_model":"qwen3:8b"}"#);
        assert_eq!(ai.models.len(), 1);
        assert_eq!(ai.model_id, ai.small_model_id);
    }

    #[test]
    fn old_models_left_over_from_another_provider_are_replaced_for_anthropic() {
        let ai = old(r#"{"provider":"anthropic","model":"qwen3:8b","fast_model":"qwen3:8b"}"#);
        assert_eq!(ai, AiSettings::default());
        // A local small model beside Anthropic stays.
        let ai = old(r#"{"provider":"anthropic","model":"claude-sonnet-5-5","fast_provider":"ollama","fast_model":"qwen3:4b"}"#);
        assert_eq!(ai.small().unwrap().model, "qwen3:4b");
    }

    #[test]
    fn the_new_shape_wins_over_leftover_old_fields_and_round_trips() {
        let mut ai = AiSettings::default();
        let id = ai.add(AiModel::new(ProviderKind::Ollama, "qwen3:8b", None));
        ai.model_id = id.clone();
        let mut json = serde_json::to_value(&ai).unwrap();
        assert!(json.get("provider").is_none() && json.get("fast_model").is_none());
        json["provider"] = "claude_code".into();
        assert_eq!(serde_json::from_value::<AiSettings>(json).unwrap(), ai);
        assert_eq!(ai.standard().unwrap().id, id);
    }

    #[test]
    fn models_saved_before_names_and_keys_read_the_provider_key() {
        let ai = old(r#"{"models":[{"id":"a","provider":"anthropic","model":"claude-sonnet-5-5","base_url":null}],"model_id":"a","small_model_id":"a"}"#);
        let model = &ai.models[0];
        assert_eq!((model.name.as_deref(), model.key_id.as_deref()), (None, None));
        assert_eq!((model.custom_name(), model.key()), (None, None));
    }

    #[test]
    fn a_blank_name_or_key_id_counts_as_none_and_both_round_trip() {
        let mut model = AiModel::new(ProviderKind::Anthropic, "claude-haiku-5-5", None);
        model.name = Some("  ".into());
        model.key_id = Some(" ".into());
        assert_eq!((model.custom_name(), model.key()), (None, None));
        model.name = Some(" Quick Claude ".into());
        model.key_id = Some("k1".into());
        assert_eq!((model.custom_name(), model.key()), (Some("Quick Claude"), Some("k1")));
        let json = serde_json::to_string(&model).unwrap();
        assert_eq!(serde_json::from_str::<AiModel>(&json).unwrap(), model);
    }

    #[test]
    fn a_choice_that_no_longer_exists_falls_back() {
        let mut ai = AiSettings::default();
        ai.small_model_id = "gone".into();
        assert_eq!(ai.small().unwrap().id, "standard");
        ai.model_id = "gone".into();
        assert_eq!(ai.standard().unwrap().id, "standard");
        ai.models.clear();
        assert!(ai.standard().is_none() && ai.small().is_none());
    }

    #[test]
    fn adding_the_same_model_twice_keeps_one() {
        let mut ai = AiSettings::default();
        let first = ai.add(AiModel::new(ProviderKind::Ollama, "qwen3:8b", None));
        let again = ai.add(AiModel::new(ProviderKind::Ollama, "qwen3:8b", Some("  ".into())));
        assert_eq!(first, again);
        assert_eq!(ai.models.len(), 3);
        assert_eq!(ai.ollama_server(), None);
        ai.add(AiModel::new(ProviderKind::Ollama, "qwen3:8b", Some("http://box:11434".into())));
        assert_eq!(ai.ollama_server(), Some("http://box:11434"));
    }
}
