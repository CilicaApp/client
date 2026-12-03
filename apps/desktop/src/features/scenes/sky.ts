/**
 * Night sky's stars: one for every note, in the same place every night. Notes that link to each
 * other gather into constellations, joined by the links between them. Today's notes are bright.
 */
import type { SkyStar, StarSky } from "@/ui";

/** A note as the sky needs it. */
export interface SkyNote {
  id: string;
  created_at: string;
}

/** The most stars the sky draws: the newest notes, when there are more. */
export const MAX_STARS = 1500;
/** The most constellations drawn at once (the largest groups of linked notes). */
export const MAX_CONSTELLATIONS = 7;
/** A group of linked notes is a constellation from three notes up, and shows at most nine. */
const MIN_GROUP = 3;
const MAX_GROUP = 9;

/** A stable number in [0, 1) for a string and a salt (FNV-1a). */
export function unit(text: string, salt: number): number {
  let h = (2166136261 ^ salt) >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  // One more round, so ids that differ only at the end land far apart.
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519) >>> 0;
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/** The groups of notes joined by links, largest first, each oldest note first. */
export function linkedGroups(
  ids: readonly string[],
  links: readonly (readonly [string, string])[],
) {
  const parent = new Map<string, string>(ids.map((id) => [id, id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) as string;
    parent.set(id, root);
    return root;
  };
  for (const [a, b] of links) {
    if (!parent.has(a) || !parent.has(b)) continue;
    const [ra, rb] = [find(a), find(b)];
    if (ra !== rb) parent.set(ra, rb);
  }
  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const root = find(id);
    groups.set(root, [...(groups.get(root) ?? []), id]);
  }
  return [...groups.values()]
    .filter((group) => group.length >= MIN_GROUP)
    .sort((a, b) => b.length - a.length || (a[0] ?? "").localeCompare(b[0] ?? ""));
}

/**
 * The sky for these notes. `links` are pairs of note ids; `now` decides which notes are today's.
 * A note keeps its place for as long as it stays in or out of a constellation.
 */
export function buildSky(
  notes: readonly SkyNote[],
  links: readonly (readonly [string, string])[],
  now: Date,
): StarSky {
  const shown = [...notes]
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
    .slice(-MAX_STARS);
  const index = new Map(shown.map((note, i) => [note.id, i]));
  const stars: SkyStar[] = shown.map((note) => ({
    x: unit(note.id, 1),
    y: unit(note.id, 2),
    bright: sameDay(new Date(note.created_at), now),
  }));
  const lines: [number, number][] = [];

  const groups = linkedGroups(
    shown.map((note) => note.id),
    links,
  ).slice(0, MAX_CONSTELLATIONS);
  for (const group of groups) {
    const members = new Set(group.slice(0, MAX_GROUP));
    // The constellation gathers round a point the oldest note picks, clear of the sky's edges.
    const anchor = group[0] ?? "";
    const cx = 0.1 + 0.8 * unit(anchor, 3);
    const cy = 0.14 + 0.62 * unit(anchor, 4);
    for (const id of members) {
      const star = stars[index.get(id) ?? -1];
      if (!star) continue;
      const angle = unit(id, 5) * Math.PI * 2;
      const reach = 0.025 + 0.055 * unit(id, 6);
      star.x = cx + Math.cos(angle) * reach;
      // The sky is about two and a half times wider than it is tall.
      star.y = cy + Math.sin(angle) * reach * 2.4;
    }
    // Join members along the links between them, each star reached once, so lines never pile up.
    const reached = new Set<string>([anchor]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const [a, b] of links) {
        if (!members.has(a) || !members.has(b) || reached.has(a) === reached.has(b)) continue;
        lines.push([index.get(a) as number, index.get(b) as number]);
        reached.add(a).add(b);
        grew = true;
      }
    }
  }
  return { stars, lines };
}
