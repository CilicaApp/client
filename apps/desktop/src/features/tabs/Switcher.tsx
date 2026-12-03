/**
 * The tab switcher (⌃Tab; Ctrl+Tab on Windows and Linux): every open tab as a card, most recently
 * used first. Hold ⌃ and press Tab to move along, ⇧ to go back; let go of ⌃ to open the card.
 * A quick tap swaps with the tab you were in before, without showing anything. Arrows, Enter,
 * a click and Esc work too, so it also serves when opened from the narrow bar's pill.
 */
import { AudioLines, Columns2, Mic, PenLine, Pin, Search } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useMemo, useRef } from "react";
import { create } from "zustand";
import { formatAccelerator, useShortcut } from "@/app/keybinds";
import { reducedTransition, springs, tweens } from "@/app/motion";
import { isMac } from "@/app/platform";
import { useOverlays } from "@/features/shell/overlays";
import { plural, relativeDate } from "@/lib/format";
import { cn, Kbd } from "@/ui";
import * as M from "./model";
import { selectTab, useTabs } from "./store";
import { type TabView, useDescribeTabs } from "./useTabView";

/** Released sooner than this, ⌃Tab just swaps with the last tab. */
const SHOW_AFTER_MS = 140;

interface SwitcherState {
  index: number;
  /** Opened from the keyboard with a modifier held: letting go of it opens the card. */
  held: boolean;
  shown: boolean;
}

const useSwitcher = create<SwitcherState>()(() => ({ index: 0, held: false, shown: false }));

let showTimer: number | undefined;

/** ⌃Tab / ⌃⇧Tab: open the switcher on the next card, or move along while it is open. */
export function stepSwitcher(by: 1 | -1, event?: KeyboardEvent) {
  const count = M.recentOrder(M.deskOf(useTabs.getState())).length;
  if (count === 0) return;
  const overlays = useOverlays.getState();
  if (overlays.open === "switcher") {
    useSwitcher.setState((s) => ({ index: (s.index + by + count) % count, shown: true }));
    window.clearTimeout(showTimer);
    return;
  }
  const held = Boolean(event && (event.ctrlKey || event.metaKey || event.altKey));
  useSwitcher.setState({ index: (by + count) % count, held, shown: !held });
  overlays.show("switcher");
  if (held) {
    window.clearTimeout(showTimer);
    showTimer = window.setTimeout(() => useSwitcher.setState({ shown: true }), SHOW_AFTER_MS);
  }
}

/** Open the switcher to browse (the narrow bar's pill): nothing is held. */
export function showSwitcher() {
  useSwitcher.setState({ index: 0, held: false, shown: true });
  useOverlays.getState().show("switcher");
}

export function Switcher() {
  const open = useOverlays((s) => s.open === "switcher");
  return <AnimatePresence>{open && <SwitcherBody key="switcher" />}</AnimatePresence>;
}

