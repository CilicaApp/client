import { describe, expect, it } from "vitest";
import type { AccountDevice, AccountPasskey } from "@/ipc/types";
import { signOutLine, signOutRisk } from "./signOut";

const device = (thisDevice: boolean, verified = true): AccountDevice => ({
  id: thisDevice ? "here" : "there",
  name: thisDevice ? "Chrome on macOS" : "Ada's Mac",
  platform: thisDevice ? "web" : "macos",
  added_at: "2026-11-26T10:00:00Z",
  last_seen_at: "2026-11-26T10:00:00Z",
  this_device: thisDevice,
  verified,
});

const passkey = (unlocks: boolean, verified = true): AccountPasskey => ({
  id: "key",
  name: "iCloud Keychain",
  added_at: "2026-11-26T10:00:00Z",
  last_used_at: null,
  unlocks,
  verified,
});

describe("signing out of the web editor", () => {
  it("warns when this browser has the only copy of the keys", () => {
    expect(signOutRisk([device(true)], [])).toEqual({ type: "only_copy" });
    // A sign-in-only passkey, or one no device added, doesn't unlock
    expect(signOutRisk([device(true)], [passkey(false)]).type).toBe("only_copy");
    expect(signOutRisk([device(true)], [passkey(true, false)]).type).toBe("only_copy");
    // Nor does a device the account didn't certify
    expect(signOutRisk([device(true), device(false, false)], []).type).toBe("only_copy");
  });

  it("warns while the lists are still unknown", () => {
    expect(signOutRisk(undefined, undefined).type).toBe("only_copy");
  });

  it("names the way back when something else unlocks", () => {
    const both = signOutRisk([device(true), device(false)], [passkey(true)]);
    expect(both).toEqual({ type: "elsewhere", device: "Ada's Mac", passkey: true });
    if (both.type !== "elsewhere") throw new Error("expected elsewhere");
    expect(signOutLine(both)).toContain("sign in and use your passkey. Ada's Mac keeps your keys.");

    const onlyDevice = signOutRisk([device(true), device(false)], []);
    if (onlyDevice.type !== "elsewhere") throw new Error("expected elsewhere");
    expect(signOutLine(onlyDevice)).toContain("unlock with your password or your recovery key");

    const onlyPasskey = signOutRisk([device(true)], [passkey(true)]);
    if (onlyPasskey.type !== "elsewhere") throw new Error("expected elsewhere");
    expect(signOutLine(onlyPasskey)).toContain("use your passkey");
    expect(signOutLine(onlyPasskey)).not.toContain("keeps your keys");
  });
});
