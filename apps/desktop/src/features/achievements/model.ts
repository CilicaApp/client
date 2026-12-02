/**
 * Achievements as Settings shows them: each one's name, picture and wording, how far along it
 * is in words, and the order they sit in. The numbers come from the backend
 * (`crates/store/src/achievements.rs`); nothing here counts anything.
 */
import type {
  Achievement,
  AchievementGroup,
  AchievementId,
  TranscriptionTotals,
} from "@/ipc/types";
import { plural } from "@/lib/format";
import type { PixelArtName } from "@/ui";

interface Copy {
  name: string;
  /** What earns it, in the past tense: it reads the same before and after. */
  how: string;
  art: PixelArtName;
}

/** The word for the device in copy: "this Mac" on a Mac, "this computer" elsewhere. */
export const deviceWord = (isMac: boolean) => (isMac ? "this Mac" : "this computer");

/** Each achievement's name, how it is earned and its picture. */
export function achievementCopy(id: AchievementId, isMac: boolean): Copy {
  const copy = {
    first_note: { name: "First note", how: "Wrote a note.", art: "note" },
    hundred: { name: "Hundred", how: "Wrote 100 notes.", art: "stack" },
    ten_thousand_words: {
      name: "Ten thousand words",
      how: "Wrote 10,000 words in one month.",
      art: "pencil",
    },
    joined_up: { name: "Joined up", how: "Linked notes together 50 times.", art: "chain" },
    marathon: { name: "Marathon", how: "Sat through a 3 hour meeting.", art: "hourglass" },
    good_listener: {
      name: "Good listener",
      how: "Spoke for under a fifth of a meeting.",
      art: "voices",
    },
    full_house: { name: "Full house", how: "Recorded a meeting with 8 people.", art: "crowd" },
    clean_week: { name: "Clean week", how: "A week of meetings with an empty jar.", art: "jar" },
    off_the_record: {
      name: "Off the record",
      how: `Transcribed 100 hours on ${deviceWord(isMac)}.`,
      art: "mic",
    },
    night_owl: { name: "Night owl", how: "Wrote after midnight on 10 nights.", art: "moon" },
    early_bird: { name: "Early bird", how: "Wrote before 6 am on 10 mornings.", art: "sunrise" },
    year_in: { name: "A year in", how: "Used Cilica for a year.", art: "calendar" },
  } satisfies Record<AchievementId, Copy>;
  return copy[id];
}

/** The shelves, in order, with their headings. */
export const GROUPS: readonly { id: AchievementGroup; title: string }[] = [
  { id: "writing", title: "Writing" },
  { id: "meetings", title: "Meetings" },
  { id: "time", title: "Time" },
];

const count = (n: number) => n.toLocaleString("en-US");

/** "1 h 12 min", "3 h", "45 min" for a length in minutes. */
export function hoursAndMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${count(h)} h` : `${count(h)} h ${m} min`;
}

/** How far along an achievement that isn't earned yet is, in a few words. */
export function progressLabel(a: Achievement): string {
  const n = a.current;
  switch (a.id) {
    case "first_note":
    case "clean_week":
      return "Not yet";
    case "hundred":
      return `${count(n ?? 0)} of ${count(a.target)} notes`;
    case "ten_thousand_words":
      return n ? `Best month: ${count(n)} words` : "Not yet";
    case "joined_up":
      return `${count(n ?? 0)} of ${count(a.target)} links`;
    case "marathon":
      return n === null ? "No meetings yet" : `Longest so far: ${hoursAndMinutes(n)}`;
    case "good_listener":
      return n === null ? "No meeting to go on yet" : `Closest: ${n}%`;
    case "full_house":
      return n === null ? "No meetings yet" : `Most so far: ${n}`;
    case "off_the_record":
      return `${count(n ?? 0)} of ${count(a.target)} hours`;
    case "night_owl":
      return `${n ?? 0} of ${a.target} nights`;
    case "early_bird":
      return `${n ?? 0} of ${a.target} mornings`;
    case "year_in": {
      const left = Math.max(1, a.target - (n ?? 0));
      return n === null ? "Not started" : `${plural(left, "day")} to go`;
    }
  }
}

/** How far along it is, 0 to 1. Good listener counts down towards its target. */
export function progressFraction(a: Achievement): number {
  if (a.earned_at) return 1;
  if (a.current === null || a.target <= 0) return 0;
  if (a.id === "good_listener") {
    // 100% of the talking is nowhere; the target share is all the way there.
    const span = 100 - a.target;
    return Math.min(1, Math.max(0, (100 - a.current) / span)) * 0.99;
  }
  return Math.min(0.99, Math.max(0, a.current / a.target));
}

/** "2 Nov 2026" for an earned date. */
export function earnedDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

/** One shelf: earned first, newest first, then the rest with the closest first. */
export function shelf(all: readonly Achievement[], group: AchievementGroup): Achievement[] {
  const mine = all.filter((a) => a.group === group);
  const earned = mine
    .filter((a) => a.earned_at)
    .sort((a, b) => (b.earned_at ?? "").localeCompare(a.earned_at ?? ""));
  const ahead = mine
    .filter((a) => !a.earned_at)
    .sort((a, b) => progressFraction(b) - progressFraction(a));
  return [...earned, ...ahead];
}

export interface Summary {
  earned: number;
  total: number;
  /** The one earned most recently. */
  latest: Achievement | null;
  /** The one closest to being earned, when any has made a start. */
  next: Achievement | null;
}

/** The page's header: how many are earned, the latest, and the one closest to done. */
export function summarise(all: readonly Achievement[]): Summary {
  const earned = all.filter((a) => a.earned_at);
  const latest =
    [...earned].sort((a, b) => (b.earned_at ?? "").localeCompare(a.earned_at ?? ""))[0] ?? null;
  const next =
    all
      .filter((a) => !a.earned_at && progressFraction(a) > 0)
      .sort((a, b) => progressFraction(b) - progressFraction(a))[0] ?? null;
  return { earned: earned.length, total: all.length, latest, next };
}

/** The ones earned whose toast has not been shown, oldest first. */
export function unseen(all: readonly Achievement[] | undefined): Achievement[] {
  return (all ?? [])
    .filter((a) => a.earned_at && a.unseen)
    .sort((a, b) => (a.earned_at ?? "").localeCompare(b.earned_at ?? ""));
}

/** Whether Settings › Transcription has anything to say about audio kept here. */
export function hasTranscribed(totals: TranscriptionTotals | undefined): boolean {
  return Boolean(totals && totals.local_minutes > 0);
}
