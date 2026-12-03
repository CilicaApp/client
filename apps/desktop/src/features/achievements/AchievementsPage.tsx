/**
 * Settings › Achievements: what you have done in Cilica, on four shelves (Writing, Meetings,
 * Cilica, Time). A ladder (10 notes, 50, 100…) is one row at the highest step reached. Rows with
 * something earned come first; the rest show how far along they are. Reached from "Your data".
 */
import { isMac } from "@/app/platform";
import { useSettings, useUpdateSettings } from "@/features/settings/hooks";
import type { Achievement } from "@/ipc/types";
import {
  AchievementList,
  type AchievementNote,
  AchievementRow,
  AchievementSummary,
  AchievementSummarySkeleton,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  Switch,
} from "@/ui";
import { useAchievements } from "./hooks";
import {
  achievementCopy,
  earnedDate,
  GROUPS,
  progressFraction,
  progressLabel,
  shelf,
  shownCopy,
  summarise,
  type Track,
} from "./model";

/** The latest one earned and the one closest to done, for the summary. */
function notes(latest: Achievement | null, next: Achievement | null): AchievementNote[] {
  const out: AchievementNote[] = [];
  if (latest?.earned_at) {
    const copy = achievementCopy(latest.id, isMac);
    out.push({
      label: "Latest",
      art: copy.art,
      name: copy.name,
      detail: earnedDate(latest.earned_at),
    });
  }
  if (next) {
    const copy = shownCopy(next, isMac);
    out.push({
      label: "Next",
      art: copy.art,
      name: copy.name,
      detail: progressLabel(next),
      locked: true,
    });
  }
  return out;
}

/** One row: a single achievement, or a ladder at its highest step with the next one ahead. */
function TrackRow({ track }: { track: Track }) {
  const copy = shownCopy(track.shown, isMac);
  const { next } = track;
  return (
    <AchievementRow
      art={copy.art}
      name={copy.name}
      how={copy.how}
      locked={track.earned === 0}
      earned={!next && track.shown.earned_at ? earnedDate(track.shown.earned_at) : undefined}
      progress={next ? progressLabel(next) : ""}
      fraction={next ? progressFraction(next) : 1}
      steps={
        track.steps.length > 1 ? { earned: track.earned, total: track.steps.length } : undefined
      }
    />
  );
}

export function AchievementsPage() {
  const { data: settings } = useSettings();
  const { update } = useUpdateSettings();
  const { data: all } = useAchievements();
  if (!settings) return null;
  const summary = all ? summarise(all) : null;

  return (
    <SettingsPage
      title="Achievements"
      description={`Things you have done in Cilica, counted on ${isMac ? "this Mac" : "this computer"} from your own notes and meetings. Nothing is ranked, shared or sent anywhere.`}
    >
      <SettingsGroup bare>
        {summary ? (
          <AchievementSummary
            earned={summary.earned}
            total={summary.total}
            notes={notes(summary.latest, summary.next)}
          />
        ) : (
          <AchievementSummarySkeleton />
        )}
      </SettingsGroup>

      {all &&
        GROUPS.map((group) => {
          const rows = shelf(all, group.id);
          if (rows.length === 0) return null;
          return (
            <SettingsGroup key={group.id} title={group.title} bare>
              <AchievementList>
                {rows.map((t) => (
                  <TrackRow key={t.key} track={t} />
                ))}
              </AchievementList>
            </SettingsGroup>
          );
        })}

      <SettingsGroup footer="Achievements are counted on each computer and do not sync yet, so another computer may show different ones.">
        <SettingsRow
          id="achievement-toasts-label"
          label="Tell me when I earn one"
          description="A toast at the next quiet moment. Never while recording, and never over what you are typing."
          control={
            <Switch
              aria-labelledby="achievement-toasts-label"
              checked={settings.achievements.toasts}
              onCheckedChange={(toasts) =>
                update((s) => ({ ...s, achievements: { ...s.achievements, toasts } }))
              }
            />
          }
        />
      </SettingsGroup>
    </SettingsPage>
  );
}
