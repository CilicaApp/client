/**
 * Pure helpers over notes, shared by the browser preview's mock backend and the web editor's
 * backend: summaries, plain text, snippets and search excerpts, the way the Rust store makes them.
 */
import type { Note, NoteSummary } from "@/ipc/types";
import { bodyOf, listProperty, noteAliases, splitProperties } from "@/lib/properties";

/** A note's one-line summary for its hover preview. */
export type NoteGist = Pick<NoteSummary, "gist" | "gist_by_cilica">;

/** A note's `description` property, spaces folded: the gist it has for free (crates/store/src/gists.rs). */
export function description(markdown: string): string | null {
  const { yaml } = splitProperties(markdown);
  const text = yaml ? (listProperty(yaml, "description")[0] ?? "").trim() : "";
  return text ? text.replace(/\s+/g, " ") : null;
}

/** Where summaries read a note's gist: its `description`, unless a backend keeps its own. */
let gistSource = (note: Note): NoteGist => ({
  gist: description(note.body_md),
  gist_by_cilica: false,
});

/** Read gists from `source` (the mock, whose "small model" writes them) from now on. */
export function setGistSource(source: (note: Note) => NoteGist): void {
  gistSource = source;
}

/** A note as lists show it: everything but the body, with its aliases and gist. */
export function summaryOf(note: Note): NoteSummary {
  const { body_md: body, started_at: _s, ended_at: _e, ...rest } = note;
  return { ...rest, aliases: noteAliases(body), ...gistSource(note) };
}

/** Strip Markdown to plain text (for snippets and search). */
export function stripMarkdown(md: string): string {
  return md
    .replace(/```[^\n]*\n([\s\S]*?)```/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/gm, "")
    .replace(/\|/g, " ")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/** First non-heading line of text, as plain text, for the sidebar snippet. */
export function snippetFrom(md: string): string {
  for (const raw of bodyOf(md).split("\n")) {
    const line = raw.trim();
    if (!line || /^#{1,6}\s/.test(line) || /^```/.test(line) || /^\|?\s*:?-{3,}/.test(line))
      continue;
    const text = stripMarkdown(line);
    if (text) return text.length > 120 ? `${text.slice(0, 119).trimEnd()}…` : text;
  }
  return "";
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const EXCERPT_LENGTH = 90;

/** A short excerpt around the first term, with the terms marked (HTML-escaped). */
export function makeExcerpt(text: string, terms: string[]): string {
  const lower = text.toLowerCase();
  const firstIndex = terms.map((t) => lower.indexOf(t)).find((i) => i >= 0) ?? 0;
  let start = Math.max(0, firstIndex - 30);
  let end = Math.min(text.length, start + EXCERPT_LENGTH);
  if (end - start < EXCERPT_LENGTH) start = Math.max(0, end - EXCERPT_LENGTH);
  // Snap to word boundaries so we never cut a word in half.
  if (start > 0) {
    const space = text.indexOf(" ", start);
    if (space !== -1 && space < firstIndex) start = space + 1;
  }
  if (end < text.length) {
    const space = text.lastIndexOf(" ", end);
    if (space > firstIndex) end = space;
  }
  const slice = text.slice(start, end).trim();
  const pattern = new RegExp(
    `(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
    "gi",
  );
  const marked = slice
    .split(pattern)
    .map((part, i) => (i % 2 === 1 ? `<mark>${escapeHtml(part)}</mark>` : escapeHtml(part)))
    .join("");
  return `${start > 0 ? "…" : ""}${marked}${end < text.length ? "…" : ""}`;
}
