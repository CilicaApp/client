/**
 * Looking up a server by its address (Settings › Account and sync › Your own server): one tall
 * field with the button inside it, the checks a lookup makes ticking by, and the server it found
 * laid out in order: who it is, everything it could offer with a tick or a dash, then who can join
 * beside Sign in. Presentational only; the account feature owns the lookup.
 */
import { Check, CircleAlert, Minus } from "lucide-react";
import type { CSSProperties, FormEvent, ReactNode } from "react";
import { Button } from "./Button";
import { Collapse } from "./Collapse";
import { cn } from "./cn";
import { Icon } from "./Icon";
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

/** The checks a lookup makes, each waiting, running or done, ticking by in turn. */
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
                <Icon icon={Check} size="sm" />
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

/** Who the server is: its name large, its address and version under it, and a way back. */
export function ServerHeader({
  name,
  meta,
  action,
}: {
  name: string;
  meta: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="nt-server-head">
      <div className="nt-server-who">
        <strong>{name}</strong>
        <span>{meta}</span>
      </div>
      {action}
    </div>
  );
}

/** Everything a server could offer, two to a row, ticked or dashed, under a small title. */
export function OfferGrid({
  title,
  items,
}: {
  title: string;
  items: readonly { label: string; on: boolean }[];
}) {
  return (
    <div className="nt-offers">
      <h4>{title}</h4>
      <ul>
        {items.map((item, k) => (
          <li
            key={item.label}
            data-off={item.on ? undefined : ""}
            style={{ "--k": k } as CSSProperties}
          >
            <Icon icon={item.on ? Check : Minus} size="sm" />
            {item.label}
            {!item.on && <span className="nt-sr-only">, not offered</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The last line of a found server: who can join, and the way in beside it. */
export function ServerJoin({ children, action }: { children: ReactNode; action: ReactNode }) {
  return (
    <div className="nt-server-join">
      <p>{children}</p>
      {action}
    </div>
  );
}
