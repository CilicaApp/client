/**
 * Signing in, as one small state machine shared by the setup step and Settings › Account and
 * sync: look up a server (own servers only), then sign in with an email and password in the app
 * (and a two-factor code when the account uses one), or with a passkey by opening the server's
 * sign-in page and waiting while the person finishes in the browser. Then signed in, or a reason
 * it did not work.
 */
import type { AppError, BrowserSignIn, ServerInfo } from "@/ipc/types";

export type SignInState =
  | { phase: "idle" }
  /** Looking up the server at an address the person typed. */
  | { phase: "checking" }
  /** The server answered: its name and what it offers are on screen. */
  | { phase: "found"; server: ServerInfo }
  /** The email and password form for the server at `url`. `busy` while signing in. */
  | {
      phase: "password";
      url: string;
      server: ServerInfo | null;
      busy: boolean;
      problem: string | null;
    }
  /** The account uses two-step verification: a code finishes signing in. */
  | { phase: "code"; url: string; server: ServerInfo; busy: boolean; problem: string | null }
  /** Getting ready and opening the sign-in page. */
  | { phase: "starting"; server: ServerInfo | null }
  /** The browser is open on the sign-in page until the person finishes there. */
  | { phase: "waiting"; signIn: BrowserSignIn }
  | { phase: "failed"; message: string; server: ServerInfo | null }
  | { phase: "signed_in" };

export type SignInAction =
  | { type: "check" }
  | { type: "found"; server: ServerInfo }
  /** Show the password form for the server at `url`. */
  | { type: "begin"; url: string }
  /** Signing in with the password, or checking the code. */
  | { type: "submit" }
  | { type: "needs_code"; server: ServerInfo }
  | { type: "signed_in" }
  /** The password or code didn't work: say why, and let the person try again. */
  | { type: "refused"; message: string }
  | { type: "start" }
  | { type: "started"; signIn: BrowserSignIn }
  | { type: "finished"; id: string; error: AppError | null }
  | { type: "failed"; message: string }
  | { type: "cancel" }
  | { type: "reset" };

export const initialSignIn: SignInState = { phase: "idle" };

/** The server already on screen, kept through retries and failures. */
export function shownServer(state: SignInState): ServerInfo | null {
  switch (state.phase) {
    case "found":
    case "password":
    case "code":
      return state.server;
    case "starting":
    case "failed":
      return state.server;
    case "waiting":
      return state.signIn.server;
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
    case "begin":
      return {
        phase: "password",
        url: action.url,
        server: shownServer(state),
        busy: false,
        problem: null,
      };
    case "submit":
      return state.phase === "password" || state.phase === "code"
        ? { ...state, busy: true, problem: null }
        : state;
    case "needs_code":
      if (state.phase !== "password") return state;
      return { phase: "code", url: state.url, server: action.server, busy: false, problem: null };
    case "signed_in":
      return { phase: "signed_in" };
    case "refused":
      return state.phase === "password" || state.phase === "code"
        ? { ...state, busy: false, problem: action.message }
        : { phase: "failed", message: action.message, server: shownServer(state) };
    case "start":
      return { phase: "starting", server: shownServer(state) };
    case "started":
      return { phase: "waiting", signIn: action.signIn };
    case "finished": {
      // Only the sign-in on screen counts; an older one may finish late
      if (state.phase !== "waiting" || state.signIn.id !== action.id) return state;
      if (!action.error) return { phase: "signed_in" };
      if (action.error.code === "cancelled") return backTo(state.signIn.server);
      return { phase: "failed", message: action.error.message, server: state.signIn.server };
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
  return (
    state.phase === "checking" ||
    state.phase === "starting" ||
    ((state.phase === "password" || state.phase === "code") && state.busy)
  );
}

/** The server's own pages for what the app doesn't do itself. */
export const serverPage = {
  forgotPassword: (url: string) => `${url.replace(/\/$/, "")}/forgot-password`,
  signUp: (url: string) => `${url.replace(/\/$/, "")}/signup`,
};
