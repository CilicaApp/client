/**
 * What the passkey page shows for each moment: its kind of browser page, the tab's title, the
 * illustration, the heading and the line. Pure, so it is tested without a window.
 */
import type { PageKind, PixelArtName } from "@/ui";
import type { PasskeyPageState } from "./usePasskeyPage";

/** One moment of the passkey page, as shown. */
export interface PasskeyScreen {
  kind: PageKind;
  tab: string;
  art: PixelArtName;
  title: string;
  line: string;
}

/** The screen for `state`. Loading has no art or words beyond its title: its loader says it. */
export function passkeyScreen(state: PasskeyPageState): PasskeyScreen {
  switch (state.type) {
    case "loading":
      return {
        kind: "wait",
        tab: "Getting ready",
        art: "touch",
        title: "Getting ready",
        line: "",
      };
    case "incomplete":
      return {
        kind: "stop",
        tab: "Link incomplete",
        art: "linkOff",
        title: "Part of this link is missing",
        line: "Go back to Cilica and choose Use your passkey again.",
      };
    case "ready":
    case "working":
      return state.mode === "unlock"
        ? {
            kind: "ask",
            tab: "Unlock Cilica",
            art: "touch",
            title: "Unlock Cilica on your computer",
            line: "Touch your passkey. Your keys go straight to Cilica, sealed so only it can open them.",
          }
        : {
            kind: "ask",
            tab: "Add a passkey",
            art: "touch",
            title: "Add a passkey",
            line: "Then a new computer or browser unlocks your notes with one touch.",
          };
    case "done":
      if (state.already)
        return {
          kind: "done",
          tab: "Passkey here",
          art: "keyCheck",
          title: "You already have a passkey here",
          line: "It signs you in and unlocks your notes. To add another, use a security key or another device.",
        };
      return state.mode === "unlock"
        ? {
            kind: "done",
            tab: "Unlocked",
            art: "laptopCheck",
            title: "Cilica is unlocked",
            line: "Go back to Cilica. You can close this tab.",
          }
        : {
            kind: "done",
            tab: "Passkey added",
            art: "keyCheck",
            title: "Passkey added",
            line: "A new computer or browser can now unlock your notes with one touch. Go back to Cilica; you can close this tab.",
          };
    case "problem":
      return {
        kind: "fault",
        tab: "Didn't work",
        art: "touch",
        title: "Your passkey didn't work",
        line: state.message,
      };
  }
}
