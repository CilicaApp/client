/**
 * End-to-end encryption in plain words: what the status means for the Settings row, and how a
 * device in the list is described. Pure, so it is tested without a window.
 */

import type { AccountDevice, AccountPasskey, EncryptionStatus } from "@/ipc/types";
import { dayAndTime, relativeDate } from "@/lib/format";
import type { ChipTone } from "@/ui";

/** The Settings row for encryption: a chip and a sentence. */
export interface EncryptionSummary {
  label: string;
  tone: ChipTone;
  description: string;
}

/** What `status` means, for the "End-to-end encryption" row. `here` is "this Mac". */
export function encryptionSummary(status: EncryptionStatus, here: string): EncryptionSummary {
  switch (status.type) {
    case "off":
    case "checking":
      return {
        label: "Checking",
        tone: "neutral",
        description: "Checking your account's keys…",
      };
    case "unavailable":
      return {
        label: "Not reachable",
        tone: "warning",
        description: status.problem,
      };
    case "needs_set_up":
      return {
        label: "Making keys",
        tone: "accent",
        description: `Your account has no keys yet, so Cilica is making them on ${here}. Your notes are encrypted with them before they reach the server.`,
      };
    case "needs_unlock":
      return {
        label: "Locked",
        tone: "warning",
        description: `Your account is encrypted. Unlock it on ${here} with ${unlockWays(status)}.`,
      };
    case "awaiting_passkey":
      return {
        label: "Waiting",
        tone: "accent",
        description: "Waiting for you to touch your passkey in your browser.",
      };
    case "ready":
      return status.recovery_key_saved
        ? {
            label: "On",
            tone: "success",
            description: "Your notes are encrypted on your devices. The server can't read them.",
          }
        : {
            label: "Save your recovery key",
            tone: "warning",
            description:
              "Encryption is on, but you haven't confirmed saving a recovery key. Without it and without your devices, your notes can't be recovered.",
          };
    case "keys_changed":
      return {
        label: "Stopped",
        tone: "danger",
        description: `The encryption keys ${status.server_name} gave for your account don't match the ones ${here} saw before, so Cilica stopped using them. Nothing was encrypted to the new keys. Ask whoever runs the server what changed.`,
      };
    case "started_over":
      return {
        label: "Started over",
        tone: "warning",
        description: startedOverLine(status, here),
      };
  }
}

/**
 * What happened when the account started over, and what continuing does. The person who did it
 * recognises it; anyone else learns their notes were deleted and to change their password.
 */
export function startedOverLine(
  status: Extract<EncryptionStatus, { type: "started_over" }>,
  here: string,
): string {
  const when = dayAndTime(status.at);
  return `Your encrypted notes and keys on ${status.server_name} were deleted when your account started over${when ? ` (${when})` : ""}. Continue to make new keys on ${here}. If you didn't do this, change your password.`;
}

/** Platform names as people know them. */
const PLATFORMS: Record<string, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
  web: "Web",
  ios: "iOS",
  android: "Android",
};

/** "macOS", or the platform as the server named it. */
export function platformName(platform: string): string {
  return PLATFORMS[platform] ?? platform;
}

/** The line under a device's name: its platform and when it was last seen. */
export function deviceLine(device: AccountDevice, now: Date = new Date()): string {
  const platform = platformName(device.platform);
  if (device.this_device) return `${platform}. You're using it now.`;
  return `${platform}. Last seen ${seenWhen(relativeDate(device.last_seen_at, now))}.`;
}

/** The line under a passkey's name: when it was added, and when it last unlocked a device. */
export function passkeyLine(passkey: AccountPasskey, now: Date = new Date()): string {
  const added = `Added ${seenWhen(relativeDate(passkey.added_at, now))}.`;
  if (!passkey.last_used_at) return added;
  return `${added} Last unlocked ${seenWhen(relativeDate(passkey.last_used_at, now))}.`;
}

/** A compact relative date ("5m", "Yesterday", "12 Oct") as the end of a sentence. */
function seenWhen(seen: string): string {
  if (seen === "Now") return "just now";
  if (seen === "Yesterday") return "yesterday";
  if (/^\d+[mh]$/.test(seen)) return `${seen} ago`;
  return `on ${seen}`;
}

/** "your password, a passkey or your recovery key": the ways a locked account offers, in a line. */
export function unlockWays(status: Extract<EncryptionStatus, { type: "needs_unlock" }>): string {
  const ways = [
    status.has_password && "your password",
    status.has_passkey && "a passkey",
    status.has_recovery_key && "your recovery key",
  ].filter((way): way is string => Boolean(way));
  if (ways.length === 0) return "your recovery key";
  const last = ways[ways.length - 1] ?? "your recovery key";
  return ways.length === 1 ? last : `${ways.slice(0, -1).join(", ")} or ${last}`;
}
