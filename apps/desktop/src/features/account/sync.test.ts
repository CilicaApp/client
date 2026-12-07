import { describe, expect, it } from "vitest";
import type { SyncOverview } from "@/ipc/types";
import {
  connectedLine,
  formatBytes,
  lastSyncedLine,
  needsAttention,
  storageFraction,
  storageLine,
  syncMark,
  syncStatusRow,
} from "./sync";

const overview = (patch: Partial<SyncOverview> = {}): SyncOverview => ({
  status: { type: "synced" },
  last_synced_at: null,
  storage_used_bytes: null,
  storage_quota_bytes: null,
  back_up_recordings: false,
  ...patch,
});

describe("the sync mark", () => {
  it("shows nothing while sync is off", () => {
    expect(syncMark(undefined)).toBeNull();
    expect(syncMark({ type: "off" })).toBeNull();
  });

  it("says what each state means", () => {
    expect(syncMark({ type: "synced" })).toEqual({ state: "synced", label: "Synced" });
    expect(syncMark({ type: "syncing", done: null })?.label).toBe("Syncing…");
    expect(syncMark({ type: "syncing", done: 1200 })?.label).toMatch(
      /^Syncing… 1.200|^Syncing… 1,200/,
    );
    expect(syncMark({ type: "offline" })?.state).toBe("offline");
    const problem = syncMark({
      type: "problem",
      problem: "storage_full",
      message: "Your storage is full.",
    });
    expect(problem).toEqual({ state: "problem", label: "Your storage is full." });
  });

  it("asks for attention only when something is wrong", () => {
    expect(needsAttention({ type: "synced" })).toBe(false);
    expect(needsAttention({ type: "syncing", done: null })).toBe(false);
    expect(needsAttention({ type: "offline" })).toBe(true);
    expect(needsAttention({ type: "problem", problem: "failed", message: "x" })).toBe(true);
  });
});

describe("Settings › Account and sync", () => {
  const now = Date.parse("2026-11-26T12:00:00Z");

  it("says when this computer last synced", () => {
    expect(lastSyncedLine(null, now)).toBe("Not synced yet");
    expect(lastSyncedLine("2026-11-26T11:59:40Z", now)).toBe("Synced just now");
    expect(lastSyncedLine("2026-11-26T11:55:00Z", now)).toBe("Synced 5 minutes ago");
    expect(lastSyncedLine("2026-11-26T11:00:00Z", now)).toBe("Synced 1 hour ago");
    expect(lastSyncedLine("2026-11-20T11:00:00Z", now)).toMatch(/^Synced on /);
  });

  it("explains each status in a row", () => {
    expect(syncStatusRow(overview({ last_synced_at: "2026-11-26T11:55:00Z" }), now)).toEqual({
      label: "Synced",
      description: "Synced 5 minutes ago. Your notes are backed up, encrypted, on the server.",
    });
    expect(syncStatusRow(overview({ status: { type: "offline" } }), now).label).toBe("Offline");
    expect(
      syncStatusRow(
        overview({ status: { type: "problem", problem: "storage_full", message: "Full." } }),
        now,
      ).label,
    ).toBe("Storage full");
    expect(
      syncStatusRow(
        overview({ status: { type: "problem", problem: "plan_without_sync", message: "No." } }),
        now,
      ).label,
    ).toBe("Not syncing");
  });

  it("shows storage against the plan's limit", () => {
    expect(formatBytes(0)).toBe("0 bytes");
    expect(formatBytes(1_800_000_000)).toBe("1.8 GB");
    expect(formatBytes(50_000_000_000)).toBe("50 GB");
    expect(storageLine(overview())).toBeNull();
    expect(
      storageLine(
        overview({ storage_used_bytes: 1_800_000_000, storage_quota_bytes: 50_000_000_000 }),
      ),
    ).toBe("1.8 GB of 50 GB");
    expect(storageLine(overview({ storage_used_bytes: 1_800_000_000 }))).toBe("1.8 GB used");
    expect(storageFraction(overview({ storage_used_bytes: 1, storage_quota_bytes: 4 }))).toBe(0.25);
    expect(storageFraction(overview({ storage_used_bytes: 9, storage_quota_bytes: 4 }))).toBe(1);
    expect(storageFraction(overview({ storage_used_bytes: 1 }))).toBeNull();
  });
});

describe("the line once sync is set up", () => {
  it("counts every note once the first sync is done", () => {
    expect(connectedLine({ type: "synced" }, 128, "notes.example.com", "this Mac")).toBe(
      "All 128 notes are on notes.example.com, locked so only you can read them. This Mac keeps its own copy.",
    );
  });

  it("doesn't count what it doesn't know, or one note as all", () => {
    expect(connectedLine({ type: "synced" }, null, "cloud.cilica.si", "this Mac")).toMatch(
      /^Your notes are on cloud\.cilica\.si/,
    );
    expect(connectedLine({ type: "synced" }, 1, "cloud.cilica.si", "this Mac")).toMatch(
      /^Your notes are on/,
    );
  });

  it("says the notes are still on their way while they are", () => {
    expect(connectedLine({ type: "syncing", done: 12 }, 128, "cloud.cilica.si", "this Mac")).toBe(
      "Your notes are syncing to cloud.cilica.si, locked so only you can read them.",
    );
  });
});
