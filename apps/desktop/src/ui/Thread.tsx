/**
 * Assistant thread pieces (AssistantThread doc): your turns as `fill-press` bubbles, Cilica's as
 * plain text, one work line per turn that says what Cilica is doing and folds into a receipt of
 * its steps, the row under an answer and the turn rail.
 */
import type { LucideIcon } from "lucide-react";
import { Check, ChevronRight, Square } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ButtonHTMLAttributes, type ReactNode, useId, useState } from "react";
import { reducedTransition, springs, tweens } from "@/app/motion";
import { Collapse } from "./Collapse";
import { cn } from "./cn";
import { Icon } from "./Icon";
import { Shimmer } from "./Skeleton";
import { WorkingIcon, type WorkKind } from "./WorkingIcon";

/** Messages enter with a short rise (`snappy`); they never bounce. */
export function ThreadItem({ children, className }: { children: ReactNode; className?: string }) {
  const reduced = useReducedMotion();
  return (
    <motion.div
      className={className}
      initial={{ opacity: 0, y: reduced ? 0 : 6 }}
      animate={{ opacity: 1, y: 0, transition: reduced ? reducedTransition : springs.snappy }}
    >
      {children}
    </motion.div>
  );
}

/** Your message. `quotes` are what you pointed at: a selection, mentions, attached files. */
export function Bubble({ children, quotes }: { children: ReactNode; quotes?: ReactNode }) {
  return (
    <div className="nt-bubble nt-selectable">
      {quotes}
      {children}
    </div>
  );
}

/** One thing a message pointed at, as a quiet line above its words. */
export function BubbleQuote({ children }: { children: ReactNode }) {
  return <q className="nt-bubble-quote">{children}</q>;
}

export function AiText({ children }: { children: ReactNode }) {
  return <div className="nt-ai nt-ai-app nt-selectable">{children}</div>;
}

export interface WorkStep {
  key: string;
  icon: LucideIcon;
  label: string;
  failed?: boolean;
  /** The step's arguments and any error, shown when its row is opened. */
  details?: string;
}

/**
 * What Cilica is doing in a turn. Live, it is one line: a working icon and a shimmering label
 * that changes with each step. Done, it folds into a receipt ("Read 1 note · 6 s") that opens to
 * list every step.
 */
export function WorkLine({
  live,
  kind,
  label,
  steps,
  meta,
  stopped = false,
}: {
  live: boolean;
  kind: WorkKind;
  label: string;
  steps: WorkStep[];
  /** After the label on the receipt: how long it took. */
  meta?: string;
  stopped?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const reduced = useReducedMotion() ?? false;
  const id = useId();
  if (live) {
    return (
      <div className="nt-work">
        <div className="nt-work-line" role="status">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span
              key={kind}
              className="nt-work-icon"
              initial={{ opacity: 0, scale: reduced ? 1 : 0.6 }}
              animate={{
                opacity: 1,
                scale: 1,
                transition: reduced ? reducedTransition : springs.bouncy,
              }}
              exit={{ opacity: 0, transition: tweens.exit }}
            >
              <WorkingIcon kind={kind} live />
            </motion.span>
          </AnimatePresence>
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span
              key={label}
              className="nt-work-label"
              initial={{ opacity: 0, y: reduced ? 0 : 8 }}
              animate={{
                opacity: 1,
                y: 0,
                transition: reduced ? reducedTransition : springs.snappy,
              }}
              exit={{ opacity: 0, transition: tweens.exit }}
            >
              <Shimmer>{label}</Shimmer>
            </motion.span>
          </AnimatePresence>
        </div>
      </div>
    );
  }
  if (steps.length === 0 && !stopped) return null;
  return (
    <div className="nt-work" data-open={open || undefined}>
      <button
        type="button"
        className="nt-work-line"
        aria-expanded={steps.length > 0 ? open : undefined}
        aria-controls={steps.length > 0 ? id : undefined}
        disabled={steps.length === 0}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon icon={stopped ? Square : Check} size="sm" />
        <span className="nt-work-label">{label}</span>
        {meta && <span className="nt-work-meta">{meta}</span>}
        {steps.length > 0 && <Icon icon={ChevronRight} size="sm" className="nt-chevron" />}
      </button>
      {steps.length > 0 && (
        <Collapse open={open} id={id}>
          <ul className="nt-work-list">
            {steps.map((step) => (
              <WorkStepRow key={step.key} step={step} />
            ))}
          </ul>
        </Collapse>
      )}
    </div>
  );
}

function WorkStepRow({ step }: { step: WorkStep }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li className={cn("nt-work-step", step.failed && "nt-work-step-failed")}>
      <button
        type="button"
        aria-expanded={step.details ? open : undefined}
        aria-controls={step.details ? id : undefined}
        disabled={!step.details}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon icon={step.icon} size="sm" />
        <span>{step.label}</span>
      </button>
      {step.details && (
        <Collapse open={open} id={id}>
          <div className="nt-step-details">{step.details}</div>
        </Collapse>
      )}
    </li>
  );
}