function SwitcherBody() {
  const reduced = useReducedMotion() ?? false;
  const desk = useTabs((s) => M.deskOf(s));
  const describe = useDescribeTabs();
  const cards = useMemo(() => describe(M.recentOrder(desk)), [describe, desk]);
  const index = useSwitcher((s) => s.index);
  const held = useSwitcher((s) => s.held);
  const shown = useSwitcher((s) => s.shown);
  const listRef = useRef<HTMLDivElement>(null);
  const listKeys = useShortcut("tab.list");
  const close = () => {
    window.clearTimeout(showTimer);
    useOverlays.getState().close();
  };
  const choose = (i: number) => {
    const card = cards[i];
    close();
    if (card) selectTab(card.id);
  };

  // Letting go of the modifier opens the highlighted card.
  useEffect(() => {
    if (!held) return;
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      choose(useSwitcher.getState().index);
    };
    const onBlur = () => close();
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  });

  // Arrows, Enter and Esc.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const columns = columnsOf(listRef.current);
      const by =
        event.key === "ArrowRight"
          ? 1
          : event.key === "ArrowLeft"
            ? -1
            : event.key === "ArrowDown"
              ? columns
              : event.key === "ArrowUp"
                ? -columns
                : 0;
      if (by) {
        event.preventDefault();
        const next = Math.max(0, Math.min(cards.length - 1, useSwitcher.getState().index + by));
        useSwitcher.setState({ index: next, shown: true });
      } else if (event.key === "Enter") {
        event.preventDefault();
        choose(useSwitcher.getState().index);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  });

  // Keep the highlighted card in view.
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${index}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [index]);

  if (!shown) return null;
  const esc = formatAccelerator("Escape", isMac);
  return (
    <motion.div
      className="nt-switcher-scrim"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: tweens.base }}
      exit={{ opacity: 0, transition: tweens.exit }}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <motion.div
        role="dialog"
        aria-label="Switch tabs"
        className="nt-switcher nt-glass-strong"
        initial={{ opacity: 0, scale: reduced ? 1 : 0.97 }}
        animate={{
          opacity: 1,
          scale: 1,
          transition: reduced ? reducedTransition : springs.smooth,
        }}
        exit={{ opacity: 0, scale: reduced ? 1 : 0.98, transition: tweens.exit }}
      >
        <header className="nt-switcher-head">
          <span>{plural(cards.length, "open tab")}</span>
          <span className="nt-switcher-keys">
            {held ? (
              <>Let go to open</>
            ) : (
              <>
                <Kbd keys={formatAccelerator("Enter", isMac)} /> open · <Kbd keys={esc} /> close
              </>
            )}
          </span>
        </header>
        <div ref={listRef} className="nt-switcher-grid" role="listbox" aria-label="Open tabs">
          {cards.map((card, i) => (
            <SwitcherCard
              key={card.id}
              card={card}
              index={i}
              active={i === index}
              onHover={() => useSwitcher.setState({ index: i })}
              onChoose={() => choose(i)}
            />
          ))}
        </div>
        {desk.earlier.length > 0 && (
          <footer className="nt-switcher-foot">
            <Search size={13} strokeWidth={1.9} aria-hidden="true" />
            {plural(desk.earlier.length, "more tab")} in Earlier. <Kbd keys={listKeys} /> shows
            every tab.
          </footer>
        )}
      </motion.div>
    </motion.div>
  );
}

function SwitcherCard({
  card,
  index,
  active,
  onHover,
  onChoose,
}: {
  card: TabView;
  index: number;
  active: boolean;
  onHover: () => void;
  onChoose: () => void;
}) {
  const glyph = card.recording
    ? Mic
    : card.cilica
      ? PenLine
      : card.pinned
        ? Pin
        : card.beside
          ? Columns2
          : card.meeting
            ? AudioLines
            : null;
  const Glyph = glyph;
  return (
    <button
      type="button"
      role="option"
      aria-selected={active}
      data-index={index}
      className={cn("nt-switcher-card", active && "is-active")}
      data-recording={card.recording || undefined}
      data-cilica={card.cilica || undefined}
      onPointerMove={onHover}
      onClick={onChoose}
    >
      {active && (
        <motion.span
          layoutId="switcher-ring"
          className="nt-switcher-ring"
          transition={tweens.highlight}
          aria-hidden
        />
      )}
      <span className="nt-switcher-page" aria-hidden="true">
        <span className="nt-switcher-page-title">{card.title}</span>
        <span className="nt-switcher-page-text">
          {card.note?.snippet || (card.blank ? "Search for a note, or make one." : "")}
        </span>
      </span>
      <span className="nt-switcher-label">
        {Glyph && <Glyph size={13} strokeWidth={1.9} className="nt-switcher-glyph" />}
        <span className={cn("nt-switcher-title", card.preview && "is-preview")}>{card.title}</span>
        {card.changed && !card.cilica && (
          <span className="nt-switcher-dot" title="Changed by Cilica" />
        )}
      </span>
      <span className="nt-switcher-meta">
        {card.note ? `${card.category} · ${relativeDate(card.note.updated_at)}` : "New tab"}
      </span>
    </button>
  );
}

/** How many cards sit in a row of the grid, for ↑ and ↓. */
function columnsOf(grid: HTMLElement | null): number {
  if (!grid) return 1;
  const cards = Array.from(grid.children) as HTMLElement[];
  const top = cards[0]?.offsetTop;
  const n = cards.filter((c) => c.offsetTop === top).length;
  return Math.max(1, n);
}
