/**
 * Settings › Account and sync, before and while sync is set up. Choosing a place: what a server
 * adds two by two in one card, the places drawn as pixel illustrations with what the picked one
 * needs in a card under them, and the work the app does in a card beside a loader. Setting up: the
 * steps down a hairline rail with an icon for each, the open one with its heading and what it
 * needs, finished ones folded to a line with a tick, later ones a quiet line; plan cards side by
 * side, and rows that open what a choice needs under them. Icons appear only at text size, never
 * in tiles. Presentational only; the account feature owns the steps and the flow.
 */
import { Check, LockKeyhole, type LucideIcon } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { reducedTransition, springs, tweens } from "@/app/motion";
import { Collapse } from "./Collapse";
import { DrawnCheck, Icon } from "./Icon";
import { PixelArt, type PixelArtName } from "./PixelArt";
import { SettingsCard } from "./Settings";

/** Arrow keys move between the radios in a group and pick the one they land on. */
function moveBetweenRadios(e: KeyboardEvent<HTMLElement>) {
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
  if (!step) return;
  const radios = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
  const at = radios.indexOf(document.activeElement as HTMLElement);
  if (at === -1) return;
  e.preventDefault();
  const next = radios[(at + step + radios.length) % radios.length];
  next?.focus();
  next?.click();
}

// ───────── Steps down a rail ─────────

/** The line above the steps: a way out on the left, what's being set up on the right. */
export function WalkBar({ leading, caption }: { leading?: ReactNode; caption?: ReactNode }) {
  return (
    <div className="nt-walk-bar">
      {leading}
      {caption && <span className="nt-walk-caption">{caption}</span>}
    </div>
  );
}

/** The steps, one under another on a hairline rail. */
export function WalkRail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ol className="nt-rail" aria-label={label}>
      {children}
    </ol>
  );
}

export type WalkStepState = "done" | "now" | "later";

/**
 * One step on the rail, its icon as the node. The open step (`now`) shows its children: a
 * WalkHead and what the step needs. A finished one folds to one line, its node a tick that draws
 * itself; a later one is one quiet line with a hint of what it will ask.
 */
export function WalkRailStep({
  icon,
  state,
  title,
  hint,
  children,
}: {
  icon: LucideIcon;
  state: WalkStepState;
  /** The folded line: what was done, or what comes. */
  title: string;
  hint?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li
      className="nt-rail-step"
      data-state={state}
      aria-current={state === "now" ? "step" : undefined}
    >
      <span className="nt-rail-node" aria-hidden>
        {state === "done" ? <DrawnCheck /> : <Icon icon={icon} />}
      </span>
      <div className="nt-rail-main">
        {state === "now" ? (
          children
        ) : (
          <p className="nt-rail-line">
            {title}
            {hint && <small>{hint}</small>}
            {state === "done" && <span className="nt-sr-only">, done</span>}
          </p>
        )}
      </div>
    </li>
  );
}

// ───────── Steps ─────────

/**
 * The step on screen. When `step` changes the old one fades out and the new one slides in from
 * the side it's heading (`direction`). Reduce motion: a crossfade.
 */
export function WalkSteps({
  step,
  direction,
  children,
}: {
  step: string;
  direction: 1 | -1;
  children: ReactNode;
}) {
  const reduced = useReducedMotion() ?? false;
  const x = reduced ? 0 : 24 * direction;
  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={step}
        className="nt-walk-step"
        initial={{ opacity: 0, x }}
        animate={{ opacity: 1, x: 0, transition: reduced ? reducedTransition : springs.smooth }}
        exit={{ opacity: 0, x: -x / 2, transition: reduced ? reducedTransition : tweens.exit }}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
}

/** A step's heading: where it is ("Step 2 of 4"), its title and what it does. */
export function WalkHead({
  count,
  title,
  description,
  id,
}: {
  count?: string;
  title: ReactNode;
  description?: ReactNode;
  id?: string;
}) {
  // A new step replaces the control that was pressed, so focus would fall to the page: put it on
  // the step's heading instead, so a keyboard or screen reader carries on from there
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  }, []);
  return (
    <header className="nt-walk-head">
      {count && <p className="nt-walk-count">{count}</p>}
      <h2 id={id} ref={heading} tabIndex={-1}>
        {title}
      </h2>
      {description && <p className="nt-walk-lead">{description}</p>}
    </header>
  );
}

/** The step's last line: a note on the left, its actions on the right. */
export function WalkActions({ note, children }: { note?: ReactNode; children: ReactNode }) {
  return (
    <div className="nt-walk-actions">
      <span className="nt-walk-note">{note}</span>
      {children}
    </div>
  );
}

/** A large count during a long step ("128 items so far"), rolling as it grows. */
export function WalkCount({ value, unit }: { value: ReactNode; unit: string }) {
  return (
    <span className="nt-walk-count-big">
      {value}
      <small>{unit}</small>
    </span>
  );
}

/**
 * Work the app does on its own, in a card: a pixel illustration or loader beside a line that says
 * what (in shimmer while it works, or a count), anything that tracks it (a progress bar), and a
 * quieter line under it. Also says where things stand ("Your notes are on this Mac only") with a
 * chip at the end.
 */
export function ArtCard({
  art,
  title,
  description,
  trailing,
  live = false,
  children,
}: {
  art: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  /** A chip at the end. */
  trailing?: ReactNode;
  /** The title changes as the work goes; screen readers hear it. */
  live?: boolean;
  /** Between the title and the description: a progress bar, a problem. */
  children?: ReactNode;
}) {
  return (
    <div className="nt-card nt-art-card">
      {art}
      <div className="nt-art-card-text">
        <div className="nt-art-card-title" aria-live={live ? "polite" : undefined}>
          {title}
        </div>
        {children}
        {description && <div className="nt-settings-desc">{description}</div>}
      </div>
      {trailing}
    </div>
  );
}

