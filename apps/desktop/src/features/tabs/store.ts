/**
 * Tabs (Settings › Tabs, off by default). Holds the tab model (model.ts), remembered across
 * launches, and keeps the router in step with it:
 * - While tabs are on, `openNote` comes here first (`setNoteOpener`), so the way a note is opened
 *   (`OpenHow`) decides its tab.
 * - Navigation that does not go through `openNote` (Back, a view that navigates itself) is
 *   followed: landing on a note selects its tab, or lends it the preview tab.
 * - Going to a tab navigates the router to the place the tab shows.
 */
import { useEffect } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  navigate,
  type OpenHow,
  type OpenNoteOptions,
  setNoteOpener,
  useRouter,
  type View,
} from "@/app/router";
import type { TabSettings } from "@/ipc/types";
import * as M from "./model";

interface TabsState extends M.TabsModel {
  /** Mirrors Settings › Tabs; while `enabled` is off nothing here runs and no bar shows. */
  settings: TabSettings | null;
  /** Notes Cilica changed while their tab was not on screen; cleared when you look. */
  changed: string[];
  /** A tab that just opened in the background: it pulses once. */
  pulse: string | null;
  /** Which way the last switch moved along the bar, so the page slides in from that side. */
  direction: -1 | 0 | 1;
  /** The note being recorded, so tabs opened now join its meeting trail. */
  meeting: string | null;
}

const initial = (): M.TabsModel => M.emptyModel();

export const useTabs = create<TabsState>()(
  persist(
    (): TabsState => ({
      ...initial(),
      settings: null,
      changed: [],
      pulse: null,
      direction: 0,
      meeting: null,
    }),
    {
      name: "cilica.tabs",
      version: 3,
      partialize: ({ desks, desk, closed, changed }) => ({ desks, desk, closed, changed }),
      // Earlier versions only ever shipped on an unreleased branch: start over.
      migrate: () => ({ ...initial(), changed: [] }),
    },
  ),
);

/** Are tabs on (Settings › Tabs)? */
export const useTabsOn = () => useTabs((s) => Boolean(s.settings?.enabled));

let counter = 0;
const newId = (prefix = "t") => `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}`;

const on = () => Boolean(useTabs.getState().settings?.enabled);
const modelOf = (s: TabsState): M.TabsModel => ({ desks: s.desks, desk: s.desk, closed: s.closed });

/** Set when this module navigates, so the router follower doesn't treat it as a new visit. */
let steering = false;

function setModel(model: M.TabsModel, extra: Partial<TabsState> = {}) {
  useTabs.setState({ desks: model.desks, desk: model.desk, closed: model.closed, ...extra });
}

function viewOf(tab: M.Tab | null): View {
  const place = tab ? M.placeOf(tab) : null;
  if (!tab) return { name: "home" };
  if (!place) return { name: "newtab" };
  return { name: "note", noteId: place.noteId, panel: place.panel, atMs: place.atMs };
}

/** Show the selected tab (or Home) in the canvas. */
function showSelected(from?: string | null) {
  const state = useTabs.getState();
  const desk = M.deskOf(state);
  const tab = M.selectedTab(state);
  const direction = directionOf(desk, from ?? null, desk.selected);
  const noteId = tab ? M.noteOf(tab) : null;
  useTabs.setState({
    direction,
    changed: noteId ? state.changed.filter((c) => c !== noteId) : state.changed,
  });
  steering = true;
  try {
    navigate(viewOf(tab));
  } finally {
    steering = false;
  }
  if (tab) setModel(M.forgetMoment(modelOf(useTabs.getState()), tab.id));
}

function directionOf(desk: M.Desk, from: string | null, to: string | null): -1 | 0 | 1 {
  if (!from || !to || from === to) return 0;
  const a = desk.tabs.findIndex((t) => t.id === from);
  const b = desk.tabs.findIndex((t) => t.id === to);
  if (a < 0 || b < 0) return 0;
  return b > a ? 1 : -1;
}

// ───────── Opening ─────────

/** `openNote` while tabs are on. */
function openFromRouter(noteId: string, options: OpenNoteOptions): boolean {
  const state = useTabs.getState();
  if (!state.settings?.enabled) return false;
  const { how = "look", panel, atMs } = options;
  const before = M.deskOf(state).selected;
  const result = M.open(modelOf(state), { noteId, panel, atMs }, how, {
    now: Date.now(),
    newId: newId(),
    preview: state.settings.preview,
    meeting: state.meeting,
  });
  if (!result.show) {
    const added = M.tabWithNote(M.deskOf(result.model), noteId);
    setModel(result.model, { pulse: added?.id ?? null });
    return true;
  }
  setModel(result.model);
  showSelected(before);
  return true;
}

