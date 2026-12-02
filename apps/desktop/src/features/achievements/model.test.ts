import { describe, expect, it } from "vitest";
import type { Achievement, AchievementId } from "@/ipc/types";
import {
  achievementCopy,
  earnedDate,
  hasTranscribed,
  hoursAndMinutes,
  progressFraction,
  progressLabel,
  shelf,
  summarise,
  unseen,
} from "./model";

const a = (id: AchievementId, over: Partial<Achievement> = {}): Achievement => ({
  id,
  group: "writing",
  earned_at: null,
  unseen: false,
  current: 0,
  target: 100,
  ...over,
});

describe("achievement wording", () => {
  it("names the device the way the platform does", () => {
    expect(achievementCopy("off_the_record", true).how).toBe("Transcribed 100 hours on this Mac.");
    expect(achievementCopy("off_the_record", false).how).toBe(
      "Transcribed 100 hours on this computer.",
    );
  });

  it("says how far along each one is", () => {
    expect(progressLabel(a("hundred", { current: 84 }))).toBe("84 of 100 notes");
    expect(progressLabel(a("ten_thousand_words", { current: 6400, target: 10000 }))).toBe(
      "Best month: 6,400 words",
    );
    expect(progressLabel(a("marathon", { current: 72, target: 180 }))).toBe(
      "Longest so far: 1 h 12 min",
    );
    expect(progressLabel(a("marathon", { current: null, target: 180 }))).toBe("No meetings yet");
    expect(progressLabel(a("good_listener", { current: 24, target: 20 }))).toBe("Closest: 24%");
    expect(progressLabel(a("year_in", { current: 273, target: 365 }))).toBe("92 days to go");
    expect(progressLabel(a("year_in", { current: 364, target: 365 }))).toBe("1 day to go");
    expect(progressLabel(a("night_owl", { current: 3, target: 10 }))).toBe("3 of 10 nights");
  });

  it("writes lengths and dates plainly", () => {
    expect(hoursAndMinutes(45)).toBe("45 min");
    expect(hoursAndMinutes(180)).toBe("3 h");
    expect(hoursAndMinutes(18760)).toBe("312 h 40 min");
    expect(earnedDate("2026-11-02T12:00:00Z")).toBe("2 Nov 2026");
  });
});

describe("achievement progress", () => {
  it("never reads as full until it is earned", () => {
    expect(progressFraction(a("hundred", { current: 250 }))).toBeLessThan(1);
    expect(progressFraction(a("hundred", { current: 50 }))).toBe(0.5);
    expect(progressFraction(a("hundred", { earned_at: "2026-01-01T00:00:00Z" }))).toBe(1);
    expect(progressFraction(a("marathon", { current: null }))).toBe(0);
  });

  it("counts Good listener down towards a fifth", () => {
    const at = (current: number) => progressFraction(a("good_listener", { current, target: 20 }));
    expect(at(100)).toBe(0);
    expect(at(60)).toBeCloseTo(0.495);
    expect(at(24)).toBeGreaterThan(at(60));
    expect(at(21)).toBeLessThan(1);
  });
});

describe("achievement shelves", () => {
  const all = [
    a("first_note", { earned_at: "2026-03-03T09:00:00Z" }),
    a("hundred", { earned_at: "2026-08-12T09:00:00Z", unseen: true }),
    a("joined_up", { current: 38, target: 50 }),
    a("ten_thousand_words", { current: 1000, target: 10000 }),
    a("marathon", { group: "meetings", current: null, target: 180 }),
  ];

  it("puts earned ones first, newest first, then the closest", () => {
    expect(shelf(all, "writing").map((x) => x.id)).toEqual([
      "hundred",
      "first_note",
      "joined_up",
      "ten_thousand_words",
    ]);
    expect(shelf(all, "time")).toEqual([]);
  });

  it("sums up the page", () => {
    const s = summarise(all);
    expect([s.earned, s.total]).toEqual([2, 5]);
    expect(s.latest?.id).toBe("hundred");
    expect(s.next?.id).toBe("joined_up");
    expect(summarise([a("marathon", { current: null })]).next).toBeNull();
  });

  it("finds the ones whose toast is owed", () => {
    expect(unseen(all).map((x) => x.id)).toEqual(["hundred"]);
    expect(unseen(undefined)).toEqual([]);
  });
});

describe("kept here", () => {
  it("has nothing to say before anything was transcribed here", () => {
    const totals = { local_minutes: 0, cloud_minutes: 40, unknown_minutes: 0, nothing_sent: false };
    expect(hasTranscribed(undefined)).toBe(false);
    expect(hasTranscribed(totals)).toBe(false);
    expect(hasTranscribed({ ...totals, local_minutes: 1 })).toBe(true);
  });
});
