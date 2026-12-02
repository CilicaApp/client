/**
 * About this note: the section at the foot of a note that says how it came to be. A written note
 * gets two cards: the headline, its sentence and a growth line you can point along to go back to
 * any sitting, then a list of rows that open. A meeting gets a sentence, its counts and who spoke
 * when. The feature (features/note/about) decides what to say; these only draw it.
 */
import { ChevronRight } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useId,
  useRef,
  useState,
} from "react";
import { reducedTransition, springs, tweens } from "@/app/motion";
import { ridgePath, smoothed } from "./aboutChart";
import { Collapse } from "./Collapse";
import { cn } from "./cn";
import { Icon } from "./Icon";
import { SkeletonText } from "./Skeleton";

/** A colour for a chart layer or legend dot: a `speaker-N` index, or quiet ink. */
export type AboutColor = number | "quiet";

const colorOf = (color: AboutColor) =>
  color === "quiet" ? "var(--ink-4)" : `var(--speaker-${Math.min(8, Math.max(1, color))})`;

// ───────── Section ─────────

/** The section itself: a heading that opens and closes what is under it. */
export function AboutSection({
  title,
  open,
  onToggle,
  children,
}: {
  title: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="nt-about" aria-label={title}>
      <button
        type="button"
        className="nt-about-toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
      >
        <Icon icon={ChevronRight} size="sm" className="nt-about-chevron" />
        {title}
      </button>
      <Collapse open={open} id={id}>
        <div className="nt-about-body">{children}</div>
      </Collapse>
    </section>
  );
}

/** The sentence at the top, in the serif. */
export function AboutSentence({ children }: { children: ReactNode }) {
  return <p className="nt-about-sentence">{children}</p>;
}

/** Shown in place of the section's contents while they load. */
export function AboutLoading() {
  return <SkeletonText lines={2} className="nt-about-loading" />;
}

// ───────── Counts ─────────

export interface AboutFact {
  value: string;
  label: string;
}

/** A row of large tabular counts, each with a small label under it. */
export function AboutFacts({ facts }: { facts: readonly AboutFact[] }) {
  return (
    <dl className="nt-about-facts">
      {facts.map((fact) => (
        <div key={fact.label} className="nt-about-fact">
          <dd>{fact.value}</dd>
          <dt>{fact.label}</dt>
        </div>
      ))}
    </dl>
  );
}

// ───────── Blocks ─────────

/** A titled part of the section: a chart, or a short list of facts. */
export function AboutBlock({
  title,
  children,
  className,
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("nt-about-block", className)}>
      <h3 className="nt-about-block-title">{title}</h3>
      {children}
    </div>
  );
}

export interface AboutLegendItem {
  label: string;
  /** What follows the label in quieter ink: a share, a count. */
  value?: string;
  color: AboutColor;
}

/** The row under a chart that names each colour. */
export function AboutLegend({ items }: { items: readonly AboutLegendItem[] }) {
  return (
    <ul className="nt-about-legend">
      {items.map((item) => (
        <li key={item.label}>
          <span
            className="nt-about-dot"
            style={{ "--c": colorOf(item.color) } as CSSProperties}
            aria-hidden
          />
          {item.label}
          {item.value && <span className="nt-about-legend-value">{item.value}</span>}
        </li>
      ))}
    </ul>
  );
}

/** One small fact: what it is, its value, and a quieter detail after it. */
export function AboutMoment({
  label,
  value,
  detail,
}: {
  label: string;
  value: ReactNode;
  detail?: ReactNode;
}) {
  return (
    <p className="nt-about-moment">
      <span className="nt-about-moment-label">{label}</span>
      <span className="nt-about-moment-value">{value}</span>
      {detail && <span className="nt-about-moment-detail">{detail}</span>}
    </p>
  );
}

/** Small captions spread under a chart, first to last. */
export function AboutCaptions({ captions }: { captions: readonly string[] }) {
  return (
    <div className="nt-about-captions" aria-hidden>
      {captions.map((caption) => (
        <span key={caption}>{caption}</span>
      ))}
    </div>
  );
}

