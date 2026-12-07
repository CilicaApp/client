/**
 * Panels for signing in: the form in the app and the browser sign-in, shared by the setup step and
 * Settings › Account and sync, and the waiting and problem lines inside a step; then, signed in,
 * the ways to unlock as illustrated cards. Setting up sync's steps and choices are in
 * Walkthrough.tsx. Presentational only; the account feature owns the flows and talks to the
 * backend.
 */
import { CircleAlert } from "lucide-react";
import type { FormEvent, ReactNode } from "react";
import { Icon } from "./Icon";
import { PixelArt, type PixelArtName } from "./PixelArt";
import { Spinner } from "./Spinner";

/**
 * A browser sign-in in progress: what to do in the browser, a quiet "waiting" line and the
 * actions (open the page again, cancel). The browser comes back to this app on its own. Springs in when it appears.
 */
export function BrowserSignInPanel({
  hint,
  waiting,
  actions,
}: {
  /** "Finish signing in to Home server in your browser." */
  hint: ReactNode;
  /** "Waiting for your browser…" */
  waiting: string;
  actions: ReactNode;
}) {
  return (
    <section className="nt-signin" aria-label="Signing in">
      <p className="nt-signin-hint">{hint}</p>
      <p className="nt-signin-wait" aria-live="polite">
        <Spinner />
        {waiting}
      </p>
      <div className="nt-signin-actions">{actions}</div>
    </section>
  );
}

/**
 * Signing in in the app. Unframed, so it sits flush in whatever holds it (a settings group, the
 * first-run step) instead of drawing a card of its own: the fields, a problem line when the last
 * try didn't work, the submit button across the full width, then an "or" rule and the other way
 * in (a passkey), and a quiet footer line (Create an account). Springs in when it appears.
 */
export function SignInForm({
  label,
  onSubmit,
  problem,
  submit,
  alternative,
  footer,
  children,
}: {
  /** "Sign in", "Two-step verification". */
  label: string;
  onSubmit: (event: FormEvent) => void;
  problem?: ReactNode;
  /** The one primary button, stretched across the form. */
  submit: ReactNode;
  /** Another way in, under an "or" rule, stretched the same way. */
  alternative?: ReactNode;
  /** "No account? Create one", "Cancel". */
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <form className="nt-signin-form" aria-label={label} onSubmit={onSubmit}>
      {children}
      {problem}
      <div className="nt-signin-submit">{submit}</div>
      {alternative && (
        <>
          <div className="nt-signin-or" aria-hidden="true">
            or
          </div>
          <div className="nt-signin-submit">{alternative}</div>
        </>
      )}
      {footer && <div className="nt-signin-footer">{footer}</div>}
    </form>
  );
}

/**
 * A small text button inside the sign-in form: Forgot password? beside the password label, Create
 * one in the footer. Reads as a link, does one thing.
 */
export function SignInLink({
  onClick,
  disabled,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button type="button" className="nt-signin-link" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  );
}

/**
 * A waiting line inside a step. With a spinner while the app itself is working ("Opening your
 * browser…"); without one while it waits on the person elsewhere ("Waiting for you in your
 * browser"), since nothing here is loading.
 */
export function ConnectWaiting({
  children,
  working = true,
}: {
  children: ReactNode;
  working?: boolean;
}) {
  return (
    <p className="nt-connect-wait" aria-live="polite">
      {working && <Spinner />}
      {children}
    </p>
  );
}

/** A problem inside a step: what went wrong, then what to do. */
export function ConnectProblem({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="nt-connect-problem" role="alert">
      <Icon icon={CircleAlert} size="sm" />
      <div>
        <strong>{title}</strong> {children}
      </div>
    </div>
  );
}

/** The ways to unlock notes on a new device, as cards in a row (one column when narrow). */
export function WayCards({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ul className="nt-ways" aria-label={label}>
      {children}
    </ul>
  );
}

/**
 * One way to unlock: its illustration in a well, what it is, then its state (a chip) or the one
 * thing to do with it (a button).
 */
export function WayCard({
  art,
  title,
  description,
  foot,
}: {
  art: PixelArtName;
  title: string;
  description: string;
  foot: ReactNode;
}) {
  return (
    <li className="nt-way">
      <span className="nt-way-preview" aria-hidden>
        <PixelArt name={art} size="card" />
      </span>
      <div className="nt-way-text">
        <strong>{title}</strong>
        <span>{description}</span>
      </div>
      <div className="nt-way-foot">{foot}</div>
    </li>
  );
}