// ───────── What it adds ─────────

/** What a choice adds, two by two in one card split by hairlines: an icon, a title, a line. */
export function GainGrid({
  items,
}: {
  items: readonly { icon: LucideIcon; title: string; text: string }[];
}) {
  return (
    <ul className="nt-card nt-gains">
      {items.map((item) => (
        <li key={item.title}>
          <Icon icon={item.icon} />
          <span>
            <strong>{item.title}</strong>
            <span>{item.text}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

// ───────── Where ─────────

export function PlaceChoices({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="nt-places" role="radiogroup" aria-label={label} onKeyDown={moveBetweenRadios}>
      {children}
    </div>
  );
}

/**
 * A place your notes could live, drawn as a pixel illustration in a well above its name, a line
 * about it and a quiet price or limit. The picked one is ringed with a tick, and its picture lifts
 * and comes to full strength.
 */
export function PlaceChoice({
  title,
  description,
  meta,
  art,
  checked,
  onSelect,
}: {
  title: string;
  description: string;
  /** "From $4.65 a month", "Free for up to 10 people". */
  meta?: string;
  art: PixelArtName;
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a styled button keeps the design-system look and focus ring
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      tabIndex={checked ? 0 : -1}
      className="nt-place"
      onClick={onSelect}
    >
      <span className="nt-place-preview" aria-hidden>
        <PixelArt name={art} />
      </span>
      <span className="nt-place-text">
        <strong>{title}</strong>
        <span>{description}</span>
        {meta && <span className="nt-place-meta">{meta}</span>}
      </span>
      <span className="nt-place-tick" aria-hidden>
        <Icon icon={Check} size="sm" />
      </span>
    </button>
  );
}

/** What the picked place needs (Sign in, a server's address) in a card under the places. */
export function PlacePanel({ footer, children }: { footer?: ReactNode; children: ReactNode }) {
  return (
    <div className="nt-place-panel">
      <SettingsCard>{children}</SettingsCard>
      {footer && <p className="nt-settings-foot">{footer}</p>}
    </div>
  );
}

/** A server's address as a quiet pill: where signing in goes. */
export function AddressPill({ children }: { children: ReactNode }) {
  return (
    <span className="nt-address-pill">
      <Icon icon={LockKeyhole} size="sm" />
      {children}
    </span>
  );
}

// ───────── Plans ─────────

export function PlanOptions({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div
      className="nt-plan-options"
      role="radiogroup"
      aria-label={label}
      onKeyDown={moveBetweenRadios}
    >
      {children}
    </div>
  );
}

/** One plan as a card beside the others: name, who it's for, price, what it includes. */
export function PlanOption({
  name,
  tag,
  price,
  per,
  description,
  lead,
  items,
  checked,
  onSelect,
}: {
  name: string;
  tag?: string;
  price: string;
  per?: string;
  description: string;
  /** "Everything in Cilica, plus" over the list. */
  lead?: string;
  items: readonly string[];
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a styled button keeps the design-system look and focus ring
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      tabIndex={checked ? 0 : -1}
      className="nt-plan-option"
      onClick={onSelect}
    >
      <span className="nt-plan-option-top">
        <strong>{name}</strong>
        {tag && <span className="nt-chip">{tag}</span>}
        <span className="nt-radio-dot" aria-hidden />
      </span>
      <span className="nt-plan-option-price">
        <strong>{price}</strong>
        {per && <span>{per}</span>}
      </span>
      <span className="nt-plan-option-desc">{description}</span>
      <span className="nt-plan-option-list">
        {lead && <span className="nt-plan-option-lead">{lead}</span>}
        {items.map((item) => (
          <span key={item}>
            <Icon icon={Check} size="sm" />
            {item}
          </span>
        ))}
      </span>
    </button>
  );
}

// ───────── Rows that open ─────────

export function ChoiceRows({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="radiogroup" aria-label={label} onKeyDown={moveBetweenRadios}>
      {children}
    </div>
  );
}

/**
 * A settings row that's one of a few choices: a radio, its label and description, and under it
 * what the choice needs (a button, a code, a field), opening when it's picked.
 */
export function ChoiceRow({
  label,
  tag,
  description,
  checked,
  onSelect,
  disabled = false,
  children,
}: {
  label: string;
  tag?: string;
  description?: ReactNode;
  checked: boolean;
  onSelect: () => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="nt-settings-row nt-choice-row" data-checked={checked ? "" : undefined}>
      {/* biome-ignore lint/a11y/useSemanticElements: a styled button keeps the settings-row look */}
      <button
        type="button"
        role="radio"
        aria-checked={checked}
        tabIndex={checked ? 0 : -1}
        disabled={disabled}
        className="nt-choice-row-head"
        onClick={onSelect}
      >
        <span className="nt-radio-dot" aria-hidden />
        <span className="nt-settings-text">
          <span className="nt-settings-label nt-settings-label-chips">
            {label}
            {tag && <span className="nt-chip">{tag}</span>}
          </span>
          {description && <span className="nt-settings-desc">{description}</span>}
        </span>
      </button>
      {children && (
        <Collapse open={checked}>
          <div className="nt-choice-row-body">{children}</div>
        </Collapse>
      )}
    </div>
  );
}