/** An error line in the thread: what went wrong and, optionally, an action that fixes it. */
export function ThreadNotice({
  icon,
  children,
  tone = "neutral",
  action,
}: {
  icon: LucideIcon;
  children: ReactNode;
  tone?: "neutral" | "danger";
  /** Shown on its own line under the message, so it never wraps into the sentence. */
  action?: ReactNode;
}) {
  return (
    <div
      role={tone === "danger" ? "alert" : undefined}
      className={cn("nt-thread-notice", tone === "danger" && "nt-thread-notice-danger")}
    >
      <Icon icon={icon} size="sm" />
      <div className="nt-thread-notice-body">
        <p>{children}</p>
        {action && <div className="nt-thread-notice-action">{action}</div>}
      </div>
    </div>
  );
}

/**
 * An outlined pill that does something when pressed: a suggested prompt, a follow-up, a way to
 * reshape an answer, a quick action on the selection.
 */
export function GhostChip({
  icon,
  children,
  className,
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon?: LucideIcon }) {
  return (
    <button type={type} className={cn("nt-ghost-chip nt-anim", className)} {...props}>
      {icon && <Icon icon={icon} size="sm" />}
      <span>{children}</span>
    </button>
  );
}

/** Under a finished answer: where it came from, then what you can do with it. */
export function AnswerFooter({
  sources,
  actions,
  followUps,
}: {
  sources?: ReactNode;
  actions: ReactNode;
  followUps?: ReactNode;
}) {
  return (
    <div className="nt-answer-foot">
      {sources && (
        <div className="nt-answer-from">
          <span>From</span>
          {sources}
        </div>
      )}
      <div className="nt-answer-acts">{actions}</div>
      {followUps && <div className="nt-answer-follow">{followUps}</div>}
    </div>
  );
}

/** The hairline between an answer's icon buttons and its reshape chips. */
export function AnswerDivider() {
  return <span className="nt-answer-sep" aria-hidden />;
}

/**
 * The turn rail: one tick per question down the panel's right edge. The tick for the turn in view
 * is longer; hovering one shows the question, pressing it goes there.
 */
export function TurnRail({
  turns,
  current,
  onJump,
}: {
  turns: { key: string; label: string }[];
  current: number;
  onJump: (index: number) => void;
}) {
  if (turns.length < 2) return null;
  return (
    <nav className="nt-turn-rail" aria-label="Questions in this conversation">
      {turns.map((turn, i) => (
        <button
          key={turn.key}
          type="button"
          aria-label={turn.label}
          aria-current={i === current ? "true" : undefined}
          onClick={() => onJump(i)}
        >
          <span className="nt-turn-rail-tip nt-glass-strong">{turn.label}</span>
          <i />
        </button>
      ))}
    </nav>
  );
}

export interface ChangeRow {
  key: string;
  icon: LucideIcon;
  label: string;
  quiet?: boolean;
  onOpen?: () => void;
}

/** "What changed" under a finished turn: one row per change, then the footer (Undo all). */
export function ChangeCard({
  title,
  icon,
  rows,
  footer,
}: {
  title: string;
  icon: LucideIcon;
  rows: ChangeRow[];
  footer?: ReactNode;
}) {
  return (
    <section className="nt-changes" aria-label={title}>
      <header className="nt-changes-head">
        <Icon icon={icon} size="sm" className="nt-changes-icon" />
        <span>{title}</span>
      </header>
      <ul className="nt-changes-list">
        {rows.map((row) => (
          <li key={row.key} className="nt-changes-row" data-quiet={row.quiet || undefined}>
            <Icon icon={row.icon} size="sm" />
            {row.onOpen ? (
              <button type="button" className="nt-changes-open" onClick={row.onOpen}>
                {row.label}
              </button>
            ) : (
              <span>{row.label}</span>
            )}
          </li>
        ))}
      </ul>
      {footer && <footer className="nt-changes-foot">{footer}</footer>}
    </section>
  );
}