/** Open a New tab, where you search for a note or make one (⌘T). */
export function openNewTab() {
  if (!on()) return;
  const state = useTabs.getState();
  const before = M.deskOf(state).selected;
  const existing = M.deskOf(state).tabs.find((t) => !M.placeOf(t));
  setModel(
    existing
      ? M.select(modelOf(state), existing.id, Date.now())
      : M.newTab(modelOf(state), newId(), Date.now()),
  );
  showSelected(before);
}

// ───────── Moving around ─────────

export function selectTab(id: string | null) {
  const state = useTabs.getState();
  const before = M.deskOf(state).selected;
  setModel(M.select(modelOf(state), id, Date.now()));
  showSelected(before);
}

/** Next (1) or previous (-1) tab in bar order. */
export function cycleTab(by: 1 | -1) {
  const id = M.neighbour(modelOf(useTabs.getState()), by);
  if (id) selectTab(id);
}

/** ⌘1–⌘9. */
export function goToTab(n: number) {
  const id = M.nth(modelOf(useTabs.getState()), n);
  if (id) selectTab(id);
}

/** Back (-1) or Forward (1) in the selected tab. Returns false when there is nowhere to go. */
export function stepTab(by: -1 | 1): boolean {
  const state = useTabs.getState();
  const tab = M.selectedTab(state);
  if (!tab || !onTab()) return false;
  if (by === -1 ? !M.canGoBack(tab) : !M.canGoForward(tab)) return false;
  setModel(M.step(modelOf(state), tab.id, by));
  showSelected(tab.id);
  return true;
}

/** Is the canvas showing the selected tab (rather than Graph, Settings…)? */
export function onTab(view: View = useRouter.getState().view): boolean {
  const tab = M.selectedTab(useTabs.getState());
  if (!tab) return view.name === "home";
  const note = M.noteOf(tab);
  return note ? view.name === "note" && view.noteId === note : view.name === "newtab";
}

// ───────── Keeping, pinning, moving ─────────

export function keepTab(id: string) {
  setModel(M.keep(modelOf(useTabs.getState()), id));
}

/** You worked on the note: its tab stays (typing, renaming, recording into it). */
export function touchNote(noteId: string) {
  const state = useTabs.getState();
  if (!state.settings?.enabled) return;
  const next = M.touch(modelOf(state), noteId);
  if (next !== modelOf(state)) setModel(next);
}

export function togglePin(id: string) {
  setModel(M.togglePin(modelOf(useTabs.getState()), id));
}

export function moveTab(id: string, to: number) {
  setModel(M.moveTab(modelOf(useTabs.getState()), id, to));
}

/** Move the selected tab one place left or right. */
export function nudgeTab(id: string, by: -1 | 1) {
  const desk = M.deskOf(useTabs.getState());
  const at = desk.tabs.findIndex((t) => t.id === id);
  if (at >= 0) moveTab(id, at + by);
}

export function rememberPanel(noteId: string, panel: M.Panel) {
  const state = useTabs.getState();
  if (!state.settings?.enabled) return;
  const next = M.rememberPanel(modelOf(state), noteId, panel);
  if (next !== modelOf(state)) setModel(next);
}

// ───────── Side by side ─────────

/** Show a tab beside the selected one. */
export function openBeside(id: string) {
  const state = useTabs.getState();
  const desk = M.deskOf(state);
  if (!desk.selected || desk.selected === id) return;
  setModel(M.setBeside(modelOf(state), id));
}

/**
 * ⌘⌥\: with two tabs side by side, show one again; otherwise put the selected tab beside the
 * one you were in before it.
 */
export function toggleBeside() {
  const state = useTabs.getState();
  const desk = M.deskOf(state);
  if (desk.beside) return setModel(M.setBeside(modelOf(state), null));
  const other = desk.recent.find((id) => {
    const tab = desk.tabs.find((t) => t.id === id);
    return id !== desk.selected && tab && M.placeOf(tab);
  });
  if (!other || !desk.selected) return;
  // The tab you were in before goes on the left, this one on the right.
  setModel(M.swapBeside(M.setBeside(modelOf(state), other)));
}

export function closeBeside() {
  setModel(M.setBeside(modelOf(useTabs.getState()), null));
}

