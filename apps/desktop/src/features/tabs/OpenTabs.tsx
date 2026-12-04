/**
 * The tab bar under the canvas, while tabs are on (spec › Tabs). It feeds the bar from the tabs
 * store and the notes list, and keeps tabs in step with the rest of the app: notes that go away
 * close, recordings and Cilica's work mark their tabs, and idle tabs move to Earlier.
 */
import {
  ArrowLeftRight,
  ArrowRight,
  ArrowRightToLine,
  Check,
  Clock,
  Columns2,
  Copy,
  LayoutGrid,
  ListFilter,
  PanelTop,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Search,
  SquareX,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { AnimatePresence } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatAccelerator, useShortcut } from "@/app/keybinds";
import { isMac } from "@/app/platform";
import { openNote, useRouter } from "@/app/router";
import { useCilicaActivity } from "@/features/assistant/activity";
import { useNotes } from "@/features/notes/hooks";
import { NotePeekBody } from "@/features/notes/NotePeek";
import { isLive, useRecordingState } from "@/features/recorder/hooks";
import { CONTROLS_DELAY_MS, useHoldIntro, useIntro } from "@/features/shell/intro";
import { useOverlays } from "@/features/shell/overlays";
import { plural, relativeDate } from "@/lib/format";
import { toast } from "@/lib/toast";
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  Field,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
  PaletteGroup,
  PaletteInput,
  PaletteItem,
  PaletteList,
  PaletteRoot,
  PeekMeta,
  PeekNote,
  PeekTitle,
  Popover,
  PopoverAnchor,
  PopoverContent,
  RollingNumber,
  TabBar,
} from "@/ui";
import * as M from "./model";
import { showSwitcher } from "./Switcher";
import {
  clearEarlier,
  closeBeside,
  closeTab,
  closeTabs,
  cycleDesk,
  keepTab,
  markChanged,
  moveTab,
  moveTabToDesk,
  newDesk,
  nudgeTab,
  onTab,
  openBeside,
  pruneTabs,
  removeDesk,
  renameDesk,
  reopenTab,
  restoreAllEarlier,
  restoreEarlier,
  saveAsDesk,
  selectTab,
  setBusyNotes,
  setMeeting,
  swapBeside,
  switchDesk,
  tidyNow,
  tidyTabs,
  togglePin,
  touchNote,
  useTabs,
} from "./store";
import { type TabView, useCilicaEditing, useDescribeTabs, useTabView } from "./useTabView";

/** How often idle tabs are checked for Earlier. */
const TIDY_EVERY_MS = 60_000;
/** Verbs of a finished step that changed a note. */
const EDITED = new Set(["edited", "renamed", "wrote", "merged", "labelled speakers"]);

export function OpenTabs() {
  const settings = useTabs((s) => s.settings);
  const desk = useTabs((s) => M.deskOf(s));
  const view = useRouter((s) => s.view);
  const items = useTabView();
  const [lifting, setLifting] = useState<string | null>(null);
  // At launch the bar stays out, its space included, until the intro reveals the controls; then it
  // slides up with the band. A bar whose settings arrive later slides up by itself.
  const phase = useIntro((s) => s.phase);
  // At launch the bar comes in with its tabs named, so the intro waits for its settings and the
  // notes the tabs are titled from
  const notesLoading = useNotes().isLoading;
  useHoldIntro(!settings || (settings.enabled && notesLoading));
  useTabsHousekeeping();

  // The bar shows the selection only while the canvas shows the selected tab (not Settings…).
  const activeId = useMemo(() => (onTab(view) ? (desk.selected ?? "home") : null), [view, desk]);

  const peek = settings?.peek
    ? (id: string) => {
        const item = items.find((t) => t.id === id);
        return item ? <PeekBody item={item} /> : null;
      }
    : undefined;

  if (!settings) return null;
  return (
    <>
      <AnimatePresence>
        {settings.enabled && phase !== "hold" && (
          <TabBar
            key="tabs"
            arriveDelayMs={phase === "reveal" ? CONTROLS_DELAY_MS : 0}
            tabs={items}
            activeId={activeId}
            onHome={() => selectTab(null)}
            onSelect={selectTab}
            onClose={closeWithCare}
            onKeep={keepTab}
            onMove={moveTab}
            onNudge={nudgeTab}
            onLift={(id) => {
              if (desk.selected && desk.selected !== id) openBeside(id);
              else if (desk.selected === id) {
                const other = desk.recent.find((r) => r !== id);
                if (other) {
                  selectTab(other);
                  openBeside(id);
                }
              }
            }}
            onLifting={setLifting}
            onCompact={showSwitcher}
            menu={(id) => <TabMenuItems id={id} />}
            peek={peek}
            tools={
              <>
                {settings.earlier && <EarlierButton />}
                <AllTabsButton />
                {settings.desks && <DeskButton />}
              </>
            }
          />
        )}
      </AnimatePresence>
      <LiftHint visible={lifting !== null} />
    </>
  );
}

