/**
 * Recovery keys as people read, type and check them (docs/sync/crypto.md §3): 56 Crockford
 * base32 characters in 14 groups of four. These helpers only shape and compare text; whether a
 * key is valid (its checksum) and what it unlocks is decided by the backend.
 */

/** The Crockford base32 alphabet: no I, L, O or U. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Characters in a recovery key, without hyphens. */
export const RECOVERY_KEY_LENGTH = 56;

/** Characters per printed group. */
const GROUP = 4;

/**
 * The characters as the backend reads them: upper case, hyphens and spaces dropped, I and L read
 * as 1 and O as 0. Characters outside the alphabet are kept, so they can be pointed out.
 */
export function normaliseRecoveryKey(text: string): string {
  return text.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
}

/** The key in its groups of four, for showing it. */
export function recoveryKeyGroups(code: string): string[] {
  const characters = normaliseRecoveryKey(code);
  const groups: string[] = [];
  for (let i = 0; i < characters.length; i += GROUP) groups.push(characters.slice(i, i + GROUP));
  return groups;
}

/** Where a typed key stands before it is sent: complete, still short, too long, or a stray character. */
export type RecoveryKeyShape =
  | { kind: "complete" }
  | { kind: "short"; missing: number }
  | { kind: "long" }
  | { kind: "stray"; character: string };

/** How a typed key looks so far. */
export function recoveryKeyShape(text: string): RecoveryKeyShape {
  const characters = normaliseRecoveryKey(text);
  const stray = [...characters].find((c) => !ALPHABET.includes(c));
  if (stray) return { kind: "stray", character: stray };
  if (characters.length < RECOVERY_KEY_LENGTH)
    return { kind: "short", missing: RECOVERY_KEY_LENGTH - characters.length };
  if (characters.length > RECOVERY_KEY_LENGTH) return { kind: "long" };
  return { kind: "complete" };
}

/** True when `typed` is the key's last group, read as loosely as the key itself. */
export function matchesLastGroup(code: string, typed: string): boolean {
  const groups = recoveryKeyGroups(code);
  const last = groups[groups.length - 1];
  return Boolean(last) && normaliseRecoveryKey(typed) === last;
}
