/**
 * The sign-in code for a server, shared by the setup step and Settings › Account and sync.
 * Presentational only; the account feature owns the flow and talks to the backend.
 */
import type { ReactNode } from "react";
import { Spinner } from "./Spinner";

/**
 * The code a browser sign-in shows, large enough to compare at a glance, with what to check, a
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
