/**
 * How presence travels between the people in a note. The desktop app sends it through Rust
 * (`ipcTransport.ts`, sealed and relayed by the server); the web editor's share page brings its
 * own. Updates are y-protocols awareness updates, as bytes.
 */
export interface PresenceTransport {
  /** Send this person's awareness update to everyone else in the note. */
  send(update: Uint8Array): void;
  /** Hear everyone else's updates. `author` is their device or guest id. Returns a stop function. */
  subscribe(listener: (author: string, update: Uint8Array) => void): () => void;
}
