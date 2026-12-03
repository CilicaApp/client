/**
 * What the web editor says over open notes when this browser's keys stop being enough and
 * following the account can't happen behind the scenes (crypto.md §15): its session ended, it has
 * to be unlocked again, the account started over, or its keys don't check out. Pure, so it is
 * tested without a window.
 */
import { encryptionSummary, startedOverLine } from "@/features/account/encryption";
import type { EncryptionStatus } from "@/ipc/types";
import type { PixelArtName } from "@/ui";

/** The way on the dialog offers. */
export type KeysPromptAction =
  /** Go to the sign-in page, which comes back to the editor. */
  | { type: "sign_in" }
  /** The encryption flow: unlocking, continuing after a start-over, or the new recovery key. */
  | { type: "flow" }
  /** Ask the server about the keys again. */
  | { type: "check"; label: string };

/** One state of the dialog. */
export interface KeysPrompt {
  art: PixelArtName;
  title: string;
  line: string;
  action: KeysPromptAction;
  /** Whether Sign out is offered: not while a new recovery key is still unsaved. */
  signOut: boolean;
}

/**
 * The dialog for `status` with the notes open, or `null` when there's nothing to ask. `keyOnScreen`
 * while a recovery key made in the dialog is showing, which keeps it open until it's saved.
 */
export function keysPrompt(
  status: EncryptionStatus,
  { server, keyOnScreen }: { server: string; keyOnScreen: boolean },
): KeysPrompt | null {
  if (keyOnScreen)
    return {
      art: "key",
      title: "Save your new recovery key",
      line: "Your keys are made and your notes are encrypted with them. Keep this key somewhere safe: it's the one thing nobody can reset for you.",
      action: { type: "flow" },
      signOut: false,
    };
  switch (status.type) {
    case "ready":
    case "checking":
      return null;
    case "off":
      return {
        art: "browserOff",
        title: "This browser was signed out",
        line: "Your session here ended, so your notes stopped syncing. This happens when this browser is removed from your account or signed out somewhere else. Sign in again to carry on.",
        action: { type: "sign_in" },
        signOut: false,
      };
    case "needs_unlock":
    case "awaiting_approval":
    case "awaiting_passkey":
      return {
        art: "browserKey",
        title: "Unlock this browser again",
        line: "Your notes are locked here until this browser has a copy of your keys again.",
        action: { type: "flow" },
        signOut: true,
      };
    case "needs_set_up":
      return {
        art: "key",
        title: "Making your keys",
        line: encryptionSummary(status, "this browser").description,
        action: { type: "flow" },
        signOut: false,
      };
    case "started_over":
      return {
        art: "noteFresh",
        title: "Your notes were started over",
        line: startedOverLine(status, "this browser"),
        action: { type: "flow" },
        signOut: true,
      };
    case "keys_changed":
      return {
        art: "keyCross",
        title: "Your account's keys don't match",
        line: encryptionSummary(status, "this browser").description,
        action: { type: "check", label: "Check again" },
        signOut: true,
      };
    case "unavailable":
      return {
        art: "unplugged",
        title: "Your notes stopped syncing",
        line: status.problem || `Cilica can't reach ${server} right now.`,
        action: { type: "check", label: "Try again" },
        signOut: true,
      };
  }
}
