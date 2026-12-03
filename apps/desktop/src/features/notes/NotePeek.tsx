/**
 * What a note's peek says, wherever the pointer rests on a note (a tab, a node in the graph): its
 * title, where it lives and when it changed, and one line about it. That line is the note's
 * summary (its `description`, or the one Cilica wrote) while it still fits, else its snippet.
 */
import { type ReactNode, useCallback, useMemo } from "react";
import type { NoteSummary } from "@/ipc/types";
import { displayTitle, relativeDate } from "@/lib/format";
import { PeekMeta, PeekText, PeekTitle } from "@/ui";
import { useCategories, useNotes } from "./hooks";

/**
 * The line a note's peek shows: its summary, or its snippet when it has none. `byCilica` when
 * Cilica wrote that summary (a `description` is the note's own words, a snippet its first line).
 */
export function peekLine(note: Pick<NoteSummary, "gist" | "gist_by_cilica" | "snippet">): {
  text: string;
  byCilica: boolean;
} {
  const gist = note.gist?.trim();
  if (gist) return { text: gist, byCilica: note.gist_by_cilica };
  return { text: note.snippet.trim(), byCilica: false };
}

export function NotePeekBody({
  note,
  category,
  title,
  children,
}: {
  note: NoteSummary;
  /** The category's name, "Notes" when it has none. */
  category: string;
  /** The title as the caller shows it, when it differs from the note's own. */
  title?: string;
  /** States worth knowing, under the line (recording, Cilica at work). */
  children?: ReactNode;
}) {
  const line = peekLine(note);
  return (
    <>
      <PeekTitle>{title ?? displayTitle(note.title)}</PeekTitle>
      <PeekMeta>
        {category} · {relativeDate(note.updated_at)}
      </PeekMeta>
      {line.text && <PeekText byCilica={line.byCilica}>{line.text}</PeekText>}
      {children}
    </>
  );
}

/** A peek body for any note by id, from the notes list; `null` for notes not in it. */
export function useNotePeek(): (noteId: string) => ReactNode | null {
  const { data: notes } = useNotes();
  const { data: categories } = useCategories();
  const byId = useMemo(() => new Map((notes ?? []).map((n) => [n.id, n])), [notes]);
  const names = useMemo(() => new Map((categories ?? []).map((c) => [c.id, c.name])), [categories]);
  return useCallback(
    (noteId: string) => {
      const note = byId.get(noteId);
      if (!note) return null;
      const category = (note.category_id && names.get(note.category_id)) || "Notes";
      return <NotePeekBody note={note} category={category} />;
    },
    [byId, names],
  );
}
