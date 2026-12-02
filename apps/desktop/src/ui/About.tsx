/**
 * About this note: the section at the foot of a note that says how it came to be. A sentence, a
 * row of counts, one layered chart with its legend, and a few small facts around it. The feature
 * (features/note/about) decides what to say; these only draw it.
 */
import { ChevronRight } from "lucide-react";
import { type CSSProperties, type ReactNode, useId } from "react";
import { type GrowthSample, growthShape, ridgePath, smoothed } from "./aboutChart";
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

/** Two blocks side by side, stacking when the column is narrow. */
export function AboutColumns({ children }: { children: ReactNode }) {
  return <div className="nt-about-columns">{children}</div>;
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

// ───────── How it grew ─────────

const GROW_W = 600;
const GROW_H = 120;

export interface GrowthMark {
  at: number;
  /** A gain is a filled dot, a cut a hollow one. */
  kind: "jump" | "cut";
}

/**
 * A note's size over its life as two stacked layers (whose words they are), with a tick on the
 * baseline for each time it was sat down to and a dot on the top edge at each marked moment.
 */
export function GrowthChart({
  samples,
  colors,
  ticks = [],
  marks = [],
  label,
}: {
  samples: readonly GrowthSample[];
  /** The lower layer's colour, then the upper one's. */
  colors: readonly [AboutColor, AboutColor];
  ticks?: readonly number[];
  marks?: readonly GrowthMark[];
  /** What the chart shows, for screen readers. */
  label: string;
}) {
  const shape = growthShape(samples, GROW_W, GROW_H);
  const end = samples[samples.length - 1];
  const last = end ? shape.place(end.at) : null;
  return (
    <svg
      className="nt-about-chart"
      viewBox={`0 -4 ${GROW_W} ${GROW_H + 10}`}
      role="img"
      aria-label={label}
    >
      <g className="nt-about-rise">
        <path
          d={shape.lowerArea}
          className="nt-about-layer"
          style={{ "--c": colorOf(colors[0]) } as CSSProperties}
        />
        {shape.upperArea && (
          <path
            d={shape.upperArea}
            className="nt-about-layer"
            style={{ "--c": colorOf(colors[1]) } as CSSProperties}
          />
        )}
        <path d={shape.outline} className="nt-about-outline" />
        {marks.map((mark) => {
          const p = shape.place(mark.at);
          return (
            <circle
              key={`${mark.kind}:${mark.at}`}
              cx={p.x}
              cy={p.y}
              r={3.5}
              className="nt-about-mark"
              data-kind={mark.kind}
            />
          );
        })}
        {last && (
          <circle cx={last.x} cy={last.y} r={3.5} className="nt-about-mark" data-kind="now" />
        )}
      </g>
      <path d={`M0 ${GROW_H + 0.5}H${GROW_W}`} className="nt-about-baseline" />
      {ticks.map((at) => {
        const x = shape.place(at).x;
        return <path key={at} d={`M${x} ${GROW_H}v5`} className="nt-about-tick" />;
      })}
    </svg>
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
