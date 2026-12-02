/**
 * The rules for tabs, kept pure so every one of them is a test (spec › Tabs). The store
 * (store.ts) holds a `TabsModel`, calls these functions and keeps the router in step.
 *
 * A tab is a place you are working in, not a copy of a file: it shows one note, remembers the
 * panel you had open, and keeps its own Back and Forward trail. A tab with an empty trail is a
 * New tab (the page you search from).
 *
 * What becomes a tab follows what you are doing with the note (`OpenHow`):
 * - look: a note you open to read borrows the one preview tab, so clicking through notes never
 *   piles up tabs. With the preview tab turned off it gets a tab of its own.
 * - link: following a link moves the tab you are in; Back returns.
 * - work: a note you create or record into gets a kept tab of its own.
 * - background / focus: a kept tab right of the current one, staying put or going to it.
 * - beside: a kept tab shown next to the current one.
 * A note that is already open just selects its tab, so a note is never open twice on a desk.
 */
import type { OpenHow } from "@/app/router";

export type Panel = "notes" | "transcript";

/** Where a tab is: a note, the panel it shows and (for search hits) a moment in the recording. */
export interface Place {
  noteId: string;
  panel?: Panel;
  atMs?: number;
}

export interface Tab {
  id: string;
  /** Back and Forward within the tab; `trail[at]` is on screen. Empty for a New tab. */
  trail: Place[];
  at: number;
  /** A preview tab is borrowed by the next note you look at; a kept tab stays. */
  kind: "preview" | "kept";
  pinned: boolean;
  /** The tab this one was opened from: closing it goes back there. */
  openedBy: string | null;
  /** When the tab was last on screen (ms). Drives Earlier. */
  seenAt: number;
  /** Typed in, renamed, recorded into or opened on purpose: never moved to Earlier. */
  touched: boolean;
  /** The recording (its note id) running when this tab opened: the meeting trail. */
  meeting: string | null;
}

/** A tab moved out of the bar to Earlier, and when. */
export interface Shelved {
  tab: Tab;
  at: number;
}

/** Two tabs shown side by side. */
export interface Beside {
  left: string;
  right: string;
}

export interface Desk {
  id: string;
  name: string;
  tabs: Tab[];
  /** The selected tab, or null for Home. */
  selected: string | null;
  /** Tab ids, most recently selected first (the switcher's order). */
  recent: string[];
  earlier: Shelved[];
  beside: Beside | null;
}

export interface Closed {
  tab: Tab;
  desk: string;
  index: number;
}

export interface TabsModel {
  desks: Desk[];
  /** The desk on screen. */
  desk: string;
  /** Recently closed, newest first. */
  closed: Closed[];
}

/** How many closed tabs ⌘⇧T can bring back. */
export const MAX_CLOSED = 20;
const MAX_RECENT = 50;
export const MAIN_DESK = "main";

export function emptyModel(): TabsModel {
  return { desks: [emptyDesk(MAIN_DESK, "Main")], desk: MAIN_DESK, closed: [] };
}

export function emptyDesk(id: string, name: string): Desk {
  return { id, name, tabs: [], selected: null, recent: [], earlier: [], beside: null };
}

// ───────── Reading ─────────

export function deskOf(model: TabsModel, id: string = model.desk): Desk {
  return model.desks.find((d) => d.id === id) ?? (model.desks[0] as Desk);
}

/** The place a tab shows, or null for a New tab. */
export function placeOf(tab: Tab): Place | null {
  return tab.trail[tab.at] ?? null;
}

export const noteOf = (tab: Tab): string | null => placeOf(tab)?.noteId ?? null;

export function selectedTab(model: TabsModel): Tab | null {
  const desk = deskOf(model);
  return desk.tabs.find((t) => t.id === desk.selected) ?? null;
}

/** The tab on the current desk showing `noteId`. */
export function tabWithNote(desk: Desk, noteId: string): Tab | undefined {
  return desk.tabs.find((t) => noteOf(t) === noteId);
}

