/**
 * The two pills a note can hold, as plain Markdown that still reads well outside Cilica:
 *
 * - a moment in the meeting, `[22:48]` (minutes and seconds from the start, or `[1:02:03]`);
 * - a due date, `[due 2026-12-08]` (always a full date; the pill says "Due tomorrow").
 */
import { clock } from "./format";

/**
 * What may not follow a pill: `(` or `[ref]` would make it a Markdown link. Another pill or a
 * `[[link]]` straight after it is fine (`[due 2026-12-08][37:28]`).
 */
const NOT_A_LINK = String.raw`(?!\(|\[(?![\d[]|due ))`;

// ───────── Moments ─────────

/**
 * A moment at the start of `src`.
 * Notes saved before pills existed hold `\[22:48\]` (the editor escaped the brackets of what it
 * took for text); those are moments too, and save back plain.
 */
const TIME = new RegExp(String.raw`^\\?\[(\d{1,3}:\d{2}(?::\d{2})?)\\?\]${NOT_A_LINK}`, "i");

/** Milliseconds from `m:ss`, `mm:ss` or `h:mm:ss`, or null when it isn't a time. */
export function timeMs(text: string): number | null {
  const parts = text.split(":").map(Number);
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isInteger(n))) return null;
  // Every part after the first counts sixty.
  if (parts.slice(1).some((n) => n > 59)) return null;
  return parts.reduce((total, n) => total * 60 + n, 0) * 1000;
}

/** The moment at the start of `src`: its Markdown and where it points. */
export function matchTime(src: string): { raw: string; ms: number } | null {
  const m = TIME.exec(src);
  const ms = m ? timeMs(m[1] ?? "") : null;
  return m && ms !== null ? { raw: m[0], ms } : null;
}

export function timeMarkdown(ms: number): string {
  return `[${clock(ms)}]`;
}

// ───────── Due dates ─────────

const DUE = new RegExp(String.raw`^\\?\[due (\d{4}-\d{2}-\d{2})\\?\]${NOT_A_LINK}`, "i");

/** The local day of `date` as `YYYY-MM-DD`. */
export function isoDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Local midnight of a `YYYY-MM-DD` day, or null when there is no such day. */
export function dayOf(iso: string): Date | null {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return null;
  const date = new Date(y, m - 1, d);
  return isoDay(date) === iso ? date : null;
}

/** The due date at the start of `src`. */
export function matchDue(src: string): { raw: string; date: string } | null {
  const m = DUE.exec(src);
  const date = m?.[1];
  return m && date && dayOf(date) ? { raw: m[0], date } : null;
}

export function dueMarkdown(date: string): string {
  return `[due ${date}]`;
}

const DAY_MS = 86_400_000;

/** Whole days from today to `date` (negative when it has passed). */
export function daysUntil(date: Date, now: Date = new Date()): number {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((date.getTime() - today.getTime()) / DAY_MS);
}

/** "Tue 8 Dec", with the year when it isn't this one. */
export function shortDay(date: Date, now: Date = new Date()): string {
  return date
    .toLocaleDateString("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
    })
    .replace(",", "");
}

export type DueState = "later" | "soon" | "overdue" | "done";

/** How a due pill reads: its state and words ("Due" + "tomorrow"). */
export interface DueLook {
  state: DueState;
  prefix: string;
  label: string;
}

export function dueLook(iso: string, done: boolean, now: Date = new Date()): DueLook {
  const date = dayOf(iso);
  if (done) return { state: "done", prefix: "", label: "Done" };
  if (!date) return { state: "later", prefix: "Due", label: iso };
  const days = daysUntil(date, now);
  if (days < 0) return { state: "overdue", prefix: "Overdue", label: shortDay(date, now) };
  if (days === 0) return { state: "soon", prefix: "Due", label: "today" };
  if (days === 1) return { state: "soon", prefix: "Due", label: "tomorrow" };
  return { state: "later", prefix: "Due", label: shortDay(date, now) };
}

export type QuickDue = "today" | "tomorrow" | "monday" | "week";

/** The quick choices in the due date menu, each with the day it means. */
export function quickDues(now: Date = new Date()): { key: QuickDue; label: string; date: Date }[] {
  const at = (days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  // The Monday after today (a week on when today is Monday).
  const toMonday = (8 - now.getDay()) % 7 || 7;
  return [
    { key: "today", label: "Today", date: at(0) },
    { key: "tomorrow", label: "Tomorrow", date: at(1) },
    { key: "monday", label: "Next Monday", date: at(toMonday) },
    { key: "week", label: "In a week", date: at(7) },
  ];
}
