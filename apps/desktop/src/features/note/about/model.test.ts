import { describe, expect, it } from "vitest";
import type { MeetingAbout, WrittenAbout } from "@/ipc/types";
import {
  count,
  growthStops,
  longDay,
  meetingSentence,
  minSec,
  percent,
  readingMinutes,
  spokenLength,
  stopChange,
  usualTime,
  writingWindow,
  writtenSentence,
  writtenSentenceParts,
} from "./model";

const hours = (at: Record<number, number>) =>
  Array.from({ length: 24 }, (_, h) => at[h] ?? 0) as number[];

const written = (over: Partial<WrittenAbout> = {}): WrittenAbout => ({
  days: 27,
  sittings: 6,
  sitting_starts: [],
  hours: hours({ 22: 4, 23: 3, 9: 1 }),
  growth: [],
  your_words: 880,
  cilica_words: 120,
  biggest_jump: null,
  biggest_cut: null,
  biggest_day: null,
  rewritten: [{ text: "Three days, mostly on foot.", versions: 14 }],
  history_trimmed: false,
  ...over,
});

const meeting = (over: Partial<MeetingAbout> = {}): MeetingAbout => ({
  started_at: "2026-11-14T04:00:00Z",
  duration_ms: 47 * 60_000,
  people: 4,
  words_spoken: 6212,
  questions: 19,
  speakers: [],
  longest_silence: null,
  longest_turn: null,
  ...over,
});

describe("writingWindow", () => {
  it("names the part of the day most writes fall in", () => {
    expect(writingWindow(hours({ 22: 3, 23: 2, 1: 1, 9: 1 }))).toBe("after 10 pm");
    expect(writingWindow(hours({ 8: 3, 9: 2, 20: 1 }))).toBe("in the morning");
  });

  it("says nothing with few writes or no pattern", () => {
    expect(writingWindow(hours({ 22: 3 }))).toBeNull();
    expect(writingWindow(hours({ 8: 2, 14: 2, 20: 2 }))).toBeNull();
  });
});

describe("writtenSentence", () => {
  it("puts days, sittings, the time of day and the most reworded line", () => {
    expect(writtenSentence(written())).toBe(
      "Written over 27 days in 6 sittings, mostly after 10 pm. One line went through 14 wordings.",
    );
  });

  it("leaves out what the history cannot say", () => {
    expect(
      writtenSentence(
        written({ sittings: null, rewritten: [], cilica_words: 0, hours: hours({}) }),
      ),
    ).toBe("Written over 27 days.");
    expect(
      writtenSentence(written({ days: 1, sittings: 1, rewritten: [], hours: hours({}) })),
    ).toBe("Written in 1 sitting. Cilica wrote 12% of it.");
    expect(
      writtenSentence(
        written({ days: 1, sittings: 3, rewritten: [], cilica_words: 0, hours: hours({}) }),
      ),
    ).toBe("Written in 3 sittings on 1 day.");
  });
});

describe("meetingSentence", () => {
  it("says when it was recorded, how long it ran and with how many", () => {
    const day = new Date("2026-11-14T04:00:00Z").toLocaleDateString("en-GB", {
      weekday: "long",
      day: "numeric",
      month: "long",
    });
    expect(meetingSentence(meeting(), "2026-11-14T04:00:00Z")).toBe(
      `Recorded on ${day}. It ran 47 minutes with 4 people.`,
    );
    expect(meetingSentence(meeting({ people: 1 }), "2026-11-14T04:00:00Z")).toBe(
      `Recorded on ${day}. It ran 47 minutes.`,
    );
    expect(meetingSentence(meeting({ duration_ms: null, people: 2 }), "2026-11-14T04:00:00Z")).toBe(
      `Recorded on ${day}. 2 people spoke.`,
    );
  });
});

describe("numbers", () => {
  it("formats counts, shares and lengths", () => {
    expect(count(6212)).toBe("6,212");
    expect(percent(120, 1000)).toBe(12);
    expect(percent(1, 0)).toBe(0);
    expect(readingMinutes(1204)).toBe(5);
    expect(readingMinutes(12)).toBe(1);
    expect(spokenLength(65 * 60_000)).toBe("1 hour 5 minutes");
    expect(spokenLength(45_000)).toBe("1 minute");
    expect(spokenLength(20_000)).toBe("20 seconds");
    expect(minSec(252_000)).toBe("4 min 12 s");
    expect(minSec(14_000)).toBe("14 s");
    expect(longDay("2026-11-09")).toBe("Monday 9 November");
  });
});

describe("v3 pieces", () => {
  const point = (at: string, yours: number, cilica = 0) => ({ at, yours, cilica });

  it("marks the day and sitting counts in the sentence", () => {
    const parts = writtenSentenceParts(written());
    expect(parts.filter((p) => p.term).map((p) => [p.term, p.text])).toEqual([
      ["days", "27 days"],
      ["sittings", "6 sittings"],
    ]);
    expect(parts.map((p) => p.text).join("")).toBe(writtenSentence(written()));
  });

  it("makes one stop per sitting from the last version in it", () => {
    const about = written({
      sittings: 3,
      sitting_starts: ["2026-11-25T11:50:00Z", "2026-12-02T11:10:00Z", "2026-12-02T12:00:00Z"],
      growth: [
        point("2026-11-25T11:50:00Z", 10),
        point("2026-11-25T11:58:00Z", 29),
        point("2026-12-02T11:20:00Z", 45, 20),
        point("2026-12-02T12:05:00Z", 49, 20),
      ],
    });
    const { start, stops } = growthStops(about);
    expect(start).toBe(0);
    expect(stops.map((s) => [s.at, s.total, s.change, s.cilicaAdded])).toEqual([
      ["2026-11-25T11:50:00Z", 29, 29, 0],
      ["2026-12-02T11:10:00Z", 65, 36, 20],
      ["2026-12-02T12:00:00Z", 69, 4, 0],
    ]);
    expect(stops[1] && stopChange(stops[1])).toBe("36 words added, 20 of them by Cilica");
  });

  it("uses every kept version once the history is pruned", () => {
    const about = written({
      sittings: null,
      history_trimmed: true,
      growth: [point("2026-11-01T10:00:00Z", 900), point("2026-11-02T10:00:00Z", 714)],
    });
    const { start, stops } = growthStops(about);
    expect(start).toBe(900);
    expect(stops.map((s) => s.change)).toEqual([-186]);
    expect(stops[0] && stopChange(stops[0])).toBe("186 words cut");
    expect(growthStops(written({ growth: [] })).stops).toEqual([]);
  });

  it("says when the note is usually written", () => {
    expect(usualTime(hours({ 22: 4, 23: 3, 9: 1 }))).toBe("After 10 pm");
    expect(usualTime(hours({ 3: 2, 9: 2, 15: 2, 20: 2 }))).toBe("At different times");
  });
});
