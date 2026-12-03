/**
 * Collaborators' colours: the eight speaker colours (`speaker-1` … `speaker-8`), picked from a
 * person's id so they are the same on every computer and every visit.
 */

/** How many speaker colours there are. */
export const COLOR_COUNT = 8;

/** A colour 1..8 for an id (FNV-1a over its characters). */
export function colorIndexFor(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return ((hash >>> 0) % COLOR_COUNT) + 1;
}

/** A colour index as sent by someone else, or the one for their id when it isn't usable. */
export function validColor(value: unknown, id: string): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= COLOR_COUNT
    ? value
    : colorIndexFor(id);
}
