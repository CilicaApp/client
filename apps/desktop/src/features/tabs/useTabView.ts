/**
 * What each tab shows, for the bar, the switcher and the list of every tab: its title (with the
 * category when two tabs share a title), and the states the leading slot and the close button
 * carry (recording, Cilica editing, changed, pinned, beside, meeting).
 */
import { useMemo } from "react";
import { useCilicaActivity } from "@/features/assistant/activity";
import { useCategories, useNotes } from "@/features/notes/hooks";
import { isLive, useRecordingState } from "@/features/recorder/hooks";
import type { NoteSummary } from "@/ipc/types";
import { displayTitle } from "@/lib/format";
import type { TabBarItem } from "@/ui";
import * as M from "./model";
import { useTabs } from "./store";

/** Verbs of a step that is changing a note, not only reading it. */
const EDITING = new Set(["editing", "renaming", "writing", "merging", "labelling speakers"]);

export interface TabView extends TabBarItem {
  tab: M.Tab;
  note: NoteSummary | null;
  category: string | null;
}

/** Notes Cilica is changing right now, from every running turn. */
export function useCilicaEditing(): ReadonlySet<string> {
  const runs = useCilicaActivity((s) => s.runs);
  return useMemo(() => {
    const ids = new Set<string>();
    for (const run of Object.values(runs)) {
      for (const touch of run.touched) {
        if (touch.live && touch.noteId && EDITING.has(touch.verb)) ids.add(touch.noteId);
      }
    }
    return ids;
  }, [runs]);
}

/** Describe tabs (any list: the bar, Earlier, Recently closed) for display. */
export function useDescribeTabs() {
  const { data: notes } = useNotes();
  const { data: categories = [] } = useCategories();
  const recording = useRecordingState();
  const recordingId = isLive(recording) ? recording.note_id : null;
  const editing = useCilicaEditing();
  const changed = useTabs((s) => s.changed);
  const pulse = useTabs((s) => s.pulse);
  const beside = useTabs((s) => M.deskOf(s).beside);

  return useMemo(() => {
    const byId = new Map((notes ?? []).map((n) => [n.id, n]));
    const categoryName = (id: string | null) =>
      id ? (categories.find((c) => c.id === id)?.name ?? null) : null;
    return (tabs: readonly M.Tab[]): TabView[] => {
      const titles = tabs.map((tab) => {
        const noteId = M.noteOf(tab);
        const note = noteId ? (byId.get(noteId) ?? null) : null;
        return noteId ? displayTitle(note?.title ?? "") : "New tab";
      });
      const count = new Map<string, number>();
      for (const t of titles) count.set(t, (count.get(t) ?? 0) + 1);
      return tabs.map((tab, i) => {
        const noteId = M.noteOf(tab);
        const note = noteId ? (byId.get(noteId) ?? null) : null;
        const title = titles[i] ?? "";
        const category = note ? (categoryName(note.category_id) ?? "Notes") : null;
        const flags = {
          blank: !noteId,
          preview: tab.kind === "preview",
          pinned: tab.pinned,
          recording: noteId !== null && noteId === recordingId,
          cilica: noteId !== null && editing.has(noteId),
          changed: noteId !== null && changed.includes(noteId),
          beside: beside !== null && (beside.left === tab.id || beside.right === tab.id),
          meeting: tab.meeting !== null && tab.meeting !== noteId,
          pulse: pulse === tab.id,
        };
        return {
          id: tab.id,
          tab,
          note,
          category,
          title,
          hint: (count.get(title) ?? 0) > 1 && category ? category : undefined,
          ...flags,
          description: describe(flags),
        };
      });
    };
  }, [notes, categories, recordingId, editing, changed, pulse, beside]);
}

/** The states a screen reader hears after the title. */
function describe(flags: Record<string, boolean>): string {
  const parts: string[] = [];
  if (flags.blank) parts.push("new tab");
  if (flags.preview) parts.push("preview");
  if (flags.pinned) parts.push("pinned");
  if (flags.recording) parts.push("recording");
  if (flags.cilica) parts.push("Cilica is editing");
  else if (flags.changed) parts.push("changed by Cilica");
  if (flags.beside) parts.push("open beside");
  return parts.join(", ");
}

/** The current desk's tabs, described. */
export function useTabView(): TabView[] {
  const desk = useTabs((s) => M.deskOf(s));
  const describeTabs = useDescribeTabs();
  return useMemo(() => describeTabs(desk.tabs), [describeTabs, desk.tabs]);
}

const NO_TABS: readonly { id: string; title: string }[] = [];

/** The notes open in tabs, for Cilica's context: empty unless tabs are on and shared. */
export function useSharedTabs(): readonly { id: string; title: string }[] {
  const share = useTabs((s) => Boolean(s.settings?.enabled && s.settings.share_with_cilica));
  const desk = useTabs((s) => M.deskOf(s));
  const { data: notes } = useNotes();
  return useMemo(() => {
    if (!share) return NO_TABS;
    const byId = new Map((notes ?? []).map((n) => [n.id, n.title]));
    return desk.tabs.flatMap((t) => {
      const id = M.noteOf(t);
      return id ? [{ id, title: byId.get(id) ?? "" }] : [];
    });
  }, [share, desk.tabs, notes]);
}
