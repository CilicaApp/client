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

/**
 * The sentence above a written note's numbers: "Written over 27 days in 6 sittings, mostly after
 * 10 pm. One line went through 14 wordings."
 */
export function writtenSentence(about: WrittenAbout): string {
  const sittings = about.sittings;
  let first: string;
  if (about.days > 1) {
    first = `Written over ${about.days} days`;
    if (sittings && sittings > 1) first += ` in ${sittings} sittings`;
  } else if (sittings && sittings > 1) {
    first = `Written in ${sittings} sittings on 1 day`;
  } else {
    first = "Written in 1 sitting";
  }
  const window = writingWindow(about.hours);
  if (window) first += `, mostly ${window}`;

  const sentences = [`${first}.`];
  const most = about.rewritten[0];
  const total = about.your_words + about.cilica_words;
  if (most) {
    sentences.push(`One line went through ${most.versions} wordings.`);
  } else if (about.cilica_words > 0 && percent(about.cilica_words, total) > 0) {
    sentences.push(`Cilica wrote ${percent(about.cilica_words, total)}% of it.`);
  }
  return sentences.join(" ");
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