export const canGoBack = (tab: Tab) => tab.at > 0;
export const canGoForward = (tab: Tab) => tab.at < tab.trail.length - 1;

/** The other tab in a side-by-side pair, when `tabId` is in one. */
function besideOf(desk: Desk, tabId: string | null): string | null {
  if (!desk.beside || !tabId) return null;
  if (desk.beside.left === tabId) return desk.beside.right;
  if (desk.beside.right === tabId) return desk.beside.left;
  return null;
}

// ───────── Writing (internal) ─────────

function withDesk(model: TabsModel, change: (desk: Desk) => Desk, id = model.desk): TabsModel {
  return { ...model, desks: model.desks.map((d) => (d.id === id ? change(d) : d)) };
}

function withTab(desk: Desk, id: string, change: (tab: Tab) => Tab): Desk {
  return { ...desk, tabs: desk.tabs.map((t) => (t.id === id ? change(t) : t)) };
}

function seen(desk: Desk, id: string | null, now: number): Desk {
  if (!id) return { ...desk, selected: null };
  const recent = [id, ...desk.recent.filter((r) => r !== id)].slice(0, MAX_RECENT);
  return { ...withTab(desk, id, (t) => ({ ...t, seenAt: now })), selected: id, recent };
}

/** Index just after `after` (or after the last tab), never inside the pinned group. */
function insertAt(tabs: readonly Tab[], after: string | null): number {
  const firstFree = tabs.findIndex((t) => !t.pinned);
  const pinnedEnd = firstFree < 0 ? tabs.length : firstFree;
  const at = after ? tabs.findIndex((t) => t.id === after) : -1;
  return Math.max(pinnedEnd, at < 0 ? tabs.length : at + 1);
}

function insert(desk: Desk, tab: Tab, after: string | null): Desk {
  const at = insertAt(desk.tabs, after);
  return { ...desk, tabs: [...desk.tabs.slice(0, at), tab, ...desk.tabs.slice(at)] };
}

function newTabOf(
  id: string,
  place: Place | null,
  kind: Tab["kind"],
  opts: { now: number; openedBy: string | null; meeting: string | null },
): Tab {
  return {
    id,
    trail: place ? [place] : [],
    at: 0,
    kind,
    pinned: false,
    openedBy: opts.openedBy,
    seenAt: opts.now,
    touched: kind === "kept",
    meeting: opts.meeting,
  };
}

/** Move a tab to `place`, dropping anything Forward of where it was. */
function push(tab: Tab, place: Place): Tab {
  const current = placeOf(tab);
  if (current && current.noteId === place.noteId) {
    const trail = tab.trail.slice();
    trail[tab.at] = { ...current, ...place };
    return { ...tab, trail };
  }
  const trail = [...tab.trail.slice(0, tab.at + 1), place];
  return { ...tab, trail, at: trail.length - 1 };
}

// ───────── Opening ─────────

export interface OpenOptions {
  now: number;
  /** A fresh id for a tab, if one is needed. */
  newId: string;
  /** The preview tab is on (Settings › Tabs). */
  preview: boolean;
  /** The note being recorded, if any: tabs opened now join its meeting trail. */
  meeting: string | null;
}

export interface Opened {
  model: TabsModel;
  /** The tab to show, or null when the note opened in the background. */
  show: string | null;
}

/** Open a note the way `how` asks (see the header). A note back in the bar leaves Earlier. */
export function open(model: TabsModel, place: Place, how: OpenHow, opts: OpenOptions): Opened {
  const opened = openTab(model, place, how, opts);
  const desk = deskOf(opened.model);
  if (!desk.earlier.some((s) => noteOf(s.tab) === place.noteId)) return opened;
  const earlier = desk.earlier.filter((s) => noteOf(s.tab) !== place.noteId);
  return { ...opened, model: withDesk(opened.model, (d) => ({ ...d, earlier })) };
}

