import { describe, expect, it } from "vitest";
import type { AccountDevice } from "@/ipc/types";
import { deviceLine, encryptionSummary, platformName } from "./encryption";

const device = (over: Partial<AccountDevice>): AccountDevice => ({
  id: "d1",
  name: "Studio",
  platform: "macos",
  added_at: "2026-11-01T00:00:00.000Z",
  last_seen_at: "2026-11-26T09:00:00.000Z",
  this_device: false,
  verified: true,
  ...over,
});

describe("encryption summary", () => {
  it("asks for the recovery key until it is saved", () => {
    expect(
      encryptionSummary(
        { type: "ready", recovery_key_saved: true, password_unlock: false },
        "this Mac",
      ).label,
    ).toBe("On");
    const unsaved = encryptionSummary(
      { type: "ready", recovery_key_saved: false, password_unlock: false },
      "this Mac",
    );
    expect(unsaved.tone).toBe("warning");
    expect(unsaved.description).toContain("can't be recovered");
  });

  it("names the server when the keys changed", () => {
    const summary = encryptionSummary(
      { type: "keys_changed", server_name: "Home server" },
      "this Mac",
    );
    expect(summary.tone).toBe("danger");
    expect(summary.description).toContain("Home server");
    expect(summary.description).toContain("this Mac");
  });

  it("passes on why the server couldn't be reached", () => {
    const summary = encryptionSummary({ type: "unavailable", problem: "Offline." }, "this Mac");
    expect(summary.description).toBe("Offline.");
  });
});

describe("devices", () => {
  const now = new Date("2026-11-26T12:00:00.000Z");

  it("says when a device was last seen", () => {
    expect(deviceLine(device({}), now)).toBe("macOS. Last seen 3h ago.");
    expect(deviceLine(device({ last_seen_at: "2026-11-26T11:59:30.000Z" }), now)).toBe(
      "macOS. Last seen just now.",
    );
    expect(deviceLine(device({ last_seen_at: "2026-11-25T09:00:00.000Z" }), now)).toBe(
      "macOS. Last seen yesterday.",
    );
    expect(deviceLine(device({ last_seen_at: "2026-10-12T09:00:00.000Z" }), now)).toBe(
      "macOS. Last seen on 12 Oct.",
    );
    expect(deviceLine(device({ this_device: true }), now)).toBe("macOS. You're using it now.");
  });

  it("names platforms as people know them", () => {
    expect(platformName("windows")).toBe("Windows");
    expect(platformName("plan9")).toBe("plan9");
  });
});