// ───────── Who spoke when ─────────

const SPOKE_W = 600;
const SPOKE_H = 96;

export interface SpokeLayer {
  key: string;
  color: AboutColor;
  /** Speaking time in each slice of the meeting, first slice first. */
  bins: readonly number[];
}

/**
 * Who spoke when: one ridge per person in their own colour, laid over each other, whoever spoke
 * most at the back.
 */
export function SpokeChart({ layers, label }: { layers: readonly SpokeLayer[]; label: string }) {
  const tallest = Math.max(1, ...layers.flatMap((layer) => smoothed(layer.bins)));
  return (
    <svg
      className="nt-about-chart"
      viewBox={`0 0 ${SPOKE_W} ${SPOKE_H + 1}`}
      role="img"
      aria-label={label}
    >
      {layers.map((layer, i) => (
        <path
          key={layer.key}
          d={ridgePath(layer.bins, tallest, SPOKE_W, SPOKE_H)}
          className="nt-about-layer nt-about-rise"
          data-ridge
          style={{ "--c": colorOf(layer.color), "--i": i } as CSSProperties}
        />
      ))}
      <path d={`M0 ${SPOKE_H + 0.5}H${SPOKE_W}`} className="nt-about-baseline" />
    </svg>
  );
}

// ───────── When you wrote it ─────────

/** Writes per hour of the day as 24 bars, midnight first; empty hours are a faint stub. */
export function HourBars({ hours, label }: { hours: readonly number[]; label: string }) {
  const most = Math.max(1, ...hours);
  return (
    <div className="nt-about-hours-wrap">
      <div className="nt-about-hours" role="img" aria-label={label}>
        {hours.map((count, hour) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: one bar per hour of the day, in order
            key={hour}
            className="nt-about-hour"
            data-empty={count === 0 || undefined}
            style={{ "--h": count / most, "--i": hour } as CSSProperties}
          />
        ))}
      </div>
      <AboutCaptions captions={["12 am", "Noon", "11 pm"]} />
    </div>
  );
}

// ───────── Cards (written notes) ─────────

/** A raised card in the section. */
export function AboutCard({ children }: { children: ReactNode }) {
  return <div className="nt-about-card">{children}</div>;
}

/** One state the headline can show. */
export type AboutHeadlineState = { value: string; detail: string; line: ReactNode };

/**
 * The top of the section: a large value with a quieter detail beside it, and a line under them.
 * A part that changes crossfades (see Swap). `states` lists every other state it may show (each stop on the
 * growth line): they are laid out unseen in the same place, so the headline always keeps the
 * height of the tallest and nothing under it moves while you go along the line.
 */
export function AboutHeadline({
  value,
  detail,
  line,
  states = [],
}: AboutHeadlineState & { states?: AboutHeadlineState[] }) {
  const lineKey = typeof line === "string" ? line : "sentence";
  return (
    <div className="nt-about-headline">
      <div className="nt-about-stack" aria-live="polite">
        <p className="nt-about-big">
          <Swap id={value} className="nt-about-value">
            {value}
          </Swap>
          {detail && (
            <Swap id={detail} className="nt-about-value-detail">
              {detail}
            </Swap>
          )}
        </p>
        <Swap id={lineKey} className="nt-about-line" block>
          {line}
        </Swap>
      </div>
      {states.map((s, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the states, in order; only their size counts
        <div key={i} className="nt-about-stack nt-about-ghost" aria-hidden>
          <p className="nt-about-big">
            <span className="nt-about-value">{s.value}</span>
            {s.detail && <span className="nt-about-value-detail">{s.detail}</span>}
          </p>
          <p className="nt-about-line">{s.line}</p>
        </div>
      ))}
    </div>
  );
}

/**
 * Crossfades its text when `id` changes: the old fades out as the new fades in and rises a few
 * pixels into place. Both sit in one cell while they cross, so nothing around them moves.
 */
