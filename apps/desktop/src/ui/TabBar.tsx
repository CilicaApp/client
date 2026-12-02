/**
 * Open notes as tabs, along the bottom of the canvas (spec › Tabs). The bar sits on the sidebar's
 * ground, so sidebar and bar read as one frame around the page. The selected tab is part of the
 * page: the page's edge turns down into it through concave fillets (Fold, tabShape.ts).
 *
 * Motion (motion.md › Tabs):
 * - Switching: the selection travels. Its leading edge moves on `springs.smooth` and its trailing
 *   edge on TRAIL (the same spring, 20% longer, no bounce), so it stretches a little in the
 *   direction of travel and settles as one piece.
 * - Hover: tabs get no wash; the selection leans 4px towards the tab you point at (`snappy`).
 * - Opening: a tab rises 6px and fades in; the tabs after it slide over (`smooth`). A tab opened
 *   in the background pulses once. Closing fades out in 120ms; while the pointer stays in the
 *   bar the other tabs hold their widths, so the next close button is under the pointer.
 * - Dragging: the tab follows the pointer 1:1 on a raised card and the others slide out of its
 *   way (`snappy`). Lifted 38px up into the page, it offers to open beside.
 * - Peek: resting on a tab for 550ms raises a preview card 6px (`snappy`); moving along the bar
 *   swaps it with no delay.
 * Reduce motion: the selection jumps and every move is a 120ms crossfade.
 */

import type { LucideIcon } from "lucide-react";
import { AudioLines, Columns2, House, Mic, PenLine, Pin, X } from "lucide-react";
import {
  AnimatePresence,
  animate,
  motion,
  useMotionValue,
  useReducedMotion,
  useTransform,
} from "motion/react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { reducedTransition, springs, tweens } from "@/app/motion";
import { cn } from "./cn";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "./Menu";
import { TAB_RADII, tabGround, tabOutline } from "./tabShape";

/** Height of the bar below the page's edge, and how far the selected tab reaches into it. */
export const TAB_BAR_HEIGHT = 44;
const TAB_DEPTH = 36;
/** How far the selection leans towards a hovered tab. */
const LEAN = 4;
/** How far a tab must be lifted into the page to open beside. */
const LIFT = 38;
/** Below this width the bar folds into one pill. */
const COMPACT_BELOW = 420;
const PEEK_DELAY = 550;
/** The trailing edge of a moving selection: `smooth`, a little longer and without bounce. */
const TRAIL = { ...springs.smooth, visualDuration: springs.smooth.visualDuration * 1.2, bounce: 0 };

export interface TabBarItem {
  id: string;
  title: string;
  /** Shown after the title in ink-3 when two tabs share a title (the category). */
  hint?: string;
  /** A New tab, before anything is open in it. */
  blank?: boolean;
  /** Borrowed by the next note you look at: the title is set in italics. */
  preview?: boolean;
  pinned?: boolean;
  /** Being recorded: a red microphone. */
  recording?: boolean;
  /** Cilica is editing the note right now: its pen writes and the title shimmers. */
  cilica?: boolean;
  /** Cilica changed it since you last looked: the close button becomes a blue dot. */
  changed?: boolean;
  /** Shown beside the selected tab. */
  beside?: boolean;
  /** Opened during a recording. */
  meeting?: boolean;
  /** Just opened in the background: pulses once. */
  pulse?: boolean;
  /** Read out with the title ("kept, changed by Cilica"). */
  description?: string;
}

export interface TabBarProps {
  tabs: readonly TabBarItem[];
  /** The selected tab on screen, "home", or null when the canvas shows something else. */
  activeId: string | "home" | null;
  onHome: () => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  /** Double-click: keep a preview tab. */
  onKeep?: (id: string) => void;
  /** Dropped at `index` in the bar after a drag. */
  onMove?: (id: string, index: number) => void;
  /** Lifted into the page and let go: open it beside. */
  onLift?: (id: string) => void;
  /** Lifting starts or stops (the canvas shows where it will go). */
  onLifting?: (id: string | null) => void;
  /** Keyboard: move the focused tab one place. */
  onNudge?: (id: string, by: -1 | 1) => void;
  /** The context menu's items for a tab. */
  menu?: (id: string) => ReactNode;
  /** The card shown when you rest on a tab, or null for none. */
  peek?: (id: string) => ReactNode;
  /** The narrow bar's pill was clicked (open the switcher). */
  onCompact?: () => void;
  /** The tools at the end of the bar (Earlier, every tab, desks). */
  tools?: ReactNode;
  homeLabel?: string;
  className?: string;
}

