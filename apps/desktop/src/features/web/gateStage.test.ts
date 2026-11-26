import { describe, expect, it } from "vitest";
import type { EncryptionStatus } from "@/ipc/types";
import { gateStage } from "./gateStage";

const locked: EncryptionStatus = {
  type: "needs_unlock",
  has_recovery_key: true,
  has_passkey: false,
  problem: null,
};
const waiting: EncryptionStatus = {
  type: "awaiting_approval",
  pairing_code: "482913",
  expires_at: "2026-11-26T10:00:00Z",
};
const neither = { keyOnScreen: false, usingKey: false };

describe("gateStage", () => {
  it("asks how to unlock a locked account", () => {
    expect(gateStage(locked, neither)).toBe("choose");
  });

  it("shows the code while another device approves", () => {
    expect(gateStage(waiting, neither)).toBe("approving");
  });

  it("asks for the recovery key once picked, even while approval waits", () => {
    expect(gateStage(locked, { keyOnScreen: false, usingKey: true })).toBe("recovery_key");
    expect(gateStage(waiting, { keyOnScreen: false, usingKey: true })).toBe("recovery_key");
  });

  it("sets up an account without keys", () => {
    expect(gateStage({ type: "needs_set_up" }, neither)).toBe("set_up");
  });

  it("keeps the recovery key on screen until it's saved", () => {
    expect(gateStage({ type: "ready", recovery_key_saved: false }, neither)).toBe("save_key");
    expect(gateStage(locked, { keyOnScreen: true, usingKey: false })).toBe("save_key");
  });

  it("puts a problem before an earlier choice", () => {
    const changed: EncryptionStatus = { type: "keys_changed", server_name: "Cilica Cloud" };
    expect(gateStage(changed, { keyOnScreen: false, usingKey: true })).toBe("keys_changed");
    const away: EncryptionStatus = { type: "unavailable", problem: "Cilica Cloud didn't answer." };
    expect(gateStage(away, neither)).toBe("unavailable");
  });
});