function Swap({
  id,
  className,
  block,
  children,
}: {
  id: string;
  className: string;
  block?: boolean;
  children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const Cell = block ? "div" : "span";
  return (
    <Cell className={cn("nt-about-swap", block && "nt-about-swap-block")}>
      <AnimatePresence initial={false}>
        <motion.span
          key={id}
          className={className}
          initial={{ opacity: 0, y: reduced ? 0 : 6 }}
          animate={{ opacity: 1, y: 0, transition: reduced ? reducedTransition : springs.smooth }}
          exit={{ opacity: 0, transition: reduced ? reducedTransition : tweens.exit }}
        >
          {children}
        </motion.span>
      </AnimatePresence>
    </Cell>
  );
}

/** Words in the sentence that light part of the growth line while pointed at. */
export function AboutTerm({
  active,
  onActiveChange,
  children,
}: {
  active: boolean;
  onActiveChange: (active: boolean) => void;
  children: ReactNode;
}) {
  return (
    <span
      className="nt-about-term"
      data-active={active || undefined}
      onPointerEnter={() => onActiveChange(true)}
      onPointerLeave={() => onActiveChange(false)}
    >
      {children}
    </span>
  );
}

const LINE_TOP = 8;

/**
 * A note's size as one line, a stop per sitting spaced evenly (so a week away is not a flat
 * stretch). Pointing at a stop, or moving through them with the arrow keys, makes it `active`;
 * the feature then says what that sitting did. `glow` lights the stops or the area under the line.
 */
export function GrowthLine({
  start,
  totals,
  active,
  onActive,
  glow = null,
  stopLabel,
  startLabel,
  endLabel,
  label,
}: {
  /** The size before the first stop. */
  start: number;
  /** The size after each stop, oldest first. */
  totals: readonly number[];
  active: number | null;
  onActive: (index: number | null) => void;
  glow?: "stops" | "area" | null;
  /** What each stop is, for screen readers ("Mon 3 Nov, 09:15, 412 words"). */
  stopLabel: (index: number) => string;
  startLabel: string;
  endLabel: string;
  /** What the line shows, for screen readers. */
  label: string;
}) {
  const zonesRef = useRef<HTMLFieldSetElement>(null);
  const tallest = Math.max(1, start, ...totals);
  const n = totals.length;
  const xs = [0, ...totals.map((_, i) => ((i + 1) / n) * 100)];
  const ys = [start, ...totals].map((t) => LINE_TOP + (1 - t / tallest) * (100 - LINE_TOP));
  const line = xs.map((x, i) => `${i ? "L" : "M"}${x.toFixed(2)} ${ys[i]?.toFixed(2)}`).join(" ");
  const area = `${line} L100 100 L0 100 Z`;
  const focusable = active ?? n - 1;
  // Where the marker last stood, so it fades out in place instead of jumping away.
  const [shown, setShown] = useState(n - 1);
  if (active !== null && active !== shown) setShown(active);
  const markerX = xs[Math.min(shown, n - 1) + 1] ?? 100;
  const markerY = ys[Math.min(shown, n - 1) + 1] ?? 0;

  // Pointing anywhere on the line, or dragging along it (a finger too), picks the nearest stop.
  const track = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    const at = ((e.clientX - box.left) / box.width) * 100;
    let nearest = 0;
    xs.slice(1).forEach((x, i) => {
      if (Math.abs(x - at) < Math.abs((xs[nearest + 1] ?? 0) - at)) nearest = i;
    });
    if (nearest !== active) onActive(nearest);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLFieldSetElement>) => {
    const keys: Record<string, number> = {
      ArrowLeft: -1,
      ArrowRight: 1,
      Home: -n,
      End: n,
    };
    const step = keys[e.key];
    if (step === undefined) return;
    e.preventDefault();
    const next = Math.min(n - 1, Math.max(0, (active ?? n - 1) + step));
    zonesRef.current?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
  };

  return (
    <div className="nt-about-growth" data-glow={glow ?? undefined}>
      <div
        className="nt-about-growth-plot"
        data-active={active !== null || undefined}
        style={{ "--x": `${markerX}%`, "--y": `${markerY}%` } as CSSProperties}
        onPointerMove={track}
        onPointerDown={track}
        onPointerLeave={() => onActive(null)}
        onPointerCancel={() => onActive(null)}
      >
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
          <path d={area} className="nt-about-growth-area" />
          <path d={line} className="nt-about-growth-line" />
        </svg>
        <span className="nt-about-growth-cursor" aria-hidden />
        {totals.map((_, i) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: one stop per sitting, in order
            key={i}
            className="nt-about-stop"
            style={{ left: `${xs[i + 1]}%`, top: `${ys[i + 1]}%` } as CSSProperties}
          />
        ))}
        <span className="nt-about-growth-marker" aria-hidden />
        <fieldset
          ref={zonesRef}
          className="nt-about-zones"
          aria-label={label}
          onKeyDown={onKeyDown}
        >
          {totals.map((_, i) => {
            const x = xs[i + 1] ?? 0;
            const left = i === 0 ? 0 : (x + (xs[i] ?? 0)) / 2;
            const right = i === n - 1 ? 100 : (x + (xs[i + 2] ?? 100)) / 2;
            return (
              <button
                // biome-ignore lint/suspicious/noArrayIndexKey: one stop per sitting, in order
                key={i}
                type="button"
                className="nt-about-zone"
                aria-label={stopLabel(i)}
                aria-pressed={active === i}
                tabIndex={i === focusable ? 0 : -1}
                style={{ left: `${left}%`, width: `${right - left}%` }}
                onFocus={() => onActive(i)}
                onBlur={() => onActive(null)}
              />
            );
          })}
        </fieldset>
      </div>
      <div className="nt-about-growth-axis">
        <span>{startLabel}</span>
        <span>{endLabel}</span>
      </div>
    </div>
  );
}

