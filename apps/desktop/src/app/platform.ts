/** Which OS the UI runs on. Decides shortcut glyphs, window chrome and material. */
export type Os = "macos" | "windows" | "linux";

export function detectOs(userAgent: string = globalThis.navigator?.userAgent ?? ""): Os {
  if (/Mac|iPhone|iPad/.test(userAgent)) return "macos";
  if (/Win/.test(userAgent)) return "windows";
  return "linux";
}

export const os: Os = detectOs();
export const isMac = os === "macos";

/** Privacy copy names the device people are holding. */
export const THIS_DEVICE = isMac ? "this Mac" : "this computer";

/** Where people change the system's permissions on this OS. */
export const SYSTEM_SETTINGS =
  os === "macos"
    ? "System Settings"
    : os === "windows"
      ? "Windows Settings"
      : "your system settings";
