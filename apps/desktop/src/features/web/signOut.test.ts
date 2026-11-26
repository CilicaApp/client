import { describe, expect, it } from "vitest";
import type { AccountDevice } from "@/ipc/types";
import { onlyThisDevice, webSignOutCopy } from "./signOut";

const device = (thisDevice: boolean): AccountDevice => ({
  id: thisDevice ? "here" : "there",
  name: thisDevice ? "Chrome on macOS" : "Ada's Mac",
  platform: thisDevice ? "web" : "macos",
  added_at: "2026-11-26T10:00:00Z",
  last_seen_at: "2026-11-26T10:00:00Z",
  this_device: thisDevice,
  verified: true,
});

describe("signing out of the web editor", () => {
  it("says it removes this browser as well", () => {
    const copy = webSignOutCopy("Cilica", false);
    expect(copy.button).toBe("Sign out and remove this browser");
    expect(copy.body).toContain("removes this browser from your account");
    expect(copy.body).not.toContain("recovery key will");
  });

  it("warns that the recovery key is needed when this browser is the only device", () => {
    expect(onlyThisDevice([device(true)])).toBe(true);
    expect(onlyThisDevice([device(true), device(false)])).toBe(false);
    expect(onlyThisDevice(undefined)).toBe(false);
    expect(webSignOutCopy("Cilica", true).body).toContain("you'll need your recovery key");
  });
});