function openTab(model: TabsModel, place: Place, how: OpenHow, opts: OpenOptions): Opened {
  const desk = deskOf(model);
  const current = desk.tabs.find((t) => t.id === desk.selected) ?? null;
  const meta = { now: opts.now, openedBy: current?.id ?? null, meeting: opts.meeting };
  const existing = tabWithNote(desk, place.noteId);

  // A note already open: go to its tab (bringing the panel or moment asked for).
  if (existing) {
    const kept = how !== "look" && how !== "link";
    let next = withTab(desk, existing.id, (t) => ({
      ...push(t, place),
      kind: kept ? "kept" : t.kind,
      touched: t.touched || kept,
    }));
    if (how === "background") return { model: withDesk(model, () => next), show: null };
    if (how === "beside" && current && placeOf(current) && current.id !== existing.id) {
      next = { ...next, beside: { left: current.id, right: existing.id } };
    }
    return { model: withDesk(model, () => seen(next, existing.id, opts.now)), show: existing.id };
  }

  // A New tab on screen takes whatever you open next.
  if (current && !placeOf(current) && how !== "background" && how !== "beside") {
    const kind = how === "look" && opts.preview ? "preview" : "kept";
    const filled = withTab(desk, current.id, (t) => ({
      ...push(t, place),
      kind,
      touched: kind === "kept",
      meeting: t.meeting ?? opts.meeting,
    }));
    return {
      model: withDesk(model, () => dropOtherPreview(filled, current.id, kind)),
      show: current.id,
    };
  }

  if (how === "link" && current) {
    const moved = withTab(desk, current.id, (t) => push(t, place));
    return { model: withDesk(model, () => seen(moved, current.id, opts.now)), show: current.id };
  }

  if ((how === "look" || how === "link") && opts.preview) {
    // Looking from the preview tab: the next note takes its place (Back still returns).
    if (current?.kind === "preview") {
      const moved = withTab(desk, current.id, (t) => push(t, place));
      return { model: withDesk(model, () => seen(moved, current.id, opts.now)), show: current.id };
    }
    // Otherwise the old preview goes, and a new one opens beside where you are.
    const tab = newTabOf(opts.newId, place, "preview", meta);
    const cleared = dropOtherPreview(desk, null, "preview");
    const next = insert(cleared, tab, current?.id ?? null);
    return { model: withDesk(model, () => seen(next, tab.id, opts.now)), show: tab.id };
  }

  const tab = newTabOf(opts.newId, place, "kept", meta);
  let next = insert(desk, tab, current?.id ?? null);
  if (how === "background") return { model: withDesk(model, () => next), show: null };
  // Only notes go side by side: from a New tab, "beside" just opens the note.
  if (how === "beside" && current && placeOf(current)) {
    next = { ...next, beside: { left: current.id, right: tab.id } };
  }
  return { model: withDesk(model, () => seen(next, tab.id, opts.now)), show: tab.id };
}

/** Close the preview tab (other than `except`) when a new preview takes over. */
function dropOtherPreview(desk: Desk, except: string | null, kind: Tab["kind"]): Desk {
  if (kind !== "preview") return desk;
  const old = desk.tabs.find((t) => t.kind === "preview" && t.id !== except);
  return old ? removeTab(desk, old.id) : desk;
}

function removeTab(desk: Desk, id: string): Desk {
  const beside =
    desk.beside && (desk.beside.left === id || desk.beside.right === id) ? null : desk.beside;
  return {
    ...desk,
    tabs: desk.tabs.filter((t) => t.id !== id),
    recent: desk.recent.filter((r) => r !== id),
    selected: desk.selected === id ? null : desk.selected,
    beside,
  };
}

/** A New tab right of the current one, selected. */
export function newTab(model: TabsModel, id: string, now: number): TabsModel {
  const desk = deskOf(model);
  const tab = newTabOf(id, null, "kept", { now, openedBy: desk.selected, meeting: null });
  return withDesk(model, (d) => seen(insert(d, tab, d.selected), id, now));
}

