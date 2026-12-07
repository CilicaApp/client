/**
 * Looking up a server by its address (Settings › Account and sync › Your own server): one tall
 * field with the button inside it and the checks a lookup makes on one line, ticking by; then, on
 * the sign-in step, the server it found: who it is, a few of the things it offers as chips, and
 * everything it could offer with a tick or a dash behind "All features". Presentational only; the
 * account feature owns the lookup.
 */
import { Check, ChevronDown, CircleAlert, type LucideIcon, Minus } from "lucide-react";
import { type CSSProperties, type FormEvent, type ReactNode, useId, useState } from "react";
import { Button } from "./Button";
import { Chip } from "./Chip";
import { Collapse } from "./Collapse";
import { cn } from "./cn";
import { DrawnCheck, Icon } from "./Icon";
import { Spinner } from "./Spinner";

/** The address field: `https://` before it, Look up inside it, an error under it. */
export function ServerAddressField({
  id,
  value,
  onChange,
  onSubmit,
  busy,
  error,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  busy: boolean;
  error: ReactNode | null;
}) {
  const errorId = `${id}-error`;
  return (
    <>
      <form
        className={cn("nt-lookup-field", error && "nt-lookup-field-error")}
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (value.trim()) onSubmit();
        }}
      >
        <span className="nt-lookup-scheme" aria-hidden>
          https://
        </span>
        <input
          id={id}
          value={value}
          placeholder="notes.example.com"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="go"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(e) => onChange(e.target.value)}
        />
        <Button type="submit" size="sm" variant="primary" disabled={!value.trim()} loading={busy}>
          Look up
        </Button>
      </form>
      {error && (
        <p id={errorId} className="nt-lookup-error" role="alert">
          <Icon icon={CircleAlert} size="sm" />
          <span>{error}</span>
        </p>
      )}
    </>
  );
}

export type LookupCheckState = "wait" | "run" | "ok";

/** The checks a lookup makes on one line that wraps, each waiting, running or done in turn. */
export function LookupChecks({
  open,
  checks,
}: {
  open: boolean;
  checks: readonly { label: ReactNode; state: LookupCheckState }[];
}) {
  return (
    <Collapse open={open}>
      <ul className="nt-lookup-checks" aria-live="polite">
        {checks.map((check, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list, never reordered
          <li key={i} data-state={check.state}>
            <span className="nt-lookup-check-mark" aria-hidden>
              {check.state === "run" ? (
                <Spinner />
              ) : check.state === "ok" ? (
                <DrawnCheck size="sm" />
              ) : (
                <i />
              )}
            </span>
            {check.label}
          </li>
        ))}
      </ul>
    </Collapse>
  );
}

/** Who the server is: a round mark, its name, its address and version under it, and a way back. */
export function ServerHeader({
  name,
  meta,
  icon,
  action,
}: {
  name: string;
  meta: ReactNode;
  icon: LucideIcon;
  action?: ReactNode;
}) {
  return (
    <div className="nt-server-head">
      <ServerMark icon={icon} />
      <div className="nt-server-who">
        <strong>{name}</strong>
        <span>{meta}</span>
      </div>
      {action}
    </div>
  );
}

/** A server's mark: its glyph on the accent's soft ground, round like an account's avatar. */
export function ServerMark({ icon, size = "md" }: { icon: LucideIcon; size?: "sm" | "md" }) {
  return (
    <span className="nt-server-mark" data-size={size} aria-hidden="true">
      <Icon icon={icon} size={size} />
    </span>
  );
}

export interface Offer {
  label: string;
  /** A shorter name for its chip ("Sync"). */
  short?: string;
  icon: LucideIcon;
  on: boolean;
}

/**
 * What a server offers: the first few as chips with their icons, and a chip that opens everything
 * it could offer, ticked or dashed, two to a line.
 */
export function OfferChips({ items, max = 4 }: { items: readonly Offer[]; max?: number }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  return (
    <div className="nt-offers">
      <div className="nt-offers-chips">
        {items
          .filter((item) => item.on)
          .slice(0, max)
          .map((item, k) => (
            <Chip key={item.label} icon={item.icon} style={{ "--k": k } as CSSProperties}>
              {item.short ?? item.label}
            </Chip>
          ))}
        <button
          type="button"
          className="nt-chip nt-offers-all"
          aria-expanded={open}
          aria-controls={listId}
          style={{ "--k": max } as CSSProperties}
          onClick={() => setOpen(!open)}
        >
          All {items.length} features
          <Icon icon={ChevronDown} size="sm" />
        </button>
      </div>
      <Collapse open={open} id={listId}>
        <ul className="nt-offers-list">
          {items.map((item) => (
            <li key={item.label} data-off={item.on ? undefined : ""}>
              <Icon icon={item.on ? Check : Minus} size="sm" />
              {item.label}
              {!item.on && <span className="nt-sr-only">, not offered</span>}
            </li>
          ))}
        </ul>
      </Collapse>
    </div>
  );
}
