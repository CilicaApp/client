/**
 * What signing out of the web editor says. It is one action: it removes this browser from the
 * account and deletes its keys and its copy of the notes, so the button and the confirmation say
 * both, and when this browser is the account's only device they warn that the recovery key is
 * the only way back in. Pure, so it's tested without a window.
 */
import type { AccountDevice } from "@/ipc/types";

/** The button, the confirmation and its action. */
export interface SignOutCopy {
  button: string;
  title: string;
  body: string;
  confirm: string;
}

/** Whether `devices` (the account's, this browser among them) hold no device but this one. */
export function onlyThisDevice(devices: readonly AccountDevice[] | undefined): boolean {
  return !!devices && devices.length > 0 && devices.every((device) => device.this_device);
}

/** The copy for signing out of `server` from this browser. */
export function webSignOutCopy(server: string, onlyDevice: boolean): SignOutCopy {
  const what = `Cilica removes this browser from your account and deletes its keys and its copy of your notes.`;
  const body = onlyDevice
    ? `${what} This browser is the only device on your account, so to get back in you'll need your recovery key. Make sure you have it before you sign out.`
    : `${what} Your notes stay on ${server} and your other devices. To use Cilica here again, sign in and unlock it with another device or your recovery key.`;
  return {
    button: "Sign out and remove this browser",
    title: "Sign out and remove this browser?",
    body,
    confirm: "Sign out and remove",
  };
}
