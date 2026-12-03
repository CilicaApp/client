/**
 * Achievements and the transcription totals for the browser preview: a believable person about
 * nine months in (214 notes, a few hundred hours transcribed on this computer), with every
 * achievement's standing worked out from those numbers the way the backend does. The real
 * numbers are counted in `crates/store/src/achievements.rs`.
 *
 * `?achievement` in the address leaves one earned and not yet shown, so its toast can be seen.
 */
import type {
  Achievement,
  AchievementGroup,
  AchievementId,
  AchievementLadder,
  TranscriptionTotals,
} from "@/ipc/types";
import type { MockContext } from "./state";

const DAY_MS = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();

/** How far along this person is, in each achievement's own unit. */
const NOW = {
  notes: 214,
  words: 61_300,
  links: 38,
  monthWords: 18_400,
  mostLinked: 9,
  longestNote: 2_140,
  mostDrafts: 50,
  images: 12,
  meetings: 46,
  hours: 312,
  longestMeeting: 187,
  quietest: 24,
  mostPeople: 6,
  people: 4,
  mostMet: 17,
  questions: 140,
  conversations: 23,
  runs: 31,
  days: 273,
  nights: 14,
  mornings: 3,
  longestRun: 5,
  weekends: 8,
};

/** One row of the shelf: its shelf, ladder, target, where it stands and, if earned, how long ago. */
type Row = [
  AchievementId,
  AchievementGroup,
  AchievementLadder | null,
  number,
  number | null,
  number?,
];

const ROWS: Row[] = [
  ["first_note", "writing", "notes", 1, NOW.notes, 273],
  ["double_digits", "writing", "notes", 10, NOW.notes, 260],
  ["fifty", "writing", "notes", 50, NOW.notes, 190],
  ["hundred", "writing", "notes", 100, NOW.notes, 111],
  ["shelf", "writing", "notes", 250, NOW.notes],
  ["bookcase", "writing", "notes", 500, NOW.notes],
  ["library", "writing", "notes", 1_000, NOW.notes],
  ["archive", "writing", "notes", 2_500, NOW.notes],
  ["the_stacks", "writing", "notes", 5_000, NOW.notes],
  ["ten_thousand_notes", "writing", "notes", 10_000, NOW.notes],
  ["short_story", "writing", "words", 10_000, NOW.words, 200],
  ["novel_length", "writing", "words", 50_000, NOW.words, 40],
  ["hundred_thousand_words", "writing", "words", 100_000, NOW.words],
  ["quarter_million", "writing", "words", 250_000, NOW.words],
  ["million_words", "writing", "words", 1_000_000, NOW.words],
  ["first_threads", "writing", "links", 10, NOW.links, 180],
  ["joined_up", "writing", "links", 50, NOW.links],
  ["network", "writing", "links", 250, NOW.links],
  ["web", "writing", "links", 1_000, NOW.links],
  ["ten_thousand_words", "writing", null, 10_000, NOW.monthWords, 154],
  ["hub", "writing", null, 25, NOW.mostLinked],
  ["long_read", "writing", null, 5_000, NOW.longestNote],
  ["fifty_drafts", "writing", null, 50, NOW.mostDrafts, 12],
  ["back_to_it", "writing", null, 1, 0],
  ["picture_this", "writing", null, 50, NOW.images],
  ["tabled", "writing", null, 1, 1, 98],
  ["moved_in", "writing", null, 1, 1, 272],
  ["first_meeting", "meetings", "meetings", 1, NOW.meetings, 250],
  ["ten_meetings", "meetings", "meetings", 10, NOW.meetings, 201],
  ["hundred_meetings", "meetings", "meetings", 100, NOW.meetings],
  ["five_hundred_meetings", "meetings", "meetings", 500, NOW.meetings],
  ["thousand_meetings", "meetings", "meetings", 1_000, NOW.meetings],
  ["ten_hours", "meetings", "hours", 10, NOW.hours, 210],
  ["off_the_record", "meetings", "hours", 100, NOW.hours, 136],
  ["five_hundred_hours", "meetings", "hours", 500, NOW.hours],
  ["thousand_hours", "meetings", "hours", 1_000, NOW.hours],
  ["marathon", "meetings", null, 180, NOW.longestMeeting, 53],
  ["good_listener", "meetings", null, 20, NOW.quietest],
  ["full_house", "meetings", null, 8, NOW.mostPeople],
  ["short_and_sweet", "meetings", null, 1, 1, 88],
  ["name_to_a_voice", "meetings", null, 10, NOW.people],
  ["regulars", "meetings", null, 25, NOW.mostMet],
  ["clean_week", "meetings", null, 1, 1, 71],
  ["clean_month", "meetings", null, 1, 0],
  ["first_question", "cilica", null, 1, NOW.questions, 268],
  ["hand_it_over", "cilica", null, 1, 1, 230],
  ["bookmarked", "cilica", null, 1, 0],
  ["hundred_conversations", "cilica", null, 100, NOW.conversations],
  ["housekeeping", "cilica", null, 10, NOW.runs, 60],
  ["year_in", "time", "years", 365, NOW.days],
  ["two_years_in", "time", "years", 730, NOW.days],
  ["five_years_in", "time", "years", 1_825, NOW.days],
  ["night_owl", "time", null, 10, NOW.nights, 29],
  ["early_bird", "time", null, 10, NOW.mornings],
  ["week_in", "time", null, 7, NOW.longestRun],
  ["weekend_writer", "time", null, 10, NOW.weekends],
  ["new_year", "time", null, 1, 0],
  ["leap_day", "time", null, 1, 0],
];

function seed(): Achievement[] {
  const owed =
    typeof window !== "undefined" && new URLSearchParams(window.location.search).has("achievement");
  return ROWS.map(([id, group, ladder, target, current, daysAgo]) => ({
    id,
    group,
    ladder,
    earned_at: daysAgo === undefined ? null : ago(daysAgo),
    unseen: owed && id === "marathon",
    current,
    target,
  }));
}

export function achievementCommands({ state }: MockContext) {
  const all = seed();
  return {
    transcriptionTotals(): TranscriptionTotals {
      return {
        local_minutes: 18_760,
        cloud_minutes: 0,
        unknown_minutes: 0,
        nothing_sent: state.settings.transcription.engine === "whisper_local",
      };
    },
    listAchievements(): Achievement[] {
      const jar = state.settings.swear_jar.enabled && !state.settings.safe_for_work;
      return all
        .filter((a) => jar || (a.id !== "clean_week" && a.id !== "clean_month"))
        .map((a) => ({ ...a }));
    },
    markAchievementsSeen(ids: AchievementId[]): null {
      for (const a of all) if (ids.includes(a.id)) a.unseen = false;
      return null;
    },
  };
}