/** Close a tab; a recording keeps going, and says so. */
function closeWithCare(id: string) {
  const state = useTabs.getState();
  const tab = M.deskOf(state).tabs.find((t) => t.id === id);
  const note = tab ? M.noteOf(tab) : null;
  closeTab(id);
  if (note && note === state.meeting) {
    toast.action("Still recording", {
      description: "Closing the tab doesn’t stop the recording.",
      action: {
        label: "Show",
        onClick: () => openNote(note, { how: "work", panel: "transcript" }),
      },
    });
  }
}

/** Shown in the canvas while a tab is lifted up out of the bar. */
function LiftHint({ visible }: { visible: boolean }) {
  return (
    <AnimatePresence>
      {visible && (
        <div className="nt-tab-lift" aria-hidden="true">
          <span>
            <Columns2 size={16} strokeWidth={1.75} />
            Let go to open beside
          </span>
        </div>
      )}
    </AnimatePresence>
  );
}

function PeekBody({ item }: { item: TabView }) {
  const note = item.note;
  if (!note) {
    return (
      <>
        <PeekTitle>New tab</PeekTitle>
        <PeekMeta>Search for a note, or make one.</PeekMeta>
      </>
    );
  }
  return (
    <NotePeekBody note={note} category={item.category ?? "Notes"} title={item.title}>
      {item.recording && <PeekNote tone="rec">Recording now</PeekNote>}
      {item.cilica && <PeekNote>Cilica is editing this note</PeekNote>}
      {!item.cilica && item.changed && <PeekNote>Changed by Cilica since you looked</PeekNote>}
    </NotePeekBody>
  );
}

// ───────── The tab's menu ─────────

function TabMenuItems({ id }: { id: string }) {
  const state = useTabs.getState();
  const desk = M.deskOf(state);
  const tab = desk.tabs.find((t) => t.id === id);
  const keys = {
    close: useShortcut("tab.close"),
    reopen: useShortcut("tab.reopen"),
    pin: useShortcut("tab.pin"),
    beside: useShortcut("tab.beside"),
    others: useShortcut("tab.closeOthers"),
  };
  const items = useTabView();
  if (!tab) return null;
  const note = M.noteOf(tab);
  const inPair = desk.beside && (desk.beside.left === id || desk.beside.right === id);
  const title = items.find((t) => t.id === id)?.title ?? "";
  const others = M.othersThan(desk, id);
  const right = M.rightOf(desk, id);
  const desks = state.settings?.desks ? state.desks.filter((d) => d.id !== desk.id) : [];
  return (
    <>
      {tab.kind === "preview" && (
        <ContextMenuItem icon={Check} onSelect={() => keepTab(id)}>
          Keep open
        </ContextMenuItem>
      )}
      <ContextMenuItem
        icon={tab.pinned ? PinOff : Pin}
        shortcut={keys.pin}
        onSelect={() => togglePin(id)}
      >
        {tab.pinned ? "Unpin tab" : "Pin tab"}
      </ContextMenuItem>
      {inPair ? (
        <>
          <ContextMenuItem icon={PanelTop} shortcut={keys.beside} onSelect={closeBeside}>
            Show one at a time
          </ContextMenuItem>
          <ContextMenuItem icon={ArrowLeftRight} onSelect={swapBeside}>
            Swap sides
          </ContextMenuItem>
        </>
      ) : (
        note &&
        desk.selected &&
        desk.selected !== id && (
          <ContextMenuItem icon={Columns2} onSelect={() => openBeside(id)}>
            Open beside
          </ContextMenuItem>
        )
      )}
      {state.settings?.desks && (
        <ContextMenuSub label="Move to desk" icon={LayoutGrid}>
          {desks.map((d) => (
            <ContextMenuItem key={d.id} onSelect={() => moveTabToDesk(id, d.id)}>
              {d.name}
            </ContextMenuItem>
          ))}
          {desks.length > 0 && <ContextMenuSeparator />}
          <ContextMenuItem
            icon={Plus}
            onSelect={() => {
              const from = useTabs.getState().desk;
              const to = newDesk();
              switchDesk(from);
              moveTabToDesk(id, to);
              switchDesk(to);
            }}
          >
            New desk
          </ContextMenuItem>
        </ContextMenuSub>
      )}
      {note && (
        <ContextMenuItem
          icon={Copy}
          iconMotion="copy"
          onSelect={() => void navigator.clipboard?.writeText(`[[${title}]]`)}
        >
          Copy link
        </ContextMenuItem>
      )}
      <ContextMenuSeparator />
      <ContextMenuItem icon={X} shortcut={keys.close} onSelect={() => closeWithCare(id)}>
        Close tab
      </ContextMenuItem>
      <ContextMenuItem
        icon={SquareX}
        shortcut={keys.others}
        disabled={others.length === 0}
        onSelect={() => closeTabs(others)}
      >
        Close other tabs
      </ContextMenuItem>
      <ContextMenuItem
        icon={ArrowRightToLine}
        disabled={right.length === 0}
        onSelect={() => closeTabs(right)}
      >
        Close tabs to the right
      </ContextMenuItem>
      <ContextMenuItem
        icon={RotateCcw}
        shortcut={keys.reopen}
        disabled={state.closed.length === 0}
        onSelect={() => reopenTab()}
      >
        Reopen closed tab
      </ContextMenuItem>
    </>
  );
}

