import { describe, expect, it } from "vitest";
import type { EncryptionStatus } from "@/ipc/types";
import { keysPrompt } from "./keysPrompt";

const open = { server: "Cilica Cloud", keyOnScreen: false };
const locked: EncryptionStatus = {
  type: "needs_unlock",
  has_recovery_key: true,
  has_passkey: false,
  has_password: false,
  problem:
    "Your account moved to new keys and none were left for this browser. Unlock it again with your password, a passkey or your recovery key.",
};

describe("keysPrompt", () => {
  it("asks nothing while the keys are fine or being checked", () => {
    expect(
      keysPrompt({ type: "ready", recovery_key_saved: true, password_unlock: false }, open),
    ).toBeNull();
    expect(keysPrompt({ type: "checking" }, open)).toBeNull();
  });

  it("asks to unlock again in the page when the keys moved on without this browser", () => {
    const prompt = keysPrompt(locked, open);
    expect(prompt?.title).toBe("Unlock this browser again");
    expect(prompt?.action).toEqual({ type: "flow" });
    expect(prompt?.signOut).toBe(true);
    const waiting = keysPrompt(
      { type: "awaiting_passkey", expires_at: "2026-12-03T10:00:00Z" },
      open,
    );
    expect(waiting?.title).toBe("Unlock this browser again");
  });

  it("sends a browser whose session ended to sign in again", () => {
    const prompt = keysPrompt({ type: "off" }, open);
    expect(prompt?.action).toEqual({ type: "sign_in" });
    expect(prompt?.signOut).toBe(false);
  });

  it("checks again in the page when the keys don't check out", () => {
    expect(keysPrompt({ type: "keys_changed", server_name: "Cilica Cloud" }, open)?.action).toEqual(
      {
        type: "check",
        label: "Check again",
      },
    );
    const stopped = keysPrompt(
      { type: "unavailable", problem: "Something your account's keys signed couldn't verify." },
      open,
    );
    expect(stopped?.line).toBe("Something your account's keys signed couldn't verify.");
    expect(stopped?.action).toEqual({ type: "check", label: "Try again" });
  });

  it("stays until a recovery key made in it is saved, without Sign out", () => {
    const prompt = keysPrompt(
      { type: "ready", recovery_key_saved: false, password_unlock: false },
      { ...open, keyOnScreen: true },
    );
    expect(prompt?.title).toBe("Save your new recovery key");
    expect(prompt?.signOut).toBe(false);
  });

  it("continues in the page after the account started over", () => {
    const prompt = keysPrompt(
      { type: "started_over", server_name: "Cilica Cloud", at: "2026-12-03T09:00:00Z" },
      open,
    );
    expect(prompt?.title).toBe("Your notes were started over");
    expect(prompt?.action).toEqual({ type: "flow" });
  });
});
