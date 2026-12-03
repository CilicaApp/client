/** Which OS the UI runs on. Decides shortcut glyphs, window chrome and material. */
export type Os = "macos" | "windows" | "linux";

export function detectOs(userAgent: string = globalThis.navigator?.userAgent ?? ""): Os {
  if (/Mac|iPhone|iPad/.test(userAgent)) return "macos";
  if (/Win/.test(userAgent)) return "windows";
  return "linux";
}

export const os: Os = detectOs();
export const isMac = os === "macos";

/** True when Vite builds the web editor (mode `web`). A literal at build time, so the code the
 * web editor never runs (the mock, the setup windows) is left out of its bundle. */
const WEB_EDITOR = import.meta.env.MODE === "web";

/**
 * The web editor: this app in a browser, served by a Cilica server at /app with its own backend
 * (src/ipc/web). It has no windows, recorder, local models, assistant, imports or files of its
 * own, so the parts of the UI built on them stay out.
 */
export const isWeb: boolean = WEB_EDITOR;

/** Privacy copy names the device people are holding. */
export const THIS_DEVICE = isWeb ? "this browser" : isMac ? "this Mac" : "this computer";

/** Where people change the system's permissions on this OS. */
export const SYSTEM_SETTINGS =
  os === "macos"
    ? "System Settings"
    : os === "windows"
      ? "Windows Settings"
      : "your system settings";

/**
 * What the server opens the web editor for (`GET /api/v1/web-editor`): everything, or only the
 * notes shared with this person, when their plan doesn't include the web editor (guests don't
 * pay). Set once before the editor renders.
 */
export const webScope: { onlyShared: boolean; upgradeUrl: string | null } = {
  onlyShared: false,
  upgradeUrl: null,
};

/** What this build can do, for the parts of the UI that depend on the computer it runs on. */
export const can = {
  /** Write and keep this person's own notes (not in a web editor opened for shared notes only). */
  get ownNotes(): boolean {
    return !webScope.onlyShared;
  },
  /** Draw window chrome (traffic lights, window controls) and use window shortcuts. */
  windowChrome: !isWeb,
  /** Record meetings and work with transcripts, speakers and voices. */
  record: !isWeb,
  /** Cilica's assistant, scheduled tasks and its activity log (they run on a computer). */
  assistant: !isWeb,
  /** Saved people and voiceprints. */
  people: !isWeb,
  /** Imports from other apps, which read this computer's files. */
  imports: !isWeb,
  /** A note's version history (kept on each computer). */
  history: !isWeb,
  /** About this note, counted from the versions and transcripts each computer keeps. */
  about: !isWeb,
  /** Add images to notes, save files, export. */
  files: !isWeb,
  /** The swear jar, which counts on each computer. */
  swearJar: !isWeb,
  /** Achievements, which each computer earns from its own copy of the notes and meetings. */
  achievements: !isWeb,
  /** Remove other devices, which changes the personal space's key for the whole account. */
  manageKeys: !isWeb,
} as const;

/**
 * The nonce the server put in the web editor's page for the few `<style>` elements libraries add
 * at run time (scroll locking under dialogs, layout animations). The page's Content-Security-Policy
 * allows inline styles only with it. `undefined` outside the web editor.
 */
export const styleNonce: string | undefined = isWeb
  ? (document.querySelector<HTMLMetaElement>('meta[name="cilica-style-nonce"]')?.content ??
    undefined)
  : undefined;
