/**
 * Who else is in a shared note, through a y-protocols `Awareness` on the note's Y.Doc.
 *
 * - This person's state is `{ user: { id, name, colorIndex }, typed, cursor }`: `cursor` is
 *   written by the caret plugin (`carets.ts`), `typed` counts bursts of their own typing so
 *   others can say "Sam is editing" without trusting anyone's clock.
 * - Sends are throttled: a caret moving with every key goes out at most every `throttleMs`, the
 *   last position always last. Someone new arriving gets this person's state straight away, so
 *   both sides see each other without waiting for the next renewal.
 * - Stale peers drop out: the Awareness forgets anyone not renewed within 30 seconds (it renews
 *   this person's own state every 15), and anyone who leaves says so with a `null` state.
 * - `destroy()` says this person left and stops everything.
 */
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from "y-protocols/awareness";
import type * as Y from "yjs";
import { validColor } from "./colors";
import type { PresenceTransport } from "./transport";

/** This person, as others see them. */
export interface PresenceUser {
  /** Their account (or guest) id: the same person on two computers shows once. */
  id: string;
  name: string;
  /** 1..8, a speaker colour. Picked from `id` when left out. */
  colorIndex?: number;
}

/** Someone else in the note. */
export interface Collaborator {
  /** Their editor's awareness client id (the first one, when they are here twice). */
  clientId: number;
  id: string;
  name: string;
  /** 1..8, a speaker colour. */
  colorIndex: number;
  /** They typed in the last few seconds. */
  editing: boolean;
}

export interface PresenceOptions {
  /** Least time between two sends. */
  throttleMs?: number;
  /** How long after someone types they still count as editing. */
  editingMs?: number;
  /** Least time between two bumps of this person's typing count. */
  typedEveryMs?: number;
  now?: () => number;
}

/** Awareness changes applied from the transport carry this origin, so they are never re-sent. */
export const REMOTE_PRESENCE = Symbol("cilica-remote-presence");

export const THROTTLE_MS = 120;
export const EDITING_MS = 4000;
export const TYPED_EVERY_MS = 1000;

interface Change {
  added: number[];
  updated: number[];
  removed: number[];
}

export class PresenceSession {
  readonly awareness: Awareness;
  private readonly throttleMs: number;
  private readonly editingMs: number;
  private readonly typedEveryMs: number;
  private readonly now: () => number;
  private readonly unsubscribe: () => void;
  private readonly listeners = new Set<(people: Collaborator[]) => void>();
  /** When each remote client's typing count last went up, here. */
  private readonly typedAt = new Map<number, number>();
  private readonly typedSeen = new Map<number, number>();
  private typed = 0;
  private lastTypedBump = Number.NEGATIVE_INFINITY;
  private lastSent = Number.NEGATIVE_INFINITY;
  private sendTimer: ReturnType<typeof setTimeout> | null = null;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private people: Collaborator[] = [];
  private destroyed = false;

  constructor(
    private readonly doc: Y.Doc,
    user: PresenceUser,
    private readonly transport: PresenceTransport,
    options: PresenceOptions = {},
  ) {
    this.throttleMs = options.throttleMs ?? THROTTLE_MS;
    this.editingMs = options.editingMs ?? EDITING_MS;
    this.typedEveryMs = options.typedEveryMs ?? TYPED_EVERY_MS;
    this.now = options.now ?? Date.now;
    this.awareness = new Awareness(doc);
    this.awareness.on("update", this.onAwarenessUpdate);
    this.awareness.on("change", this.onAwarenessChange);
    doc.on("afterTransaction", this.onTransaction);
    this.unsubscribe = transport.subscribe((_author, update) => {
      if (this.destroyed) return;
      applyAwarenessUpdate(this.awareness, update, REMOTE_PRESENCE);
    });
    this.awareness.setLocalState({ user: userState(user), typed: 0 });
  }

  /** Everyone else here now. */
  collaborators(): Collaborator[] {
    return this.people;
  }

