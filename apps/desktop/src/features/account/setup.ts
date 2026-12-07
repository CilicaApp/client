/**
 * Setting up sync as a walkthrough, worked out from what the app already knows: the account, its
 * plan and where encryption stands. The steps run down a rail; the open one shows what it needs,
 * the others fold to a line that says what was done or what comes. A step that turns out not to
 * apply (the plan for an account that has one, the recovery key for an account that already has
 * keys) folds away. Pure, so it is tested without a window.
 */
import type { EncryptionStatus, Entitlements } from "@/ipc/types";

export type SetupStepKey = "signin" | "plan" | "keys" | "recovery" | "sync";

/** What this setup has learned so far. Kept by the page while the walkthrough is on screen. */
export interface Walk {
  /** Cilica Cloud, or a server someone runs. */
  where: "cloud" | "own";
  /** The server's address, to sign in again after a problem. */
  url: string;
  /** Whether the account had keys before this device: "new" makes them, "existing" unlocks. */
  keys: "new" | "existing" | null;
  /** The plan step came up, so its line stays. */
  planShown: boolean;
  /** The person chose a plan later; setup carries on without one. */
  planLater: boolean;
}

export const newWalk = (where: Walk["where"], url: string): Walk => ({
  where,
  url,
  keys: null,
  planShown: false,
  planLater: false,
});

/** Everything the current step depends on. */
export interface SetupFacts {
  signedIn: boolean;
  /** The account's plan, once the server has said. */
  entitlements: Entitlements | null;
  encryption: EncryptionStatus | undefined;
  /** A recovery key is on screen until the person confirms they saved it. */
  recoveryKeyShown: boolean;
}

/** The plan step applies to a new Cilica Cloud account whose plan doesn't include sync yet. */
export function needsPlan(walk: Walk, facts: SetupFacts): boolean {
  const keys = walk.keys ?? keysPath(facts.encryption, facts.recoveryKeyShown);
  return (
    walk.where === "cloud" &&
    keys !== "existing" &&
    !walk.planLater &&
    facts.entitlements !== null &&
    !facts.entitlements.features.includes("sync")
  );
}

/** Statuses where this device can't open the account's notes yet. */
const LOCKED = new Set<EncryptionStatus["type"]>(["needs_unlock", "awaiting_passkey"]);

/**
 * Whether the account had keys before this device, when the status says. Unlocked with a saved
 * recovery key and none on screen, the keys were there already: a new account's keys are made
 * here first (and its recovery key shown), which marks the walk "new" before it gets that far.
 */
export function keysPath(
  status: EncryptionStatus | undefined,
  recoveryKeyShown: boolean,
): Walk["keys"] {
  if (recoveryKeyShown) return "new";
  if (!status) return null;
  if (status.type === "needs_set_up" || status.type === "started_over") return "new";
  if (LOCKED.has(status.type)) return "existing";
  if (status.type === "ready" && status.recovery_key_saved) return "existing";
  return null;
}

/**
 * Whether a signed-in account needs the walkthrough by itself, with no setup started on screen:
 * this device is locked, its keys are still to be made, or a recovery key isn't saved yet.
 * Statuses the page explains in place (checking, not reachable, keys changed) don't.
 */
export function needsSetup(status: EncryptionStatus | undefined, recoveryKeyShown: boolean) {
  if (recoveryKeyShown) return true;
  if (!status) return false;
  if (status.type === "ready") return !status.recovery_key_saved;
  return (
    status.type === "needs_set_up" || status.type === "started_over" || LOCKED.has(status.type)
  );
}

/** The step on screen. Before signing in it's always signing in. */
export function currentStep(walk: Walk, facts: SetupFacts): SetupStepKey {
  if (!facts.signedIn) return "signin";
  if (needsPlan(walk, facts)) return "plan";
  if (facts.recoveryKeyShown) return "recovery";
  const status = facts.encryption;
  if (status?.type === "ready") return status.recovery_key_saved ? "sync" : "recovery";
  return "keys";
}

/** One step on the rail and whether it applies. */
export interface SetupLine {
  key: SetupStepKey;
  /** Folded away: this setup doesn't need the step. */
  skip: boolean;
}

/**
 * The steps for this setup. Before the server has said, every step that might apply shows; once
 * it has, the ones that don't fold away.
 */
export function setupLines(walk: Walk, facts: SetupFacts): SetupLine[] {
  const planKnown = facts.signedIn && facts.entitlements !== null;
  const plan = walk.where === "cloud" && walk.keys !== "existing" && (walk.planShown || !planKnown);
  return [
    { key: "signin", skip: false },
    { key: "plan", skip: !plan },
    { key: "keys", skip: false },
    { key: "recovery", skip: walk.keys === "existing" },
    { key: "sync", skip: false },
  ];
}

/** A folded step's one line: what it is and a hint, or what was done and how. */
export interface StepLine {
  title: string;
  hint?: string;
}

