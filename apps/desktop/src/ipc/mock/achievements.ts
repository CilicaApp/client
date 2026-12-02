/**
 * Achievements and the transcription totals for the browser preview: a believable shelf (seven
 * earned, five on their way) and a few hundred hours transcribed on this computer. The real
 * numbers are counted in `crates/store/src/achievements.rs`.
 *
 * `?achievement` in the address leaves one earned and not yet shown, so its toast can be seen.
 */
import type { Achievement, AchievementId, TranscriptionTotals } from "@/ipc/types";
import type { MockContext } from "./state";

const DAY_MS = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();

function seed(): Achievement[] {
  const owed =
    typeof window !== "undefined" && new URLSearchParams(window.location.search).has("achievement");
  return [
    {
      id: "first_note",
      group: "writing",
      earned_at: ago(273),
      unseen: false,
      current: 1,
      target: 1,
    },
    {
      id: "hundred",
      group: "writing",
      earned_at: ago(111),
      unseen: false,
      current: 214,
      target: 100,
    },
    {
      id: "ten_thousand_words",
      group: "writing",
      earned_at: ago(154),
      unseen: false,
      current: 18_400,
      target: 10_000,
    },
    { id: "joined_up", group: "writing", earned_at: null, unseen: false, current: 38, target: 50 },
    {
      id: "marathon",
      group: "meetings",
      earned_at: ago(53),
      unseen: owed,
      current: 187,
      target: 180,
    },
    {
      id: "good_listener",
      group: "meetings",
      earned_at: null,
      unseen: false,
      current: 24,
      target: 20,
    },
    { id: "full_house", group: "meetings", earned_at: null, unseen: false, current: 6, target: 8 },
    {
      id: "clean_week",
      group: "meetings",
      earned_at: ago(71),
      unseen: false,
      current: 1,
      target: 1,
    },
    {
      id: "off_the_record",
      group: "meetings",
      earned_at: ago(136),
      unseen: false,
      current: 312,
      target: 100,
    },
    { id: "night_owl", group: "time", earned_at: ago(29), unseen: false, current: 14, target: 10 },
    { id: "early_bird", group: "time", earned_at: null, unseen: false, current: 3, target: 10 },
    { id: "year_in", group: "time", earned_at: null, unseen: false, current: 273, target: 365 },
  ];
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
      return all.filter((a) => jar || a.id !== "clean_week").map((a) => ({ ...a }));
    },
    markAchievementsSeen(ids: AchievementId[]): null {
      for (const a of all) if (ids.includes(a.id)) a.unseen = false;
      return null;
    },
  };
}
