/**
 * What signing out of the web editor says. Signing out removes this browser from the account and
 * deletes its keys and its copy of the notes. When this browser holds the only copy of the keys (no
 * other device has them, no passkey can unlock), that leaves the recovery key as the only way back
 * in, so the dialog warns and offers to make a backup first. Otherwise it's a plain confirm that
 * names the way back. Pure, so it's tested without a window.
 */
import type { AccountDevice, AccountPasskey } from "@/ipc/types";

/** How risky signing out of this browser is. */
export type SignOutRisk =
  /** Nothing else has the keys: only the recovery key gets back in. */
  | { type: "only_copy" }
  /** Another device or a passkey still unlocks, named so the person knows the way back. */
  | { type: "elsewhere"; device: string | null; passkey: boolean };

/**
 * The risk, from the account's `devices` (this browser among them) and `passkeys`. Unknown lists
 * (still loading, or couldn't load) count as risky, so the warning errs on the side of showing.
 */
export function signOutRisk(
  devices: readonly AccountDevice[] | undefined,
  passkeys: readonly AccountPasskey[] | undefined,
): SignOutRisk {
  const other = devices?.find((device) => !device.this_device && device.verified);
  const passkey = !!passkeys?.some((key) => key.unlocks && key.verified);
  if (!other && !passkey) return { type: "only_copy" };
  return { type: "elsewhere", device: other?.name ?? null, passkey };
}

/** The plain confirm's line: what signing out does, and the way back in. */
export function signOutLine(risk: Extract<SignOutRisk, { type: "elsewhere" }>): string {
  const way =
    risk.device && risk.passkey
      ? `approve it from ${risk.device} or use your passkey`
      : risk.device
        ? `approve it from ${risk.device}`
        : "use your passkey";
  return `Your keys and notes are deleted from this browser. To come back, sign in and ${way}.`;
}
