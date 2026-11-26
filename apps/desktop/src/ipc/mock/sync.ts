/**
 * Sync in the browser preview. It follows encryption: off until this computer holds the
 * account's keys, then a short first sync and synced. Changes "sync" a moment after the preview
 * is poked (Sync now). Storage use is pretend.
 *
 * URL flags with `?signedIn`: `&sync=offline`, `&sync=full` (storage full), `&sync=plan` (plan
 * without sync) or `&sync=failed` start in that state.
 */
import type { EncryptionStatus, SyncOverview, SyncStatus } from "@/ipc/types";
import type { MockContext } from "./state";
import { Timers } from "./timers";
import { iso } from "./util";

/** How long a pretend sync takes. */
const SYNC_MS = 1400;

/** A state forced by the URL, if any. */
function forced(): SyncStatus | null {
  const flag =
    typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("sync");
  switch (flag) {
    case "offline":
      return { type: "offline" };
    case "full":
      return {
        type: "problem",
        problem: "storage_full",
        message:
          "Your storage is full, so new images and recordings wait on this computer. Text keeps syncing. Make room or upgrade your plan.",
      };
    case "plan":
      return {
        type: "problem",
        problem: "plan_without_sync",
        message:
          "Your plan doesn't include sync, so changes stay on this computer. Everything already on the server still downloads.",
      };
    case "failed":
      return {
        type: "problem",
        problem: "failed",
        message:
          "Something the server sent didn't verify, so Cilica left it out. Try again, and if it keeps happening, ask whoever runs the server.",
      };
    default:
      return null;
  }
}

export function syncCommands(ctx: MockContext, encryption: () => EncryptionStatus) {
  const timers = new Timers();
  let status: SyncStatus = { type: "off" };
  let lastSynced: string | null = null;
  let wasReady = false;

  const set = (next: SyncStatus) => {
    if (JSON.stringify(next) === JSON.stringify(status)) return;
    status = next;
    ctx.emit({ type: "sync_changed", status });
  };

  /** Pretend to sync, then settle. */
  const run = (first: boolean) => {
    set({ type: "syncing", done: first ? 0 : null });
    if (first) timers.later(SYNC_MS / 2, () => set({ type: "syncing", done: 128 }));
    timers.later(SYNC_MS, () => {
      lastSynced = iso();
      set(forced() ?? { type: "synced" });
    });
  };

  /** The status, following encryption. */
  const current = (): SyncStatus => {
    const ready = encryption().type === "ready";
    if (ready && !wasReady) {
      wasReady = true;
      run(true);
    } else if (!ready && wasReady) {
      wasReady = false;
      timers.clear();
      set({ type: "off" });
    }
    return status;
  };

  const overview = (): SyncOverview => ({
    status: current(),
    last_synced_at: lastSynced,
    storage_used_bytes: wasReady ? 1.8 * 1024 ** 3 : null,
    storage_quota_bytes: wasReady
      ? forced()?.type === "problem"
        ? 2 * 1024 ** 3
        : 50 * 1024 ** 3
      : null,
    back_up_recordings: ctx.state.settings.sync.back_up_recordings,
  });

  return {
    syncStatus: (): SyncStatus => current(),
    syncOverview: (): SyncOverview => overview(),
    syncNow: (): null => {
      if (current().type !== "off") run(false);
      return null;
    },
    syncFollowNotes: (_noteIds: string[]): null => null,
    syncFetchAttachment: (_name: string): boolean => false,
    syncSetBackUpRecordings: (on: boolean): SyncOverview => {
      ctx.state.settings = { ...ctx.state.settings, sync: { back_up_recordings: on } };
      ctx.emit({ type: "settings_changed", settings: ctx.state.settings });
      return overview();
    },
    dispose: () => timers.clear(),
  };
}
