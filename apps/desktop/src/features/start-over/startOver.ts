/**
 * Where the start-over page stands (`<server>/start-over`), and how each moment is shown. For
 * someone who lost every device, passkey and recovery key: nobody can open their notes, the server
 * included, so the page deletes what's encrypted and they begin again with new keys. Pure, so it
 * is tested without a window.
 *
 * The page checks, in order: that they're signed in, that there are keys to start over from, that
 * nothing could still unlock them (a device, a passkey), and that they signed in in the last few
 * minutes. Only then does it ask them to confirm.
 */
import type { StartOverCheckWire } from "@/ipc/web/server/client";
import type { PageKind, PixelArtName } from "@/ui";

/** What the person types to confirm. The server checks it too. */
export const START_OVER_PHRASE = "start over";

/** What the page shows. */
export type StartOverState =
  | { type: "loading" }
  | { type: "no_keys" }
  | {
      type: "still_unlocks";
      devices: StartOverCheckWire["devices"];
      passkeys: number;
    }
  | { type: "sign_in_again" }
  | { type: "confirm"; email: string }
  | { type: "working"; email: string }
  | { type: "done" }
  | { type: "problem"; message: string };

/** Where the page came from and what's been said already, read from its address. */
export interface StartOverVisit {
  /** Opened from the desktop app, so "go back" means the app, not the web editor. */
  fromApp: boolean;
  /** Already said they don't have the device or passkey that still unlocks. */
  sure: boolean;
}

/** The moment for an account as the server described it. */
export function startOverStage(check: StartOverCheckWire, visit: StartOverVisit): StartOverState {
  if (!check.hasKeys) return { type: "no_keys" };
  if (!visit.sure && (check.devices.length > 0 || check.unlockingPasskeys > 0))
    return {
      type: "still_unlocks",
      devices: check.devices,
      passkeys: check.unlockingPasskeys,
    };
  if (!check.fresh) return { type: "sign_in_again" };
  return { type: "confirm", email: check.email };
}

/** Whether `typed` is the confirmation phrase. Case and spaces at the ends don't matter. */
export function matchesPhrase(typed: string): boolean {
  return typed.trim().toLowerCase() === START_OVER_PHRASE;
}

/** The page's own address, for coming back to after signing in. */
export function startOverPath(visit: StartOverVisit): string {
  const params = new URLSearchParams();
  if (visit.fromApp) params.set("from", "app");
  if (visit.sure) params.set("sure", "1");
  const query = params.toString();
  return query ? `/start-over?${query}` : "/start-over";
}

/** Reads the visit from the page's query. */
export function readVisit(search: string): StartOverVisit {
  const params = new URLSearchParams(search);
  return {
    fromApp: params.get("from") === "app",
    sure: params.get("sure") === "1",
  };
}

/** How a moment is shown: its kind of page, the tab, the art, the heading and the line. */
export interface StartOverScreen {
  kind: PageKind;
  tab: string;
  art: PixelArtName;
  title: string;
  line: string;
}

/** The screen for `state`. `confirm` and `working` draw their own body under this heading. */
export function startOverScreen(state: StartOverState, visit: StartOverVisit): StartOverScreen {
  const back = backLabel(visit);
  switch (state.type) {
    case "loading":
      return {
        kind: "wait",
        tab: "Start over",
        art: "noteFresh",
        title: "Checking your account",
        line: "",
      };
    case "no_keys":
      return {
        kind: "stop",
        tab: "Nothing to start over",
        art: "noteFresh",
        title: "There's nothing to start over",
        line: "Your account has no encrypted notes or keys yet, so there's nothing to lose. Cilica makes your keys the first time you open it.",
      };
    case "still_unlocks":
      return {
        kind: "stop",
        tab: "Your keys aren't lost",
        art: state.devices.length > 0 ? "laptopCheck" : "touch",
        title: stillUnlocksTitle(state),
        line:
          state.devices.length > 0
            ? "Unlock here with your password, a passkey or your recovery key, and all your notes come back. If you've lost those, make a new recovery key on that device. Nothing is deleted."
            : "Choose Use your passkey to unlock, and all your notes come back. Nothing is deleted.",
      };
    case "sign_in_again":
      return {
        kind: "ask",
        tab: "Sign in again",
        art: "lock",
        title: "Sign in again to continue",
        line: "Starting over deletes your notes, so Cilica checks it's really you first.",
      };
    case "confirm":
    case "working":
      return {
        kind: "stop",
        tab: "Start over",
        art: "noteFresh",
        title: "Start your notes over",
        line: "Without a key, nobody can open your notes, Cilica included. Starting over deletes them, so you can begin again with new keys.",
      };
    case "done":
      return {
        kind: "done",
        tab: "Notes cleared",
        art: "noteFresh",
        title: "Your notes were cleared",
        line: `${back}, and it makes new keys. This time, save the recovery key and add a passkey. We emailed you to say this happened.`,
      };
    case "problem":
      return {
        kind: "fault",
        tab: "Didn't work",
        art: "noteFresh",
        title: "Your notes weren't cleared",
        line: state.message,
      };
  }
}

/** The way back to Cilica: the app it was opened from, or the web editor here. */
export function backLabel(visit: StartOverVisit): string {
  return visit.fromApp ? "Go back to Cilica" : "Open Cilica";
}

/** Names what still unlocks: the newest device, or the passkeys. */
function stillUnlocksTitle(state: Extract<StartOverState, { type: "still_unlocks" }>): string {
  const [newest] = state.devices;
  if (newest) return `${newest.name} still has your keys`;
  return state.passkeys === 1 ? "Your passkey can still unlock" : "Your passkeys can still unlock";
}

/** When a device was last used, in words ("today", "3 days ago"). */
export function lastSeen(iso: string, now = Date.now()): string {
  const days = Math.floor((now - Date.parse(iso)) / 86_400_000);
  if (!Number.isFinite(days) || days <= 0) return "Used today";
  if (days === 1) return "Used yesterday";
  if (days < 60) return `Used ${days} days ago`;
  return `Used ${Math.floor(days / 30)} months ago`;
}
