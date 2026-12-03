/**
 * The passkey PRF output the server's sign-in page leaves in `sessionStorage` for the page it signs
 * in to, so signing in and unlocking take one touch (docs/sync/crypto.md §11). Every web page moves
 * it out of storage as it starts, whether or not it uses it, so it never stays where the browser's
 * session restore writes to disk. The web editor then takes it from memory, at most once.
 */
import { fromBase64Url } from "./bytes";
import type { PasskeyTouch } from "./passkeys";

/** Where the sign-in page leaves it. */
const SIGN_IN_SECRET = "cilica.passkey-unlock";

/** How long it stays usable after signing in. */
const SIGN_IN_SECRET_MS = 2 * 60_000;

/** What the sign-in page left, once moved out of storage and until it's taken. */
let claimed: string | null = null;

/** Moves what the sign-in page left out of `sessionStorage` into this page's memory. */
export function claimSignInSecret(): void {
  try {
    const raw = sessionStorage.getItem(SIGN_IN_SECRET);
    sessionStorage.removeItem(SIGN_IN_SECRET);
    if (raw) claimed = raw;
  } catch {
    // Storage is off in this browser
  }
}

/** The passkey's touch from signing in, used at most once. Null when there's none or it's too old. */
export function takeSignInSecret(): PasskeyTouch | null {
  claimSignInSecret();
  const raw = claimed;
  claimed = null;
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { credentialId?: unknown; prf?: unknown; at?: unknown };
    if (typeof value.credentialId !== "string" || typeof value.prf !== "string") return null;
    if (typeof value.at !== "number" || Date.now() - value.at > SIGN_IN_SECRET_MS) return null;
    const prf = fromBase64Url(value.prf);
    return prf.length === 32 ? { credentialId: value.credentialId, prf } : null;
  } catch {
    return null;
  }
}