// ───────── Moving around ─────────

export function select(model: TabsModel, id: string | null, now: number): TabsModel {
  const desk = deskOf(model);
  if (id && !desk.tabs.some((t) => t.id === id)) return model;
  return withDesk(model, (d) => seen(d, id, now));
}

/** Step Back (-1) or Forward (1) in a tab's trail. */
export function step(model: TabsModel, id: string, by: -1 | 1): TabsModel {
  return withDesk(model, (d) =>
    withTab(d, id, (t) => {
      const at = t.at + by;
      return at < 0 || at >= t.trail.length ? t : { ...t, at };
    }),
  );
}

/** The tab `by` places along the bar from the selected one, wrapping round. */
export function neighbour(model: TabsModel, by: 1 | -1): string | null {
  const { tabs, selected } = deskOf(model);
  if (tabs.length === 0) return null;
  const at = tabs.findIndex((t) => t.id === selected);
  if (at < 0) return (by === 1 ? tabs[0] : tabs[tabs.length - 1])?.id ?? null;
  return tabs[(at + by + tabs.length) % tabs.length]?.id ?? null;
}

/** ⌘1 to ⌘8 go to that tab; ⌘9 always goes to the last. */
export function nth(model: TabsModel, n: number): string | null {
  const { tabs } = deskOf(model);
  const tab = n >= 9 ? tabs[tabs.length - 1] : tabs[n - 1];
  return tab?.id ?? null;
}

/** The switcher's order: most recently selected first, then the rest in bar order. */
export function recentOrder(desk: Desk): Tab[] {
  const byId = new Map(desk.tabs.map((t) => [t.id, t]));
  const seenFirst = desk.recent.flatMap((id) => byId.get(id) ?? []);
  return [...seenFirst, ...desk.tabs.filter((t) => !desk.recent.includes(t.id))];
}

/** A search hit's moment is shown once: drop it so coming back keeps your place. */
export function forgetMoment(model: TabsModel, id: string): TabsModel {
  const tab = deskOf(model).tabs.find((t) => t.id === id);
  const place = tab ? placeOf(tab) : null;
  if (!tab || place?.atMs === undefined) return model;
  return withDesk(model, (d) =>
    withTab(d, id, (t) => {
      const trail = t.trail.slice();
      trail[t.at] = { noteId: place.noteId, panel: place.panel };
      return { ...t, trail };
    }),
  );
}

/** Remember the panel a tab's note is showing, so coming back to it shows the same one. */
export function rememberPanel(model: TabsModel, noteId: string, panel: Panel): TabsModel {
  const desk = deskOf(model);
  const tab = tabWithNote(desk, noteId);
  if (!tab || placeOf(tab)?.panel === panel) return model;
  return withDesk(model, (d) =>
    withTab(d, tab.id, (t) => {
      const trail = t.trail.slice();
      trail[t.at] = { noteId, panel };
      return { ...t, trail };
    }),
  );
}

// ───────── Keeping and pinning ─────────

/** The tab stays when you look at another note. */
export function keep(model: TabsModel, id: string): TabsModel {
  return withDesk(model, (d) => withTab(d, id, (t) => ({ ...t, kind: "kept", touched: true })));
}

/** You worked on a note (typed, renamed, recorded): its tabs, on every desk, stay. */
export function touch(model: TabsModel, noteId: string): TabsModel {
  const hit = model.desks.some((d) =>
    d.tabs.some((t) => noteOf(t) === noteId && (t.kind === "preview" || !t.touched)),
  );
  if (!hit) return model;
  return {
    ...model,
    desks: model.desks.map((d) => ({
      ...d,
      tabs: d.tabs.map((t) => (noteOf(t) === noteId ? { ...t, kind: "kept", touched: true } : t)),
    })),
  };
}

