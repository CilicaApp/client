/**
 * The start-over page's state and actions: read where the account stands, send someone signed
 * out (or signed in too long ago) to sign in and come back, and start over once they confirm.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ServerClient, ServerError } from "@/ipc/web/server/client";
import { Vault } from "@/ipc/web/vault/vault";
import {
  readVisit,
  type StartOverState,
  type StartOverVisit,
  startOverPath,
  startOverStage,
} from "./startOver";

/** The sign-in page, coming back to this page as `visit`. */
function signInPath(visit: StartOverVisit): string {
  return `/signin?${new URLSearchParams({ next: startOverPath(visit) })}`;
}

export function useStartOver() {
  const client = useRef(new ServerClient());
  const [visit, setVisit] = useState<StartOverVisit>(() =>
    readVisit(location.search),
  );
  const [state, setState] = useState<StartOverState>({ type: "loading" });

  // Where the account stands, whenever what's been said changes
  useEffect(() => {
    let cancelled = false;
    setState({ type: "loading" });
    void client.current
      .startOverCheck()
      .then((check) => !cancelled && setState(startOverStage(check, visit)))
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ServerError && error.status === 401) {
          location.assign(signInPath(visit));
          return;
        }
        setState({ type: "problem", message: messageOf(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [visit]);

  /** They don't have the device or passkey that still unlocks: go on. */
  const goOn = useCallback(() => {
    const next = { ...visit, sure: true };
    history.replaceState(null, "", startOverPath(next));
    setVisit(next);
  }, [visit]);

  /** Signs out and back in, so the session is recent enough. */
  const signInAgain = useCallback(async () => {
    await client.current.signOut().catch(() => undefined);
    location.assign(signInPath(visit));
  }, [visit]);

  /** Deletes everything encrypted and the keys. */
  const startOver = useCallback(
    async (phrase: string) => {
      if (state.type !== "confirm") return;
      setState({ type: "working", email: state.email });
      try {
        await client.current.startOver(phrase);
        // This browser's keys and copy of the notes are from before, and of no use now. Wiping
        // them means the web editor makes new keys straight away, without asking again.
        await Vault.wipe().catch(() => {
          // Then the web editor says the account started over, and forgets them there
        });
        setState({ type: "done" });
      } catch (error) {
        if (error instanceof ServerError && error.code === "sign_in_again") {
          setState({ type: "sign_in_again" });
          return;
        }
        setState({ type: "problem", message: messageOf(error) });
      }
    },
    [state],
  );

  /** Back to Cilica: the web editor here, or (from the app) nowhere, since the app is elsewhere. */
  const back = useMemo(
    () => (visit.fromApp ? null : () => location.assign("/app")),
    [visit.fromApp],
  );

  return { state, visit, goOn, signInAgain, startOver, back };
}

/** A problem, said plainly. */
function messageOf(error: unknown): string {
  if (error instanceof ServerError) return error.message;
  return "Cilica couldn't reach the server. Check your connection, then reload this page.";
}
