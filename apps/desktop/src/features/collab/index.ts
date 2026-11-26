/**
 * Editing a note together: presence (who is here, their carets, who is typing) over any
 * transport. Nothing here touches IPC; the desktop app's transport is in `./ipcTransport`, so the
 * web editor's share page can import this module with a transport of its own.
 */
export { CollaboratorCarets, collaboratorCarets, collaboratorCaretsKey } from "./carets";
export { COLOR_COUNT, colorIndexFor, validColor } from "./colors";
export { editingLine, firstName, presenceLabel } from "./copy";
export {
  type Collaborator,
  EDITING_MS,
  type PresenceOptions,
  PresenceSession,
  type PresenceUser,
  REMOTE_PRESENCE,
  THROTTLE_MS,
} from "./presence";
export type { PresenceTransport } from "./transport";
export { type UsePresenceArgs, usePresence } from "./usePresence";