/** Pinned tabs sit at the left edge, in the order they were pinned. */
export function togglePin(model: TabsModel, id: string): TabsModel {
  return withDesk(model, (desk) => {
    const tab = desk.tabs.find((t) => t.id === id);
    if (!tab) return desk;
    const rest = desk.tabs.filter((t) => t.id !== id);
    const pinnedCount = rest.filter((t) => t.pinned).length;
    const next: Tab = { ...tab, pinned: !tab.pinned, kind: "kept", touched: true };
    return { ...desk, tabs: [...rest.slice(0, pinnedCount), next, ...rest.slice(pinnedCount)] };
  });
}

/** Move a tab to `to` in the bar, kept inside its group (pinned or not). */
export function moveTab(model: TabsModel, id: string, to: number): TabsModel {
  return withDesk(model, (desk) => {
    const from = desk.tabs.findIndex((t) => t.id === id);
    const tab = desk.tabs[from];
    if (!tab) return desk;
    const rest = desk.tabs.filter((t) => t.id !== id);
    const pinnedCount = rest.filter((t) => t.pinned).length;
    const lo = tab.pinned ? 0 : pinnedCount;
    const hi = tab.pinned ? pinnedCount : rest.length;
    const at = Math.max(lo, Math.min(hi, to));
    if (at === from) return desk;
    return { ...desk, tabs: [...rest.slice(0, at), tab, ...rest.slice(at)] };
  });
}

// ───────── Side by side ─────────

/** Show `id` beside the selected tab, or stop showing two when `id` is null. */
export function setBeside(model: TabsModel, id: string | null): TabsModel {
  const desk = deskOf(model);
  if (!id) return withDesk(model, (d) => ({ ...d, beside: null }));
  const shows = (tabId: string | null) => {
    const tab = desk.tabs.find((t) => t.id === tabId);
    return Boolean(tab && placeOf(tab));
  };
  // Only notes go side by side, never a New tab.
  if (desk.selected === id || !shows(desk.selected) || !shows(id)) return model;
  return withDesk(model, (d) => ({ ...d, beside: { left: d.selected as string, right: id } }));
}

/** Swap the two sides. */
export function swapBeside(model: TabsModel): TabsModel {
  return withDesk(model, (d) =>
    d.beside ? { ...d, beside: { left: d.beside.right, right: d.beside.left } } : d,
  );
}

// ───────── Closing ─────────

export interface Closing {
  model: TabsModel;
  /** The tab to show next when the one on screen closed (null: Home). */
  next: string | null;
}

/**
 * Close a tab. When it is the one on screen, show the tab that opened it if that is still open,
 * else the tab to its right, else the one to its left, else Home.
 */
export function close(model: TabsModel, id: string): Closing {
  const desk = deskOf(model);
  const index = desk.tabs.findIndex((t) => t.id === id);
  const tab = desk.tabs[index];
  if (!tab) return { model, next: desk.selected };
  const next = desk.selected === id ? successor(desk, tab, new Set([id])) : desk.selected;
  // A New tab left empty is not worth reopening.
  const closed = placeOf(tab)
    ? [{ tab, desk: desk.id, index }, ...model.closed].slice(0, MAX_CLOSED)
    : model.closed;
  const after = withDesk({ ...model, closed }, (d) => removeTab(d, id));
  return { model: after, next };
}

/**
 * The tab to show once the one on screen (`closing`) and the rest of `gone` close: the tab beside
 * it, else the one that opened it, else the nearest on its right, then on its left.
 */
function successor(desk: Desk, closing: Tab, gone: ReadonlySet<string>): string | null {
  const stays = (id: string | null | undefined) => (id && !gone.has(id) ? id : null);
  const index = desk.tabs.indexOf(closing);
  const right = desk.tabs.slice(index + 1).find((t) => !gone.has(t.id));
  const left = desk.tabs.slice(0, index).findLast((t) => !gone.has(t.id));
  return (
    stays(besideOf(desk, closing.id)) ??
    stays(desk.tabs.find((t) => t.id === closing.openedBy)?.id) ??
    right?.id ??
    left?.id ??
    null
  );
}

