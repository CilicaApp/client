import { describe, expect, it } from "vitest";
import type { EncryptionStatus, Entitlements } from "@/ipc/types";
import {
  currentStep,
  keysPath,
  lineStates,
  needsSetup,
  newWalk,
  type SetupFacts,
  setupLines,
  stepLine,
  unlockReason,
} from "./setup";

const plan = (features: Entitlements["features"]): Entitlements => ({
  plan: { id: "p", name: "Plan" },
  addons: [],
  features,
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
});

const facts = (over: Partial<SetupFacts> = {}): SetupFacts => ({
  signedIn: true,
  entitlements: plan(["sync", "backup"]),
  encryption: { type: "needs_set_up" },
  recoveryKeyShown: false,
  ...over,
});

const locked: EncryptionStatus = {
  type: "needs_unlock",
  has_passkey: true,
  has_recovery_key: true,
  has_password: false,
  problem: null,
};

describe("setting up sync", () => {
  it("signs in first", () => {
    expect(
      currentStep(newWalk("cloud", "https://cloud.cilica.si"), facts({ signedIn: false })),
    ).toBe("signin");
  });

  it("asks a new Cilica Cloud account for a plan before its keys", () => {
    const f = facts({ entitlements: plan([]) });
    expect(currentStep(newWalk("cloud", "https://cloud.cilica.si"), f)).toBe("plan");
    expect(
      currentStep({ ...newWalk("cloud", "https://cloud.cilica.si"), planLater: true }, f),
    ).toBe("keys");
    // Someone else's server has no Cilica plans to choose, and an account with keys has a plan
    expect(currentStep(newWalk("own", "https://notes.example.com"), f)).toBe("keys");
    expect(
      currentStep(newWalk("cloud", "https://cloud.cilica.si"), { ...f, encryption: locked }),
    ).toBe("keys");
  });

  it("goes from keys to the recovery key to the first sync", () => {
    const walk = newWalk("own", "https://notes.example.com");
    expect(currentStep(walk, facts())).toBe("keys");
    expect(currentStep(walk, facts({ recoveryKeyShown: true }))).toBe("recovery");
    expect(
      currentStep(
        walk,
        facts({ encryption: { type: "ready", recovery_key_saved: false, password_unlock: false } }),
      ),
    ).toBe("recovery");
    expect(
      currentStep(
        walk,
        facts({ encryption: { type: "ready", recovery_key_saved: true, password_unlock: false } }),
      ),
    ).toBe("sync");
  });

  it("knows whether the account had keys", () => {
    expect(keysPath({ type: "needs_set_up" }, false)).toBe("new");
    expect(keysPath(locked, false)).toBe("existing");
    expect(keysPath({ type: "checking" }, false)).toBeNull();
    expect(
      keysPath({ type: "ready", recovery_key_saved: true, password_unlock: false }, true),
    ).toBe("new");
    // Unlocked straight from signing in with the password: the keys were there already
    expect(
      keysPath({ type: "ready", recovery_key_saved: true, password_unlock: true }, false),
    ).toBe("existing");
    // A new account's keys before its recovery key is saved say nothing yet
    expect(
      keysPath({ type: "ready", recovery_key_saved: false, password_unlock: true }, false),
    ).toBeNull();
  });

  it("opens the walkthrough by itself only when this device has something to do", () => {
    expect(needsSetup(locked, false)).toBe(true);
    expect(
      needsSetup({ type: "ready", recovery_key_saved: false, password_unlock: false }, false),
    ).toBe(true);
    expect(
      needsSetup({ type: "ready", recovery_key_saved: true, password_unlock: false }, false),
    ).toBe(false);
    expect(needsSetup({ type: "unavailable", problem: "Down." }, false)).toBe(false);
  });

  it("folds away the steps that don't apply", () => {
    const shown = (walk = newWalk("cloud", "https://cloud.cilica.si"), f = facts()) =>
      setupLines(walk, f)
        .filter((l) => !l.skip)
        .map((l) => l.key);
    // Before signing in, every step a Cilica Cloud account might need
    expect(shown(newWalk("cloud", "https://cloud.cilica.si"), facts({ signedIn: false }))).toEqual([
      "signin",
      "plan",
      "keys",
      "recovery",
      "sync",
    ]);
    // Its plan already syncs
    expect(shown()).toEqual(["signin", "keys", "recovery", "sync"]);
    // An account with keys unlocks instead and has no recovery key to save
    const existing = { ...newWalk("cloud", "https://cloud.cilica.si"), keys: "existing" as const };
    expect(shown(existing)).toEqual(["signin", "keys", "sync"]);
  });

  it("counts the step among the lines that apply", () => {
    const lines = setupLines(newWalk("own", "https://notes.example.com"), facts());
    const { states, index, count } = lineStates(lines, "recovery");
    expect([index, count]).toEqual([2, 4]);
    expect(states.signin).toBe("done");
    expect(states.recovery).toBe("now");
    expect(states.sync).toBe("later");
    expect(lineStates(lines, "sync", true).states.sync).toBe("done");
  });
});

describe("the line a step folds to", () => {
  const words = { here: "this Mac", email: "sam@example.com", plan: "Cilica", unlockedWith: null };
  const walk = newWalk("cloud", "https://cloud.cilica.si");

  it("says who signed in", () => {
    expect(stepLine("signin", "done", walk, words)).toEqual({
      title: "Signed in",
      hint: "as sam@example.com",
    });
  });

  it("names how an account with keys was unlocked, or where when nobody chose", () => {
    const existing = { ...walk, keys: "existing" as const };
    expect(stepLine("keys", "later", existing, words).title).toBe("Unlock your notes");
    expect(stepLine("keys", "done", existing, words)).toEqual({
      title: "Notes unlocked",
      hint: "on this Mac",
    });
    expect(
      stepLine("keys", "done", existing, { ...words, unlockedWith: "your recovery key" }).hint,
    ).toBe("with your recovery key");
  });

  it("says a new account's keys were made here", () => {
    const fresh = { ...walk, keys: "new" as const };
    expect(stepLine("keys", "later", fresh, words).title).toBe("Turn on encryption");
    expect(stepLine("keys", "done", fresh, words)).toEqual({
      title: "Encryption on",
      hint: "Your keys were made on this Mac.",
    });
  });

  it("says when the plan was left for later", () => {
    expect(stepLine("plan", "done", walk, words)).toEqual({ title: "Plan chosen", hint: "Cilica" });
    expect(stepLine("plan", "done", { ...walk, planLater: true }, words).hint).toBe(
      "Choose one any time in Account and sync.",
    );
  });
});

describe("why a locked device asks for more", () => {
  const locked = (ways: { password?: boolean; passkey?: boolean; key?: boolean }) =>
    ({
      type: "needs_unlock",
      has_password: ways.password ?? false,
      has_passkey: ways.passkey ?? false,
      has_recovery_key: ways.key ?? false,
      problem: null,
    }) as const;

  it("points at the password when it can open the notes", () => {
    expect(unlockReason(locked({ password: true, key: true }))).toContain(
      "Your password brings them here",
    );
  });

  it("says the password can't yet, and names the ways that can", () => {
    expect(unlockReason(locked({ key: true }))).toBe(
      "Your password doesn't open your notes yet. Use your recovery key once to bring your keys here.",
    );
    expect(unlockReason(locked({ passkey: true, key: true }))).toContain(
      "Use a passkey or your recovery key once",
    );
    expect(unlockReason({ type: "awaiting_passkey", expires_at: 0 } as never)).toContain(
      "a passkey or your recovery key",
    );
  });
});