// ───────── Tools at the end of the bar ─────────

/** "3 earlier": tabs you only looked at that went quiet. */
function EarlierButton() {
  const earlier = useTabs((s) => M.deskOf(s).earlier);
  const describe = useDescribeTabs();
  const items = useMemo(() => describe(earlier.map((s) => s.tab)), [describe, earlier]);
  if (earlier.length === 0) return null;
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          className="nt-tabbar-earlier"
          aria-label={`${plural(earlier.length, "tab")} in Earlier`}
        >
          <Clock size={13} strokeWidth={1.9} aria-hidden="true" />
          <RollingNumber value={earlier.length} />
          <span>earlier</span>
        </button>
      </MenuTrigger>
      <MenuContent side="top" align="end" className="nt-tab-menu">
        <MenuLabel>Moved here after you stopped looking</MenuLabel>
        {items.map((item, i) => (
          <MenuItem key={item.id} onSelect={() => restoreEarlier(item.id)}>
            <span className="nt-tab-menu-row">
              <span className="nt-tab-menu-title">{item.title}</span>
              <span className="nt-tab-menu-hint">{since(earlier[i]?.at)}</span>
            </span>
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem icon={Undo2} onSelect={restoreAllEarlier}>
          Bring them all back
        </MenuItem>
        <MenuItem icon={Trash2} danger onSelect={clearEarlier}>
          Clear Earlier
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

const since = (at: number | undefined) => (at ? relativeDate(new Date(at).toISOString()) : "");

/** Every tab, Earlier and Recently closed in one searchable list. */
function AllTabsButton() {
  const [open, setOpen] = useState(false);
  const keys = useShortcut("tab.list");
  const show = useOverlays((s) => s.open === "tablist");
  // ⌘⇧A opens it through the overlays store, so the shortcut and the button share one list.
  useEffect(() => setOpen(show), [show]);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next && show) useOverlays.getState().close();
      }}
    >
      <PopoverAnchor asChild>
        <IconButton
          icon={ListFilter}
          label="Every tab"
          shortcut={keys}
          size="sm"
          tooltipSide="top"
          onClick={() => setOpen((o) => !o)}
        />
      </PopoverAnchor>
      <PopoverContent side="top" align="end" className="nt-tab-list nt-palette">
        {open && <TabList onDone={() => setOpen(false)} />}
      </PopoverContent>
    </Popover>
  );
}