/** Close several tabs at once (Close others, Close to the right, the meeting trail). */
export function closeMany(model: TabsModel, ids: readonly string[]): Closing {
  const desk = deskOf(model);
  let after = model;
  for (const id of ids) after = close(after, id).model;
  const selected = desk.tabs.find((t) => t.id === desk.selected);
  if (!selected || !ids.includes(selected.id)) return { model: after, next: desk.selected };
  return { model: after, next: successor(desk, selected, new Set(ids)) };
}

/** Every unpinned tab but `id`. */
export function othersThan(desk: Desk, id: string): string[] {
  return desk.tabs.filter((t) => t.id !== id && !t.pinned).map((t) => t.id);
}

/** Every unpinned tab right of `id`. */
export function rightOf(desk: Desk, id: string): string[] {
  const at = desk.tabs.findIndex((t) => t.id === id);
  return at < 0
    ? []
    : desk.tabs
        .slice(at + 1)
        .filter((t) => !t.pinned)
        .map((t) => t.id);
}

/** Bring back the last closed tab in its old place. Returns its id to show. */
export function reopen(
  model: TabsModel,
  now: number,
  /** A particular closed tab (Undo); otherwise the last one closed. */
  id?: string,
): { model: TabsModel; show: string | null } {
  const last = id ? model.closed.find((c) => c.tab.id === id) : model.closed[0];
  if (!last) return { model, show: null };
  const rest = model.closed.filter((c) => c !== last);
  const deskId = model.desks.some((d) => d.id === last.desk) ? last.desk : model.desk;
  const noteId = noteOf(last.tab);
  const target = deskOf(model, deskId);
  // Already open again some other way: just go there.
  const again = noteId ? tabWithNote(target, noteId) : undefined;
  const base = { ...model, closed: rest, desk: deskId };
  if (again) return { model: withDesk(base, (d) => seen(d, again.id, now)), show: again.id };
  const tab = { ...last.tab, kind: "kept" as const, seenAt: now };
  const restored = withDesk(base, (d) => {
    const at = Math.max(
      tab.pinned ? 0 : d.tabs.filter((t) => t.pinned).length,
      Math.min(last.index, d.tabs.length),
    );
    return seen({ ...d, tabs: [...d.tabs.slice(0, at), tab, ...d.tabs.slice(at)] }, tab.id, now);
  });
  return { model: restored, show: tab.id };
}

// ───────── Earlier ─────────

export interface TidyOptions {
  now: number;
  /** Untouched tabs not seen for this long move to Earlier. */
  afterMs: number;
  /** Earlier lets tabs go after this long; 0 keeps them. */
  forgetMs: number;
  /** Notes that must stay in the bar (being recorded, Cilica working in them). */
  busy: ReadonlySet<string>;
}

/** Tabs that would move to Earlier now. */
function idleTabs(desk: Desk, opts: Pick<TidyOptions, "now" | "afterMs" | "busy">): Tab[] {
  const besides = desk.beside ? [desk.beside.left, desk.beside.right] : [];
  return desk.tabs.filter((t) => {
    const note = noteOf(t);
    if (!note || t.touched || t.pinned) return false;
    if (t.id === desk.selected || besides.includes(t.id) || opts.busy.has(note)) return false;
    return opts.now - t.seenAt >= opts.afterMs;
  });
}

/** Move tabs you only looked at, and have not opened for a while, to Earlier; let old ones go. */
export function tidy(model: TabsModel, opts: TidyOptions): TabsModel {
  let changed = false;
  const desks = model.desks.map((desk) => {
    const idle = idleTabs(desk, opts);
    const keepFrom = opts.now - opts.forgetMs;
    const kept = opts.forgetMs > 0 ? desk.earlier.filter((s) => s.at >= keepFrom) : desk.earlier;
    if (idle.length === 0 && kept.length === desk.earlier.length) return desk;
    changed = true;
    const ids = new Set(idle.map((t) => t.id));
    const shelved = idle.map((tab) => ({ tab, at: opts.now }));
    return {
      ...desk,
      tabs: desk.tabs.filter((t) => !ids.has(t.id)),
      recent: desk.recent.filter((r) => !ids.has(r)),
      earlier: [...shelved, ...kept],
    };
  });
  return changed ? { ...model, desks } : model;
}

