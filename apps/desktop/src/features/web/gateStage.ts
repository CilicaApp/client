/**
 * Which screen the web editor's gate shows before the notes open, and what kind of page that is.
 * Pure, so it is tested without a window.
 */
import type { EncryptionStatus } from "@/ipc/types";
import type { PageKind } from "@/ui";

/** A screen of the gate. */
export type GateStage =
  | "set_up"
  | "started_over"
  | "save_key"
  | "choose"
  | "approving"
  | "recovery_key"
  | "keys_changed"
  | "unavailable";

/**
 * Where encryption stands, plus what the person chose here: `keyOnScreen` while a recovery key
 * made here is showing, `usingKey` once they picked the recovery key over approval.
 */
export function gateStage(
  status: EncryptionStatus,
  { keyOnScreen, usingKey }: { keyOnScreen: boolean; usingKey: boolean },
): GateStage {
  // A recovery key on screen comes first, whatever else is going on
  if (keyOnScreen || status.type === "ready") return "save_key";
  // Problems outrank a choice made earlier
  if (status.type === "keys_changed") return "keys_changed";
  if (status.type === "started_over") return "started_over";
  if (status.type === "unavailable") return "unavailable";
  if (status.type === "needs_set_up") return "set_up";
  if (usingKey) return "recovery_key";
  return status.type === "awaiting_approval" ? "approving" : "choose";
}

/** How a stage is shown: its kind of page, the tab's title, and its place in a flow. */
export interface GatePage {
  kind: PageKind;
  title: string;
  track: { label: string; step: number; of: number } | null;
  /** Whether Sign out is offered: not while a recovery key made here is still unsaved. */
  signOut: boolean;
}

/** The page for each stage. */
export function gatePage(stage: GateStage): GatePage {
  const unlock = (step: number) => ({
    label: "Unlock this browser",
    step,
    of: 2,
  });
  switch (stage) {
    // The first device makes the keys by itself; saving the recovery key is the one step
    case "set_up":
      return {
        kind: "wait",
        title: "Making your keys",
        track: null,
        signOut: false,
      };
    case "save_key":
      // This browser may hold the only copy of the keys until the recovery key is saved
      return {
        kind: "ask",
        title: "Save your recovery key",
        track: null,
        signOut: false,
      };
    case "started_over":
      return {
        kind: "stop",
        title: "Notes started over",
        track: null,
        signOut: true,
      };
    case "choose":
      return {
        kind: "ask",
        title: "Unlock your notes",
        track: unlock(1),
        signOut: true,
      };
    case "approving":
      return {
        kind: "ask",
        title: "Approve this browser",
        track: unlock(2),
        signOut: true,
      };
    case "recovery_key":
      return {
        kind: "ask",
        title: "Enter your recovery key",
        track: unlock(2),
        signOut: true,
      };
    case "keys_changed":
      return {
        kind: "fault",
        title: "Keys don't match",
        track: null,
        signOut: true,
      };
    case "unavailable":
      return {
        kind: "fault",
        title: "Can't connect",
        track: null,
        signOut: true,
      };
  }
}