export function swapBeside() {
  setModel(M.swapBeside(modelOf(useTabs.getState())));
}

/** Put the focus on one side of the pair (clicking into it). */
export function focusSide(id: string) {
  const desk = M.deskOf(useTabs.getState());
  if (desk.selected !== id) selectTab(id);
}

// ───────── Closing ─────────

export function closeTab(id: string) {
  const state = useTabs.getState();
  const before = M.deskOf(state).selected;
  const result = M.close(modelOf(state), id);
  setModel(result.model);
  if (before !== id) return;
  setModel(M.select(result.model, result.next, Date.now()));
  showSelected(null);
}

/**
 * ⌘W: close the tab on screen. A pinned tab stays and you move on to the next tab instead.
 * Returns false when there was no tab to close.
 */
export function closeSelectedTab(): boolean {
  const state = useTabs.getState();
  const tab = M.selectedTab(state);
  if (!tab || !onTab()) return false;
  if (tab.pinned) {
    const next = M.deskOf(state).tabs.find((t) => !t.pinned);
    if (next) selectTab(next.id);
    return true;
  }
  closeTab(tab.id);
  return true;
}

export function closeTabs(ids: readonly string[]) {
  if (ids.length === 0) return;
  const state = useTabs.getState();
  const before = M.deskOf(state).selected;
  const result = M.closeMany(modelOf(state), ids);
  setModel(result.model);
  if (before && ids.includes(before)) {
    setModel(M.select(result.model, result.next, Date.now()));
    showSelected(null);
  }
}

/** ⌘⇧T, or a particular closed tab (Undo). */
export function reopenTab(id?: string) {
  const state = useTabs.getState();
  const before = M.deskOf(state).selected;
  const result = M.reopen(modelOf(state), Date.now(), id);
  if (!result.show) return;
  setModel(result.model);
  showSelected(before);
}

// ───────── Earlier ─────────

/** Notes that must not move to Earlier: the recording, and any Cilica is working in. */
let busyNotes: () => ReadonlySet<string> = () => new Set();
export function setBusyNotes(read: () => ReadonlySet<string>) {
  busyNotes = read;
}

/** Move idle tabs to Earlier, and let very old ones go, per Settings › Tabs. */
export function tidyTabs(now = Date.now()) {
  const state = useTabs.getState();
  const settings = state.settings;
  if (!settings?.enabled || !settings.earlier) return;
  const next = M.tidy(modelOf(state), {
    now,
    afterMs: settings.earlier_after_minutes * 60_000,
    forgetMs: settings.forget_after_minutes * 60_000,
    busy: busyNotes(),
  });
  if (next !== modelOf(state)) setModel(next);
}

/** "Tidy now": every tab you only looked at moves to Earlier. */
export function tidyNow() {
  const state = useTabs.getState();
  setModel(M.tidyNow(modelOf(state), Date.now(), busyNotes()));
}

export function restoreEarlier(id: string) {
  const state = useTabs.getState();
  const before = M.deskOf(state).selected;
  setModel(M.restore(modelOf(state), id, Date.now()));
  showSelected(before);
}

export function restoreAllEarlier() {
  setModel(M.restoreAll(modelOf(useTabs.getState()), Date.now()));
}

export function clearEarlier() {
  setModel(M.clearEarlier(modelOf(useTabs.getState())));
}

// ───────── Desks ─────────

export function newDesk(name?: string) {
  const state = useTabs.getState();
  const id = newId("d");
  setModel(M.addDesk(modelOf(state), id, name?.trim() || `Desk ${state.desks.length + 1}`));
  showSelected(null);
  return id;
}

export function switchDesk(id: string) {
  const state = useTabs.getState();
  if (id === state.desk) return;
  setModel(M.switchDesk(modelOf(state), id), { direction: 0 });
  showSelected(null);
}

/** The next (1) or previous (-1) desk. */
export function cycleDesk(by: 1 | -1) {
  const { desks, desk } = useTabs.getState();
  if (desks.length < 2) return;
  const at = desks.findIndex((d) => d.id === desk);
  const next = desks[(at + by + desks.length) % desks.length];
  if (next) switchDesk(next.id);
}

export function renameDesk(id: string, name: string) {
  setModel(M.renameDesk(modelOf(useTabs.getState()), id, name));
}

export function removeDesk(id: string) {
  const state = useTabs.getState();
  const wasCurrent = state.desk === id;
  setModel(M.removeDesk(modelOf(state), id));
  if (wasCurrent) showSelected(null);
}

