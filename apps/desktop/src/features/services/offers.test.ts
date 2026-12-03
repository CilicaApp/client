import { describe, expect, it } from "vitest";
import { defaultSettings } from "@/ipc/local/settings";
import type { Settings } from "@/ipc/types";
import { READY, SONIOX, signedIn } from "./fixtures";
import {
  aiUsage,
  formatDuration,
  isOffered,
  offersFor,
  relayConsent,
  relayHint,
  serverServices,
  serviceProblem,
  transcriptionUsage,
} from "./offers";

describe("where the server's services stand", () => {
  it("offers nothing signed out, and waits while the server hasn't answered", () => {
    expect(serverServices({ type: "local" }, undefined).ai.kind).toBe("signed_out");
    const status = signedIn(["ai"]);
    if (status.type !== "signed_in") throw new Error();
    const checking = serverServices({ ...status, details: null }, READY);
    expect(checking.transcription.kind).toBe("checking");
    expect(isOffered(checking.transcription)).toBe(false);
  });

  it("checks the server, then the plan, then this computer", () => {
    const notOffered = serverServices(signedIn(["ai"], { features: ["sync"] }), READY);
    expect(notOffered.ai.kind).toBe("not_offered");
    expect(serviceProblem(notOffered.ai, "Cilica's own models")).toBe(
      "This server doesn't offer Cilica's own models.",
    );

    const planWithout = serverServices(signedIn(["transcription"]), READY);
    expect(planWithout.ai).toEqual({
      kind: "not_included",
      upgradeUrl: "https://cilica.si/pricing",
    });
    expect(planWithout.transcription.kind).toBe("available");
    expect(planWithout.relay?.provider).toBe("Soniox");

    const locked = serverServices(signedIn(["ai", "transcription"]), { type: "needs_set_up" });
    expect(locked.ai.kind).toBe("needs_device");
    expect(serviceProblem(locked.ai, "x")).toContain("Settings › Account and sync");
  });

  it("an empty model list means the models aren't on offer", () => {
    const none = serverServices(signedIn(["ai"], { ai_models: [] }), READY);
    expect(none.ai.kind).toBe("not_offered");
  });

  it("offers only what's on the plan and not in use", () => {
    const services = serverServices(signedIn(["ai", "transcription"]), READY);
    const settings: Settings = defaultSettings(true);
    expect(offersFor(services, settings)).toEqual({ transcription: true, ai: true });
    const using = {
      ...settings,
      transcription: { ...settings.transcription, engine: "cilica_cloud" as const },
    };
    expect(offersFor(services, using)).toEqual({ transcription: false, ai: true });
    expect(offersFor(serverServices({ type: "local" }, READY), settings)).toEqual({
      transcription: false,
      ai: false,
    });
  });
});

describe("usage this month", () => {
  it("reads against the allowance, with the renewal day", () => {
    const services = serverServices(signedIn(["ai", "transcription"]), READY);
    expect(aiUsage(services)).toEqual({
      used: "1,240 of 5,000 credits",
      fraction: 0.248,
      renews: "Renews on 1 December.",
    });
    expect(transcriptionUsage(services)?.used).toBe("3 h 20 min of 20 hours");
  });

  it("reads without an allowance when unlimited", () => {
    const services = serverServices(signedIn(["ai"]), READY);
    const unlimited = { ...services, quotas: null };
    expect(aiUsage(unlimited)?.used).toBe("1,240 credits");
    expect(aiUsage(unlimited)?.fraction).toBeNull();
    expect(aiUsage({ ...services, usage: null })).toBeNull();
  });

  it("says durations plainly", () => {
    expect(formatDuration(0)).toBe("0 min");
    expect(formatDuration(30)).toBe("under a minute");
    expect(formatDuration(45 * 60)).toBe("45 min");
    expect(formatDuration(2 * 3600)).toBe("2 h");
  });
});

describe("Cilica Cloud's copy", () => {
  it("names the provider behind the server before any audio goes", () => {
    const consent = relayConsent(SONIOX, "Cilica Cloud");
    expect(consent.title).toBe("Send meeting audio to Soniox through Cilica Cloud?");
    expect(consent.body).toContain("Soniox's terms and privacy policy apply");
    expect(relayConsent(null, null).title).toBe(
      "Send meeting audio to the server's transcription service through your Cilica server?",
    );
  });

  it("says how a file provider behaves", () => {
    expect(relayHint({ ...SONIOX, provider: "OpenAI", transport: "file" }, "Home")).toBe(
      "OpenAI through Home, in your plan. No key needed. Text appears after each pause.",
    );
  });
});
