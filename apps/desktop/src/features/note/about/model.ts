/**
 * About this note in words and numbers: the sentence at the top, written from the counts by rule
 * (no model), and the small labels around the charts. Only says what the data supports.
 */
import type { MeetingAbout, WrittenAbout } from "@/ipc/types";
import { plural } from "@/lib/format";

/** Words a minute for "min to read". */
const READING_WPM = 230;
/** Writes needed before "mostly in the evening" means anything. */
const MIN_WRITES_FOR_WINDOW = 4;
/** Share of the writes a part of the day needs to be called "mostly". */
const WINDOW_SHARE = 0.6;

/** Whole minutes to read `words`, at least 1. */
export function readingMinutes(words: number): number {
  return Math.max(1, Math.round(words / READING_WPM));
}

/** "1,204": a count with thousands separators. */
export function count(n: number): string {
  return n.toLocaleString("en-US");
}

/** `part` of `whole` as a whole percentage, 0 when there is nothing. */
export function percent(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 100) : 0;
}

/** Parts of the day a note can be "mostly" written in: [first hour, last hour, the words]. */
const WINDOWS: readonly (readonly [number, number, string])[] = [
  [22, 27, "after 10 pm"],
  [5, 11, "in the morning"],
  [12, 17, "in the afternoon"],
  [18, 21, "in the evening"],
];

/**
 * The part of the day most of the writing happened in ("after 10 pm"), or null when the writes
 * are too few or too spread out to say. `hours` is writes per local hour, midnight first.
 */
export function writingWindow(hours: readonly number[]): string | null {
  const total = hours.reduce((a, b) => a + b, 0);
  if (total < MIN_WRITES_FOR_WINDOW) return null;
  for (const [from, to, words] of WINDOWS) {
    let inside = 0;
    for (let h = from; h <= to; h++) inside += hours[h % 24] ?? 0;
    if (inside / total >= WINDOW_SHARE) return words;
  }
  return null;
}

/** A piece of the sentence; `term` marks the words that point at the growth line. */
export interface SentencePart {
  text: string;
  term?: "days" | "sittings";
}

/**
 * The sentence above a written note's numbers, in parts: "Written over 27 days in 6 sittings,
 * mostly after 10 pm. One line went through 14 wordings." The day and sitting counts are terms.
 */
export function writtenSentenceParts(about: WrittenAbout): SentencePart[] {
  const parts: SentencePart[] = [];
  const say = (text: string, term?: SentencePart["term"]) =>
    parts.push(term ? { text, term } : { text });
  const sittings = about.sittings;
  if (about.days > 1) {
    say("Written over ");
    say(`${about.days} days`, "days");
    if (sittings && sittings > 1) {
      say(" in ");
      say(`${sittings} sittings`, "sittings");
    }
  } else if (sittings && sittings > 1) {
    say("Written in ");
    say(`${sittings} sittings`, "sittings");
    say(" on 1 day");
  } else {
    say("Written in 1 sitting");
  }
  const window = writingWindow(about.hours);
  say(window ? `, mostly ${window}.` : ".");

  const most = about.rewritten[0];
  const total = about.your_words + about.cilica_words;
  if (most) {
    say(` One line went through ${most.versions} wordings.`);
  } else if (about.cilica_words > 0 && percent(about.cilica_words, total) > 0) {
    say(` Cilica wrote ${percent(about.cilica_words, total)}% of it.`);
  }
  return parts;
}

/** The sentence as one string. */
export function writtenSentence(about: WrittenAbout): string {
  return writtenSentenceParts(about)
    .map((p) => p.text)
    .join("");
}

/** One point on the growth line: the note as a sitting (or a saved version) left it. */
export interface GrowthStop {
  /** When that sitting began (or the version was saved). */
  at: string;
  /** Words in the note afterwards. */
  total: number;
  /** Change from the stop before: added when positive, cut when negative. */
  change: number;
  /** Words of Cilica's added in it. */
  cilicaAdded: number;
}

/** Most stops the line draws; a longer history keeps the last and spreads the rest evenly. */
const MAX_STOPS = 40;

/**
 * The growth line's stops, one per sitting, oldest first, and the size it starts from. With the
 * oldest versions pruned (no sittings), each kept version is a stop and the line starts at the
 * oldest one's size. Empty when there is too little history to draw.
 */
