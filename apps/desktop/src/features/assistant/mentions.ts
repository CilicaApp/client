/**
 * `@` in the composer: pointing Cilica at something already in your notes (a note, a Saved
 * person, a category, the open note's transcript). `+` is for things from outside (an image, a
 * file, a screenshot). This file finds what an `@` could mean and what the menu offers.
 */
import { AudioLines, FileText, Folder, type LucideIcon, UserRound } from "lucide-react";
import type { Category, ChatMention, ChatMentionKind, NoteSummary, Person } from "@/ipc/types";
import { displayTitle, plural } from "@/lib/format";

export const MENTION_ICONS: Record<ChatMentionKind, LucideIcon> = {
  note: FileText,
  person: UserRound,
  category: Folder,
  transcript: AudioLines,
};

export interface MentionOption {
  mention: ChatMention;
  group: "Notes" | "People" | "Categories" | "This transcript";
  /** A person's speaker colour, 1..8. */
  color?: number;
  hint?: string;
}

const NOTE_LIMIT = 6;
const OTHER_LIMIT = 4;

/**
 * The `@` being typed at the caret: its query and where it starts. Null when the caret is not in
 * one. An `@` only counts at the start of a word, and its query stays on one line.
 */
export function mentionAt(text: string, caret: number): { query: string; start: number } | null {
  const match = /(^|\s)@([^@\n]{0,30})$/.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[2] ?? "";
  return { query, start: caret - query.length - 1 };
}

/** What `@query` could point at, grouped as the menu shows it. Empty when nothing matches. */
export function mentionOptions({
  query,
  notes,
  people,
  categories,
  openNote,
}: {
  query: string;
  /** Newest first. */
  notes: readonly Pick<NoteSummary, "id" | "title" | "aliases" | "category_id">[];
  people: readonly Pick<Person, "id" | "name" | "color_index">[];
  categories: readonly Pick<Category, "id" | "name">[];
  /** The note on screen, when it is a meeting: its transcript can be pointed at. */
  openNote: Pick<NoteSummary, "id" | "title" | "kind"> | null;
}): MentionOption[] {
  const q = query.trim().toLowerCase();
  const hit = (...names: string[]) => !q || names.some((n) => n.toLowerCase().includes(q));
  const options: MentionOption[] = [];

  for (const note of notes.filter((n) => hit(n.title, ...n.aliases)).slice(0, NOTE_LIMIT)) {
    options.push({
      group: "Notes",
      mention: { kind: "note", id: note.id, label: displayTitle(note.title) },
    });
  }
  for (const person of people.filter((p) => hit(p.name)).slice(0, OTHER_LIMIT)) {
    options.push({
      group: "People",
      color: person.color_index,
      mention: { kind: "person", id: person.id, label: person.name },
    });
  }
  for (const category of categories.filter((c) => hit(c.name)).slice(0, OTHER_LIMIT)) {
    const count = notes.filter((n) => n.category_id === category.id).length;
    options.push({
      group: "Categories",
      hint: plural(count, "note"),
      mention: { kind: "category", id: category.id, label: category.name },
    });
  }
  if (openNote?.kind === "meeting" && hit("transcript", openNote.title)) {
    options.push({
      group: "This transcript",
      mention: {
        kind: "transcript",
        id: openNote.id,
        label: `Transcript of ${displayTitle(openNote.title)}`,
      },
    });
  }
  return options;
}
