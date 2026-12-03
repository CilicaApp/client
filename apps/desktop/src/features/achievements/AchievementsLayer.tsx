/** Watches for newly earned achievements and shows their toasts. Mounted once, in the canvas. */
import { useAchievementToasts } from "./hooks";

export function AchievementsLayer() {
  useAchievementToasts();
  return null;
}
