/**
 * Settings › Achievements: what you have done in Cilica, on three shelves (Writing, Meetings,
 * Time). Earned ones come first with their date; the rest show how far along they are.
 * Reached from "Your data".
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
  summarise,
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
    const copy = achievementCopy(next.id, isMac);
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
                {rows.map((a) => {
                  const copy = achievementCopy(a.id, isMac);
                  return (
                    <AchievementRow
                      key={a.id}
                      art={copy.art}
                      name={copy.name}
                      how={copy.how}
                      earned={a.earned_at ? earnedDate(a.earned_at) : undefined}
                      progress={progressLabel(a)}
                      fraction={progressFraction(a)}
                    />
                  );
                })}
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
