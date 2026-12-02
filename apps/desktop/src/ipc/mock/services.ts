/**
 * Cilica's own services in the browser preview: choosing Cilica's models or Cilica Cloud, and
 * switching back with a note when signed out, as the backend does
 * (`src-tauri/src/commands/server_services.rs`).
 *
 * Cilica Cloud's plan includes transcription (Soniox, streamed); add `&ai` to the URL with
 * `?signedIn` for the AI add-on too, and `&relay=file` for a file-based provider.
 */
import type {
  AccountStatus,
  EncryptionStatus,
  GatewayModel,
  Settings,
  SttEngine,
  TranscriptionService,
} from "@/ipc/types";
import type { MockContext } from "./state";
import { appError, clone } from "./util";

/** What the backend says when Cilica's own models can't answer yet, or null when they can. */
export function cilicaProblem(
  account: AccountStatus,
  encryption: EncryptionStatus,
): string | null {
  if (account.type === "local")
    return "Sign in to a Cilica server in Settings › Account and sync to use Cilica's own models.";
  const details = account.details;
  if (!details) return null;
  if (
    !details.server.features.includes("ai") ||
    details.server.ai_models.length === 0
  )
    return `${account.connection.server_name} doesn't offer its own models. Choose another provider.`;
  if (!details.entitlements.features.includes("ai"))
    return details.server.links.upgrade
      ? `Cilica's own models aren't included in your plan. Add them at ${details.server.links.upgrade.replace(/^https?:\/\//, "")}, or choose another provider in Settings › AI.`
      : "Cilica's own models aren't included in your plan on this server. Choose another provider in Settings › AI.";
  if (encryption.type !== "ready")
    return "This computer can't open your notes yet. Unlock it in Settings › Account and sync, then try again.";
  return null;
}

/** The models and transcription service on offer, or null for each the server doesn't offer. */
function offers(account: AccountStatus): {
  models: GatewayModel[] | null;
  relay: TranscriptionService | null;
} {
  if (account.type === "local" || !account.details)
    return { models: null, relay: null };
  const server = account.details.server;
  return {
    models:
      server.features.includes("ai") && server.ai_models.length
        ? server.ai_models
        : null,
    relay: server.features.includes("transcription")
      ? server.transcription
      : null,
  };
}

const ENGINE_NAMES: Record<SttEngine, string> = {
  whisper_local: "this computer",
  deepgram: "Deepgram",
  soniox: "Soniox",
  assembly_ai: "AssemblyAI",
  open_ai: "OpenAI",
  open_ai_compatible: "The transcription service",
  cilica_cloud: "Cilica Cloud",
};

export function servicesCommands(
  { state, emit }: MockContext,
  account: () => AccountStatus,
  encryption: () => EncryptionStatus,
) {
  const saved = (): Settings => {
    emit({ type: "settings_changed", settings: clone(state.settings) });
    return state.settings;
  };
  const note = (title: string, description: string, page: string) =>
    emit({
      type: "toast",
      toast: {
        kind: "action",
        title,
        description,
        action_label: "Open settings",
        action: { type: "open_settings", page },
      },
    });

  return {
    cilicaProblem: () => cilicaProblem(account(), encryption()),

    chooseCilicaAssistant(model: string | null): Settings {
      const problem = cilicaProblem(account(), encryption());
      const models = offers(account()).models;
      if (problem || !models)
        throw appError(
          "unavailable",
          problem ?? "The server doesn't offer its own models.",
        );
      const ai = state.settings.ai;
      const main =
        models.find((m) => m.id === model)?.id ??
        models.find((m) => m.protocol === "anthropic")?.id ??
        models[0]?.id ??
        "";
      const fast =
        models.find(
          (m) =>
            m.id !== main && /haiku|mini|fast|small|lite|flash/i.test(m.id),
        )?.id ?? main;
      state.settings = {
        ...state.settings,
        ai: {
          ...ai,
          before_cilica:
            ai.provider === "cilica"
              ? ai.before_cilica
              : {
                  provider: ai.provider,
                  model: ai.model,
                  fast_model: ai.fast_model,
                  base_url: ai.base_url,
                },
          provider: "cilica",
          model: main,
          fast_model: model && ai.provider === "cilica" ? ai.fast_model : fast,
          base_url: null,
        },
      };
      return saved();
    },

    chooseCilicaTranscription(): Settings {
      const relay = offers(account()).relay;
      if (!relay)
        throw appError(
          "unavailable",
          "This server doesn't offer cloud transcription.",
        );
      const t = state.settings.transcription;
      state.settings = {
        ...state.settings,
        transcription: {
          ...t,
          engine_before_cilica:
            t.engine === "cilica_cloud" ? t.engine_before_cilica : t.engine,
          engine: "cilica_cloud",
          cloud: { ...t.cloud, relay },
        },
      };
      return saved();
    },

    /** Signed out, or the services gone: switch back to what was in use, with a note. */
    follow(status: AccountStatus) {
      if (status.type === "signed_in" && !status.details) return;
      const { models, relay } = offers(status);
      const why =
        status.type === "local"
          ? "You signed out, so Cilica's own services aren't available."
          : `${status.connection.server_name} doesn't offer them any more.`;
      let changed = false;
      const t = state.settings.transcription;
      if (!relay && t.engine === "cilica_cloud") {
        const engine = t.engine_before_cilica ?? "whisper_local";
        state.settings = {
          ...state.settings,
          transcription: {
            ...t,
            engine,
            engine_before_cilica: null,
            cloud: { ...t.cloud, relay: null },
          },
        };
        note(
          `Transcription is back on ${ENGINE_NAMES[engine]}`,
          `${why} Meetings are transcribed by ${ENGINE_NAMES[engine]} again.`,
          "transcription",
        );
        changed = true;
      } else if (relay && t.cloud.relay?.provider !== relay.provider) {
        state.settings = {
          ...state.settings,
          transcription: { ...t, cloud: { ...t.cloud, relay } },
        };
        changed = true;
      }
      const ai = state.settings.ai;
      if (!models && ai.provider === "cilica") {
        const back = ai.before_cilica ?? {
          provider: "anthropic" as const,
          model: "claude-sonnet-5-5",
          fast_model: "claude-haiku-5-5",
          base_url: null,
        };
        state.settings = {
          ...state.settings,
          ai: { ...ai, ...back, before_cilica: null },
        };
        note(
          "Cilica is back on your earlier provider",
          `${why} Check the provider in Settings › AI.`,
          "cilica",
        );
        changed = true;
      }
      if (changed) saved();
    },
  };
}
