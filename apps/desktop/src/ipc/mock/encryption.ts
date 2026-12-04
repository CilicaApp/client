/**
 * End-to-end encryption and devices in the browser preview. Signing in to a self-hosted "Home
 * server" finds an account without keys (set up here, then save the recovery key); Cilica Cloud
 * finds one with keys and another device (unlock with the password, a passkey or the recovery
 * key; `?fresh`: Cilica Cloud is a new account without keys too). A recovery key starting "0000"
 * and the password "wrong" are the wrong ones. Password unlock starts on (`&passwordUnlock=off`
 * starts it off).
 *
 * URL flags with `?signedIn`: `&keys=new` or `&keys=locked` start there instead of unlocked,
 * `&keys=checking` stays on the check (the web editor's loader), `&keys=changed` and `&keys=away`
 * show its two faults, `&keys=alone` is unlocked with this device as the only key holder (no other
 * device, no passkey: the sign-out warning and the backup notice). `&keysLater=` starts unlocked
 * and moves to one
 * of those a few seconds in (`locked` as after a rotation that left this device out, or `off` as
 * after the session ended), for the web editor's dialog over open notes.
 * Add `&window=web` to see the web editor's unlock screens instead of Settings.
 */
import type {
  AccountDevice,
  AccountPasskey,
  AccountStatus,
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
  has_password: true,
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

/** How long the pretend browser takes to finish a passkey unlock. */
const PASSKEY_UNLOCK_MS = 6000;

/** The password the preview takes as wrong. */
const WRONG_PASSWORD = "wrong";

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
  return namedStatus(flag("keys")) ?? unlocked(true);
}

/** Unlocked, with password unlock as the URL left it. */
function unlocked(recoveryKeySaved: boolean): EncryptionStatus {
  return {
    type: "ready",
    recovery_key_saved: recoveryKeySaved,
    password_unlock: flag("passwordUnlock") !== "off",
  };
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
      has_password: true,
      problem:
        "Your account moved to new keys and none were left for this browser. Unlock it again with your password, a passkey or your recovery key.",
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
  const passwordUnlock = flag("passwordUnlock") !== "off";
  let waiting: ReturnType<typeof setTimeout> | null = null;

  const change = (next: EncryptionStatus) => {
    status = next.type === "ready" ? { ...next, password_unlock: passwordUnlock } : next;
    emit({ type: "encryption_changed", status });
  };
  const checkPassword = (password: string) => {
    if (password === WRONG_PASSWORD)
      throw appError("invalid", "That password isn't right. Check it and try again.");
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
  const later = laterStatus(flag("keysLater") ?? "");
  if (status.type === "ready" && later) timers.later(LATER_MS, () => change(later));

  return {
    /** Follows signing in and out, like the backend's `account_changed` listener. */
    follow(next: AccountStatus, withPassword = false) {
      stopWaiting();
      if (next.type === "local") {
        change({ type: "off" });
        return;
      }
      if (status.type !== "off") return;
      change({ type: "checking" });
      const fresh = next.connection.server_name === "Home server" || flag("fresh") !== null;
      // A password sign-in unlocks too when password unlock is on, as the backend does with the
      // password it just proved
      const opened = withPassword && passwordUnlock ? unlocked(true) : LOCKED;
      timers.later(600, () => change(fresh ? { type: "needs_set_up" } : opened));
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
          "Encryption is already set up for this account. Unlock it with your password, a passkey or your recovery key.",
        );
      devices = devices.filter((d) => d.this_device);
      change(unlocked(false));
      return recoveryKey();
    },
    encryptionUnlockWithPassword: (password: string): EncryptionStatus => {
      if (status.type !== "needs_unlock") return status;
      if (!passwordUnlock)
        throw appError(
          "invalid",
          "Your password can't unlock this account. Use a passkey or your recovery key.",
        );
      checkPassword(password);
      change(unlocked(true));
      return status;
    },
    encryptionCancelPasskey: (): EncryptionStatus => {
      if (status.type !== "awaiting_passkey") return status;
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
      waiting = timers.later(PASSKEY_UNLOCK_MS, () => {
        waiting = null;
        change(unlocked(true));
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
      change(unlocked(true));
      return status;
    },
    encryptionNewRecoveryKey: (): RecoveryKey => {
      ready();
      change(unlocked(false));
      return recoveryKey();
    },
    encryptionConfirmRecoveryKey: (): EncryptionStatus => {
      ready();
      change(unlocked(true));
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
    dispose: () => timers.clear(),
  };
}
