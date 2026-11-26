/**
 * Presence through the desktop app's backend: this person's updates go to `sharing_presence`
 * (Rust seals them and the server relays them to the note's room, never storing them), and
 * everyone else's arrive as `presence` events for the note. Kept apart from the rest of the
 * collab module, which never touches IPC, so the web editor's share page can bring its own.
 */
import { fromBase64, toBase64 } from "@/features/note/noteDoc";
import { api, onBackendEvent } from "@/ipc/client";
import type { PresenceTransport } from "./transport";

export function ipcPresenceTransport(noteId: string): PresenceTransport {
  return {
    send(update) {
      // Presence is best effort: a lost update is replaced by the next one
      api.sharingPresence(noteId, toBase64(update)).catch(() => {});
    },
    subscribe(listener) {
      return onBackendEvent((event) => {
        if (event.type !== "presence" || event.note_id !== noteId) return;
        let update: Uint8Array;
        try {
          update = fromBase64(event.update);
        } catch {
          return;
        }
        listener(event.author, update);
      });
    },
  };
}