/** What the folded lines can name, once it is known. */
export interface StepWords {
  /** "this Mac". */
  here: string;
  /** The account signed in to. */
  email: string | null;
  /** The plan's name, once the server has said. */
  plan: string | null;
  /** How this device was unlocked, when the person chose a way ("your passkey"). */
  unlockedWith: string | null;
}

/** The line a step folds to: a later step says what it will ask, a finished one what was done. */
export function stepLine(
  key: SetupStepKey,
  state: "done" | "later",
  walk: Walk,
  words: StepWords,
): StepLine {
  const { here } = words;
  const done = state === "done";
  switch (key) {
    case "signin":
      return done
        ? { title: "Signed in", hint: words.email ? `as ${words.email}` : undefined }
        : { title: "Sign in" };
    case "plan":
      if (!done) return { title: "Choose a plan", hint: "A new Cilica Cloud account picks one." };
      return walk.planLater
        ? { title: "Plan", hint: "Choose one any time in Account and sync." }
        : { title: "Plan chosen", hint: words.plan ?? undefined };
    case "keys":
      if (walk.keys === "existing") {
        return done
          ? {
              title: "Notes unlocked",
              hint: words.unlockedWith ? `with ${words.unlockedWith}` : `on ${here}`,
            }
          : { title: "Unlock your notes", hint: `Bring your keys to ${here}.` };
      }
      return done
        ? { title: "Encryption on", hint: `Your keys were made on ${here}.` }
        : walk.keys === "new"
          ? { title: "Turn on encryption", hint: `Cilica makes your keys on ${here}.` }
          : { title: "Encryption", hint: `Notes are locked on ${here} before they're sent.` };
    case "recovery":
      return done
        ? { title: "Recovery key saved", hint: "Make a new one any time in Account and sync." }
        : { title: "Save your recovery key", hint: "A new account gets one." };
    case "sync":
      return done
        ? { title: "First sync done", hint: "Changes now sync as you write." }
        : { title: "First sync", hint: `Your notes, locked on ${here}, then sent.` };
  }
}

/** Where a line stands against the step on screen. */
export type LineState = "done" | "now" | "later";

/** Each shown line's state, and the step's place among the lines that apply ("Step 2 of 4"). */
export function lineStates(
  lines: readonly SetupLine[],
  current: SetupStepKey,
  finished = false,
): { states: Record<SetupStepKey, LineState>; index: number; count: number } {
  const shown = lines.filter((l) => !l.skip);
  const index = Math.max(
    0,
    shown.findIndex((l) => l.key === current),
  );
  const states = {} as Record<SetupStepKey, LineState>;
  for (const line of lines) {
    const at = shown.findIndex((l) => l.key === line.key);
    states[line.key] = at === -1 || at > index ? "later" : at < index || finished ? "done" : "now";
  }
  return { states, index, count: shown.length };
}

/**
 * Why a locked device asks for more than the sign-in, in one line. When the password can't open
 * the notes (the password was reset since, and no device that holds the keys has signed in with the new one yet), it says so and names the
 * ways that can, since that's the moment people wonder why their password wasn't enough.
 */
export function unlockReason(
  status: Extract<EncryptionStatus, { type: "needs_unlock" | "awaiting_passkey" }>,
): string {
  if (status.type === "needs_unlock" && status.has_password) {
    return "Your notes are encrypted with keys only your devices hold. Your password brings them here.";
  }
  const passkey = status.type === "awaiting_passkey" || status.has_passkey;
  const key = status.type === "awaiting_passkey" || status.has_recovery_key;
  const ways =
    passkey && key ? "a passkey or your recovery key" : passkey ? "a passkey" : "your recovery key";
  return `Your password doesn't open your notes yet. Use ${ways} once to bring your keys here.`;
}

/** The keys step's title and lead, for where encryption stands. `here` is "this Mac". */
export function keysStepCopy(
  status: EncryptionStatus | undefined,
  here: string,
  server: string,
): { title: string; description: string } {
  switch (status?.type) {
    case "needs_unlock":
    case "awaiting_passkey":
      return { title: `Unlock ${here}`, description: unlockReason(status) };
    case "started_over":
      return {
        title: "Your account started over",
        description: `Your encrypted notes on ${server} were deleted. Continue to make new keys on ${here}. If you didn't do this, change your password.`,
      };
    case "keys_changed":
      return {
        title: "Cilica stopped using these keys",
        description: `The keys ${server} gave for your account don't match the ones ${here} saw before. Nothing was encrypted to them. Ask whoever runs the server what changed.`,
      };
    case "unavailable":
      return { title: "Checking your keys", description: status.problem };
    case "needs_set_up":
      return {
        title: "Encrypt your notes",
        description:
          "Notes are locked on this device before they're sent. The keys stay on your devices, so whoever runs the server can't read them.",
      };
    default:
      return {
        title: "Checking your keys",
        description: `Cilica is asking ${server} whether your account has keys yet.`,
      };
  }
}
