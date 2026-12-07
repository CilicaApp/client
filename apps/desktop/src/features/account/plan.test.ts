import { describe, expect, it } from "vitest";
import type { Entitlements } from "@/ipc/types";
import {
  featureList,
  formatStorage,
  operatorLinks,
  planLines,
  planState,
  seatsLine,
  signUpLine,
  signUpShort,
} from "./plan";

const UNLIMITED = {
  storage_bytes: null,
  transcription_seconds_per_month: null,
  ai_credits_per_month: null,
  seats: null,
  remote_tasks: null,
};

const plan = (over: Partial<Entitlements> = {}): Entitlements => ({
  plan: { id: "plus", name: "Cilica Plus" },
  addons: [],
  features: [],
  quotas: UNLIMITED,
  state: "active",
  valid_until: null,
  usage: null,
  ...over,
});

describe("what a plan includes", () => {
  it("treats a missing quota as unlimited", () => {
    const lines = planLines(plan({ features: ["sync", "transcription", "ai"] }));
    expect(lines.map((l) => l.limit)).toEqual(["Unlimited storage", "Unlimited", "Unlimited"]);
  });

  it("states each limit in plain words", () => {
    const lines = planLines(
      plan({
        features: ["sync", "transcription", "ai", "remote_tasks"],
        quotas: {
          ...UNLIMITED,
          storage_bytes: 50 * 1024 ** 3,
          transcription_seconds_per_month: 20 * 3600,
          ai_credits_per_month: 1000,
          remote_tasks: 1,
        },
      }),
    );
    expect(lines.map((l) => l.limit)).toEqual([
      "Up to 50 GB",
      "20 hours a month",
      "1,000 credits a month",
      "1 task",
    ]);
    expect(lines[0]?.label).toBe("Sync across your devices");
  });

  it("says short transcription allowances in minutes", () => {
    const [line] = planLines(
      plan({
        features: ["transcription"],
        quotas: { ...UNLIMITED, transcription_seconds_per_month: 1800 },
      }),
    );
    expect(line?.limit).toBe("30 minutes a month");
  });

  it("names shared storage once when the plan has sync and backup", () => {
    const lines = planLines(
      plan({ features: ["sync", "backup"], quotas: { ...UNLIMITED, storage_bytes: 1024 ** 3 } }),
    );
    expect(lines.map((l) => l.limit)).toEqual(["Up to 1 GB", "Included"]);
  });

  it("only mentions seats when the plan sets them", () => {
    expect(seatsLine(plan())).toBeNull();
    expect(seatsLine(plan({ quotas: { ...UNLIMITED, seats: 5 } }))).toBe("5 seats");
  });

  it("formats storage sizes", () => {
    expect(formatStorage(500 * 1024 ** 2)).toBe("500 MB");
    expect(formatStorage(1.5 * 1024 ** 3)).toBe("1.5 GB");
  });
});

describe("plan state", () => {
  it("is quiet while active", () => {
    expect(planState(plan()).explanation).toBeNull();
    expect(planState(plan({ valid_until: "2027-03-12T00:00:00Z" })).explanation).toBe(
      "Runs until 12 March 2027.",
    );
  });

  it("explains grace and lapsed plans", () => {
    const grace = planState(plan({ state: "grace", valid_until: "2026-11-20T00:00:00Z" }));
    expect(grace.tone).toBe("warning");
    expect(grace.explanation).toContain("Your plan ended on 20 November 2026.");
    expect(grace.explanation).toContain("keeps working for a short while");

    const lapsed = planState(plan({ state: "lapsed", plan: { id: "free", name: "Free" } }));
    expect(lapsed.label).toBe("Ended");
    expect(lapsed.explanation).toContain("back on Free");
    expect(lapsed.explanation).toContain("untouched");
  });
});

describe("server words", () => {
  it("lists features in running text, keeping names capitalised", () => {
    expect(featureList([])).toBe("");
    expect(featureList(["sync"])).toBe("sync across your devices");
    expect(featureList(["sync", "backup", "ai"])).toBe(
      "sync across your devices, encrypted backup and Cilica without your own key",
    );
  });

  it("explains each sign-up policy", () => {
    expect(signUpLine("invite")).toContain("Invite only");
    expect(signUpLine("closed")).toContain("Not taking new accounts");
    // And in a few words beside the server's address, agreeing with the line
    expect(signUpLine("invite")).toContain(signUpShort("invite"));
    expect(signUpLine("closed")).toContain(signUpShort("closed"));
  });

  it("shows only the operator links that are set", () => {
    expect(
      operatorLinks({
        upgrade: "https://x.test/up",
        billing: null,
        privacy: null,
        support: "https://x.test/help",
      }),
    ).toEqual([
      { label: "Upgrade", url: "https://x.test/up" },
      { label: "Support", url: "https://x.test/help" },
    ]);
  });
});