function TabList({ onDone }: { onDone: () => void }) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const desk = useTabs((s) => M.deskOf(s));
  const closed = useTabs((s) => s.closed);
  const describe = useDescribeTabs();
  const open = useMemo(() => describe(desk.tabs), [describe, desk.tabs]);
  const earlier = useMemo(() => describe(desk.earlier.map((s) => s.tab)), [describe, desk.earlier]);
  const recent = useMemo(() => describe(closed.map((c) => c.tab)), [describe, closed]);
  const q = query.trim().toLowerCase();
  const match = (t: TabView) => !q || t.title.toLowerCase().includes(q);
  const go = (fn: () => void) => {
    onDone();
    requestAnimationFrame(fn);
  };
  const esc = formatAccelerator("Escape", isMac);
  return (
    <PaletteRoot
      label="Every tab"
      shouldFilter={false}
      loop
      value={selected}
      onValueChange={setSelected}
    >
      <PaletteInput
        icon={Search}
        value={query}
        onValueChange={setQuery}
        placeholder="Find a tab"
        escKeys={esc}
      />
      <PaletteList>
        {open.filter(match).length > 0 && (
          <PaletteGroup heading="Open">
            {open.filter(match).map((t) => (
              <PaletteItem
                key={t.id}
                value={`open:${t.id}`}
                selected={selected === `open:${t.id}`}
                hint={t.pinned ? "Pinned" : t.preview ? "Preview" : t.category}
                onSelect={() => go(() => selectTab(t.id))}
              >
                {t.title}
              </PaletteItem>
            ))}
          </PaletteGroup>
        )}
        {earlier.filter(match).length > 0 && (
          <PaletteGroup heading="Earlier">
            {earlier.filter(match).map((t) => (
              <PaletteItem
                key={t.id}
                value={`earlier:${t.id}`}
                selected={selected === `earlier:${t.id}`}
                icon={Clock}
                hint={t.category}
                onSelect={() => go(() => restoreEarlier(t.id))}
              >
                {t.title}
              </PaletteItem>
            ))}
          </PaletteGroup>
        )}
        {recent.filter(match).length > 0 && (
          <PaletteGroup heading="Recently closed">
            {recent.filter(match).map((t) => (
              <PaletteItem
                key={t.id}
                value={`closed:${t.id}`}
                selected={selected === `closed:${t.id}`}
                icon={RotateCcw}
                hint={t.category}
                onSelect={() =>
                  go(() => {
                    const note = M.noteOf(t.tab);
                    if (note) openNote(note, { how: "focus" });
                  })
                }
              >
                {t.title}
              </PaletteItem>
            ))}
          </PaletteGroup>
        )}
        {!q && (
          <PaletteGroup heading="Tidy">
            <PaletteItem
              value="tidy"
              selected={selected === "tidy"}
              icon={Clock}
              onSelect={() => go(tidyNow)}
            >
              Move tabs I only looked at to Earlier
            </PaletteItem>
          </PaletteGroup>
        )}
      </PaletteList>
    </PaletteRoot>
  );
}

