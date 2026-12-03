/**
 * Achievements as Settings shows them: each one's name, picture and wording, how far along it
 * is in words, and how they sit on the shelves. A ladder (10 notes, 50, 100…) sits on its shelf
 * as one track at the highest step reached. The numbers come from the backend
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
  /** How far along it is while it is ahead, in a few words. "Not yet" when absent. */
  progress?: (a: Achievement) => string;
  /** Kept a surprise until it is earned. */
  secret?: boolean;
}

/** The word for the device in copy: "this Mac" on a Mac, "this computer" elsewhere. */
export const deviceWord = (isMac: boolean) => (isMac ? "this Mac" : "this computer");

const count = (n: number) => n.toLocaleString("en-US");

/** "84 of 100 notes". */
const of =
  (unit: string) =>
  (a: Achievement): string =>
    `${count(a.current ?? 0)} of ${count(a.target)} ${unit}`;

/** "Most so far: 12 notes", or `none` before there is anything to go on. */
const most =
  (lead: string, unit: string, none = "Not yet") =>
  (a: Achievement): string =>
    a.current ? `${lead}: ${count(a.current)} ${unit}` : none;

/** "92 days to go" towards an anniversary. */
const daysToGo = (a: Achievement): string =>
  a.current === null ? "Not started" : `${plural(Math.max(1, a.target - a.current), "day")} to go`;

