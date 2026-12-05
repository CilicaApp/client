/**
 * The browser's copy of the account: every record and note body sync has seen, held in memory
 * and kept in the `Vault` (encrypted at rest), so the editor opens instantly and works offline.
 *
 * Records are kept merged (fields with their clocks) with the server change each is based on and
 * whether it has local edits to send. Note bodies are kept as one merged Yjs v2 update, the log
 * position applied, and the local updates not sent yet. Writes to the vault are batched.
 *
 * The personal space has one store; each shared space has its own under a prefix of its own, and
 * the share page keeps its one in memory only (`MemoryVault`).
 *
 * A copy belongs to the account's line of keys (`Keys.lineage`), not to one device: when this
 * browser is registered again as a new device (it was removed, or unlocked afresh), the copy and
 * its unsent edits carry on, and the edits go out under the new device. A copy made under other
 * keys (the account started over) is dropped.
 */
import * as Y from "yjs";
import { fromBase64Url, toBase64Url } from "../bytes";
import type { Vault } from "../vault/vault";
import {
  Clock,
  editRecord,
  type FieldValue,
  mergeRecord,
  type Payload,
  type RecordState,
} from "./record";

/** How long writes wait to be batched into one vault transaction. */
const FLUSH_MS = 300;

/** One record as the browser keeps it. */
export interface StoredRecord {
  recordId: string;
  collection: string;
  localId: string;
  /** The server change this version is based on; 0 before it reached the server. */
  change: number;
  /** Has local edits the server hasn't taken yet. */
  dirty: boolean;
  state: RecordState;
}

/** One note body as the browser keeps it. */
export interface StoredDoc {
  noteId: string;
  /** Every update applied, merged (Yjs v2). */
  state: Uint8Array;
  /** The newest log entry applied. */
  appliedSeq: number;
  /** The newest log entry the server reported. */
  headSeq: number;
  /** Local updates (v2) not on the server yet, oldest first. */
  pending: Uint8Array[];
}

/** Where a copy stands, as kept in the vault. */
interface StoredMeta {
  cursor: number;
  clock: string;
  /** The device that last saved it. */
  deviceId: string;
  /** The account's line of keys it was made under; missing on copies kept before lineages. */
  lineage?: string;
}

/** A doc as serialised in the vault. */
interface SerialDoc {
  noteId: string;
  state: string;
  appliedSeq: number;
  headSeq: number;
  pending: string[];
}

/** Where a store keeps what it holds: the vault, or memory on the share page. */
export type StoreVault = Pick<Vault, "get" | "entries" | "write">;

/** A vault that keeps everything in memory, gone with the page (the share page keeps nothing). */
export class MemoryVault implements StoreVault {
  private readonly values = new Map<string, unknown>();

  /** A value, or `undefined`. */
  async get<T>(name: string): Promise<T | undefined> {
    return this.values.get(name) as T | undefined;
  }

  /** Every value whose name starts with `prefix`, by name. */
  async entries<T>(prefix: string): Promise<Map<string, T>> {
    return new Map([...this.values].filter(([name]) => name.startsWith(prefix)) as [string, T][]);
  }

  /** Writes values; `null` deletes. */
  async write(changes: [string, unknown][]): Promise<void> {
    for (const [name, value] of changes) {
      if (value === null) this.values.delete(name);
      else this.values.set(name, value);
    }
  }
}

/** An empty Yjs document's state (v2), what a new note body starts from. */
const EMPTY = Y.encodeStateAsUpdateV2(new Y.Doc());

/** The browser's synced copy, in memory and in the vault. */
export class SyncStore {
  readonly records = new Map<string, StoredRecord>();
  readonly docs = new Map<string, StoredDoc>();
  /** Live Yjs documents for the bodies changed since loading. */
  private readonly ydocs = new Map<string, Y.Doc>();
  /** Record id by `collection/localId`. */
  private readonly byLocal = new Map<string, string>();
  /** Where the personal space's change feed was read up to. */
  cursor = 0;
  readonly clock: Clock;
  private readonly unsaved = new Map<string, unknown>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> = Promise.resolve();

  private constructor(
    private readonly vault: StoreVault,
    deviceId: string,
    lastClock: string,
    /** Put before every name this store keeps: empty for the personal space. */
    private readonly prefix: string,
    /** The account's line of keys this copy was made under, if known. */
    private readonly lineage: string | undefined,
  ) {
    this.clock = new Clock(deviceId, lastClock);
  }

