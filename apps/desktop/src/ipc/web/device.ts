/**
 * How this browser names itself: on the account as a device ("Firefox on macOS"), and on the
 * passkeys it adds.
 */

/** How this browser names itself on the account: "Firefox on macOS". */
export function deviceName(): string {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "A browser";
  const os = { macos: "macOS", windows: "Windows", linux: "Linux" }[browserOs()];
  return `${browser} on ${os}`;
}

/** The operating system the browser runs on, as the app names them. */
export function browserOs(): "macos" | "windows" | "linux" {
  const ua = navigator.userAgent;
  if (/Mac|iPhone|iPad/.test(ua)) return "macos";
  if (/Win/.test(ua)) return "windows";
  return "linux";
}