/** Each achievement's name, how it is earned, its picture and its progress in words. */
export function achievementCopy(id: AchievementId, isMac: boolean): Copy {
  const here = deviceWord(isMac);
  const notes = of("notes");
  const words = of("words");
  const links = of("links");
  const meetings = of("meetings");
  const hours = of("hours");
  const copy = {
    // Writing
    first_note: { name: "First note", how: "Wrote a note.", art: "note" },
    double_digits: { name: "Double digits", how: "Wrote 10 notes.", art: "pages", progress: notes },
    fifty: { name: "Fifty", how: "Wrote 50 notes.", art: "stack", progress: notes },
    hundred: { name: "Hundred", how: "Wrote 100 notes.", art: "pile", progress: notes },
    shelf: { name: "Shelf", how: "Wrote 250 notes.", art: "shelf", progress: notes },
    bookcase: { name: "Bookcase", how: "Wrote 500 notes.", art: "bookcase", progress: notes },
    library: { name: "Library", how: "Wrote 1,000 notes.", art: "library", progress: notes },
    archive: { name: "Archive", how: "Wrote 2,500 notes.", art: "cabinet", progress: notes },
    the_stacks: { name: "The stacks", how: "Wrote 5,000 notes.", art: "aisles", progress: notes },
    ten_thousand_notes: {
      name: "Ten thousand notes",
      how: "Wrote 10,000 notes.",
      art: "libraryLit",
      progress: notes,
    },
    short_story: {
      name: "Short story",
      how: "10,000 words across your notes.",
      art: "writtenPage",
      progress: words,
    },
    novel_length: {
      name: "Novel length",
      how: "50,000 words across your notes.",
      art: "book",
      progress: words,
    },
    hundred_thousand_words: {
      name: "Hundred thousand words",
      how: "100,000 words across your notes.",
      art: "books",
      progress: words,
    },
    quarter_million: {
      name: "Quarter million",
      how: "250,000 words across your notes.",
      art: "bookPile",
      progress: words,
    },
    million_words: {
      name: "A million words",
      how: "1,000,000 words across your notes.",
      art: "openBook",
      progress: words,
    },
    first_threads: {
      name: "First threads",
      how: "Linked notes together 10 times.",
      art: "thread",
      progress: links,
    },
    joined_up: {
      name: "Joined up",
      how: "Linked notes together 50 times.",
      art: "chain",
      progress: links,
    },
    network: {
      name: "Network",
      how: "Linked notes together 250 times.",
      art: "network",
      progress: links,
    },
    web: { name: "Web", how: "Linked notes together 1,000 times.", art: "web", progress: links },
    ten_thousand_words: {
      name: "Ten thousand words",
      how: "Wrote 10,000 words in one month.",
      art: "pencil",
      progress: most("Best month", "words"),
    },
    hub: {
      name: "Hub",
      how: "Wrote a note that 25 others link to.",
      art: "hub",
      progress: most("Most linked", "notes"),
    },
    long_read: {
      name: "Long read",
      how: "Wrote one note over 5,000 words.",
      art: "scroll",
      progress: most("Longest", "words"),
    },
    fifty_drafts: {
      name: "Fifty drafts",
      how: "Kept 50 drafts of one note.",
      art: "drafts",
      progress: most("Most so far", "drafts"),
    },
    back_to_it: {
      name: "Back to it",
      how: "Edited a note a year after writing it.",
      art: "returnNote",
    },
    picture_this: {
      name: "Picture this",
      how: "Put 50 images in your notes.",
      art: "picture",
      progress: of("images"),
    },
    tabled: { name: "Tabled", how: "Made a table.", art: "table" },
    moved_in: { name: "Moved in", how: "Brought notes over from another app.", art: "box" },

    // Meetings
    first_meeting: { name: "First meeting", how: "Recorded a meeting.", art: "callOne" },
    ten_meetings: {
      name: "Ten meetings",
      how: "Recorded 10 meetings.",
      art: "callFour",
      progress: meetings,
    },
    hundred_meetings: {
      name: "Hundred meetings",
      how: "Recorded 100 meetings.",
      art: "callNine",
      progress: meetings,
    },
    five_hundred_meetings: {
      name: "Five hundred meetings",
      how: "Recorded 500 meetings.",
      art: "headset",
      progress: meetings,
    },
    thousand_meetings: {
      name: "A thousand meetings",
      how: "Recorded 1,000 meetings.",
      art: "trophy",
      progress: meetings,
    },
    ten_hours: {
      name: "Ten hours",
      how: `Transcribed 10 hours on ${here}.`,
      art: "cassette",
      progress: hours,
    },
    off_the_record: {
      name: "Off the record",
      how: `Transcribed 100 hours on ${here}.`,
      art: "mic",
      progress: hours,
    },
    five_hundred_hours: {
      name: "Five hundred hours",
      how: `Transcribed 500 hours on ${here}.`,
      art: "waveform",
      progress: hours,
    },
    thousand_hours: {
      name: "A thousand hours",
      how: `Transcribed 1,000 hours on ${here}.`,
      art: "reel",
      progress: hours,
    },
    marathon: {
      name: "Marathon",
      how: "Sat through a 3 hour meeting.",
      art: "hourglass",
      progress: (a) =>
        a.current === null ? "No meetings yet" : `Longest so far: ${hoursAndMinutes(a.current)}`,
    },
    good_listener: {
      name: "Good listener",
      how: "Spoke for under a fifth of a meeting.",
      art: "voices",
      progress: (a) => (a.current === null ? "No meeting to go on yet" : `Closest: ${a.current}%`),
    },
    full_house: {
      name: "Full house",
      how: "Recorded a meeting with 8 people.",
      art: "crowd",
      progress: (a) => (a.current === null ? "No meetings yet" : `Most so far: ${a.current}`),
    },
    short_and_sweet: {
      name: "Short and sweet",
      how: "Wrote up a meeting under 15 minutes.",
      art: "stopwatch",
    },
    name_to_a_voice: {
      name: "Name to a voice",
      how: "Saved 10 people.",
      art: "nameTag",
      progress: of("people"),
    },
    regulars: {
      name: "Regulars",
      how: "Met the same person in 25 meetings.",
      art: "pair",
      progress: most("Most so far", "meetings"),
    },
    clean_week: { name: "Clean week", how: "A week of meetings with an empty jar.", art: "jar" },
    clean_month: {
      name: "Clean month",
      how: "Four weeks of meetings in a row with an empty jar.",
      art: "jarStars",
    },

    // Cilica
    first_question: { name: "First question", how: "Asked Cilica something.", art: "question" },
    hand_it_over: { name: "Hand it over", how: "Let Cilica edit a note.", art: "wand" },
    bookmarked: { name: "Bookmarked", how: "Kept one of Cilica's answers.", art: "bookmark" },
    hundred_conversations: {
      name: "Hundred conversations",
      how: "Had 100 conversations with Cilica.",
      art: "bubbles",
      progress: of("conversations"),
    },
    housekeeping: {
      name: "Housekeeping",
      how: "Scheduled tasks ran 10 times.",
      art: "broom",
      progress: of("runs"),
    },

    // Time
    year_in: {
      name: "A year in",
      how: "Used Cilica for a year.",
      art: "calendar",
      progress: daysToGo,
    },
    two_years_in: {
      name: "Two years in",
      how: "Used Cilica for two years.",
      art: "calendarTwo",
      progress: daysToGo,
    },
    five_years_in: {
      name: "Five years in",
      how: "Used Cilica for five years.",
      art: "calendarFive",
      progress: daysToGo,
    },
    night_owl: {
      name: "Night owl",
      how: "Wrote after midnight on 10 nights.",
      art: "moon",
      progress: of("nights"),
    },
    early_bird: {
      name: "Early bird",
      how: "Wrote before 6 am on 10 mornings.",
      art: "sunrise",
      progress: of("mornings"),
    },
    week_in: {
      name: "Week in",
      how: "Wrote on 7 days in a row.",
      art: "week",
      progress: most("Longest run", "days"),
    },
    weekend_writer: {
      name: "Weekend writer",
      how: "Wrote on 10 weekends.",
      art: "weekend",
      progress: of("weekends"),
    },
    new_year: { name: "New year", how: "Wrote on 1 January.", art: "firework" },
    leap_day: { name: "Leap day", how: "Wrote on 29 February.", art: "frog", secret: true },
  } satisfies Record<AchievementId, Copy>;
  return copy[id];
}