  /**
   * Loads what the vault holds (under `prefix`, for a shared space) for this browser as
   * `deviceId`. With `lineage`, a copy made under the same line of keys carries on whichever device
   * made it; without one (or for a copy kept before lineages), only this device's does. Anything
   * else is dropped.
   */
  static async load(
    vault: StoreVault,
    deviceId: string,
    prefix = "",
    lineage?: string,
  ): Promise<SyncStore> {
    const [meta, records, docs] = await Promise.all([
      vault.get<StoredMeta>(`${prefix}sync:meta`),
      vault.entries<StoredRecord>(`${prefix}record:`),
      vault.entries<SerialDoc>(`${prefix}doc:`),
    ]);
    const same =
      meta !== undefined &&
      (lineage !== undefined && meta.lineage !== undefined
        ? meta.lineage === lineage
        : meta.deviceId === deviceId);
    const store = new SyncStore(vault, deviceId, same ? meta.clock : "", prefix, lineage);
    if (!same) {
      // Gone for good, so a later load doesn't find it again
      const left = [...records.keys(), ...docs.keys(), ...(meta ? [`${prefix}sync:meta`] : [])];
      if (left.length) await vault.write(left.map((name) => [name, null] as [string, unknown]));
      return store;
    }
    store.cursor = meta.cursor;
    for (const record of records.values()) store.putRecord(record, false);
    for (const doc of docs.values()) {
      store.docs.set(doc.noteId, {
        noteId: doc.noteId,
        state: fromBase64Url(doc.state),
        appliedSeq: doc.appliedSeq,
        headSeq: doc.headSeq,
        pending: doc.pending.map(fromBase64Url),
      });
    }
    return store;
  }

  // ---------- Records ---------- //

  /** The record for a row, if the browser has one. */
  recordFor(collection: string, localId: string): StoredRecord | undefined {
    const id = this.byLocal.get(`${collection}/${localId}`);
    return id ? this.records.get(id) : undefined;
  }

  /** Every live record of a collection. */
  live(collection: string): StoredRecord[] {
    return [...this.records.values()].filter(
      (r) => r.collection === collection && !r.state.deleted,
    );
  }

  /** Keeps a record (and saves it unless `save` is false). */
  putRecord(record: StoredRecord, save = true): void {
    this.records.set(record.recordId, record);
    this.byLocal.set(`${record.collection}/${record.localId}`, record.recordId);
    if (save) this.queue(`record:${record.recordId}`, record);
  }

  /** Forgets a record entirely (one deleted before it ever reached the server). */
  dropRecord(record: StoredRecord): void {
    this.records.delete(record.recordId);
    this.byLocal.delete(`${record.collection}/${record.localId}`);
    this.queue(`record:${record.recordId}`, null);
  }

  /** Writes local edits to a row's record, creating it under `recordId` when it's new. */
  edit(
    collection: string,
    localId: string,
    recordId: () => string,
    values: Record<string, FieldValue>,
  ): StoredRecord {
    const record = this.recordFor(collection, localId) ?? {
      recordId: recordId(),
      collection,
      localId,
      change: 0,
      dirty: false,
      state: { fields: {}, deleted: null },
    };
    if (editRecord(record.state, values, this.clock)) record.dirty = true;
    this.putRecord(record);
    return record;
  }

  /** Marks a row deleted (a tombstone every device applies). */
  remove(collection: string, localId: string): StoredRecord | undefined {
    const record = this.recordFor(collection, localId);
    if (!record || record.state.deleted) return record;
    record.state.deleted = this.clock.tick();
    record.dirty = true;
    this.putRecord(record);
    return record;
  }

  /** Merges a version from the server into the record. Returns whether anything here changed. */
  merge(recordId: string, payload: Payload, change: number): boolean {
    const record = this.records.get(recordId) ?? {
      recordId,
      collection: payload.collection,
      localId: payload.id,
      change: 0,
      dirty: false,
      state: { fields: {}, deleted: null },
    };
    const changed = mergeRecord(record.state, payload, this.clock);
    record.change = Math.max(record.change, change);
    // Still has something the server's version lacks: send it again on top of theirs
    record.dirty = !sameState(record.state, payload);
    this.putRecord(record);
    return changed;
  }

