/**
 * A settings page that walks through a few steps (Settings › Account and sync, setting up sync): a
 * line per step across the top, one step on screen that slides in from the side it's heading, and
 * the choices the steps are made of. Large choices drawn as the place they lead to, plan cards side
 * by side, and rows that open what a choice needs under them. No icons in tiles: icons appear only
 * at text size. Presentational only; the account feature owns the steps and the flow.
 */
import { Check, Globe, Laptop, Lock, Monitor } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { reducedTransition, springs, tweens } from "@/app/motion";
import { Collapse } from "./Collapse";
import { cn } from "./cn";
import { Icon } from "./Icon";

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

// ───────── Progress ─────────

export type WalkLineState = "done" | "now" | "later";

/**
 * A line per step. Done lines are full with a tick by the label, the current one fills as it
 * arrives, later ones wait. A line that doesn't apply folds away and the others close up.
 * `leading` and `caption` sit above the lines: a way out and what's being set up.
 */
export function WalkLines({
  label,
  lines,
  states,
  leading,
  caption,
}: {
  label: string;
  lines: readonly { key: string; label: string; skip: boolean }[];
  states: Record<string, WalkLineState>;
  leading?: ReactNode;
  caption?: ReactNode;
}) {
  return (
    <div className="nt-walk-top">
      <div className="nt-walk-bar">
        {leading}
        {caption && <span className="nt-walk-caption">{caption}</span>}
      </div>
      <ol className="nt-walk-lines" aria-label={label}>
        {lines.map((line) => (
          <li
            key={line.key}
            data-state={states[line.key]}
            data-skip={line.skip ? "" : undefined}
            aria-hidden={line.skip || undefined}
            aria-current={states[line.key] === "now" ? "step" : undefined}
          >
            <span className="nt-walk-line" />
            <span className="nt-walk-label">
              <Icon icon={Check} size="sm" />
              <span>{line.label}</span>
              {states[line.key] === "done" && <span className="nt-sr-only">, done</span>}
            </span>
          </li>
        ))}
      </ol>
    </div>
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
    <p className="nt-walk-big">
      {value}
      <small>{unit}</small>
    </p>
  );
}

// ───────── What it adds ─────────

/** Short lines with a tick, two to a row: what a choice adds. No cards. */
export function GainList({ items }: { items: readonly { title: string; text: string }[] }) {
  return (
    <ul className="nt-gains">
      {items.map((item) => (
        <li key={item.title}>
          <Icon icon={Check} size="sm" />
          <span>
            <strong>{item.title}.</strong> {item.text}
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
 * A place your notes could live, drawn as its address above the devices that reach it, like a
 * theme choice is drawn as its window. The picked one is ringed and its address lifts.
 */
export function PlaceChoice({
  title,
  description,
  address,
  checked,
  onSelect,
}: {
  title: string;
  description: string;
  /** The address in the preview; parts in a `<span data-hint>` show quieter. */
  address: ReactNode;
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
        <span className="nt-place-address">
          <Icon icon={Lock} size="sm" />
          <span>{address}</span>
        </span>
        <span className="nt-place-devices">
          <Icon icon={Laptop} size="sm" />
          <Icon icon={Monitor} size="sm" />
          <Icon icon={Globe} size="sm" />
        </span>
      </span>
      <span className="nt-place-text">
        <strong>{title}</strong>
        <span>{description}</span>
      </span>
      <span className="nt-place-tick" aria-hidden>
        <Icon icon={Check} size="sm" />
      </span>
    </button>
  );
}

/** A server's address as a quiet pill, as it appears in a place's preview. */
export function AddressPill({ children }: { children: ReactNode }) {
  return (
    <span className="nt-place-address nt-place-address-flat">
      <Icon icon={Lock} size="sm" />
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
    <div className={cn("nt-settings-row nt-choice-row")} data-checked={checked ? "" : undefined}>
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
