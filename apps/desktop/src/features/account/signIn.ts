/**
 * Signing in through the browser, as one small state machine shared by the setup step and
 * Settings › Account and sync: look up a server (own servers only), ask it for a code, wait while
 * the person approves it in the browser, then signed in or a reason it did not work.
 */
import type { AppError, ServerInfo, SignInCode } from "@/ipc/types";

export type SignInState =
  | { phase: "idle" }
  /** Looking up the server at an address the person typed. */
  | { phase: "checking" }
  /** The server answered: its name and what it offers are on screen. */
  | { phase: "found"; server: ServerInfo }
  /** Asking the server for a code. */
  | { phase: "starting"; server: ServerInfo | null }
  /** The browser is open; the code is on screen until the person approves. */
  | { phase: "waiting"; code: SignInCode }
  | { phase: "failed"; message: string; server: ServerInfo | null }
  | { phase: "signed_in" };

export type SignInAction =
  | { type: "check" }
  | { type: "found"; server: ServerInfo }
  | { type: "start" }
  | { type: "started"; code: SignInCode }
  | { type: "finished"; id: string; error: AppError | null }
  | { type: "failed"; message: string }
  | { type: "cancel" }
  | { type: "reset" };

export const initialSignIn: SignInState = { phase: "idle" };

/** The server already on screen, kept through retries and failures. */
export function shownServer(state: SignInState): ServerInfo | null {
  switch (state.phase) {
    case "found":
      return state.server;
    case "starting":
    case "failed":
      return state.server;
    case "waiting":
      return state.code.server;
    default:
      return null;
  }
}

export function signInReducer(state: SignInState, action: SignInAction): SignInState {
  switch (action.type) {
    case "check":
      return { phase: "checking" };
    case "found":
      return { phase: "found", server: action.server };
    case "start":
      return { phase: "starting", server: shownServer(state) };
    case "started":
      return { phase: "waiting", code: action.code };
    case "finished": {
      // Only the sign-in on screen counts; an older one may finish late
      if (state.phase !== "waiting" || state.code.id !== action.id) return state;
      if (!action.error) return { phase: "signed_in" };
      if (action.error.code === "cancelled") return backTo(state.code.server);
      return { phase: "failed", message: action.error.message, server: state.code.server };
    }
    case "failed":
      return { phase: "failed", message: action.message, server: shownServer(state) };
    case "cancel":
      return backTo(shownServer(state));
    case "reset":
      return initialSignIn;
  }
}

/** Back to the server card, or to the start when there is none. */
function backTo(server: ServerInfo | null): SignInState {
  return server ? { phase: "found", server } : initialSignIn;
}

/** True while something is in flight and the controls should wait. */
export function isBusy(state: SignInState): boolean {
  return state.phase === "checking" || state.phase === "starting";
}