  /** Hear when who is here, or who is editing, changes. Returns a stop function. */
  onChange(listener: (people: Collaborator[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** A new name or colour for this person. */
  setUser(user: PresenceUser): void {
    if (this.destroyed) return;
    this.awareness.setLocalStateField("user", userState(user));
  }

  /** Say this person left, send it now, and stop. */
  destroy(): void {
    if (this.destroyed) return;
    this.clearSendTimer();
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.doc.off("afterTransaction", this.onTransaction);
    this.awareness.off("update", this.onAwarenessUpdate);
    this.awareness.off("change", this.onAwarenessChange);
    removeAwarenessStates(this.awareness, [this.awareness.clientID], "local");
    this.sendNow();
    this.destroyed = true;
    this.unsubscribe();
    this.awareness.destroy();
    this.listeners.clear();
  }

  // ───────── Sending ─────────

  private readonly onAwarenessUpdate = (change: Change, origin: unknown) => {
    if (this.destroyed) return;
    const me = this.awareness.clientID;
    if (origin === REMOTE_PRESENCE) {
      // Someone new: let them see this person now rather than at the next renewal
      if (change.added.some((id) => id !== me)) this.scheduleSend();
      return;
    }
    if ([...change.added, ...change.updated, ...change.removed].includes(me)) this.scheduleSend();
  };

  private scheduleSend() {
    if (this.sendTimer) return;
    const wait = this.lastSent + this.throttleMs - this.now();
    if (wait <= 0) {
      this.sendNow();
      return;
    }
    this.sendTimer = setTimeout(() => {
      this.sendTimer = null;
      this.sendNow();
    }, wait);
  }

  private sendNow() {
    this.clearSendTimer();
    this.lastSent = this.now();
    this.transport.send(encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]));
  }

  private clearSendTimer() {
    if (this.sendTimer) clearTimeout(this.sendTimer);
    this.sendTimer = null;
  }

  // ───────── This person typing ─────────

  private readonly onTransaction = (tr: Y.Transaction) => {
    if (this.destroyed || !tr.local || tr.changed.size === 0) return;
    const now = this.now();
    if (now - this.lastTypedBump < this.typedEveryMs) return;
    this.lastTypedBump = now;
    this.typed += 1;
    this.awareness.setLocalStateField("typed", this.typed);
  };

  // ───────── Who is here ─────────

  private readonly onAwarenessChange = () => {
    if (this.destroyed) return;
    const now = this.now();
    const present = new Set<number>();
    for (const [clientId, state] of this.awareness.getStates()) {
      if (clientId === this.awareness.clientID) continue;
      present.add(clientId);
      const typed = typeof state.typed === "number" ? state.typed : 0;
      const seen = this.typedSeen.get(clientId);
      // The first state seen says nothing about typing now; a count that went up does
      if (seen !== undefined && typed > seen) this.typedAt.set(clientId, now);
      this.typedSeen.set(clientId, typed);
    }
    for (const id of [...this.typedSeen.keys()]) {
      if (!present.has(id)) {
        this.typedSeen.delete(id);
        this.typedAt.delete(id);
      }
    }
    this.refresh();
  };

  /** Work out the list again and tell listeners when it changed. */
  private refresh() {
    const now = this.now();
    const byPerson = new Map<string, Collaborator>();
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const [clientId, state] of this.awareness.getStates()) {
      if (clientId === this.awareness.clientID) continue;
      const user = readUser(state.user, clientId);
      if (!user) continue;
      const typedAt = this.typedAt.get(clientId);
      const editing = typedAt !== undefined && now - typedAt < this.editingMs;
      if (editing && typedAt !== undefined) {
        nextExpiry = Math.min(nextExpiry, typedAt + this.editingMs);
      }
      const known = byPerson.get(user.id);
      if (known) known.editing ||= editing;
      else byPerson.set(user.id, { clientId, ...user, editing });
    }
    const people = [...byPerson.values()];
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    if (Number.isFinite(nextExpiry)) {
      this.expiryTimer = setTimeout(() => this.refresh(), Math.max(0, nextExpiry - now) + 1);
    }
    if (samePeople(people, this.people)) return;
    this.people = people;
    for (const listener of [...this.listeners]) listener(people);
  }
}

function userState(user: PresenceUser) {
  return { id: user.id, name: user.name, colorIndex: validColor(user.colorIndex, user.id) };
}

/** Someone's `user` field, checked: it came from another computer. */
function readUser(
  value: unknown,
  clientId: number,
): { id: string; name: string; colorIndex: number } | null {
  if (!value || typeof value !== "object") return null;
  const { id, name, colorIndex } = value as Record<string, unknown>;
  const safeId = typeof id === "string" && id ? id : `client-${clientId}`;
  const safeName = typeof name === "string" ? name.trim().slice(0, 80) : "";
  if (!safeName) return null;
  return { id: safeId, name: safeName, colorIndex: validColor(colorIndex, safeId) };
}

function samePeople(a: readonly Collaborator[], b: readonly Collaborator[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((p, i) => {
    const q = b[i];
    return (
      q !== undefined &&
      p.clientId === q.clientId &&
      p.id === q.id &&
      p.name === q.name &&
      p.colorIndex === q.colorIndex &&
      p.editing === q.editing
    );
  });
}
