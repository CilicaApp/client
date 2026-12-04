import { describe, expect, it } from "vitest";
import type { EncryptionStatus } from "@/ipc/types";
import { type GateStage, gatePage, gateStage } from "./gateStage";

const locked: EncryptionStatus = {
  type: "needs_unlock",
  has_recovery_key: true,
  has_passkey: false,
  has_password: false,
  problem: null,
};
const waiting: EncryptionStatus = {
  type: "awaiting_passkey",
  expires_at: "2026-11-26T10:00:00Z",
};
const neither = { keyOnScreen: false, typing: null };

describe("gateStage", () => {
  it("asks how to unlock a locked account", () => {
    expect(gateStage(locked, neither)).toBe("choose");
  });

  it("keeps the choices on screen while a passkey is being touched", () => {
    expect(gateStage(waiting, neither)).toBe("choose");
  });

  it("asks for the password or the recovery key once picked", () => {
    expect(gateStage(locked, { keyOnScreen: false, typing: "password" })).toBe("password");
    expect(gateStage(locked, { keyOnScreen: false, typing: "recovery_key" })).toBe("recovery_key");
    expect(gateStage(waiting, { keyOnScreen: false, typing: "recovery_key" })).toBe("recovery_key");
  });

  it("makes keys for an account without them", () => {
    expect(gateStage({ type: "needs_set_up" }, neither)).toBe("set_up");
  });

  it("says the account started over, before anything chosen earlier", () => {
    const startedOver: EncryptionStatus = {
      type: "started_over",
      server_name: "Cilica Cloud",
      at: "2026-11-30T09:00:00Z",
    };
    expect(gateStage(startedOver, { keyOnScreen: false, typing: "recovery_key" })).toBe(
      "started_over",
    );
  });

  it("keeps the recovery key on screen until it's saved", () => {
    expect(
      gateStage({ type: "ready", recovery_key_saved: false, password_unlock: false }, neither),
    ).toBe("save_key");
    expect(gateStage(locked, { keyOnScreen: true, typing: null })).toBe("save_key");
  });

  it("puts a problem before an earlier choice", () => {
    const changed: EncryptionStatus = {
      type: "keys_changed",
      server_name: "Cilica Cloud",
    };
    expect(gateStage(changed, { keyOnScreen: false, typing: "recovery_key" })).toBe("keys_changed");
    const away: EncryptionStatus = {
      type: "unavailable",
      problem: "Cilica Cloud didn't answer.",
    };
    expect(gateStage(away, neither)).toBe("unavailable");
  });
});

describe("gatePage", () => {
  const stages: GateStage[] = [
    "set_up",
    "save_key",
    "started_over",
    "choose",
    "password",
    "recovery_key",
    "keys_changed",
    "unavailable",
  ];

  it("waits while keys are made, asks on every other step, and faults on problems", () => {
    const kinds = Object.fromEntries(stages.map((s) => [s, gatePage(s).kind]));
    expect(kinds).toEqual({
      set_up: "wait",
      save_key: "ask",
      started_over: "stop",
      choose: "ask",
      password: "ask",
      recovery_key: "ask",
      keys_changed: "fault",
      unavailable: "fault",
    });
  });

  it("shows where unlocking stands, and no track while keys are made or on a fault", () => {
    expect(gatePage("set_up").track).toBeNull();
    expect(gatePage("save_key").track).toBeNull();
    expect(gatePage("choose").track).toEqual({
      label: "Unlock this browser",
      step: 1,
      of: 2,
    });
    expect(gatePage("password").track?.step).toBe(2);
    expect(gatePage("recovery_key").track?.step).toBe(2);
    expect(gatePage("unavailable").track).toBeNull();
  });

  it("holds Sign out back while keys are made and an unsaved recovery key is on screen", () => {
    for (const stage of stages)
      expect(gatePage(stage).signOut).toBe(stage !== "save_key" && stage !== "set_up");
  });
});
