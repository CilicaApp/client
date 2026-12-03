/**
 * End-to-end encryption and devices in the browser preview. Signing in to a self-hosted "Home
 * server" finds an account without keys (set up here, then save the recovery key); Cilica Cloud
 * finds one with keys and another device (approve from it, or use the recovery key). Approval
 * comes by itself after a few seconds (`?fresh`: Cilica Cloud is a new account without keys too).
 * A recovery key starting "0000" is the wrong one.
 *
 * URL flags with `?signedIn`: `&keys=new` or `&keys=locked` start there instead of unlocked,
 * `&keys=checking` stays on the check (the web editor's loader), `&keys=changed` and `&keys=away`
 * show its two faults, `&keys=alone` is unlocked with this device as the only key holder (no other
 * device, no passkey: the sign-out warning and the backup notice), and `&approval` has a new
 * device ask to join a few seconds after unlocking. `&keysLater=` starts unlocked and moves to one
 * of those a few seconds in (`locked` as after a rotation that left this device out, or `off` as
 * after the session ended), for the web editor's dialog over open notes.
 * Add `&window=web` to see the web editor's unlock screens instead of Settings.
 */
import type {
  AccountDevice,
  AccountPasskey,
  AccountStatus,
  DeviceApprovalRequest,
  EncryptionStatus,
  PasskeyAdding,
  RecoveryKey,
} from "@/ipc/types";
import { RECOVERY_KEY_LENGTH, recoveryKeyGroups, recoveryKeyShape } from "@/lib/recoveryKey";
import type { MockContext } from "./state";
import { Timers } from "./timers";
import { ago, appError, flag, iso, time } from "./util";

/** A locked account with every way in. */
const LOCKED: EncryptionStatus = {
  type: "needs_unlock",
  has_recovery_key: true,
  has_passkey: true,
  problem: null,
};

/** How long the pretend browser takes to add a passkey. */
const PASSKEY_MS = 4000;

/** A passkey that unlocks, as the preview lists it. */
function newPasskey(name: string, addedDaysAgo = 0): AccountPasskey {
  const now = Date.now();
  return {
    id: `passkey_${name.replace(/\W+/g, "_").toLowerCase()}`,
    name,
    added_at: ago(now, { days: addedDaysAgo }),
    last_used_at: addedDaysAgo ? ago(now, { days: 2 }) : null,
    unlocks: true,
    verified: true,
  };
}

/** How long the pretend other device takes to approve. */
const APPROVE_MS = 6000;
/** How long after unlocking the pretend new device asks to join (with `&approval`). */
const REQUEST_MS = 5000;

/** A fresh, well-formed (but pretend) recovery key. */
function recoveryKey(): RecoveryKey {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let characters = "";
  while (characters.length < RECOVERY_KEY_LENGTH)
    characters += alphabet[Math.floor(Math.random() * alphabet.length)];
  return { code: recoveryKeyGroups(characters).join("-") };
}

/** The account's devices as the preview starts with them. */
function seedDevices(): AccountDevice[] {
  const now = Date.now();
  return [
    {
      id: "device_this",
      name: "Neo's MacBook Pro",
      platform: "macos",
      added_at: ago(now, { days: 40 }),
      last_seen_at: iso(now),
      this_device: true,
      verified: true,
    },
    {
      id: "device_studio",
      name: "Studio iMac",
      platform: "macos",
      added_at: ago(now, { days: 90 }),
      last_seen_at: ago(now, { hours: 3 }),
      this_device: false,
      verified: true,
    },
    {
      id: "device_work",
      name: "Work laptop",
      platform: "windows",
      added_at: ago(now, { days: 12 }),
      last_seen_at: ago(now, { days: 6 }),
      this_device: false,
      verified: true,
    },
  ];
}

/** How long `&keysLater` waits before the keys need the person. */
const LATER_MS = 4000;

/** The status the preview opens with, from the URL flags. */
function initialStatus(account: AccountStatus): EncryptionStatus {
  if (account.type === "local") return { type: "off" };
  return namedStatus(flag("keys")) ?? { type: "ready", recovery_key_saved: true };
}