/** Desks (experimental): the desk you are on, and the others. */
function DeskButton() {
  const desks = useTabs((s) => s.desks);
  const current = useTabs((s) => M.deskOf(s));
  const [renaming, setRenaming] = useState(false);
  const keys = { add: useShortcut("desk.new"), next: useShortcut("desk.next") };
  return (
    <Popover open={renaming} onOpenChange={setRenaming}>
      <Menu>
        <PopoverAnchor asChild>
          <MenuTrigger asChild>
            <button type="button" className="nt-tabbar-desk" aria-label={`Desk: ${current.name}`}>
              <LayoutGrid size={13} strokeWidth={1.9} aria-hidden="true" />
              <span>{current.name}</span>
            </button>
          </MenuTrigger>
        </PopoverAnchor>
        <MenuContent side="top" align="end">
          <MenuLabel>Desks</MenuLabel>
          {desks.map((d) => (
            <MenuItem
              key={d.id}
              icon={d.id === current.id ? Check : undefined}
              onSelect={() => switchDesk(d.id)}
            >
              {d.name} <span className="nt-tab-menu-hint">{plural(d.tabs.length, "tab")}</span>
            </MenuItem>
          ))}
          <MenuSeparator />
          <MenuItem icon={Plus} shortcut={keys.add} onSelect={() => newDesk()}>
            New desk
          </MenuItem>
          <MenuItem
            icon={ArrowRight}
            shortcut={keys.next}
            disabled={desks.length < 2}
            onSelect={() => cycleDesk(1)}
          >
            Next desk
          </MenuItem>
          <MenuItem icon={Pencil} onSelect={() => requestAnimationFrame(() => setRenaming(true))}>
            Rename desk…
          </MenuItem>
          <MenuItem
            icon={Trash2}
            danger
            disabled={desks.length < 2}
            onSelect={() => {
              const name = current.name;
              removeDesk(current.id);
              toast.info(`Removed ${name}`, {
                description: "Its tabs are in Recently closed.",
              });
            }}
          >
            Remove desk
          </MenuItem>
        </MenuContent>
      </Menu>
      <PopoverContent side="top" align="end" className="nt-desk-rename">
        <DeskRename
          initial={current.name}
          onDone={(name) => {
            if (name) renameDesk(current.id, name);
            setRenaming(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

function DeskRename({
  initial,
  onDone,
}: {
  initial: string;
  onDone: (name: string | null) => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onDone(value.trim() || null);
      }}
    >
      <Field
        ref={ref}
        size="sm"
        aria-label="Desk name"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="Research"
      />
    </form>
  );
}

// ───────── Keeping tabs in step ─────────

function useTabsHousekeeping() {
  const enabled = useTabs((s) => Boolean(s.settings?.enabled));
  const { data: notes } = useNotes();
  const recording = useRecordingState();
  const recordingId = isLive(recording) ? recording.note_id : null;
  const editing = useCilicaEditing();

  // Close tabs whose notes have gone (Trash, deleted). The first list settles the tabs remembered
  // from last time; after that only ids the list has shown before count as gone, so a note created
  // a moment ago is not closed before the list catches up.
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!notes || !enabled) return;
    const present = new Set(notes.map((n) => n.id));
    const known = seen.current;
    pruneTabs((id) => present.has(id) || (known !== null && !known.has(id)));
    seen.current = new Set([...(known ?? []), ...present]);
  }, [notes, enabled]);

  // A recording works on its note, and ties the tabs opened meanwhile to it. When it stops,
  // offer to close them (or, with desks on, keep them as a desk).
  const lastRecording = useRef<string | null>(null);
  useEffect(() => {
    setMeeting(recordingId);
    if (recordingId) touchNote(recordingId);
    const stopped = lastRecording.current;
    lastRecording.current = recordingId;
    if (!enabled || !stopped || stopped === recordingId) return;
    offerMeetingTrail(stopped);
  }, [recordingId, enabled]);

  // Nothing busy moves to Earlier.
  useEffect(() => {
    setBusyNotes(() => new Set([...(recordingId ? [recordingId] : []), ...editing]));
  }, [recordingId, editing]);

  // Cilica changed a note: mark its tab until you look.
  useEffect(() => {
    const marked = new Set<string>();
    return useCilicaActivity.subscribe((now) => {
      for (const run of Object.values(now.runs)) {
        for (const touch of run.touched) {
          const key = `${run.turnId}:${touch.noteId}`;
          if (!touch.noteId || touch.live || !EDITED.has(touch.verb) || marked.has(key)) continue;
          marked.add(key);
          markChanged(touch.noteId);
        }
      }
    });
  }, []);

  // Idle tabs move to Earlier: now, every minute, and when the window comes back.
  useEffect(() => {
    if (!enabled) return;
    tidyTabs();
    const timer = window.setInterval(() => tidyTabs(), TIDY_EVERY_MS);
    const onFocus = () => tidyTabs();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [enabled]);

  // A background tab pulses once.
  const pulse = useTabs((s) => s.pulse);
  useEffect(() => {
    if (!pulse) return;
    const timer = window.setTimeout(() => useTabs.setState({ pulse: null }), 900);
    return () => window.clearTimeout(timer);
  }, [pulse]);
}

function offerMeetingTrail(meetingNote: string) {
  const state = useTabs.getState();
  const trail = M.meetingTrail(M.deskOf(state), meetingNote);
  if (trail.length === 0) return;
  const ids = trail.map((t) => t.id);
  const count = plural(trail.length, "tab");
  if (state.settings?.desks) {
    toast.action(`${count} opened during the meeting`, {
      description: "Keep them together on a desk of their own.",
      action: { label: "Save as desk", onClick: () => saveAsDesk(ids, "Meeting") },
    });
    return;
  }
  toast.action(`${count} opened during the meeting`, {
    description: "Close them now the meeting is over?",
    action: {
      label: "Close them",
      onClick: () => {
        closeTabs(ids);
        toast.undo(`Closed ${count}`, {
          onUndo: () => {
            // These tabs, even if others closed since; last closed first, so each finds its place.
            for (const id of [...ids].reverse()) reopenTab(id);
          },
        });
      },
    },
  });
}