export function TabBar({
  tabs,
  activeId,
  onHome,
  onSelect,
  onClose,
  onKeep,
  onMove,
  onLift,
  onLifting,
  onNudge,
  menu,
  peek,
  onCompact,
  tools,
  homeLabel = "Home",
  className,
}: TabBarProps) {
  const reduced = useReducedMotion() ?? false;
  const barRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const items = useRef(new Map<string, HTMLDivElement>());
  const [hovered, setHovered] = useState<string | null>(null);
  const [width, setWidth] = useState(0);
  const [scroll, setScroll] = useState({ left: 0, overflow: false, atStart: true, atEnd: true });
  // Widths held after closing a tab with the pointer, until the pointer leaves the bar.
  const [held, setHeld] = useState<Map<string, number> | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [peeking, setPeeking] = useState<{ id: string; rect: DOMRect } | null>(null);
  const peekTimer = useRef<number | undefined>(undefined);
  const compact = width > 0 && width < COMPACT_BELOW;

  // ── The ground: one path with the page and the selected tab cut out ──
  const w = useMotionValue(0);
  const left = useMotionValue(0);
  const right = useMotionValue(0);
  const depth = useMotionValue(0);
  const shape = ([width = 0, l = 0, r = 0, d = 0]: number[]) => ({
    width,
    left: l,
    right: r,
    depth: d,
  });
  const ground = useTransform([w, left, right, depth], (v: number[]) =>
    tabGround(shape(v), TAB_BAR_HEIGHT),
  );
  const edge = useTransform([w, left, right, depth], (v: number[]) => tabOutline(shape(v)));
  const previousActive = useRef<string | null>(null);
  const previousScroll = useRef(0);

  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const measure = () => {
      setWidth(el.offsetWidth);
      w.set(el.offsetWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [w]);

  const measureScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    setScroll({
      left: el.scrollLeft,
      overflow: max > 1,
      atStart: el.scrollLeft <= 1,
      atEnd: el.scrollLeft >= max - 1,
    });
  }, []);

  const order = tabs.map((t) => t.id).join("|");
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when the tabs reflow
  useLayoutEffect(measureScroll, [order, width, measureScroll, held]);

  /**
   * A tab's edges in the bar's coordinates, from where layout puts it (not where a slide has got
   * to), so the selection springs to where the tab is going. The scroller scrolls.
   */
  const edgesOf = useCallback((id: string, dragX = 0): [number, number] | null => {
    const el = items.current.get(id);
    const scroller = scrollRef.current;
    if (!el) return null;
    const inScroller = scroller !== null && el.offsetParent === scroller;
    const left =
      (inScroller ? scroller.offsetLeft - scroller.scrollLeft : 0) + el.offsetLeft + dragX;
    return [left, left + el.offsetWidth];
  }, []);
  // Bumped when a closed tab has finished leaving, so the others' new places are measured.
  const [settled, setSettled] = useState(0);

  // The selected tab stays in view.
  useEffect(() => {
    if (!activeId || activeId === "home") return;
    const el = items.current.get(activeId);
    el?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
      behavior: reduced ? "auto" : "smooth",
    });
  }, [activeId, reduced]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when tabs reflow (order, width, scroll)
  useLayoutEffect(() => {
    const active = compact ? null : activeId;
    const edges = active ? edgesOf(active, drag?.id === active ? drag.x : 0) : null;
    const switched = previousActive.current !== active;
    previousActive.current = active;
    const scrolled = previousScroll.current !== scroll.left;
    previousScroll.current = scroll.left;
    // The selection hides under the fade at the edge it scrolled past.
    const visible = edges && edges[1] > 0 && edges[0] < width;

    if (!edges || !visible) {
      // Nothing selected: the tab draws back up into the page where it was.
      const middle = (left.get() + right.get()) / 2;
      run(left, middle, springs.smooth, reduced);
      run(right, middle, springs.smooth, reduced);
      run(depth, 0, springs.smooth, reduced);
      return;
    }

    let [a, b] = edges;
    const lean = hovered && hovered !== active && !drag ? edgesOf(hovered) : null;
    if (lean) {
      if (lean[0] > a) b += LEAN;
      else a = Math.max(0, a - LEAN);
    }

    if (reduced) {
      left.jump(a);
      right.jump(b);
      depth.jump(TAB_DEPTH);
      return;
    }
    if (depth.get() < 1) {
      // Coming out of the page: grow from the tab's middle.
      const middle = (a + b) / 2;
      left.jump(middle);
      right.jump(middle);
      run(left, a, springs.smooth, false);
      run(right, b, springs.smooth, false);
      run(depth, TAB_DEPTH, springs.smooth, false);
      return;
    }
    if (!switched) {
      // Leaning, following a reflow, a scroll or a drag: snappy and together.
      if (drag?.id === active || scrolled) {
        left.jump(a);
        right.jump(b);
      } else {
        run(left, a, springs.snappy, false);
        run(right, b, springs.snappy, false);
      }
      run(depth, TAB_DEPTH, springs.snappy, false);
      return;
    }
    // Travelling: the leading edge goes first, the trailing edge follows.
    const movingRight = a > left.get();
    run(left, a, movingRight ? TRAIL : springs.smooth, false);
    run(right, b, movingRight ? springs.smooth : TRAIL, false);
    run(depth, TAB_DEPTH, springs.smooth, false);
  }, [
    activeId,
    hovered,
    order,
    width,
    reduced,
    scroll.left,
    held,
    drag?.x,
    drag?.order,
    compact,
    settled,
  ]);

  // ── Peek ──
  const startPeek = (id: string) => {
    window.clearTimeout(peekTimer.current);
    if (!peek || drag) return;
    const show = () => {
      const el = items.current.get(id);
      if (el) setPeeking({ id, rect: el.getBoundingClientRect() });
    };
    // Already peeking: move straight to the next tab.
    if (peeking) show();
    else peekTimer.current = window.setTimeout(show, PEEK_DELAY);
  };
  const stopPeek = useCallback(() => {
    window.clearTimeout(peekTimer.current);
    setPeeking(null);
  }, []);
  useEffect(() => () => window.clearTimeout(peekTimer.current), []);

  // ── Closing with the pointer holds the widths ──
  const closeWithPointer = (id: string) => {
    const widths = new Map<string, number>();
    for (const [key, el] of items.current) widths.set(key, el.getBoundingClientRect().width);
    setHeld(widths);
    stopPeek();
    onClose(id);
  };

  // ── Dragging ──
  const pending = useRef<{
    id: string;
    x: number;
    y: number;
    grab: number;
    pointer: number;
  } | null>(null);
  const shown = drag?.order ?? tabs.map((t) => t.id);

  const onTabPointerDown = (event: PointerEvent<HTMLDivElement>, id: string) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest(".nt-tab-close")) return;
    const el = items.current.get(id);
    if (!el) return;
    pending.current = {
      id,
      x: event.clientX,
      y: event.clientY,
      grab: event.clientX - el.getBoundingClientRect().left,
      pointer: event.pointerId,
    };
  };

  useEffect(() => {
    const move = (event: globalThis.PointerEvent) => {
      const start = pending.current;
      if (!start) return;
      if (!drag) {
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 5) return;
        stopPeek();
        setDrag({
          id: start.id,
          order: tabs.map((t) => t.id),
          x: 0,
          lifted: false,
          grab: start.grab,
        });
        return;
      }
      const bar = barRef.current;
      const scroller = scrollRef.current;
      if (!bar || !scroller) return;
      const barRect = bar.getBoundingClientRect();
      const lifted = Boolean(onLift) && event.clientY < barRect.top - LIFT;
      // Where the dragged tab's left edge wants to be, in the scroller's content.
      const want =
        event.clientX - scroller.getBoundingClientRect().left + scroller.scrollLeft - drag.grab;
      const others = drag.order.filter((id) => id !== drag.id);
      const pinned = tabs.find((t) => t.id === drag.id)?.pinned ?? false;
      const pinnedCount = tabs.filter((t) => t.pinned && t.id !== drag.id).length;
      let index = 0;
      for (const id of others) {
        const el = items.current.get(id);
        if (!el) continue;
        if (
          want >
          el.offsetLeft + el.offsetWidth / 2 - (items.current.get(drag.id)?.offsetWidth ?? 0) / 2
        )
          index++;
      }
      index = pinned ? Math.min(index, pinnedCount) : Math.max(index, pinnedCount);
      const order = [...others.slice(0, index), drag.id, ...others.slice(index)];
      const self = items.current.get(drag.id);
      const natural = self ? self.offsetLeft : 0;
      if (lifted !== drag.lifted) onLifting?.(lifted ? drag.id : null);
      setDrag({ ...drag, order, x: want - natural, lifted });
    };
    const up = () => {
      const start = pending.current;
      pending.current = null;
      if (!drag || !start) return;
      const finished = drag;
      setDrag(null);
      onLifting?.(null);
      if (finished.lifted) {
        onLift?.(finished.id);
        return;
      }
      const index = finished.order.indexOf(finished.id);
      if (index !== tabs.findIndex((t) => t.id === finished.id)) onMove?.(finished.id, index);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [drag, tabs, onLift, onLifting, onMove, stopPeek]);

  // ── Keyboard: one tab stop, arrows move, Delete closes, ⌥←/→ moves the tab ──
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(
      barRef.current?.querySelectorAll<HTMLButtonElement>("[role=tab]") ?? [],
    );
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const id = buttons[at]?.dataset.tabId;
    if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight") && id) {
      event.preventDefault();
      onNudge?.(id, event.key === "ArrowLeft" ? -1 : 1);
      requestAnimationFrame(() =>
        items.current.get(id)?.querySelector<HTMLElement>("[role=tab]")?.focus(),
      );
      return;
    }
    if ((event.key === "Delete" || event.key === "Backspace") && id) {
      event.preventDefault();
      onClose(id);
      requestAnimationFrame(() => (buttons[at + 1] ?? buttons[at - 1])?.focus());
      return;
    }
    const to =
      event.key === "ArrowRight"
        ? at + 1
        : event.key === "ArrowLeft"
          ? at - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? buttons.length - 1
              : null;
    if (to === null) return;
    event.preventDefault();
    buttons[Math.max(0, Math.min(buttons.length - 1, to))]?.focus();
  };

  // Wheel scrolls the bar sideways.
  const onWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    el.scrollLeft += event.deltaY;
  };

  const byId = new Map(tabs.map((t) => [t.id, t]));
  const activeTab = activeId && activeId !== "home" ? byId.get(activeId) : undefined;
  const tabStop = activeId ?? "home";

  return (
    <motion.div
      ref={barRef}
      className={cn("nt-tabbar", className)}
      data-dragging={drag ? "" : undefined}
      // Agreed exception to "transform and opacity only" (motion.md): the canvas above must
      // grow into the space the bar leaves, which a transform can't do.
      initial={{ height: 0 }}
      animate={{ height: TAB_BAR_HEIGHT, transition: reduced ? { duration: 0 } : springs.smooth }}
      exit={{ height: 0, transition: reduced ? { duration: 0 } : springs.smooth }}
      onPointerLeave={() => {
        setHovered(null);
        setHeld(null);
        stopPeek();
      }}
    >
      <svg
        className="nt-tabbar-ground"
        aria-hidden="true"
        width={width}
        height={TAB_RADII.strip + TAB_BAR_HEIGHT}
      >
        <motion.path className="nt-tabbar-fill" d={ground} fillRule="evenodd" />
        <motion.path className="nt-tabbar-edge" d={edge} />
      </svg>
      {compact ? (
        <div className="nt-tabbar-row">
          <button
            type="button"
            className="nt-tabbar-pill"
            onClick={onCompact}
            aria-label={`${activeTab?.title ?? homeLabel}, ${tabs.length} tabs open. Show every tab`}
          >
            <span className="nt-tab-title">{activeTab?.title ?? homeLabel}</span>
            <span className="nt-tabbar-pill-count">{tabs.length}</span>
          </button>
          <div className="nt-tabbar-tools">{tools}</div>
        </div>
      ) : (
        <div
          className="nt-tabbar-row"
          role="tablist"
          aria-label="Open notes"
          aria-orientation="horizontal"
          onKeyDown={onKeyDown}
        >
          <div
            ref={(el) => {
              if (el) items.current.set("home", el);
              else items.current.delete("home");
            }}
            className="nt-tab nt-tab-home"
            data-active={activeId === "home" || undefined}
            onPointerEnter={() => setHovered("home")}
          >
            <button
              type="button"
              role="tab"
              data-tab-id="home"
              aria-selected={activeId === "home"}
              aria-label={homeLabel}
              title={homeLabel}
              tabIndex={tabStop === "home" ? 0 : -1}
              className="nt-tab-button"
              onClick={onHome}
            >
              <House size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
          <div
            ref={scrollRef}
            className="nt-tabbar-scroll"
            data-fade-start={scroll.overflow && !scroll.atStart ? "" : undefined}
            data-fade-end={scroll.overflow && !scroll.atEnd ? "" : undefined}
            onScroll={measureScroll}
            onWheel={onWheel}
          >
            <AnimatePresence initial={false} onExitComplete={() => setSettled((n) => n + 1)}>
              {shown.map((id) => {
                const tab = byId.get(id);
                if (!tab) return null;
                const active = id === activeId;
                const dragging = drag?.id === id;
                const width = held?.get(id);
                const inside = (
                  <div className="nt-tab-hit">
                    <button
                      type="button"
                      role="tab"
                      data-tab-id={id}
                      aria-selected={active}
                      aria-label={tab.description ? `${tab.title}, ${tab.description}` : tab.title}
                      tabIndex={tabStop === id ? 0 : -1}
                      className="nt-tab-button"
                      onClick={() => {
                        stopPeek();
                        onSelect(id);
                      }}
                      onDoubleClick={() => onKeep?.(id)}
                    >
                      <TabGlyph tab={tab} />
                      <span className="nt-tab-title">
                        <span className="nt-tab-name">{tab.title}</span>
                        {tab.hint && <span className="nt-tab-hint">{tab.hint}</span>}
                      </span>
                    </button>
                    {!tab.pinned && (
                      <button
                        type="button"
                        className="nt-tab-close"
                        aria-label={`Close ${tab.title}`}
                        tabIndex={-1}
                        onClick={() => closeWithPointer(id)}
                      >
                        <X size={12} strokeWidth={2.2} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                );
                // The animated tab is the presence's direct child, so a closed tab finishes leaving.
                return (
                  <motion.div
                    key={id}
                    ref={(el: HTMLDivElement | null) => {
                      if (el) items.current.set(id, el);
                      else items.current.delete(id);
                    }}
                    layout={dragging || reduced ? false : "position"}
                    className="nt-tab"
                    data-active={active || undefined}
                    data-preview={tab.preview || undefined}
                    data-pinned={tab.pinned || undefined}
                    data-changed={tab.changed || undefined}
                    data-cilica={tab.cilica || undefined}
                    data-dragging={dragging || undefined}
                    data-lifted={(dragging && drag?.lifted) || undefined}
                    data-pulse={tab.pulse || undefined}
                    style={{
                      ...(width ? { flex: `0 0 ${width}px` } : null),
                      ...(dragging ? { x: drag?.x ?? 0, zIndex: 3 } : null),
                    }}
                    initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }}
                    animate={{
                      opacity: 1,
                      y: 0,
                      transition: reduced ? reducedTransition : springs.smooth,
                    }}
                    exit={{ opacity: 0, transition: tweens.exit }}
                    transition={reduced ? reducedTransition : springs.snappy}
                    onPointerEnter={() => {
                      setHovered(id);
                      startPeek(id);
                    }}
                    onPointerDown={(event: PointerEvent<HTMLDivElement>) =>
                      onTabPointerDown(event, id)
                    }
                    onMouseDown={(event: MouseEvent) => {
                      // Middle-click closes; stop the browser's autoscroll.
                      if (event.button === 1) event.preventDefault();
                    }}
                    onAuxClick={(event: MouseEvent) => {
                      if (event.button === 1 && !tab.pinned) closeWithPointer(id);
                    }}
                  >
                    {menu ? (
                      <ContextMenu>
                        <ContextMenuTrigger asChild>{inside}</ContextMenuTrigger>
                        <ContextMenuContent>{menu(id)}</ContextMenuContent>
                      </ContextMenu>
                    ) : (
                      inside
                    )}
                  </motion.div>
                );
              })}
            </AnimatePresence>
          </div>
          <div className="nt-tabbar-tools">{tools}</div>
        </div>
      )}
      {peek &&
        createPortal(
          <AnimatePresence>
            {peeking && byId.has(peeking.id) && !drag && (
              <PeekCard key="peek" rect={peeking.rect} reduced={reduced}>
                {peek(peeking.id)}
              </PeekCard>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </motion.div>
  );
}

interface Drag {
  id: string;
  order: string[];
  /** Offset from where the order puts the tab, px. */
  x: number;
  /** Raised into the page far enough to open beside. */
  lifted: boolean;
  /** Where on the tab it was grabbed, px from its left edge. */
  grab: number;
}

/** The leading slot carries at most one glyph: recording, Cilica, pinned, beside, meeting. */
function TabGlyph({ tab }: { tab: TabBarItem }) {
  let glyph: { icon: LucideIcon; className: string; label: string } | null = null;
  if (tab.recording) glyph = { icon: Mic, className: "nt-tab-glyph-rec", label: "Recording" };
  else if (tab.cilica)
    glyph = { icon: PenLine, className: "nt-tab-glyph-cilica", label: "Cilica is editing" };
  else if (tab.pinned) glyph = { icon: Pin, className: "nt-tab-glyph-pin", label: "Pinned" };
  else if (tab.beside) glyph = { icon: Columns2, className: "", label: "Open beside" };
  else if (tab.meeting)
    glyph = { icon: AudioLines, className: "", label: "Opened during a meeting" };
  if (!glyph) return null;
  const Glyph = glyph.icon;
  return (
    <span className={cn("nt-tab-glyph", glyph.className)} title={glyph.label}>
      <Glyph size={14} strokeWidth={1.9} aria-hidden="true" />
    </span>
  );
}

function PeekCard({
  rect,
  reduced,
  children,
}: {
  rect: DOMRect;
  reduced: boolean;
  children: ReactNode;
}) {
  const width = 300;
  const left = Math.max(
    8,
    Math.min(window.innerWidth - width - 8, rect.left + rect.width / 2 - width / 2),
  );
  return (
    <motion.div
      className="nt-tab-peek nt-glass-strong"
      role="tooltip"
      style={{ left, bottom: window.innerHeight - rect.top + 10, width }}
      initial={{ opacity: 0, y: reduced ? 0 : 6 }}
      animate={{ opacity: 1, y: 0, transition: reduced ? reducedTransition : springs.snappy }}
      exit={{ opacity: 0, transition: tweens.exit }}
    >
      {children}
    </motion.div>
  );
}

type Spring = (typeof springs)[keyof typeof springs] | typeof TRAIL;

function run(
  value: ReturnType<typeof useMotionValue<number>>,
  to: number,
  spring: Spring,
  reduced: boolean,
) {
  if (Math.abs(value.get() - to) < 0.01) return;
  if (reduced) value.jump(to);
  else animate(value, to, spring);
}

/** Move keyboard focus to the bar's selected tab (⌃F6). */
export function focusTabBar(): boolean {
  const tab = document.querySelector<HTMLElement>('.nt-tabbar [role="tab"][tabindex="0"]');
  tab?.focus();
  return Boolean(tab);
}