/** What a secret one says while it is ahead. */
const SECRET: Copy = { name: "Secret", how: "Keep writing to find this one.", art: "lock" };

/** The copy to show for `a`: a secret one stays a secret until it is earned. */
export function shownCopy(a: Achievement, isMac: boolean): Copy {
  const copy = achievementCopy(a.id, isMac);
  return copy.secret && !a.earned_at ? SECRET : copy;
}

/** The shelves, in order, with their headings. */
export const GROUPS: readonly { id: AchievementGroup; title: string }[] = [
  { id: "writing", title: "Writing" },
  { id: "meetings", title: "Meetings" },
  { id: "cilica", title: "Cilica" },
  { id: "time", title: "Time" },
];

/** "1 h 12 min", "3 h", "45 min" for a length in minutes. */
export function hoursAndMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${count(h)} h` : `${count(h)} h ${m} min`;
}

/** How far along an achievement that isn't earned yet is, in a few words. */
export function progressLabel(a: Achievement): string {
  return achievementCopy(a.id, false).progress?.(a) ?? "Not yet";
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

/** One row on a shelf: a single achievement, or a ladder's steps. */
export interface Track {
  key: string;
  /** Its steps in order, lowest first: one for a single achievement. */
  steps: Achievement[];
  /** Steps earned. */
  earned: number;
  /** The step it shows: the highest earned, or the first while none is. */
  shown: Achievement;
  /** The next step ahead, or `null` once every step is earned. */
  next: Achievement | null;
}

/** A row of `first` and the steps after it, lowest first. */
function track(key: string, first: Achievement, rest: Achievement[]): Track {
  const steps = [first, ...rest].sort((x, y) => x.target - y.target);
  const earned = steps.filter((s) => s.earned_at).length;
  const next = steps.find((s) => !s.earned_at) ?? null;
  const shown = steps.findLast((s) => s.earned_at) ?? first;
  return { key, steps, earned, shown, next };
}

/**
 * One shelf, a row per single achievement and per ladder: those with something earned first,
 * newest first, then the rest with the closest first.
 */
export function shelf(all: readonly Achievement[], group: AchievementGroup): Track[] {
  const byKey = new Map<string, Achievement[]>();
  for (const a of all) {
    if (a.group !== group) continue;
    const key = a.ladder ?? a.id;
    byKey.set(key, [...(byKey.get(key) ?? []), a]);
  }
  const tracks = [...byKey].flatMap(([key, [first, ...rest]]) =>
    first ? [track(key, first, rest)] : [],
  );
  const started = tracks
    .filter((t) => t.earned > 0)
    .sort((x, y) => (y.shown.earned_at ?? "").localeCompare(x.shown.earned_at ?? ""));
  const ahead = tracks
    .filter((t) => t.earned === 0)
    .sort((x, y) => progressFraction(y.shown) - progressFraction(x.shown));
  return [...started, ...ahead];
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