export function moveTabToDesk(id: string, deskId: string) {
  const state = useTabs.getState();
  const wasSelected = M.deskOf(state).selected === id;
  setModel(M.moveToDesk(modelOf(state), id, deskId));
  if (wasSelected) showSelected(null);
}

/** "Save as desk": move these tabs to a new desk of their own. */
export function saveAsDesk(ids: readonly string[], name: string) {
  const state = useTabs.getState();
  setModel(M.deskFrom(modelOf(state), ids, newId("d"), name));
}

// ───────── Cilica and recordings ─────────

/** Cilica changed this note: mark its tab until you look at it. */
export function markChanged(noteId: string) {
  const state = useTabs.getState();
  if (!state.settings?.enabled || state.changed.includes(noteId)) return;
  const desk = M.deskOf(state);
  const tab = M.tabWithNote(desk, noteId);
  if (!tab || (tab.id === desk.selected && onTab())) return;
  useTabs.setState({ changed: [...state.changed, noteId] });
}

export function setMeeting(noteId: string | null) {
  if (useTabs.getState().meeting !== noteId) useTabs.setState({ meeting: noteId });
}

// ───────── Keeping in step ─────────

/** Drop tabs for notes that are gone (deleted, or in Trash). */
export function pruneTabs(exists: (noteId: string) => boolean) {
  const state = useTabs.getState();
  const next = M.prune(modelOf(state), exists);
  if (next === modelOf(state)) return;
  const wasShowing = onTab();
  const before = M.deskOf(state).selected;
  setModel(next, { changed: state.changed.filter(exists) });
  // The tab on screen closed: show the one that takes its place.
  if (wasShowing && before && M.deskOf(next).selected !== before) showSelected(before);
}

/** The router moved without going through `openNote`: follow it. */
function follow(view: View) {
  const state = useTabs.getState();
  if (!state.settings?.enabled) return;
  const desk = M.deskOf(state);
  if (view.name === "home") {
    if (desk.selected !== null) setModel(M.select(modelOf(state), null, Date.now()));
    return;
  }
  if (view.name === "newtab") {
    // A New tab page always belongs to a tab (Back can land on one whose tab has closed).
    const tab = M.selectedTab(state);
    if (tab && !M.placeOf(tab)) return;
    const blank = desk.tabs.find((t) => !M.placeOf(t));
    setModel(
      blank
        ? M.select(modelOf(state), blank.id, Date.now())
        : M.newTab(modelOf(state), newId(), Date.now()),
      { direction: 0 },
    );
    return;
  }
  if (view.name !== "note") return;
  const tab = M.selectedTab(state);
  if (tab && M.noteOf(tab) === view.noteId) return;
  const existing = M.tabWithNote(desk, view.noteId);
  if (existing) {
    useTabs.setState({ direction: directionOf(desk, desk.selected, existing.id) });
    setModel(M.select(modelOf(state), existing.id, Date.now()));
    return;
  }
  const how: OpenHow = "look";
  const result = M.open(modelOf(state), { noteId: view.noteId, panel: view.panel }, how, {
    now: Date.now(),
    newId: newId(),
    preview: state.settings.preview,
    meeting: state.meeting,
  });
  setModel(result.model, { direction: 0 });
}

/**
 * Keep tabs in step with Settings › Tabs and the router. Turning tabs off keeps them for when
 * they come back on; turning desks off puts every desk's tabs on the current one.
 */
export function useTabsSync(settings: TabSettings | undefined) {
  useEffect(() => {
    if (!settings) return;
    useTabs.setState({ settings });
    // Desks off (turned off now, or saved while they were on): one set of tabs.
    if (!settings.desks && useTabs.getState().desks.length > 1) {
      setModel(M.mergeDesks(modelOf(useTabs.getState())));
    }
  }, [settings]);

  const enabled = settings?.enabled;
  useEffect(() => {
    if (!enabled) return;
    setNoteOpener(openFromRouter);
    // Cilica opens on the tab you left.
    const state = useTabs.getState();
    const view = useRouter.getState().view;
    if (view.name === "home" && M.selectedTab(state)) showSelected(null);
    else follow(view);
    const stop = useRouter.subscribe((now, before) => {
      if (steering || now.view === before.view) return;
      // Not a tab move: views slide in their usual way (follow sets it again for a tab).
      useTabs.setState({ direction: 0 });
      follow(now.view);
    });
    return () => {
      setNoteOpener(null);
      stop();
    };
  }, [enabled]);
}