/** The status a `keys` flag names, or `null` for unlocked. */
function namedStatus(keys: string | null): EncryptionStatus | null {
  if (keys === "new") return { type: "needs_set_up" };
  if (keys === "locked") return LOCKED;
  if (keys === "checking") return { type: "checking" };
  if (keys === "changed") return { type: "keys_changed", server_name: "Cilica Cloud" };
  if (keys === "startedover")
    return {
      type: "started_over",
      server_name: "Cilica Cloud",
      at: new Date(Date.now() - 2 * time.HOUR).toISOString(),
    };
  if (keys === "away")
    return {
      type: "unavailable",
      problem: "Cilica Cloud didn't answer. Check your connection and try again.",
    };
  return null;
}

/** What `&keysLater` moves an unlocked preview to. */
function laterStatus(keys: string): EncryptionStatus | null {
  if (keys === "off") return { type: "off" };
  if (keys === "locked")
    return {
      type: "needs_unlock",
      has_recovery_key: true,
      has_passkey: true,
      problem:
        "Your account moved to new keys and none were left for this browser. Approve it again from another device, or use your recovery key.",
    };
  return namedStatus(keys);
}

export function encryptionCommands({ emit }: Pick<MockContext, "emit">, account: AccountStatus) {
  const timers = new Timers();
  let status = initialStatus(account);
  const alone =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("keys") === "alone";
  let devices = alone ? seedDevices().filter((device) => device.this_device) : seedDevices();
  let passkeys = alone ? [] : [newPasskey("iCloud Keychain", 30)];
  let approvals: DeviceApprovalRequest[] = [];
  let waiting: ReturnType<typeof setTimeout> | null = null;
  const asksToJoin =
    typeof window !== "undefined" && new URLSearchParams(window.location.search).has("approval");

  const change = (next: EncryptionStatus) => {
    status = next;
    emit({ type: "encryption_changed", status });
    if (next.type === "ready" && asksToJoin && approvals.length === 0)
      timers.later(REQUEST_MS, ask);
    if (next.type !== "ready" && approvals.length > 0) setApprovals([]);
  };
  const setApprovals = (next: DeviceApprovalRequest[]) => {
    approvals = next;
    emit({ type: "device_approvals_changed", requests: approvals });
  };
  const ask = () => {
    if (status.type !== "ready") return;
    setApprovals([
      {
        id: "approval_ipad",
        name: "Neo's iPad",
        platform: "ios",
        pairing_code: "306 158",
        requested_at: iso(),
        expires_at: iso(Date.now() + 10 * time.MINUTE),
      },
    ]);
  };
  const stopWaiting = () => {
    timers.stop(waiting);
    waiting = null;
  };
  const ready = () => {
    if (status.type !== "ready")
      throw appError(
        "invalid",
        "This computer can't open your notes yet. Unlock it in Settings › Account and sync.",
      );
  };
  if (status.type === "ready" && asksToJoin) timers.later(REQUEST_MS, ask);
  const later = laterStatus(flag("keysLater") ?? "");
  if (status.type === "ready" && later) timers.later(LATER_MS, () => change(later));

  return {
    /** Follows signing in and out, like the backend's `account_changed` listener. */
    follow(next: AccountStatus) {
      stopWaiting();
      if (next.type === "local") {
        change({ type: "off" });
        return;
      }
      if (status.type !== "off") return;
      change({ type: "checking" });
      const fresh = next.connection.server_name === "Home server" || flag("fresh") !== null;
      timers.later(600, () => change(fresh ? { type: "needs_set_up" } : LOCKED));
    },
    encryptionStatus: (): EncryptionStatus => status,
    encryptionRefresh: (): EncryptionStatus => status,
    encryptionStartFresh: (): EncryptionStatus => {
      if (status.type !== "started_over") return status;
      devices = devices.filter((d) => d.this_device);
      passkeys = [];
      change({ type: "needs_set_up" });
      return status;
    },
    encryptionSetUp: (): RecoveryKey => {
      if (status.type !== "needs_set_up")
        throw appError(
          "conflict",
          "Encryption is already set up for this account. Approve this computer from another device, or use your recovery key.",
        );
      devices = devices.filter((d) => d.this_device);
      change({ type: "ready", recovery_key_saved: false });
      return recoveryKey();
    },
    encryptionRequestApproval: (): EncryptionStatus => {
      if (status.type !== "needs_unlock") return status;
      change({
        type: "awaiting_approval",
        pairing_code: "482 913",
        expires_at: iso(Date.now() + 10 * time.MINUTE),
      });
      waiting = timers.later(APPROVE_MS, () => {
        waiting = null;
        change({ type: "ready", recovery_key_saved: true });
      });
      return status;
    },
    encryptionCancelApproval: (): EncryptionStatus => {
      if (status.type !== "awaiting_approval" && status.type !== "awaiting_passkey") return status;
      stopWaiting();
      change(LOCKED);
      return status;
    },
    encryptionUnlockWithPasskey: (): EncryptionStatus => {
      if (status.type !== "needs_unlock") return status;
      change({
        type: "awaiting_passkey",
        expires_at: iso(Date.now() + 10 * time.MINUTE),
      });
      waiting = timers.later(APPROVE_MS, () => {
        waiting = null;
        change({ type: "ready", recovery_key_saved: true });
      });
      return status;
    },
    encryptionOpenPasskeyPage: (): null => null,
    passkeysList: (): AccountPasskey[] => (status.type === "ready" ? passkeys : []),
    passkeysAdd: (): PasskeyAdding => {
      // The browser finishes it a few seconds later
      timers.later(PASSKEY_MS, () => {
        passkeys = [newPasskey("Touch ID on this Mac"), ...passkeys];
      });
      return { type: "in_browser" };
    },
    passkeysRemove: (id: string): AccountPasskey[] => {
      passkeys = passkeys.filter((passkey) => passkey.id !== id);
      return passkeys;
    },
    encryptionRecover: (recoveryKeyText: string): EncryptionStatus => {
      if (recoveryKeyShape(recoveryKeyText).kind !== "complete")
        throw appError(
          "invalid",
          "The recovery key has a typo. Check it against the one you saved, then try again.",
        );
      if (recoveryKeyText.trim().startsWith("0000"))
        throw appError(
          "invalid",
          "That recovery key doesn't unlock this account. Check it's the one you saved for this account, then try again.",
        );
      stopWaiting();
      change({ type: "ready", recovery_key_saved: true });
      return status;
    },
    encryptionNewRecoveryKey: (): RecoveryKey => {
      ready();
      change({ type: "ready", recovery_key_saved: false });
      return recoveryKey();
    },
    encryptionConfirmRecoveryKey: (): EncryptionStatus => {
      ready();
      change({ type: "ready", recovery_key_saved: true });
      return status;
    },
    encryptionSaveRecoveryKey: (_recoveryKey: string, _path: string): null => null,
    devicesList: (): AccountDevice[] => (status.type === "off" ? [] : devices),
    devicesRemove: (id: string): AccountDevice[] => {
      ready();
      if (devices.find((d) => d.id === id)?.this_device)
        throw appError(
          "invalid",
          "To remove this computer, sign out here, then remove it from one of your other devices.",
        );
      devices = devices.filter((d) => d.id !== id);
      return devices;
    },
    devicesApprovals: (): DeviceApprovalRequest[] => approvals,
    devicesApprove: (id: string): DeviceApprovalRequest[] => {
      ready();
      const request = approvals.find((a) => a.id === id);
      if (!request)
        throw appError("not_found", "That request has ended. Ask the new device to try again.");
      devices = [
        ...devices,
        {
          id: `device_${id}`,
          name: request.name,
          platform: request.platform,
          added_at: iso(),
          last_seen_at: iso(),
          this_device: false,
          verified: true,
        },
      ];
      setApprovals(approvals.filter((a) => a.id !== id));
      return approvals;
    },
    devicesDeny: (id: string): DeviceApprovalRequest[] => {
      setApprovals(approvals.filter((a) => a.id !== id));
      return approvals;
    },
    dispose: () => timers.clear(),
  };
}