/** The second card: rows split by hairlines. */
export function AboutList({ children }: { children: ReactNode }) {
  return <div className="nt-about-card nt-about-list">{children}</div>;
}

/**
 * One row: a label and its value, with a quieter `detail` after it that is never cut off (a long
 * value ends in an ellipsis instead). With `children` and `onToggle` it opens to show more, its
 * chevron turning; without, it is a plain fact.
 */
export function AboutRow({
  label,
  value,
  detail,
  open = false,
  onToggle,
  children,
}: {
  label: string;
  value: string;
  detail?: string;
  open?: boolean;
  onToggle?: () => void;
  children?: ReactNode;
}) {
  const id = useId();
  const opens = !!children && !!onToggle;
  const head = (
    <>
      <span className="nt-about-row-label">{label}</span>
      <span className="nt-about-row-value">{value}</span>
      {detail && <span className="nt-about-row-detail">{detail}</span>}
      {opens && <Icon icon={ChevronRight} size="sm" className="nt-about-row-chevron" />}
    </>
  );
  return (
    <div className="nt-about-row">
      {opens ? (
        <button
          type="button"
          className="nt-about-row-head"
          aria-expanded={open}
          aria-controls={id}
          onClick={onToggle}
        >
          {head}
        </button>
      ) : (
        <div className="nt-about-row-head">{head}</div>
      )}
      {opens && (
        <Collapse open={open} id={id}>
          <div className="nt-about-row-body">{children}</div>
        </Collapse>
      )}
    </div>
  );
}

export interface AboutShareItem {
  label: string;
  /** Its part of the whole, any unit. */
  amount: number;
}

/** A thin bar split between two or three parts, labelled under each end. */
export function AboutShare({ items }: { items: readonly AboutShareItem[] }) {
  return (
    <div className="nt-about-share">
      <div className="nt-about-share-bar" aria-hidden>
        {items.map((item, i) => (
          <span
            key={item.label}
            data-part={i}
            style={{ flexGrow: Math.max(item.amount, 0) } as CSSProperties}
          />
        ))}
      </div>
      <div className="nt-about-share-labels">
        {items.map((item) => (
          <span key={item.label}>{item.label}</span>
        ))}
      </div>
    </div>
  );
}
