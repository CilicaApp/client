/**
 * Achievements and the count of audio transcribed here: their queries, and the watcher that
 * shows a toast when one is newly earned.
 *
 * Counting reads a fair amount (every note you wrote, weeks of meetings), so nothing invalidates
 * it on each save. It is asked for when Settings shows it, a little after launch, when a
 * recording has finished, and every so often while the app is open.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { isMac } from "@/app/platform";
import { qk } from "@/app/queryKeys";
import { openSettings } from "@/app/router";
import { useRecordingState } from "@/features/recorder/hooks";
import { useSettings } from "@/features/settings/hooks";
import { api } from "@/ipc/client";
import type { Achievement } from "@/ipc/types";
import { toast } from "@/lib/toast";
import { PixelArt } from "@/ui";
import { achievementCopy, unseen } from "./model";

/** How long after launch the first count waits, so it never slows the window opening. */
const FIRST_LOOK_MS = 20_000;
/** How often the watcher counts again while the app stays open. */
const LOOK_EVERY_MS = 10 * 60_000;
/** How long the keyboard has to rest before a toast may appear. */
const QUIET_MS = 4_000;
/** How long an achievement's toast stays: a little longer than a plain one, there is more to read. */
const TOAST_MS = 7_000;

/** Every achievement with its earned date or progress. Counted afresh each time it is asked for. */
export function useAchievements(enabled = true) {
  return useQuery({
    queryKey: qk.achievements,
    queryFn: () => api.listAchievements(),
    enabled,
    staleTime: 30_000,
  });
}

/** Minutes of audio transcribed on this computer, and whether any audio ever left it. */
export function useTranscriptionTotals() {
  return useQuery({
    queryKey: qk.transcriptionTotals,
    queryFn: () => api.transcriptionTotals(),
  });
}

/** The toast for one achievement: its picture, that it was earned, and what earned it. */
function announce(a: Achievement) {
  const copy = achievementCopy(a.id, isMac);
  toast(`Earned ${copy.name}`, {
    description: copy.how,
    icon: <PixelArt name={copy.art} size="md" />,
    duration: TOAST_MS,
    action: { label: "See all", onClick: () => openSettings("achievements") },
  });
}

/**
 * Counts achievements now and then, and shows a toast for each one newly earned at the next
 * quiet moment: never while a recording is running or its notes are being written, and not
 * while the person is typing. With toasts off in Settings they are marked as seen without one.
 * Mount once.
 */
export function useAchievementToasts() {
  const queryClient = useQueryClient();
  const { data: settings } = useSettings();
  const recording = useRecordingState();
  const idle = recording.phase === "idle";
  const { data, refetch } = useAchievements(false);

  // Count a little after launch, then every so often
  useEffect(() => {
    const first = setTimeout(() => void refetch(), FIRST_LOOK_MS);
    const every = setInterval(() => void refetch(), LOOK_EVERY_MS);
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }, [refetch]);

  // Count again when a recording has finished: that is when the meeting ones are earned
  const wasIdle = useRef(idle);
  useEffect(() => {
    if (idle && !wasIdle.current) void refetch();
    wasIdle.current = idle;
  }, [idle, refetch]);

  // When the keyboard was last used, for the quiet moment
  const lastKey = useRef(0);
  useEffect(() => {
    const onKey = () => {
      lastKey.current = Date.now();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const toasts = settings?.achievements.toasts;
  useEffect(() => {
    const owed = unseen(data);
    if (owed.length === 0 || toasts === undefined || !idle) return;
    let timer: ReturnType<typeof setTimeout>;
    const seen = () => {
      const ids = owed.map((a) => a.id);
      queryClient.setQueryData<Achievement[]>(qk.achievements, (all) =>
        all?.map((a) => (ids.includes(a.id) ? { ...a, unseen: false } : a)),
      );
      // If this fails the toast comes once more next launch, which is the lesser harm.
      void api.markAchievementsSeen(ids).catch(() => {});
    };
    const tryNow = () => {
      const rest = QUIET_MS - (Date.now() - lastKey.current);
      if (rest > 0) {
        timer = setTimeout(tryNow, rest);
        return;
      }
      if (toasts) owed.forEach(announce);
      seen();
    };
    timer = setTimeout(tryNow, 0);
    return () => clearTimeout(timer);
  }, [data, toasts, idle, queryClient]);
}
