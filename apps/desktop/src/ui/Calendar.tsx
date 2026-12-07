/**
 * A month to pick a day from (a due date). Weeks start on Monday. Today is ringed, the chosen
 * day is filled with the accent. The arrow keys move a day or a week (turning the month when
 * they leave it), Page Up and Page Down move a month, and Enter or a click picks. With `onBack`,
 * a Back button in the top corner returns to wherever the calendar was opened from.
 */
import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { reducedTransition, springs } from "@/app/motion";
import { cn } from "./cn";
import { IconButton } from "./IconButton";

const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];

/** How far each key moves the focused day. */
const KEY_STEPS: Record<string, { days?: number; months?: number }> = {
  ArrowLeft: { days: -1 },
  ArrowRight: { days: 1 },
  ArrowUp: { days: -7 },
  ArrowDown: { days: 7 },
  PageUp: { months: -1 },
  PageDown: { months: 1 },
};

const sameDay = (a: Date | null, b: Date) =>
  !!a &&
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

/** The 42 days shown for the month holding `month`, from the Monday on or before the 1st. */
function gridOf(month: Date): Date[] {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const start = addDays(first, -((first.getDay() + 6) % 7));
  return Array.from({ length: 42 }, (_, i) => addDays(start, i));
}

export function Calendar({
  value,
  onPick,
  onBack,
  today = new Date(),
}: {
  value: Date | null;
  onPick: (day: Date) => void;
  onBack?: () => void;
  today?: Date;
}) {
  const reduced = useReducedMotion();
  const [focus, setFocus] = useState<Date>(value ?? today);
  // Which way the month last turned, so the days slide in from that side.
  const [turn, setTurn] = useState<-1 | 0 | 1>(0);
  const grid = useRef<HTMLDivElement>(null);
  const month = new Date(focus.getFullYear(), focus.getMonth(), 1);
  const days = gridOf(month);

  const moveTo = (next: Date) => {
    const months =
      (next.getFullYear() - focus.getFullYear()) * 12 + next.getMonth() - focus.getMonth();
    if (months) setTurn(months > 0 ? 1 : -1);
    setFocus(next);
  };
  const shiftMonth = (n: number) => {
    // Keep the day of the month where it can, else the month's last day.
    const last = new Date(focus.getFullYear(), focus.getMonth() + n + 1, 0).getDate();
    moveTo(new Date(focus.getFullYear(), focus.getMonth() + n, Math.min(focus.getDate(), last)));
  };

  // Keyboard focus starts on, and follows, the focused day.
  // biome-ignore lint/correctness/useExhaustiveDependencies: refocus when the day changes
  useEffect(() => {
    grid.current?.querySelector<HTMLButtonElement>("[tabindex='0']")?.focus();
  }, [focus.getTime()]);

  const onKeyDown = (event: KeyboardEvent) => {
    const step = KEY_STEPS[event.key];
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    if (step.months) shiftMonth(step.months);
    else moveTo(addDays(focus, step.days ?? 0));
  };

  return (
    <div className="nt-cal">
      <div className={cn("nt-cal-head", onBack && "nt-cal-head-back")}>
        {onBack && (
          <IconButton size="sm" icon={ArrowLeft} iconMotion="arrow" label="Back" onClick={onBack} />
        )}
        <span className="nt-cal-month" aria-live="polite">
          {month.toLocaleDateString("en-GB", {
            month: "long",
            ...(month.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }),
          })}
        </span>
        <IconButton
          size="sm"
          icon={ChevronLeft}
          label="Previous month"
          onClick={() => shiftMonth(-1)}
        />
        <IconButton
          size="sm"
          icon={ChevronRight}
          label="Next month"
          onClick={() => shiftMonth(1)}
        />
      </div>
      <div className="nt-cal-weekdays" aria-hidden>
        {WEEKDAYS.map((d) => (
          <span key={d}>{d}</span>
        ))}
      </div>
      <motion.div
        key={`${month.getFullYear()}-${month.getMonth()}`}
        ref={grid}
        role="group"
        aria-label="Days"
        className="nt-cal-grid"
        onKeyDown={onKeyDown}
        initial={turn && !reduced ? { opacity: 0, x: 12 * turn } : false}
        animate={{ opacity: 1, x: 0, transition: reduced ? reducedTransition : springs.snappy }}
      >
        {days.map((day) => {
          const inMonth = day.getMonth() === month.getMonth();
          return (
            <button
              key={day.getTime()}
              type="button"
              tabIndex={sameDay(focus, day) ? 0 : -1}
              aria-pressed={sameDay(value, day)}
              aria-label={day.toLocaleDateString("en-GB", {
                weekday: "long",
                day: "numeric",
                month: "long",
              })}
              className={cn(
                "nt-cal-day",
                !inMonth && "nt-cal-out",
                sameDay(today, day) && "nt-cal-today",
              )}
              onClick={() => onPick(day)}
            >
              {day.getDate()}
            </button>
          );
        })}
      </motion.div>
    </div>
  );
}
