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
  shownCopy,
  summarise,
  unseen,
} from "./model";

const a = (id: AchievementId, over: Partial<Achievement> = {}): Achievement => ({
  id,
  group: "writing",
  ladder: null,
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
    expect(progressLabel(a("library", { current: 612, target: 1000 }))).toBe("612 of 1,000 notes");
    expect(progressLabel(a("week_in", { current: 4, target: 7 }))).toBe("Longest run: 4 days");
    expect(progressLabel(a("hub", { current: 0, target: 25 }))).toBe("Not yet");
    expect(progressLabel(a("tabled", { current: 0, target: 1 }))).toBe("Not yet");
  });

  it("keeps a secret until it is earned", () => {
    const leap = a("leap_day", { group: "time", current: 0, target: 1 });
    expect(shownCopy(leap, true).name).toBe("Secret");
    expect(shownCopy({ ...leap, earned_at: "2028-02-29T09:00:00Z" }, true).name).toBe("Leap day");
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
  const step = (id: AchievementId, target: number, over: Partial<Achievement> = {}) =>
    a(id, { ladder: "notes", target, current: 120, ...over });
  const all = [
    step("first_note", 1, { earned_at: "2026-03-03T09:00:00Z" }),
    step("double_digits", 10, { earned_at: "2026-04-01T09:00:00Z" }),
    step("fifty", 50, { earned_at: "2026-06-01T09:00:00Z" }),
    step("hundred", 100, { earned_at: "2026-08-12T09:00:00Z", unseen: true }),
    step("shelf", 250),
    a("tabled", { earned_at: "2026-09-01T09:00:00Z", current: 1, target: 1 }),
    a("ten_thousand_words", { current: 1000, target: 10000 }),
    a("hub", { current: 20, target: 25 }),
    a("marathon", { group: "meetings", current: null, target: 180 }),
  ];

  it("shows a ladder as one row at its highest step, with the next ahead", () => {
    const notes = shelf(all, "writing").find((t) => t.key === "notes");
    expect(notes?.shown.id).toBe("hundred");
    expect(notes?.next?.id).toBe("shelf");
    expect([notes?.earned, notes?.steps.length]).toEqual([4, 5]);
  });

  it("starts a ladder at its first step while nothing is earned", () => {
    const fresh = shelf(
      [step("first_note", 1, { current: 0 }), step("double_digits", 10)],
      "writing",
    );
    expect(fresh[0]?.shown.id).toBe("first_note");
    expect(fresh[0]?.earned).toBe(0);
  });

  it("puts rows with something earned first, newest first, then the closest", () => {
    expect(shelf(all, "writing").map((t) => t.key)).toEqual([
      "tabled",
      "notes",
      "hub",
      "ten_thousand_words",
    ]);
    expect(shelf(all, "time")).toEqual([]);
  });

  it("sums up the page, counting every step", () => {
    const s = summarise(all);
    expect([s.earned, s.total]).toEqual([5, 9]);
    expect(s.latest?.id).toBe("tabled");
    expect(s.next?.id).toBe("hub");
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