  // ---------- Documents ---------- //

  /** A note body's state, starting empty. */
  doc(noteId: string): StoredDoc {
    let doc = this.docs.get(noteId);
    if (!doc) {
      doc = { noteId, state: EMPTY, appliedSeq: 0, headSeq: 0, pending: [] };
      this.docs.set(noteId, doc);
    }
    return doc;
  }

  /** Applies updates (v2) to a note body. Returns whether the document changed. */
  applyDoc(noteId: string, updates: Uint8Array[], local: boolean): boolean {
    const doc = this.doc(noteId);
    const ydoc = this.ydoc(doc);
    let changed = false;
    const watch = (tx: Y.Transaction) => {
      if (tx.changed.size > 0 || tx.deleteSet.clients.size > 0) changed = true;
    };
    ydoc.on("afterTransaction", watch);
    try {
      for (const update of updates) Y.applyUpdateV2(ydoc, update);
    } finally {
      ydoc.off("afterTransaction", watch);
    }
    if (!changed) return false;
    doc.state = Y.encodeStateAsUpdateV2(ydoc);
    if (local) doc.pending.push(...updates);
    this.saveDoc(doc);
    return true;
  }

  /** A live Yjs document for a note body, made from its state on first use. */
  private ydoc(doc: StoredDoc): Y.Doc {
    let ydoc = this.ydocs.get(doc.noteId);
    if (!ydoc) {
      ydoc = new Y.Doc();
      Y.applyUpdateV2(ydoc, doc.state);
      this.ydocs.set(doc.noteId, ydoc);
    }
    return ydoc;
  }

  /** Saves a note body. */
  saveDoc(doc: StoredDoc): void {
    const serial: SerialDoc = {
      noteId: doc.noteId,
      state: toBase64Url(doc.state),
      appliedSeq: doc.appliedSeq,
      headSeq: doc.headSeq,
      pending: doc.pending.map(toBase64Url),
    };
    this.queue(`doc:${doc.noteId}`, serial);
  }

  /** Forgets a note body (deleted for good). */
  dropDoc(noteId: string): void {
    this.docs.delete(noteId);
    this.ydocs.get(noteId)?.destroy();
    this.ydocs.delete(noteId);
    this.queue(`doc:${noteId}`, null);
  }

  // ---------- Saving ---------- //

  /** Saves where the feed and the clock are. */
  saveMeta(deviceId: string): void {
    const meta: StoredMeta = {
      cursor: this.cursor,
      clock: this.clock.latest(),
      deviceId,
      lineage: this.lineage,
    };
    this.queue("sync:meta", meta);
  }

  /** Writes everything queued now. */
  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const changes = [...this.unsaved.entries()];
    this.unsaved.clear();
    this.flushing = this.flushing
      .then(() => this.vault.write(changes))
      .catch(() => {
        // The vault went away (signed out); nothing to keep
      });
    return this.flushing;
  }

  /** Forgets everything this store keeps (a shared note left or stopped). */
  async clear(): Promise<void> {
    const names = [
      `${this.prefix}sync:meta`,
      ...[...this.records.keys()].map((id) => `${this.prefix}record:${id}`),
      ...[...this.docs.keys()].map((id) => `${this.prefix}doc:${id}`),
    ];
    for (const ydoc of this.ydocs.values()) ydoc.destroy();
    this.records.clear();
    this.docs.clear();
    this.ydocs.clear();
    this.byLocal.clear();
    this.unsaved.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.vault.write(names.map((name) => [name, null] as [string, unknown]));
  }

  /** Queues a write for the next batch. */
  private queue(name: string, value: unknown): void {
    name = `${this.prefix}${name}`;
    this.unsaved.set(name, value);
    this.timer ??= setTimeout(() => void this.flush(), FLUSH_MS);
  }
}

/** Whether a merged state says the same as a payload (ignoring order). */
function sameState(state: RecordState, payload: Payload): boolean {
  if (state.deleted !== payload.deleted) return false;
  const mine = Object.entries(state.fields);
  if (mine.length !== Object.keys(payload.fields).length) return false;
  return mine.every(([name, [value, at]]) => {
    const theirs = payload.fields[name];
    return (
      theirs !== undefined &&
      theirs[1] === at &&
      JSON.stringify(theirs[0]) === JSON.stringify(value)
    );
  });
}