/** Move every tab you only looked at to Earlier now ("Tidy now"). */
export function tidyNow(model: TabsModel, now: number, busy: ReadonlySet<string>): TabsModel {
  return tidy(model, { now, afterMs: 0, forgetMs: 0, busy });
}

/** Bring a tab back from Earlier to the end of the bar, selected. */
export function restore(model: TabsModel, id: string, now: number): TabsModel {
  const desk = deskOf(model);
  const shelved = desk.earlier.find((s) => s.tab.id === id);
  if (!shelved) return model;
  const note = noteOf(shelved.tab);
  const open = note ? tabWithNote(desk, note) : undefined;
  return withDesk(model, (d) => {
    const earlier = d.earlier.filter((s) => s.tab.id !== id);
    if (open) return seen({ ...d, earlier }, open.id, now);
    const tab = { ...shelved.tab, seenAt: now };
    return seen({ ...d, earlier, tabs: [...d.tabs, tab] }, tab.id, now);
  });
}

/** Bring every tab back from Earlier. */
export function restoreAll(model: TabsModel, now: number): TabsModel {
  return withDesk(model, (d) => {
    const open = new Set(d.tabs.map(noteOf));
    const back = d.earlier
      .map((s) => ({ ...s.tab, seenAt: now }))
      .filter((t) => !open.has(noteOf(t)));
    return { ...d, earlier: [], tabs: [...d.tabs, ...back] };
  });
}

export function clearEarlier(model: TabsModel): TabsModel {
  return withDesk(model, (d) => ({ ...d, earlier: [] }));
}

// ───────── Desks (experimental) ─────────

export function addDesk(model: TabsModel, id: string, name: string): TabsModel {
  return { ...model, desks: [...model.desks, emptyDesk(id, name)], desk: id };
}

export function switchDesk(model: TabsModel, id: string): TabsModel {
  return model.desks.some((d) => d.id === id) ? { ...model, desk: id } : model;
}

export function renameDesk(model: TabsModel, id: string, name: string): TabsModel {
  const trimmed = name.trim();
  return trimmed ? withDesk(model, (d) => ({ ...d, name: trimmed }), id) : model;
}

/** Remove a desk. Its tabs go to Recently closed, so ⌘⇧T can still bring them back. */
export function removeDesk(model: TabsModel, id: string): TabsModel {
  if (model.desks.length < 2) return model;
  const gone = deskOf(model, id);
  const desks = model.desks.filter((d) => d.id !== id);
  const current = model.desk === id ? (desks[0] as Desk).id : model.desk;
  // Reopened at the end of the desk that is left.
  const closed = gone.tabs
    .filter((t) => placeOf(t))
    .map((tab) => ({ tab, desk: current, index: Number.MAX_SAFE_INTEGER }));
  return {
    desks,
    desk: current,
    closed: [...closed.reverse(), ...model.closed].slice(0, MAX_CLOSED),
  };
}

/** Move a tab to another desk, at its end. */
export function moveToDesk(model: TabsModel, id: string, deskId: string): TabsModel {
  const from = deskOf(model);
  const tab = from.tabs.find((t) => t.id === id);
  if (!tab || deskId === from.id || !model.desks.some((d) => d.id === deskId)) return model;
  const removed = withDesk(model, (d) => removeTab(d, id));
  return withDesk(
    removed,
    (d) => {
      const note = noteOf(tab);
      if (note && tabWithNote(d, note)) return d;
      return { ...d, tabs: [...d.tabs, { ...tab, pinned: false }] };
    },
    deskId,
  );
}