export function growthStops(about: WrittenAbout): { start: number; stops: GrowthStop[] } {
  const growth = [...about.growth].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const size = (p: { yours: number; cilica: number }) => p.yours + p.cilica;
  const first = growth[0];
  if (!first) return { start: 0, stops: [] };

  // Where each stop ends: the last version of each sitting, or every version after the first
  let ends: { at: string; point: (typeof growth)[number] }[];
  let start = 0;
  let startCilica = 0;
  if (about.sitting_starts.length > 0) {
    const starts = about.sitting_starts.map((at) => Date.parse(at));
    ends = [];
    starts.forEach((from, i) => {
      const to = starts[i + 1] ?? Number.POSITIVE_INFINITY;
      const inside = growth.filter((p) => {
        const t = Date.parse(p.at);
        return t >= from && t < to;
      });
      const last = inside[inside.length - 1];
      const at = about.sitting_starts[i];
      if (last && at) ends.push({ at, point: last });
    });
  } else {
    start = size(first);
    startCilica = first.cilica;
    ends = growth.slice(1).map((point) => ({ at: point.at, point }));
  }
  if (ends.length > MAX_STOPS) {
    const step = (ends.length - 1) / (MAX_STOPS - 1);
    ends = Array.from({ length: MAX_STOPS }, (_, i) => ends[Math.round(i * step)]).filter(
      (e): e is (typeof ends)[number] => !!e,
    );
  }

  let before = start;
  let beforeCilica = startCilica;
  const stops = ends.map(({ at, point }) => {
    const total = size(point);
    const stop = {
      at,
      total,
      change: total - before,
      cilicaAdded: Math.max(0, point.cilica - beforeCilica),
    };
    before = total;
    beforeCilica = point.cilica;
    return stop;
  });
  return { start, stops };
}

/** "36 words added, 20 of them by Cilica", "186 words cut", "No change in length". */
export function stopChange(stop: GrowthStop): string {
  if (stop.change < 0) return `${count(-stop.change)} words cut`;
  if (stop.change === 0) return "No change in length";
  const added = `${count(stop.change)} ${stop.change === 1 ? "word" : "words"} added`;
  const cilica = Math.min(stop.cilicaAdded, stop.change);
  return cilica > 0 ? `${added}, ${count(cilica)} of them by Cilica` : added;
}

/** "After 10 pm", "In the evening", or "At different times" when no part of the day stands out. */
export function usualTime(hours: readonly number[]): string {
  const window = writingWindow(hours);
  return window ? window.charAt(0).toUpperCase() + window.slice(1) : "At different times";
}

/** "47 minutes", "1 hour 5 minutes", "45 seconds": a length said in a sentence. */
export function spokenLength(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return plural(Math.max(1, Math.round(ms / 1000)), "second");
  if (minutes < 60) return plural(minutes, "minute");
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${plural(h, "hour")} ${plural(m, "minute")}` : plural(h, "hour");
}

/**
 * The sentence above a meeting's numbers: "Recorded on Thursday 14 November. It ran 47 minutes
 * with 4 people." `heldAt` is when it started (or when its note was made).
 */
export function meetingSentence(about: MeetingAbout, heldAt: string): string {
  const date = new Date(heldAt);
  const day = Number.isNaN(date.getTime())
    ? null
    : date.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
  const sentences = [day ? `Recorded on ${day}.` : "Recorded on this computer."];
  if (about.duration_ms) {
    const people = about.people > 1 ? ` with ${about.people} people` : "";
    sentences.push(`It ran ${spokenLength(about.duration_ms)}${people}.`);
  } else if (about.people > 1) {
    sentences.push(`${about.people} people spoke.`);
  }
  return sentences.join(" ");
}

/** "4 Nov", or "4 Nov 2024" for another year. */
export function shortDay(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

/** A local `YYYY-MM-DD` day as "Sunday 9 November". */
export function longDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  if (!y || !m || !d) return day;
  return new Date(y, m - 1, d).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}

/** "4 min 12 s", "6 min", "45 s" for a stretch of talking or a pause. */
export function minSec(ms: number): string {
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m === 0) return `${s} s`;
  return s ? `${m} min ${s} s` : `${m} min`;
}
