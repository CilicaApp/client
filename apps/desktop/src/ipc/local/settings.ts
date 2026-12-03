/**
 * Settings held in memory, shared by the browser preview's mock backend and the web editor's
 * backend: the defaults a fresh install has and how a partial update merges in, as
 * crates/domain/src/settings.rs and crates/store/src/settings.rs do it.
 */
import type { Settings, SettingsInput } from "@/ipc/types";

/** The meeting apps Cilica watches for out of the box. */
export const DEFAULT_MEETING_APPS = [
  "Zoom",
  "Microsoft Teams",
  "Google Meet",
  "Slack",
  "WhatsApp",
  "FaceTime",
  "Webex",
  "Discord",
  "Around",
];

/** Settings as a fresh install has them (crates/domain's `Settings::default`). */
export function defaultSettings(onboardingDone: boolean): Settings {
  return {
    appearance: {
      theme: "plain",
      scheme: "auto",
      transparency: true,
      note_font: "sans",
      scene_headings: true,
      home_face: "random",
    },
    recording: {
      auto_detect: true,
      detect_mode: "ask_first",
      meeting_apps: [...DEFAULT_MEETING_APPS],
      input_device_id: null,
      audio_retention_days: 30,
      consent_notice_seen: false,
    },
    transcription: {
      engine: "whisper_local",
      model_id: "small",
      language: null,
      refine_after_meeting: true,
      speaker_source: "local",
      speaker_model: "campplus",
      recognise_voices: true,
      cloud: { base_url: null, model: null, relay: null },
      engine_before_cilica: null,
    },
    ai: {
      models: [
        {
          id: "standard",
          provider: "anthropic",
          model: "claude-sonnet-5-5",
          base_url: null,
          name: null,
          key_id: null,
        },
        {
          id: "small",
          provider: "anthropic",
          model: "claude-haiku-5-5",
          base_url: null,
          name: null,
          key_id: null,
        },
      ],
      model_id: "standard",
      small_model_id: "small",
      auto_apply_edits: false,
      conversation_retention_days: 7,
      suggestions: true,
      note_summaries: true,
      before_cilica: null,
    },
    sounds: {
      enabled: true,
      recording_start_stop: true,
      notes_ready: true,
      notes_ready_sound: "chime",
      interface_sounds: false,
    },
    swear_jar: {
      enabled: true,
      transcripts: true,
      notes: true,
      mild: true,
      popup: true,
      price_cents: 100,
      clink: false,
    },
    writing: { check_spelling: true, shrink_large_images: false, find_text_in_images: true },
    tabs: {
      enabled: false,
      preview: true,
      earlier: true,
      earlier_after_minutes: 180,
      forget_after_minutes: 7 * 24 * 60,
      peek: true,
      share_with_cilica: true,
      desks: false,
    },
    keybinds: {},
    launch_at_login: false,
    safe_for_work: false,
    onboarding_done: onboardingDone,
    updates: { auto_install: true },
    sync: { back_up_recordings: false },
    achievements: { toasts: true },
  };
}

/** Deep-merge each settings section. `keybinds`, when given, replaces the whole map. */
export function mergeSettings(current: Settings, input: SettingsInput): Settings {
  const pick = <T extends object>(base: T, patch: Partial<T> | undefined): T => {
    if (!patch) return base;
    const out = { ...base };
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) (out as Record<string, unknown>)[key] = value;
    }
    return out;
  };
  return {
    // An old kept "word" face reads as Verbal tics, as serde's alias does in Rust.
    appearance: pick(
      current.appearance,
      input.appearance && {
        ...input.appearance,
        home_face: input.appearance.home_face === "word" ? "tics" : input.appearance.home_face,
      },
    ),
    recording: pick(current.recording, input.recording),
    transcription: pick(
      current.transcription,
      input.transcription && {
        ...input.transcription,
        cloud:
          input.transcription.cloud && pick(current.transcription.cloud, input.transcription.cloud),
      },
    ),
    ai: pick(
      current.ai,
      input.ai && {
        ...input.ai,
        // A model sent without a server, name or key id has none, as serde reads a missing Option.
        models: input.ai.models.map((m) => ({
          ...m,
          base_url: m.base_url ?? null,
          name: m.name ?? null,
          key_id: m.key_id ?? null,
        })),
      },
    ),
    sounds: pick(current.sounds, input.sounds),
    swear_jar: pick(current.swear_jar, input.swear_jar),
    writing: pick(current.writing, input.writing),
    tabs: pick(current.tabs, input.tabs),
    keybinds: input.keybinds ? { ...input.keybinds } : { ...current.keybinds },
    launch_at_login: input.launch_at_login ?? current.launch_at_login,
    safe_for_work: input.safe_for_work ?? current.safe_for_work,
    onboarding_done: input.onboarding_done ?? current.onboarding_done,
    updates: pick(current.updates, input.updates),
    sync: pick(current.sync, input.sync),
    achievements: pick(current.achievements, input.achievements),
  };
}
