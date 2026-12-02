/**
 * Finding notes by title as you type, and offering to make the note when none has that title
 * (the command palette and a New tab).
 */
import type { NoteSummary } from "@/ipc/types";
import { displayTitle } from "@/lib/format";

/** Every word of the query appears in the text (case-insensitive). */
export function matchesWords(text: string, query: string): boolean {
  const hay = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

/** Notes whose title (or one of its aliases) holds every word of the query. */
export function titleMatches(notes: readonly NoteSummary[], query: string): NoteSummary[] {
  return notes.filter(
    (n) =>
      matchesWords(displayTitle(n.title), query) || n.aliases.some((a) => matchesWords(a, query)),
  );
}

/**
 * The title to offer "Create note" with: the query itself, unless a note already has exactly
 * that title or alias (ignoring case). Null when there is nothing to offer.
 */
export function createOffer(notes: readonly NoteSummary[], query: string): string | null {
  const title = query.trim().replace(/\s+/g, " ");
  if (!title) return null;
  const wanted = title.toLowerCase();
  const taken = notes.some(
    (n) =>
      n.title.trim().toLowerCase() === wanted ||
      n.aliases.some((a) => a.trim().toLowerCase() === wanted),
  );
  return taken ? null : title;
}
