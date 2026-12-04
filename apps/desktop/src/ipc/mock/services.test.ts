import { describe, expect, it } from "vitest";
import type { AccountStatus, BackendEvent, EncryptionStatus } from "@/ipc/types";
import { createState } from "./seed";
import { servicesCommands } from "./services";

/** Signed in to a server offering both services, with `ai` on the plan or not. */
function signedIn(ai: boolean): AccountStatus {
  return {
    type: "signed_in",
    connection: {
      url: "https://cloud.cilica.si",
      server_name: "Cilica Cloud",
      account_id: "u",
      account_email: "a@b.c",
      signed_in_at: "2026-11-26T10:00:00Z",
    },
    details: {
      server: {
        url: "https://cloud.cilica.si",
        name: "Cilica Cloud",
        version: "1",
        sign_in: { password: true, passkey: true, social: [] },
        sign_up: "open",
        features: ["transcription", "ai"],
        links: {
          upgrade: "https://cilica.si/pricing",
          billing: null,
          privacy: null,
          support: null,
        },
        max_upload_bytes: 1,
        ai_models: [
          { id: "sonnet", display_name: "Sonnet", protocol: "anthropic", context_window: null },
          { id: "haiku", display_name: "Haiku", protocol: "anthropic", context_window: null },
        ],
        transcription: {
          provider: "Soniox",
          protocol: "soniox",
          transport: "stream",
          live_speakers: true,
        },
      },
      account: { id: "u", email: "a@b.c", name: "A", email_verified: true },
      entitlements: {
        plan: { id: "p", name: "P" },
        addons: [],
        features: ai ? ["transcription", "ai"] : ["transcription"],
        quotas: {
          storage_bytes: null,
          transcription_seconds_per_month: null,
          ai_credits_per_month: null,
          seats: null,
          remote_tasks: null,
        },
        state: "active",
        valid_until: null,
        usage: null,
      },
      checked_at: "2026-11-26T10:00:00Z",
    },
    problem: null,
  };
}

/** The services against a fresh state, signed in as `status` with this computer unlocked. */
function setup(status: AccountStatus) {
  const events: BackendEvent[] = [];
  const state = createState("empty");
  let account = status;
  const ready: EncryptionStatus = {
    type: "ready",
    recovery_key_saved: true,
    password_unlock: false,
  };
  const services = servicesCommands(
    { state, emit: (e) => events.push(e) },
    () => account,
    () => ready,
  );
  const signOut = () => {
    account = { type: "local" };
    services.follow(account);
  };
  return { state, events, services, signOut };
}

describe("Cilica's own services in the preview", () => {
  it("switches on only when chosen, and back with a note on sign-out", () => {
    const { state, events, services, signOut } = setup(signedIn(true));
    state.settings.transcription.engine = "deepgram";
    services.chooseCilicaTranscription();
    services.chooseCilicaAssistant(null);
    expect(state.settings.transcription.engine).toBe("cilica_cloud");
    expect(state.settings.transcription.cloud.relay?.provider).toBe("Soniox");
    const chosen = (id: string) => state.settings.ai.models.find((m) => m.id === id);
    expect(chosen(state.settings.ai.model_id)).toMatchObject({
      provider: "cilica",
      model: "sonnet",
    });
    expect(chosen(state.settings.ai.small_model_id)).toMatchObject({
      provider: "cilica",
      model: "haiku",
    });

    signOut();
    expect(state.settings.transcription.engine).toBe("deepgram");
    expect(chosen(state.settings.ai.model_id)?.provider).toBe("anthropic");
    expect(state.settings.ai.models.some((m) => m.provider === "cilica")).toBe(false);
    const titles = events.flatMap((e) => (e.type === "toast" ? [e.toast.title] : []));
    expect(titles).toEqual(["Transcription is back on Deepgram", "Cilica is back on Anthropic"]);
  });

  it("refuses models that aren't on the plan, saying where to add them", () => {
    const { services } = setup(signedIn(false));
    expect(services.cilica.problem()).toContain("cilica.si/pricing");
    expect(() => services.chooseCilicaAssistant(null)).toThrow(/aren't included in your plan/);
  });
});
