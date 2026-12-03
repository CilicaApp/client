/**
 * A tiny router: the current view lives in zustand. Every launch opens on home, with no note
 * selected (with tabs on, on the tab you left). Phase 2 adds views by extending `View` and
 * rendering them in `features/shell/Canvas`.
 *
 * Notes open through `openNote` from everywhere. While tabs are on, the tabs feature takes over
 * opening (`setNoteOpener`), so it can decide which tab a note goes to from `OpenHow`.
 */
import { create } from "zustand";
import { isMac } from "./platform";

export type SettingsPageId =
  | "general"
  | "import"
  | "appearance"
  | "keybinds"
  | "recording"
  | "transcription"
  | "cilica"
  | "sounds"
  | "account"
  | "swear_jar"
  | "achievements"
  | "tabs";

export type View =
  | { name: "home" }
  | {
      name: "note";
      noteId: string;
      /** Open on this panel (search hits in a transcript, a new recording). */
      panel?: "notes" | "transcript";
      /** Transcript hits: where in the recording the match is (phase 2 seeks to it). */
      atMs?: number;
    }
  | { name: "trash" }
  | { name: "settings"; page: SettingsPageId }
  /** Saved people, or one person's page. */
  | { name: "people"; personId?: string }
  /** The link graph. `focus` is a node key to centre on (`n:<note id>`, `t:<tag>`). */
  | { name: "graph"; focus?: string }
  | { name: "tasks"; taskRunId?: string }
  | { name: "activity" }
  /** A New tab: search for a note, or make one. */
  | { name: "newtab" };

export type ViewName = View["name"];

interface RouterState {
  view: View;
  /** The view before the current one, for Back, "Done" in settings and Esc. */
  previous: View | null;
  /** Earlier views, oldest first; `previous` is the last one. */
  stack: View[];
  navigate: (view: View) => void;
  back: () => void;
}

const MAX_HISTORY = 50;

export const useRouter = create<RouterState>()((set, get) => ({
  view: { name: "home" },
  previous: null,
  stack: [],
  navigate: (view) => {
    const { view: current, stack } = get();
    if (JSON.stringify(current) === JSON.stringify(view)) return;
    // Going home starts over; otherwise remember where we were (capped so it can't grow forever).
    const next = view.name === "home" ? [] : [...stack, current].slice(-MAX_HISTORY);
    set({ view, stack: next, previous: next.at(-1) ?? null });
  },
  back: () => {
    const stack = get().stack.slice(0, -1);
    const view = get().stack.at(-1) ?? { name: "home" };
    set({ view, stack, previous: stack.at(-1) ?? null });
  },
}));

export const navigate = (view: View) => useRouter.getState().navigate(view);

/**
 * How a note is being opened, which decides its tab while tabs are on:
 * - look: to read it (sidebar, palette, graph, Home). Borrows the preview tab.
 * - link: following a link in a note. The tab you are in goes there.
 * - work: a note just made or being recorded. It gets a tab of its own.
 * - background: ⌘-click or middle-click. A new tab, staying where you are.
 * - focus: ⌘⇧-click. A new tab, and you go to it.
 * - beside: ⇧-click. Shown next to the note you are in.
 */
export type OpenHow = "look" | "link" | "work" | "background" | "focus" | "beside";

export interface OpenNoteOptions {
  panel?: "notes" | "transcript";
  atMs?: number;
  how?: OpenHow;
}

type NoteOpener = (noteId: string, options: OpenNoteOptions) => boolean;
let noteOpener: NoteOpener | null = null;

/** Let a feature (tabs) decide how notes open. It returns false to leave it to the router. */
export function setNoteOpener(opener: NoteOpener | null) {
  noteOpener = opener;
}

export function openNote(noteId: string, options: OpenNoteOptions = {}) {
  if (noteOpener?.(noteId, options)) return;
  // Without tabs there is nowhere else to open it: every way of opening shows it here.
  if (options.how === "background") return;
  const { how: _how, ...place } = options;
  navigate({ name: "note", noteId, ...place });
}

/**
 * The tab a click asks for, browser style: ⌘-click (Ctrl on Windows and Linux) or a middle-click
 * opens a tab in the background, ⌘⇧-click opens one and goes to it, ⇧-click opens beside.
 * A plain click returns `plain`.
 */
export function howFromClick(
  event: Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey">,
  plain: OpenHow = "look",
): OpenHow {
  const mod = isMac ? event.metaKey : event.ctrlKey;
  if (event.button === 1) return "background";
  if (mod && event.shiftKey) return "focus";
  if (mod) return "background";
  if (event.shiftKey) return "beside";
  return plain;
}
export const openGraph = (focus?: string) =>
  navigate(focus ? { name: "graph", focus } : { name: "graph" });
/** Saved people, or one person's page there. */
export const openPerson = (personId?: string) =>
  navigate(personId ? { name: "people", personId } : { name: "people" });
export const openSettings = (page: SettingsPageId = "general") =>
  navigate({ name: "settings", page });

/** The open note's id, or null on other views. */
export function useOpenNoteId(): string | null {
  return useRouter((s) => (s.view.name === "note" ? s.view.noteId : null));
}
