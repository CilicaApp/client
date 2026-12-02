use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::ProviderKind;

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
}

impl SttEngine {
    /// Audio goes to a third party.
    pub fn is_cloud(self) -> bool {
        self != SttEngine::WhisperLocal
    }

    /// The service can say who is speaking while the meeting is live.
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
    /// the meeting. Voiceprints stay on this computer.
    pub recognise_voices: bool,
    pub cloud: CloudSttSettings,
}

impl TranscriptionSettings {
    /// Who actually labels speakers live: the service only where it can, otherwise this
    /// computer.
    pub fn speaker_labels(&self) -> SpeakerSource {
        match self.speaker_source {
            SpeakerSource::Service if !self.engine.has_live_speakers() => SpeakerSource::Local,
            source => source,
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
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct AiSettings {
    pub provider: ProviderKind,
    /// Model for the assistant and summaries.
    pub model: String,
    /// Model for titles, snippets and prompt chips.
    pub fast_model: String,
    /// For OpenAI-compatible and Ollama providers.
    pub base_url: Option<String>,
    /// Promote the Edit tier to auto-apply (still versioned). Destructive can never be promoted.
    pub auto_apply_edits: bool,
    /// Conversations with no new message for this many days are deleted. 0 keeps them for ever.
    pub conversation_retention_days: u32,
    /// Suggest up to 3 things to do with the open note while Cilica is idle (prompt chips).
    /// Off: Cilica only calls the model when you ask it something.
    pub suggestions: bool,
}

impl Default for AiSettings {
    fn default() -> Self {
        Self {
            provider: ProviderKind::Anthropic,
            model: "claude-sonnet-5-5".into(),
            fast_model: "claude-haiku-5-5".into(),
            base_url: None,
            auto_apply_edits: false,
            conversation_retention_days: 7,
            suggestions: true,
        }
    }
}

impl AiSettings {
    /// Swap in the default Claude models when the provider serves only Claude models but the stored
    /// ones came from another provider (for example "qwen3:8b" left over after switching from Ollama).
    /// Returns whether anything changed.
    pub fn fit_models_to_provider(&mut self) -> bool {
        if !matches!(
            self.provider,
            ProviderKind::Anthropic | ProviderKind::ClaudeCode
        ) {
            return false;
        }
        let defaults = Self::default();
        let mut changed = false;
        if !is_claude_model(&self.model) {
            self.model = defaults.model;
            changed = true;
        }
        if !is_claude_model(&self.fast_model) {
            self.fast_model = defaults.fast_model;
            changed = true;
        }
        changed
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

    #[test]
    fn ollama_models_are_replaced_for_anthropic() {
        let mut ai = AiSettings {
            model: "qwen3:8b".into(),
            fast_model: "qwen3:8b".into(),
            ..AiSettings::default()
        };
        assert!(ai.fit_models_to_provider());
        assert_eq!(ai.model, AiSettings::default().model);
        assert_eq!(ai.fast_model, AiSettings::default().fast_model);
    }

    #[test]
    fn claude_models_and_other_providers_are_left_alone() {
        let mut ai = AiSettings {
            model: "claude-opus-5-5".into(),
            ..AiSettings::default()
        };
        assert!(!ai.fit_models_to_provider());
        let mut ai = AiSettings {
            provider: ProviderKind::Ollama,
            model: "qwen3:8b".into(),
            ..AiSettings::default()
        };
        assert!(!ai.fit_models_to_provider());
        assert_eq!(ai.model, "qwen3:8b");
    }
}
