/**
 * Open water's sightings: rare things that pass through the sea and are gone. This keeps what has
 * been seen (on this device) and decides when the next one comes and what it is.
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { SightingKind } from "@/ui";

export interface SightingInfo {
  kind: SightingKind;
  /** As the log names it. */
  label: string;
  /** Whether it comes by day, by night or both. */
  when: "day" | "night" | "both";
  /** How likely it is beside the others at the same hour. */
  weight: number;
}

/** Everything there is to see, commonest first. */
export const SIGHTINGS: readonly SightingInfo[] = [
  { kind: "gulls", label: "Gulls", when: "day", weight: 5 },
  { kind: "fishing_boat", label: "Fishing boat", when: "both", weight: 4 },
  { kind: "dolphins", label: "Dolphins", when: "day", weight: 3 },
  { kind: "shooting_star", label: "Shooting star", when: "night", weight: 3 },
  { kind: "whale", label: "Whale", when: "both", weight: 2 },
  { kind: "aurora", label: "Aurora", when: "night", weight: 1 },
];

export const sightingLabel = (kind: SightingKind) =>
  SIGHTINGS.find((s) => s.kind === kind)?.label ?? kind;

/** How often the sea is looked at for a sighting while the theme is on screen. */
export const LOOK_EVERY_MS = 5 * 60_000;
/** The chance at each look: about one sighting in thirty hours with the window open. */
export const CHANCE = 1 / 360;
/** Someone who has never seen one gets their first after this long on the theme. */
export const FIRST_AFTER_MS = 12 * 60_000;

/** What passes, for a roll in [0, 1): one of the sightings that come at this hour, by weight. */
export function pickSighting(day: boolean, roll: number): SightingKind {
  const pool = SIGHTINGS.filter((s) => s.when === "both" || s.when === (day ? "day" : "night"));
  const total = pool.reduce((sum, s) => sum + s.weight, 0);
  let at = roll * total;
  for (const s of pool) {
    at -= s.weight;
    if (at < 0) return s.kind;
  }
  return (pool[0] as SightingInfo).kind;
}

/** Whether one comes at this look. The first ever is certain once the theme has been up a while. */
export function comesNow(roll: number, seenAny: boolean, onThemeMs: number): boolean {
  if (!seenAny) return onThemeMs >= FIRST_AFTER_MS;
  return roll < CHANCE;
}

interface SightingsState {
  /** When each kind was first seen (ISO), on this device. */
  seen: Partial<Record<SightingKind, string>>;
  /** The latest sightings, newest first. */
  log: { kind: SightingKind; at: string }[];
  /** The one passing now. */
  current: { kind: SightingKind; id: number } | null;
  appear: (kind: SightingKind) => void;
  /** It has passed: it goes in the log. */
  passed: () => void;
  /** It never got to play (the theme changed, the scene went away): forget it, unlogged. */
  missed: (id: number) => void;
}

const LOG_LENGTH = 12;

export const useSightings = create<SightingsState>()(
  persist(
    (set, get) => ({
      seen: {},
      log: [],
      current: null,
      appear: (kind) => {
        if (!get().current) set({ current: { kind, id: Date.now() } });
      },
      passed: () => {
        const { current, seen, log } = get();
        if (!current) return;
        const at = new Date().toISOString();
        set({
          current: null,
          seen: { ...seen, [current.kind]: seen[current.kind] ?? at },
          log: [{ kind: current.kind, at }, ...log].slice(0, LOG_LENGTH),
        });
      },
      missed: (id) => {
        if (get().current?.id === id) set({ current: null });
      },
    }),
    { name: "cilica.sightings", partialize: ({ seen, log }) => ({ seen, log }) },
  ),
);
