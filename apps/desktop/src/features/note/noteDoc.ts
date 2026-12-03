/**
 * A note's Yjs document on the editor's side: the replica the editor binds to (TipTap's
 * Collaboration extension), kept in step with the note's document in Rust
 * (`crates/store/src/docs.rs`), which derives the note's Markdown from it.
 *
 * - `open()` loads the whole document.
 * - Local changes (typing and every other editor transaction) collect as Yjs updates and go to
 *   Rust merged into one, debounced like a save; `flush()` sends them now. A failed save keeps
 *   them, so the next flush retries; sending one twice is harmless.
 * - `pull()` asks Rust for what this replica lacks (an assistant edit, a restore, an import, the
 *   tool server) and applies it as a remote change. The editor's undo only tracks its own
 *   changes, so it never undoes someone else's.
 *
 * Updates travel as base64 v1 Yjs updates; the replica has its own random client ID, never the
 * one Rust writes with.
 */
import * as Y from "yjs";
import type { NoteBodySaved } from "@/ipc/types";

/** The XmlFragment TipTap's Collaboration extension binds to, and the crate writes. */
export const FRAGMENT = "default";

/** Origin of changes that came from Rust: they are never sent back. */
export const REMOTE = Symbol("cilica-remote");

/** How long typing waits before it is saved. */
export const SAVE_DELAY_MS = 600;

/** The two commands a document needs. */
export interface NoteDocBackend {
  /** What a replica with `stateVector` lacks (base64 update); the whole document with `null`. */
  load(noteId: string, stateVector: string | null): Promise<string>;
  /** Apply a base64 update from this replica. */
  save(noteId: string, update: string): Promise<NoteBodySaved>;
}

export interface NoteDocHooks {
  /** A save landed: the note's summary and the Markdown it now derives. */
  onSaved?: (saved: NoteBodySaved) => void;
  /** A save failed. The changes are kept for the next try. */
  onSaveError?: (error: unknown) => void;
  /** A change from elsewhere was applied. */
  onRemoteChange?: () => void;
}

/** Bytes as base64, in chunks so large documents do not overflow the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export class NoteDocSession {
  readonly doc = new Y.Doc();
  private pending: Uint8Array[] = [];
  private inflight: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private opened = false;
  private destroyed = false;

  constructor(
    readonly noteId: string,
    private readonly backend: NoteDocBackend,
    private readonly hooks: NoteDocHooks = {},
    private readonly delayMs = SAVE_DELAY_MS,
  ) {
    this.doc.on("update", this.onUpdate);
  }

  /** The fragment the editor binds to. */
  get fragment(): Y.XmlFragment {
    return this.doc.getXmlFragment(FRAGMENT);
  }

  /** Load the whole document. Local changes are only tracked from here on. */
  async open(): Promise<void> {
    const update = await this.backend.load(this.noteId, null);
    if (this.destroyed) return;
    Y.applyUpdate(this.doc, fromBase64(update), REMOTE);
    this.opened = true;
  }

  /** True while a change has not reached Rust yet. */
  isDirty(): boolean {
    return this.pending.length > 0 || this.inflight !== null;
  }

  /** Send every pending change now, after any save already on its way. */
  async flush(): Promise<void> {
    this.clearTimer();
    if (this.inflight) await this.inflight;
    if (this.pending.length === 0) return;
    const updates = this.pending;
    this.pending = [];
    const merged = updates.length === 1 ? (updates[0] as Uint8Array) : Y.mergeUpdates(updates);
    const save = this.backend.save(this.noteId, toBase64(merged)).then(
      (saved) => this.hooks.onSaved?.(saved),
      (error) => {
        // Keep the change, ahead of anything typed since, so the next flush retries it
        this.pending = [merged, ...this.pending];
        this.hooks.onSaveError?.(error);
      },
    );
    this.inflight = save.finally(() => {
      this.inflight = null;
    });
    await this.inflight;
  }

  /** Fetch and apply what was written elsewhere since this replica last caught up. */
  async pull(): Promise<void> {
    if (!this.opened || this.destroyed) return;
    const vector = toBase64(Y.encodeStateVector(this.doc));
    const update = await this.backend.load(this.noteId, vector);
    if (this.destroyed) return;
    let changed = false;
    const watch = (_: Uint8Array, origin: unknown) => {
      if (origin === REMOTE) changed = true;
    };
    this.doc.on("update", watch);
    Y.applyUpdate(this.doc, fromBase64(update), REMOTE);
    this.doc.off("update", watch);
    if (changed) this.hooks.onRemoteChange?.();
  }

  /** Stop saving and listening. Flush first to keep pending changes. */
  destroy(): void {
    this.destroyed = true;
    this.clearTimer();
    this.doc.off("update", this.onUpdate);
    this.doc.destroy();
  }

  private readonly onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE || !this.opened || this.destroyed) return;
    this.pending.push(update);
    this.clearTimer();
    this.timer = setTimeout(() => void this.flush(), this.delayMs);
  };

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
