/**
 * The share dialog's parts: sections with a small heading, rows for each person or invite (an
 * avatar, a name, a line under it, a control at the end, and room below for their safety code),
 * the safety code itself, the general access line with its icon, people suggested while typing,
 * and the offer shown when someone has no account.
 */
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Collapse } from "./Collapse";
import { cn } from "./cn";
import { Icon } from "./Icon";

/** A part of the dialog under a small heading. */
export function ShareSection({
  title,
  children,
  className,
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("nt-share-section", className)} aria-label={title}>
      <h3 className="nt-share-heading">{title}</h3>
      {children}
    </section>
  );
}

export function ShareList({ children }: { children: ReactNode }) {
  return <ul className="nt-share-list">{children}</ul>;
}

/** A person or an invite. `below` opens under the row (their safety code). */
export function ShareRow({
  leading,
  name,
  meta,
  metaTone = "neutral",
  trailing,
  below,
  belowOpen = false,
  belowId,
}: {
  leading: ReactNode;
  name: ReactNode;
  meta?: ReactNode;
  metaTone?: "neutral" | "warning";
  trailing?: ReactNode;
  below?: ReactNode;
  belowOpen?: boolean;
  belowId?: string;
}) {
  return (
    <li className="nt-share-row">
      <div className="nt-share-row-main">
        {leading}
        <span className="nt-share-who">
          <span className="nt-share-name">{name}</span>
          {meta && (
            <span
              className={cn("nt-share-meta", metaTone === "warning" && "nt-share-meta-warning")}
            >
              {meta}
            </span>
          )}
        </span>
        {trailing && <span className="nt-share-trail">{trailing}</span>}
      </div>
      {below !== undefined && (
        <Collapse open={belowOpen} id={belowId}>
          <div className="nt-share-below">{below}</div>
        </Collapse>
      )}
    </li>
  );
}

/** A role or access shown, not changed (for people who can't manage sharing). */
export function ShareRoleText({ children }: { children: ReactNode }) {
  return <span className="nt-share-role">{children}</span>;
}

/** Twelve groups of five digits in a 4 × 3 grid, in mono, with how to use them. */
export function SafetyCode({
  groups,
  label,
  hint,
  action,
}: {
  groups: readonly string[];
  /** Accessible name: "Safety code for Sam Lee". */
  label: string;
  hint: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="nt-safety">
      <output className="nt-safety-code" aria-label={`${label}: ${groups.join(" ")}`}>
        {groups.map((g, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: groups are positional and may repeat
          <span key={i}>{g}</span>
        ))}
      </output>
      <p className="nt-safety-hint">{hint}</p>
      {action && <div className="nt-safety-action">{action}</div>}
    </div>
  );
}

/** The icon in a round well that leads the general access row. */
export function ShareGlyph({ icon }: { icon: LucideIcon }) {
  return (
    <span className="nt-share-glyph" aria-hidden>
      <Icon icon={icon} size="sm" />
    </span>
  );
}

export interface ShareSuggestion {
  key: string;
  leading: ReactNode;
  name: string;
  meta: string;
}

/**
 * People suggested under the add field, as the listbox of a combobox: the field keeps focus and
 * moves `active` with the arrow keys (its `aria-activedescendant` is `${id}-${active}`). Picking
 * with the pointer keeps focus in the field too.
 */
export function ShareSuggestions({
  id,
  label,
  items,
  active,
  onActive,
  onPick,
}: {
  id: string;
  label: string;
  items: readonly ShareSuggestion[];
  active: number;
  onActive: (index: number) => void;
  onPick: (index: number) => void;
}) {
  return (
    <div
      id={id}
      role="listbox"
      aria-label={label}
      className="nt-share-suggest"
      onMouseDown={(e) => e.preventDefault()}
    >
      {items.map((item, i) => (
        <div
          key={item.key}
          id={`${id}-${i}`}
          role="option"
          aria-selected={i === active}
          tabIndex={-1}
          className="nt-share-suggest-item"
          data-highlighted={i === active ? "" : undefined}
          onMouseEnter={() => onActive(i)}
          onClick={() => onPick(i)}
          // The field handles the keys; options never take focus
          onKeyDown={() => undefined}
        >
          {item.leading}
          <span className="nt-share-who">
            <span className="nt-share-name">{item.name}</span>
            <span className="nt-share-meta">{item.meta}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

/** A short offer in the dialog: what happened, what can be done instead, and the buttons for it. */
export function ShareOffer({
  icon,
  title,
  children,
  actions,
}: {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
  actions: ReactNode;
}) {
  return (
    <div className="nt-share-offer" role="status">
      <Icon icon={icon} size="sm" />
      <div className="nt-share-offer-body">
        <p className="nt-share-offer-title">{title}</p>
        <p className="nt-share-offer-text">{children}</p>
        <div className="nt-share-offer-actions">{actions}</div>
      </div>
    </div>
  );
}
