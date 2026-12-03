/**
 * One choice from a few, each a card with an icon, a name and a line about it (where a model
 * runs, which local model to add). A radio group: arrow keys move the choice, Tab leaves it.
 */
import type { LucideIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useRef } from "react";
import { cn } from "./cn";
import { Icon } from "./Icon";

export interface ChoiceCardOption<V extends string> {
  value: V;
  label: string;
  description?: ReactNode;
  icon?: LucideIcon;
  /** Shown at the end of the card: a chip, a size. */
  trailing?: ReactNode;
  disabled?: boolean;
}

export function ChoiceCards<V extends string>({
  options,
  value,
  onChange,
  label,
  layout = "grid",
  className,
}: {
  options: readonly ChoiceCardOption<V>[];
  /** The chosen value; `null` while nothing is chosen. */
  value: V | null;
  onChange: (value: V) => void;
  /** Accessible name of the group. */
  label: string;
  /** `grid`: two columns of cards. `list`: one compact row each. */
  layout?: "grid" | "list";
  className?: string;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const enabled = options.filter((o) => !o.disabled);
  // The chosen card takes Tab; with nothing chosen, the first one that can be.
  const tabStop = enabled.some((o) => o.value === value) ? value : enabled[0]?.value;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (!step || enabled.length === 0) return;
    event.preventDefault();
    const at = enabled.findIndex((o) => o.value === value);
    const next = enabled[(at + step + enabled.length) % enabled.length];
    if (!next) return;
    onChange(next.value);
    refs.current[options.indexOf(next)]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cn("nt-choices", layout === "list" && "nt-choices-list", className)}
      onKeyDown={onKeyDown}
    >
      {options.map((option, i) => {
        const selected = option.value === value;
        return (
          // biome-ignore lint/a11y/useSemanticElements: a styled button keeps the design-system look and focus ring
          <button
            key={option.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={option.disabled}
            tabIndex={option.value === tabStop ? 0 : -1}
            className="nt-choice"
            onClick={() => onChange(option.value)}
          >
            <span className="nt-choice-top">
              {option.icon && <Icon icon={option.icon} size="sm" />}
              <span className="nt-choice-label">{option.label}</span>
              {option.trailing}
            </span>
            {option.description && <span className="nt-choice-desc">{option.description}</span>}
          </button>
        );
      })}
    </div>
  );
}
