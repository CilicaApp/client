/** Settings as grouped rows with a description under each label (bg-raised groups). */
import type { ReactNode } from "react";
import { cn } from "./cn";

export function SettingsPage({
  title,
  description,
  wide = false,
  children,
}: {
  title: string;
  description?: ReactNode;
  /** A wider column, for pages laid out in cards side by side (plans) rather than rows. */
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cn("nt-settings-page", wide && "nt-settings-page-wide")}>
      <header className="nt-settings-head">
        <h1 className="t-title">{title}</h1>
        {description && <p className="t-callout">{description}</p>}
      </header>
      {children}
    </div>
  );
}

export function SettingsGroup({
  title,
  footer,
  children,
  className,
  bare = false,
  id,
  count,
  action,
}: {
  /** An anchor for links that open Settings at this group. */
  id?: string;
  title?: string;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
  /** Children bring their own cards (plan cards, place choices), so the group adds none. */
  bare?: boolean;
  /** How many things the group lists, shown after the title. */
  count?: number;
  /** A small control at the end of the title line, such as an add button. */
  action?: ReactNode;
}) {
  const heading = title && (
    <h2 className="nt-settings-group-title">
      {title}
      {count !== undefined && <span className="nt-settings-group-count">{count}</span>}
    </h2>
  );
  return (
    <section id={id} className={cn("nt-settings-group", className)}>
      {action ? (
        <div className="nt-settings-group-head">
          {heading}
          {action}
        </div>
      ) : (
        heading
      )}
      {bare ? children : <SettingsCard>{children}</SettingsCard>}
      {footer && <p className="nt-settings-foot">{footer}</p>}
    </section>
  );
}

/** A card of settings rows split by hairlines, for a group that holds more than one card. */
export function SettingsCard({ children }: { children: ReactNode }) {
  return <div className="nt-card nt-settings-card">{children}</div>;
}

export function SettingsRow({
  label,
  description,
  control,
  lead,
  htmlFor,
  id,
  children,
}: {
  label: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  /** What the row is about, before its text: an avatar, a server's mark, a device's picture. */
  lead?: ReactNode;
  htmlFor?: string;
  id?: string;
  /** Extra content under the row (a swatch grid, a list). */
  children?: ReactNode;
}) {
  return (
    <div className="nt-settings-row">
      <div className="nt-settings-row-main">
        {lead && <div className="nt-settings-lead">{lead}</div>}
        <div className="nt-settings-text">
          {htmlFor ? (
            <label id={id} htmlFor={htmlFor} className="nt-settings-label">
              {label}
            </label>
          ) : (
            <div id={id} className="nt-settings-label">
              {label}
            </div>
          )}
          {description && <div className="nt-settings-desc">{description}</div>}
        </div>
        {control && <div className="nt-settings-control">{control}</div>}
      </div>
      {children}
    </div>
  );
}

/**
 * What something includes, as label and value pairs in two columns under a settings row's text
 * (a plan's features and their limits). One column in a narrow window.
 */
export function SettingsFacts({
  items,
}: {
  items: readonly { label: string; value: ReactNode }[];
}) {
  return (
    <dl className="nt-settings-facts">
      {items.map((item) => (
        <div key={item.label}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A row of buttons under a settings row's text, for more than fit beside it (a server's links). */
export function SettingsActions({ children }: { children: ReactNode }) {
  return <div className="nt-settings-actions">{children}</div>;
}
