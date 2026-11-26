/**
 * Which screen the web editor's gate shows before the notes open. Pure, so it is tested without a
 * window.
 */
import type { EncryptionStatus } from "@/ipc/types";

/** A screen of the gate. */
export type GateStage =
  | "set_up"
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
  if (status.type === "unavailable") return "unavailable";
  if (status.type === "needs_set_up") return "set_up";
  if (usingKey) return "recovery_key";
  return status.type === "awaiting_approval" ? "approving" : "choose";
}
