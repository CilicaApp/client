import { describe, expect, it } from "vitest";
import {
  dueLook,
  dueMarkdown,
  isoDay,
  matchDue,
  matchTime,
  quickDues,
  timeMarkdown,
  timeMs,
} from "./pills";

// Monday 7 December 2026, mid-morning.
const NOW = new Date(2026, 11, 7, 10, 30);

describe("moments", () => {
  it("reads minutes and seconds, and hours", () => {
    expect(timeMs("22:48")).toBe(1_368_000);
    expect(timeMs("1:02:03")).toBe(3_723_000);
    expect(timeMs("125:00")).toBe(7_500_000);
    expect(timeMs("12:60")).toBeNull();
    expect(timeMs("12")).toBeNull();
  });

  it("matches a moment but not a link", () => {
    expect(matchTime("[22:48] said")).toEqual({ raw: "[22:48]", ms: 1_368_000 });
    expect(matchTime("[22:48](https://x.y)")).toBeNull();
    expect(matchTime("[22:48][ref]")).toBeNull();
    expect(matchTime("[22:4]")).toBeNull();
    // Another pill or a [[link]] may follow straight on.
    expect(matchTime("[22:48][31:15]")?.raw).toBe("[22:48]");
    expect(matchTime("[22:48][due 2026-12-08]")?.raw).toBe("[22:48]");
    expect(matchTime("[22:48][[Note]]")?.raw).toBe("[22:48]");
    // Escaped by the editor before pills existed.
    expect(matchTime("\\[33:49\\] next")).toEqual({ raw: "\\[33:49\\]", ms: 2_029_000 });
  });

  it("writes back what it read", () => {
    expect(timeMarkdown(1_368_000)).toBe("[22:48]");
    expect(timeMarkdown(3_723_000)).toBe("[1:02:03]");
  });
});

describe("due dates", () => {
  it("matches real days only", () => {
    expect(matchDue("[due 2026-12-08] next")).toEqual({
      raw: "[due 2026-12-08]",
      date: "2026-12-08",
    });
    expect(matchDue("[Due 2026-12-08]")?.date).toBe("2026-12-08");
    expect(matchDue("[due 2026-02-30]")).toBeNull();
    expect(matchDue("[due tomorrow]")).toBeNull();
    expect(matchDue("[due 2026-12-08][37:28]")?.raw).toBe("[due 2026-12-08]");
    expect(matchDue("[due 2026-12-08](https://x.y)")).toBeNull();
    expect(dueMarkdown("2026-12-08")).toBe("[due 2026-12-08]");
  });

  it("says when it is due", () => {
    expect(dueLook("2026-12-07", false, NOW)).toEqual({
      state: "soon",
      prefix: "Due",
      label: "today",
    });
    expect(dueLook("2026-12-08", false, NOW)).toEqual({
      state: "soon",
      prefix: "Due",
      label: "tomorrow",
    });
    expect(dueLook("2026-12-15", false, NOW)).toEqual({
      state: "later",
      prefix: "Due",
      label: "Tue 15 Dec",
    });
    expect(dueLook("2026-12-04", false, NOW)).toEqual({
      state: "overdue",
      prefix: "Overdue",
      label: "Fri 4 Dec",
    });
    expect(dueLook("2027-01-05", false, NOW).label).toBe("Tue 5 Jan 2027");
    expect(dueLook("2026-12-04", true, NOW)).toEqual({ state: "done", prefix: "", label: "Done" });
  });

  it("offers today, tomorrow, next Monday and a week on", () => {
    const days = quickDues(NOW).map((q) => isoDay(q.date));
    // Today is a Monday, so next Monday is a week on.
    expect(days).toEqual(["2026-12-07", "2026-12-08", "2026-12-14", "2026-12-14"]);
    const friday = quickDues(new Date(2026, 11, 11)).map((q) => isoDay(q.date));
    expect(friday[2]).toBe("2026-12-14");
  });
});
