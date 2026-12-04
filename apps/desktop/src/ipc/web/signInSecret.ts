/**
 * What the server's sign-in page leaves in `sessionStorage` for the page it signs in to, so signing
 * in also unlocks (docs/sync/crypto.md §11, §20): a passkey's PRF output after a passkey sign-in,
 * or the password's OPAQUE export key after a password sign-in. Every web page moves both out of
 * storage as it starts, whether or not it uses them, so they never stay where the browser's
 * session restore writes to disk. The web editor then takes each from memory, at most once.
 */
import { fromBase64Url, wipe } from "./bytes";
import type { PasskeyTouch } from "./passkeys";

/** Where the sign-in page leaves a passkey's touch. */
const PASSKEY_SECRET = "cilica.passkey-unlock";

/** Where the sign-in page leaves the password's export key. */
const PASSWORD_SECRET = "cilica.password-unlock";

/** How old either may be when the page picks it up: a stash left behind longer is ignored. */
const SIGN_IN_SECRET_MS = 2 * 60_000;

/** The length of an OPAQUE export key. */
const EXPORT_KEY_LENGTH = 64;

/** What the sign-in page left, parsed and checked fresh, once moved out of storage until it's taken. */
const claimed: Record<string, Record<string, unknown> | null> = {
  [PASSKEY_SECRET]: null,
  [PASSWORD_SECRET]: null,
};

/**
 * Moves what the sign-in page left out of `sessionStorage` into this page's memory, if it's from
 * the last two minutes. From there it waits, however long, until it's taken.
 */
export function claimSignInSecret(): void {
  for (const key of Object.keys(claimed)) {
    try {
      const raw = sessionStorage.getItem(key);
      sessionStorage.removeItem(key);
      const value = raw ? fresh(raw) : null;
      if (value) claimed[key] = value;
    } catch {
      // Storage is off in this browser
    }
  }
}

/** The passkey's touch from signing in, used at most once. Null when there's none or it's too old. */
export function takeSignInSecret(): PasskeyTouch | null {
  const value = take(PASSKEY_SECRET);
  if (!value || typeof value.credentialId !== "string" || typeof value.prf !== "string")
    return null;
  const prf = fromBase64Url(value.prf);
  return prf.length === 32 ? { credentialId: value.credentialId, prf } : null;
}

/** The password's export key from signing in, used at most once. Null when there's none or it's too old. */
export function takePasswordSecret(): Uint8Array | null {
  const value = take(PASSWORD_SECRET);
  if (!value || typeof value.exportKey !== "string") return null;
  const exportKey = fromBase64Url(value.exportKey);
  if (exportKey.length === EXPORT_KEY_LENGTH) return exportKey;
  wipe(exportKey);
  return null;
}

/** Takes one stash out of memory, claiming what storage holds first. */
function take(key: string): Record<string, unknown> | null {
  claimSignInSecret();
  const value = claimed[key] ?? null;
  claimed[key] = null;
  return value;
}

/** A stash parsed, if it's well formed and from the last two minutes. */
function fresh(raw: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value.at !== "number" || Date.now() - value.at > SIGN_IN_SECRET_MS) return null;
    return value;
  } catch {
    return null;
  }
}
