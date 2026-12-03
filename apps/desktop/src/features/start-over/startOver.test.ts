import { describe, expect, it } from "vitest";
import type { StartOverCheckWire } from "@/ipc/web/server/client";
import {
  lastSeen,
  matchesPhrase,
  readVisit,
  startOverPath,
  startOverScreen,
  startOverStage,
} from "./startOver";

const check = (over: Partial<StartOverCheckWire> = {}): StartOverCheckWire => ({
  email: "sam@example.com",
  hasKeys: true,
  fresh: true,
  devices: [],
  unlockingPasskeys: 0,
  ...over,
});
const web = { fromApp: false, sure: false };

describe("startOverStage", () => {
  it("asks to confirm once nothing else unlocks and the sign-in is recent", () => {
    expect(startOverStage(check(), web)).toEqual({ type: "confirm", email: "sam@example.com" });
  });

  it("has nothing to do without keys", () => {
    expect(startOverStage(check({ hasKeys: false }), web).type).toBe("no_keys");
  });

  it("points to a device or passkey that still unlocks, until they say it's gone", () => {
    const mac = { name: "Sam's Mac", platform: "macos", lastSeenAt: "2026-11-29T10:00:00Z" };
    expect(startOverStage(check({ devices: [mac] }), web).type).toBe("still_unlocks");
    expect(startOverStage(check({ unlockingPasskeys: 1 }), web).type).toBe("still_unlocks");
    expect(startOverStage(check({ devices: [mac] }), { ...web, sure: true }).type).toBe("confirm");
  });

  it("asks for a fresh sign-in last, after the checks that need none", () => {
    expect(startOverStage(check({ fresh: false }), web).type).toBe("sign_in_again");
    expect(startOverStage(check({ fresh: false, hasKeys: false }), web).type).toBe("no_keys");
  });
});

describe("the page's address", () => {
  it("round-trips where it came from and what was said", () => {
    const visit = { fromApp: true, sure: true };
    expect(startOverPath(visit)).toBe("/start-over?from=app&sure=1");
    expect(readVisit("?from=app&sure=1")).toEqual(visit);
    expect(startOverPath(web)).toBe("/start-over");
  });
});

describe("startOverScreen", () => {
  it("names the device that still has the keys", () => {
    const state = {
      type: "still_unlocks" as const,
      devices: [{ name: "Sam's Mac", platform: "macos", lastSeenAt: "2026-11-29T10:00:00Z" }],
      passkeys: 0,
    };
    expect(startOverScreen(state, web).title).toBe("Sam's Mac still has your keys");
    expect(startOverScreen({ ...state, devices: [], passkeys: 2 }, web).title).toBe(
      "Your passkeys can still unlock",
    );
  });

  it("quiets the scene for the decision, and sends the app's visitors back to it when done", () => {
    expect(startOverScreen({ type: "confirm", email: "x" }, web).kind).toBe("stop");
    expect(startOverScreen({ type: "done" }, { fromApp: true, sure: true }).line).toContain(
      "Go back to Cilica",
    );
  });
});

describe("helpers", () => {
  it("matches the phrase without minding case or spaces at the ends", () => {
    expect(matchesPhrase("  Start Over ")).toBe(true);
    expect(matchesPhrase("start  over")).toBe(false);
    expect(matchesPhrase("yes")).toBe(false);
  });

  it("says when a device was last used", () => {
    const now = Date.parse("2026-11-30T12:00:00Z");
    expect(lastSeen("2026-11-30T08:00:00Z", now)).toBe("Used today");
    expect(lastSeen("2026-11-29T08:00:00Z", now)).toBe("Used yesterday");
    expect(lastSeen("2026-11-20T08:00:00Z", now)).toBe("Used 10 days ago");
  });
});
