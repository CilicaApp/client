/**
 * Where the passkey page stands (`<server>/unlock#…`, see `ipc/web/handoff.ts`): loading, what the
 * link asks, working, done, or a problem with the one thing to do about it.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  forgetHandoff,
  type Handoff,
  HandoffError,
  HandoffRunner,
  readHandoff,
} from "@/ipc/web/handoff";
import { PasskeyError } from "@/ipc/web/passkeys";
import { ServerError } from "@/ipc/web/server/client";

/** What the page shows. */
export type PasskeyPageState =
  | { type: "loading" }
  | { type: "incomplete" }
  | { type: "ready"; mode: Handoff["mode"] }
  | { type: "working"; mode: Handoff["mode"] }
  | { type: "done"; mode: Handoff["mode"]; already?: boolean }
  | { type: "problem"; mode: Handoff["mode"]; message: string; fix: "retry" | "sign_in" | "none" };

/** The page's state and its one action. */
export function usePasskeyPage() {
  const [state, setState] = useState<PasskeyPageState>({ type: "loading" });
  const runner = useRef<HandoffRunner | null>(null);
  const handoff = useRef<Handoff | null>(null);

  // Read the link, load the crypto core, and send someone adding a passkey to sign in first
  useEffect(() => {
    const found = readHandoff();
    if (!found) {
      setState({ type: "incomplete" });
      return;
    }
    handoff.current = found;
    void HandoffRunner.load()
      .then(async (loaded) => {
        runner.current = loaded;
        if (found.mode === "add" && !(await loaded.signedIn())) {
          location.assign(signInPath());
          return;
        }
        setState({ type: "ready", mode: found.mode });
      })
      .catch(() =>
        setState({
          type: "problem",
          mode: found.mode,
          message:
            "This page couldn't load. Reload it, and if it keeps happening, go back to Cilica and try again.",
          fix: "retry",
        }),
      );
  }, []);

  /** Does what the link asks; the browser's passkey prompt opens from this click. */
  const go = useCallback(async () => {
    const current = handoff.current;
    const loaded = runner.current;
    if (!current || !loaded) return;
    setState({ type: "working", mode: current.mode });
    try {
      if (current.mode === "unlock") await loaded.unlock(current);
      else await loaded.add(current);
      forgetHandoff();
      setState({ type: "done", mode: current.mode });
    } catch (error) {
      // This device's passkey already does the job: nothing to fix
      if (error instanceof PasskeyError && error.code === "known") {
        setState({ type: "done", mode: current.mode, already: true });
        return;
      }
      const problem = problemOf(error);
      if (problem.fix === "none") forgetHandoff();
      setState({ type: "problem", mode: current.mode, ...problem });
    }
  }, []);

  /** Signs out here and back in, for a sign-in that's too old or another account. */
  const signInAgain = useCallback(async () => {
    await runner.current?.signOut();
    location.assign(signInPath());
  }, []);

  return { state, go, signInAgain };
}

/** The sign-in page, coming back here. The link's fragment waits in `sessionStorage`. */
function signInPath(): string {
  return `/signin?${new URLSearchParams({ next: "/unlock" })}`;
}

/** A problem, said plainly, with what fixes it. */
function problemOf(error: unknown): { message: string; fix: "retry" | "sign_in" | "none" } {
  if (error instanceof HandoffError) {
    return {
      message: error.message,
      fix: error.code === "expired" ? "none" : error.code === "other_account" ? "sign_in" : "retry",
    };
  }
  if (error instanceof PasskeyError) {
    return { message: error.message, fix: error.code === "stale_session" ? "sign_in" : "retry" };
  }
  if (error instanceof ServerError) return { message: error.message, fix: "retry" };
  return {
    message:
      "Something this browser received didn't check out, so nothing was sent. Go back to Cilica and try again.",
    fix: "retry",
  };
}
