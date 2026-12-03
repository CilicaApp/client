/**
 * Waiting panels for signing in and for approving a device: the browser sign-in shared by the
 * setup step and Settings › Account and sync, the code another device compares, and the waiting
 * and problem lines inside a step. Setting up sync's steps and choices are in Walkthrough.tsx.
 * Presentational only; the account feature owns the flows and talks to the backend.
 */
import { CircleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { Icon } from "./Icon";
import { Spinner } from "./Spinner";

/**
 * A browser sign-in in progress: what to do in the browser, a quiet "waiting" line and the
 * actions (open the page again, cancel). Same frame as the code panel, without a code to compare:
 * the browser comes back to this app on its own. Springs in when it appears.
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
 * A code to compare with another screen, large enough to compare at a glance, with what to check, a
 * quiet "waiting" line and the actions (open the page again, cancel). Springs in when it appears.
 */
export function SignInCodePanel({
  code,
  hint,
  waiting,
  actions,
}: {
  code: string;
  /** "Check that your browser shows this code." */
  hint: ReactNode;
  /** "Waiting for you to approve it in your browser…" */
  waiting: string;
  actions: ReactNode;
}) {
  return (
    <section className="nt-signin" aria-label="Sign-in code">
      <output className="nt-signin-code" aria-label={`Code ${code.split("").join(" ")}`}>
        {code}
      </output>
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