/** Put every desk's tabs onto the current one (turning desks off). */
export function mergeDesks(model: TabsModel): TabsModel {
  if (model.desks.length < 2) return model;
  const main = deskOf(model);
  const notes = new Set(main.tabs.map(noteOf));
  const tabs = [...main.tabs];
  const earlier = [...main.earlier];
  for (const desk of model.desks) {
    if (desk.id === main.id) continue;
    for (const tab of desk.tabs) {
      if (notes.has(noteOf(tab))) continue;
      notes.add(noteOf(tab));
      tabs.push({ ...tab, pinned: false });
    }
    earlier.push(...desk.earlier);
  }
  return {
    ...model,
    desks: [{ ...main, tabs, earlier }],
    desk: main.id,
    closed: model.closed.map((c) => ({ ...c, desk: main.id })),
  };
}

/** A desk holding these tabs (moved off the current desk), for "Save as desk". */
export function deskFrom(
  model: TabsModel,
  ids: readonly string[],
  id: string,
  name: string,
): TabsModel {
  const from = deskOf(model);
  const picked = from.tabs.filter((t) => ids.includes(t.id));
  if (picked.length === 0) return model;
  const rest = picked.reduce((desk, t) => removeTab(desk, t.id), from);
  const desk: Desk = { ...emptyDesk(id, name), tabs: picked.map((t) => ({ ...t, pinned: false })) };
  return {
    ...model,
    desks: [...model.desks.map((d) => (d.id === from.id ? rest : d)), desk],
  };
}

// ───────── Housekeeping ─────────

/** Tabs opened while the recording of `meetingNote` ran (not the recording's own tab). */
export function meetingTrail(desk: Desk, meetingNote: string): Tab[] {
  return desk.tabs.filter(
    (t) => t.meeting === meetingNote && noteOf(t) !== meetingNote && !t.pinned,
  );
}

/**
 * Drop notes that no longer exist (moved to Trash, deleted) from trails, Earlier and Recently
 * closed. A tab whose own note has gone closes, by the same rules as closing it (spec › Tabs).
 */
export function prune(model: TabsModel, exists: (noteId: string) => boolean): TabsModel {
  const fix = (tab: Tab): Tab | null => {
    const current = placeOf(tab);
    if (!current) return tab;
    if (!exists(current.noteId)) return null;
    const trail = tab.trail.filter((p) => exists(p.noteId));
    if (trail.length === tab.trail.length) return tab;
    return { ...tab, trail, at: trail.indexOf(current) };
  };
  let changed = false;
  const desks = model.desks.map((desk) => {
    const fixed = desk.tabs.map((t) => [t, fix(t)] as const);
    const tabs = fixed.flatMap(([, t]) => t ?? []);
    const earlier = desk.earlier.flatMap((s) => {
      const tab = fix(s.tab);
      return tab ? [{ ...s, tab }] : [];
    });
    const same =
      fixed.every(([before, after]) => before === after) &&
      earlier.length === desk.earlier.length &&
      earlier.every((s, i) => s.tab === desk.earlier[i]?.tab);
    if (same) return desk;
    changed = true;
    const ids = new Set(tabs.map((t) => t.id));
    const gone = new Set(desk.tabs.filter((t) => !ids.has(t.id)).map((t) => t.id));
    const shown = desk.tabs.find((t) => t.id === desk.selected);
    const selected = shown && gone.has(shown.id) ? successor(desk, shown, gone) : desk.selected;
    const beside =
      desk.beside && ids.has(desk.beside.left) && ids.has(desk.beside.right) ? desk.beside : null;
    return {
      ...desk,
      tabs,
      earlier,
      beside,
      recent: desk.recent.filter((r) => ids.has(r)),
      selected,
    };
  });
  const closed = model.closed.flatMap((c) => {
    const tab = fix(c.tab);
    return tab ? [{ ...c, tab }] : [];
  });
  const closedSame =
    closed.length === model.closed.length && closed.every((c, i) => c.tab === model.closed[i]?.tab);
  if (!changed && closedSame) return model;
  return { ...model, desks, closed };
}
