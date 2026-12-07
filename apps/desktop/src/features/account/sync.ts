/**
 * Sync in words: what the quiet mark in the sidebar says, and the rows Settings › Account and
 * sync shows. Pure, so it is tested without a window.
 */
import type { SyncOverview, SyncStatus } from "@/ipc/types";
import type { SyncMarkState } from "@/ui";

/** The sidebar mark for a status, or null when sync is off (nothing to show). */
export function syncMark(
  status: SyncStatus | undefined,
): { state: SyncMarkState; label: string } | null {
  switch (status?.type) {
    case undefined:
    case "off":
      return null;
    case "synced":
      return { state: "synced", label: "Synced" };
    case "syncing":
      return {
        state: "syncing",
        label: status.done ? `Syncing… ${status.done.toLocaleString()} items so far` : "Syncing…",
      };
    case "offline":
      return {
        state: "offline",
        label: "Offline. Changes are kept here and sync when you're back online.",
      };
    case "problem":
      return { state: "problem", label: status.message };
  }
}

/** Whether the mark asks the person to look at Settings › Account and sync. */
export function needsAttention(status: SyncStatus | undefined): boolean {
  return status?.type === "problem" || status?.type === "offline";
}

/** "Synced 5 minutes ago", "Not synced yet". */
export function lastSyncedLine(at: string | null, now: number = Date.now()): string {
  if (!at) return "Not synced yet";
  const seconds = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (seconds < 60) return "Synced just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `Synced ${minutes} ${minutes === 1 ? "minute" : "minutes"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Synced ${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  const date = new Date(at);
  return `Synced on ${date.toLocaleDateString(undefined, { day: "numeric", month: "long" })}`;
}

/** The status row: its label (beside the mark's cloud) and what it means. */
export function syncStatusRow(
  overview: SyncOverview,
  now: number = Date.now(),
): { label: string; description: string } {
  const status = overview.status;
  switch (status.type) {
    case "off":
      return {
        label: "Off",
        description: "Sync starts once this computer can unlock your notes.",
      };
    case "synced":
      return {
        label: "Synced",
        description: `${lastSyncedLine(overview.last_synced_at, now)}. Your notes are backed up, encrypted, on the server.`,
      };
    case "syncing":
      return {
        label: "Syncing",
        description: status.done
          ? `Downloading your notes: ${status.done.toLocaleString()} items so far. You can keep working.`
          : "Sending and fetching changes. You can keep working.",
      };
    case "offline":
      return {
        label: "Offline",
        description: `${lastSyncedLine(overview.last_synced_at, now)}. Changes are kept here and sync when the server can be reached.`,
      };
    case "problem":
      return {
        label:
          status.problem === "storage_full"
            ? "Storage full"
            : status.problem === "plan_without_sync"
              ? "Not syncing"
              : "Problem",
        description: status.message,
      };
  }
}

/** Bytes for people: "1.8 GB". */
export function formatBytes(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  if (unit === 0) return `${Math.round(value)} ${value === 1 ? "byte" : "bytes"}`;
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** "1.8 GB of 50 GB", or just what's used when the plan has no limit; null when unknown. */
export function storageLine(overview: SyncOverview): string | null {
  if (overview.storage_used_bytes === null) return null;
  const used = formatBytes(overview.storage_used_bytes);
  return overview.storage_quota_bytes === null
    ? `${used} used`
    : `${used} of ${formatBytes(overview.storage_quota_bytes)}`;
}

/** How full the account is, 0 to 1, when it has a limit. */
export function storageFraction(overview: SyncOverview): number | null {
  if (overview.storage_used_bytes === null || !overview.storage_quota_bytes) return null;
  return Math.min(1, Math.max(0, overview.storage_used_bytes / overview.storage_quota_bytes));
}

/**
 * The line under "Connected to …" once setup finishes: where the notes are (all of them, counted,
 * once the first sync is done) and that `here` keeps its own copy. `notes` is null while unknown.
 */
export function connectedLine(
  status: SyncStatus | undefined,
  notes: number | null,
  host: string,
  here: string,
): string {
  const locked = "locked so only you can read them";
  if (status?.type !== "synced") return `Your notes are syncing to ${host}, ${locked}.`;
  const which = notes !== null && notes > 1 ? `All ${notes.toLocaleString()} notes` : "Your notes";
  return `${which} are on ${host}, ${locked}. ${here.charAt(0).toUpperCase()}${here.slice(1)} keeps its own copy.`;
}
