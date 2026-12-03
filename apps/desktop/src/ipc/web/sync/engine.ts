/**
 * Sync in the browser: the web counterpart of `cilica_sync::SyncEngine`
 * (docs/architecture.md, Sync; docs/sync/server-api.md). A round pulls the personal space's
 * changes after the cursor (records merged field by field, note bodies fetched from their logs),
 * then pushes records with local edits (compare-and-set, merging and retrying on a conflict) and
 * the note-body updates the editor made here.
 *
 * Every envelope is checked before it's opened: its kind, space and object, an author that is one
 * of the account's devices whose certificate verifies under the pinned account key, the signature,
 * then decryption under the key for its epoch. Anything that fails is left out, never applied.
 *
 * Rounds run after local edits, when the realtime socket says the space changed, when the browser
 * comes back online, and every five minutes. Failures back off with jitter, and `retry-after` is
 * honoured. Nothing in the UI waits on the network.
 */
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { DataScope, SyncStatus } from "@/ipc/types";
import { fromUtf8, utf8 } from "../bytes";
import { type Kind, Kind as Kinds, type WebCore } from "../core/core";
import { type Identity, type Keys, KeysError, type SpaceKeys, type TrustedDevices } from "../keys";
import { type ServerClient, ServerError } from "../server/client";
import {
  type BlobTicket,
  type ClientFrame,
  ClientFrameSchema,
  DocAppendSchema,
  type DocUpdate,
  PingSchema,
  PresenceSchema,
  PushRequestSchema,
  type Record as RecordWire,
  type RecordWrite,
  RecordWriteSchema,
  ServerFrameSchema,
  SubscribeSchema,
} from "../server/proto/cilica/sync/v1/sync_pb";
import { canonicalJson, parsePayload, toPayload } from "./record";
import type { StoredDoc, SyncStore } from "./store";

/** Most changes asked for per pull. */
const PAGE = 500;
/** Most items per push. */
const BATCH = 500;
/** Rounds of merge-and-retry before leaving conflicts for the next round. */
const CAS_ATTEMPTS = 5;
/** Largest sealed update the server takes in a log. */
const MAX_UPDATE_BYTES = 1024 * 1024 - 4096;
/** Wait after a local edit before sending, so typing goes up in batches. */
const PUSH_DELAY_MS = 800;
/** A round at least this often, in case the socket missed something. */
const IDLE_ROUND_MS = 5 * 60_000;
/** Look at the account's devices again this often. */
const DEVICES_MS = 10 * 60_000;
/** Backoff after failures: starts here, doubles, stops growing here. */
const BACKOFF_MS = [2000, 5 * 60_000] as const;
/** Heartbeat on the socket. */
const PING_MS = 30_000;

/** What the engine tells the rest of the backend. */
export interface SyncHooks {
  /** Records or bodies arrived: refetch these lists (and these notes). */
  changed(scopes: DataScope[], noteIds: string[]): void;
  /** Where sync stands changed. */
  status(status: SyncStatus): void;
  /** The plan or features changed on the server. */
  entitlementsChanged(): void;
  /** The session ended: the person has to sign in again. */
  sessionEnded(): void;
}

/**
 * What else follows the realtime socket: the shared notes (`ipc/web/sharing`), which have spaces
 * of their own on the same connection.
 */
export interface RealtimeExtension {
  /** Shared spaces to follow. */
  spaceIds(): string[];
  /** Of the notes open in the editor, the shared ones the server has. */
  docIds(followed: string[]): string[];
  /** A space changed; returns whether it was one of the extension's. */
  spaceChanged(spaceId: string): boolean;
  /** Updates for a note body; returns whether it was one of the extension's. */
  updates(docId: string, updates: DocUpdate[]): boolean;
  /** Someone's sealed presence in a note. */
  presence(docId: string, envelope: Uint8Array): void;
  /** What's shared with the account changed. */
  sharesChanged(): void;
  /** The socket (re)connected: catch up. */
  connected(): void;
}

/** What the collection's records change in the UI. */
const SCOPES: Record<string, DataScope[]> = {
  note: ["notes", "trash"],
  category: ["categories"],
  person: ["people"],
  speaker: ["transcript"],
  segment: ["transcript"],
};

/** The browser's sync engine for one unlocked account. */
export class SyncEngine {
  private state: SyncStatus = { type: "syncing", done: null };
  private lastSynced: string | null = null;
  private trusted: TrustedDevices | null = null;
  private trustedAt = 0;
  private running: Promise<void> | null = null;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private stopped = false;
  private socket: WebSocket | null = null;
  private socketTimer: ReturnType<typeof setTimeout> | null = null;
  private ping: ReturnType<typeof setInterval> | null = null;
  private followed: string[] = [];
  private frameRef = 0;
  private extension: RealtimeExtension | null = null;
  private readonly online = () => this.soon(0);

  constructor(
    private readonly core: WebCore,
    private readonly client: ServerClient,
    private readonly keys: Keys,
    private readonly store: SyncStore,
    private readonly hooks: SyncHooks,
  ) {}

  /** This browser's identity as it is now: it changes when the account moves to new keys. */
  private get identity(): Identity {
    return this.keys.requireUnlocked();
  }

  // ---------- Lifecycle ---------- //

  /** Starts syncing: a round now, the socket, and rounds after that. */
  start(): void {
    globalThis.addEventListener?.("online", this.online);
    this.soon(0);
    this.connect();
  }

  /** Stops every timer and the socket. Local data stays. */
  stop(): void {
    this.stopped = true;
    globalThis.removeEventListener?.("online", this.online);
    if (this.timer) clearTimeout(this.timer);
    if (this.socketTimer) clearTimeout(this.socketTimer);
    if (this.ping) clearInterval(this.ping);
    this.socket?.close();
    this.socket = null;
  }

  /** Where sync stands. */
  status(): SyncStatus {
    return this.state;
  }

  /** When the last round finished with nothing left to send. */
  lastSyncedAt(): string | null {
    return this.lastSynced;
  }

  /** Local edits were made: send them shortly. */
  poke(): void {
    this.soon(PUSH_DELAY_MS);
  }

  /** Runs a round now and resolves once it has finished (before signing out). */
  async drain(): Promise<void> {
    if (this.running) await this.running;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.running = this.round();
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }

  /** A round now (Sync now, Try again). */
  now(): void {
    this.failures = 0;
    this.soon(0);
  }

  /** The notes open in the editor, so their bodies arrive live. */
  follow(noteIds: string[]): void {
    this.followed = noteIds;
    this.subscribe();
  }

  /** Shares the socket with the shared notes. */
  extend(extension: RealtimeExtension): void {
    this.extension = extension;
    this.subscribe();
  }

  /** Follows again what's open and shared (after the shared spaces changed). */
  resubscribe(): void {
    this.subscribe();
  }

  /** Sends this browser's sealed presence in a note it follows. Returns whether the socket took it. */
  sendPresence(docId: string, envelope: Uint8Array): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.send({ case: "presence", value: create(PresenceSchema, { docId, envelope }) });
    return true;
  }

  /** A file's bytes: its blob fetched from the server and decrypted. */
  async fileBytes(blobId: string, key: Uint8Array): Promise<Uint8Array> {
    const ticket: BlobTicket = await this.client.blobTicket(blobId);
    return this.core.blobOpen(key, blobId, await this.client.blobBytes(ticket));
  }

  // ---------- Rounds ---------- //

  /** Schedules a round after `delayMs` (sooner if one is already due earlier). */
  private soon(delayMs: number): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.running = this.round().finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.soon(0);
        }
      });
    }, delayMs);
  }

  /** One round: pull, then push. Settles the status and schedules the next round. */
  private async round(): Promise<void> {
    if (this.state.type !== "synced") this.setStatus({ type: "syncing", done: null });
    try {
      const space = await this.keys.personalKeys();
      await this.refreshDevices(false);
      await this.pull(space);
      await this.pushRecords(space);
      await this.pushDocs(space);
      await this.store.flush();
      this.failures = 0;
      this.lastSynced = new Date().toISOString();
      this.setStatus({ type: "synced" });
      this.schedule(IDLE_ROUND_MS);
    } catch (error) {
      await this.store.flush();
      this.failed(error);
    }
  }

  /**
   * Settles a failed round: offline, a problem to show, or signed out. A round that met new
   * account keys has followed them already (`Keys.personalKeys`); a `KeysError` means following
   * them needs the person, and the encryption status says how.
   */
  private failed(error: unknown): void {
    if (error instanceof ServerError && error.sessionEnded) {
      this.hooks.sessionEnded();
      return;
    }
    this.failures += 1;
    const backoff = Math.min(BACKOFF_MS[0] * 2 ** (this.failures - 1), BACKOFF_MS[1]);
    const jitter = backoff * (0.8 + Math.random() * 0.4);
    if (error instanceof ServerError && error.code === "sync_unavailable") {
      this.setStatus({
        type: "problem",
        problem: "plan_without_sync",
        message:
          "Your plan doesn't include sync, so changes made here stay in this browser. Everything else still comes down.",
      });
    } else if (error instanceof KeysError) {
      this.setStatus({ type: "problem", problem: "failed", message: error.message });
    } else if (error instanceof ServerError && error.transient) {
      this.setStatus({ type: "offline" });
    } else {
      this.setStatus({
        type: "problem",
        problem: "failed",
        message:
          error instanceof ServerError
            ? error.message
            : "Sync stopped on something unexpected. Reload the page to try again.",
      });
    }
    this.schedule(error instanceof ServerError && error.retryAfterMs ? error.retryAfterMs : jitter);
  }

  /** The next round, unless something sooner comes. */
  private schedule(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.soon(0), delayMs);
  }

  /** Changes the status and says so. */
  private setStatus(status: SyncStatus): void {
    if (JSON.stringify(status) === JSON.stringify(this.state)) return;
    this.state = status;
    this.hooks.status(status);
  }

  // ---------- Pulling ---------- //

  /** Reads what changed in the personal space since the cursor, page by page. */
  private async pull(space: SpaceKeys): Promise<void> {
    const scopes = new Set<DataScope>();
    const notes = new Set<string>();
    for (;;) {
      const changes = await this.client.changes(space.spaceId, BigInt(this.store.cursor), PAGE);
      for (const record of changes.records) {
        const collection = await this.receiveRecord(space, record);
        if (collection) for (const scope of SCOPES[collection] ?? []) scopes.add(scope);
      }
      for (const head of changes.docs) {
        if (head.deleted) {
          if (this.store.docs.has(head.docId)) notes.add(head.docId);
          this.store.dropDoc(head.docId);
          continue;
        }
        const doc = this.store.doc(head.docId);
        doc.headSeq = Math.max(doc.headSeq, Number(head.seq));
        if (doc.headSeq > doc.appliedSeq && (await this.fetchDoc(space, doc)))
          notes.add(head.docId);
      }
      this.store.cursor = Number(changes.cursor);
      this.store.saveMeta(this.identity.deviceId);
      if (!changes.more) break;
    }
    if (notes.size) scopes.add("notes");
    if (scopes.size) this.hooks.changed([...scopes], [...notes]);
  }

  /** Merges one record from the server. Returns its collection when it changed anything here. */
  private async receiveRecord(space: SpaceKeys, record: RecordWire): Promise<string | null> {
    const stored = this.store.records.get(record.id);
    const change = Number(record.change);
    if (stored && stored.change >= change) return null;
    const payload = await this.openRecord(space, record.id, record.envelope);
    if (!payload) return null;
    return this.store.merge(record.id, payload, change) ? payload.collection : null;
  }

  /** Opens a record envelope and checks the record is the one its id says. */
  private async openRecord(space: SpaceKeys, recordId: string, envelope: Uint8Array) {
    const plaintext = await this.open(space, envelope, Kinds.Record, recordId);
    if (!plaintext) return null;
    const payload = parsePayload(fromUtf8(plaintext));
    if (!payload || this.keys.recordId(payload.collection, payload.id) !== recordId) {
      console.warn("A record didn't match its id; left out.");
      return null;
    }
    return payload;
  }

  /** Reads a note body's log after what's applied and merges it in. Returns whether it changed. */
  private async fetchDoc(space: SpaceKeys, doc: StoredDoc): Promise<boolean> {
    let changed = false;
    for (;;) {
      const log = await this.client.docLog(doc.noteId, BigInt(doc.appliedSeq));
      const updates: Uint8Array[] = [];
      let last = 0;
      if (log.snapshot) {
        const opened = await this.open(
          space,
          log.snapshot.envelope,
          Kinds.DocumentSnapshot,
          doc.noteId,
        );
        if (opened) updates.push(opened);
        last = Number(log.snapshot.seq);
      }
      for (const update of log.updates) {
        const opened = await this.open(space, update.envelope, Kinds.DocumentUpdate, doc.noteId);
        if (opened) updates.push(opened);
        last = Math.max(last, Number(update.seq));
      }
      if (last <= doc.appliedSeq) return changed;
      if (this.store.applyDoc(doc.noteId, updates, false)) changed = true;
      doc.appliedSeq = last;
      doc.headSeq = Math.max(doc.headSeq, last);
      this.store.saveDoc(doc);
      if (!log.more) return changed;
    }
  }

  /** Updates for a followed note from the socket: applied when they follow on, else a pull. */
  private async liveUpdates(noteId: string, updates: DocUpdate[]): Promise<void> {
    const doc = this.store.docs.get(noteId);
    if (!doc) return;
    const fresh = updates.filter((update) => Number(update.seq) > doc.appliedSeq);
    const first = Math.min(...fresh.map((update) => Number(update.seq)));
    if (!fresh.length) return;
    if (first !== doc.appliedSeq + 1) return this.soon(0);
    const space = await this.keys.personalKeys();
    const opened: Uint8Array[] = [];
    for (const update of fresh) {
      const bytes = await this.open(space, update.envelope, Kinds.DocumentUpdate, noteId);
      if (bytes) opened.push(bytes);
    }
    const changed = this.store.applyDoc(noteId, opened, false);
    doc.appliedSeq = Math.max(...fresh.map((update) => Number(update.seq)));
    doc.headSeq = Math.max(doc.headSeq, doc.appliedSeq);
    this.store.saveDoc(doc);
    if (changed) this.hooks.changed(["notes"], [noteId]);
  }

  /**
   * Opens an envelope of `kind` for `object` in the personal space, or returns `null` when it
   * doesn't verify: its author must be one of the account's certified devices (a removed one
   * included, since the server takes nothing new from it), and its epoch's key known.
   */
  private async open(
    space: SpaceKeys,
    envelope: Uint8Array,
    kind: Kind,
    object: string,
  ): Promise<Uint8Array | null> {
    let header: ReturnType<WebCore["header"]>;
    try {
      header = this.core.header(envelope);
    } catch {
      return null;
    }
    if (header.kind !== kind || header.spaceId !== space.spaceId || header.objectId !== object)
      return null;
    let author = this.author(header.authorDeviceId);
    if (!author) {
      await this.refreshDevices(true);
      author = this.author(header.authorDeviceId);
    }
    const key = space.keys.get(header.epoch) ?? (await this.keys.epochKey(header.epoch));
    if (!author || !key) {
      console.warn("Left out an update from an unknown device or key.");
      return null;
    }
    try {
      return this.core.open({
        envelope,
        kind,
        spaceId: space.spaceId,
        objectId: object,
        author,
        key,
      });
    } catch {
      console.warn("Left out an update that didn't verify.");
      return null;
    }
  }

  /** The keys of an author device, current or removed. */
  private author(deviceId: string) {
    return this.trusted?.current.get(deviceId) ?? this.trusted?.removed.get(deviceId) ?? null;
  }

  /** Looks at the account's devices again when it's been a while, or now when `force`. */
  private async refreshDevices(force: boolean): Promise<void> {
    if (!force && this.trusted && Date.now() - this.trustedAt < DEVICES_MS) return;
    this.trusted = await this.keys.trustedDevices();
    this.trustedAt = Date.now();
  }

  // ---------- Pushing ---------- //

  /** Sends records with local edits, compare-and-set; a conflict merges theirs and sends again. */
  private async pushRecords(space: SpaceKeys): Promise<void> {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const dirty = [...this.store.records.values()]
        .filter((record) => record.dirty)
        .slice(0, BATCH);
      if (!dirty.length) return;

      // Seal each record as it is now
      const sent = new Map<string, string>();
      const writes: RecordWrite[] = [];
      for (const record of dirty) {
        if (record.change === 0 && record.state.deleted) {
          this.store.dropRecord(record);
          continue;
        }
        const payload = canonicalJson(toPayload(record.state, record.collection, record.localId));
        sent.set(record.recordId, payload);
        writes.push(
          create(RecordWriteSchema, {
            id: record.recordId,
            baseChange: BigInt(record.change),
            envelope: this.seal(space, Kinds.Record, record.recordId, utf8(payload)),
            tombstone: record.state.deleted !== null,
          }),
        );
      }
      if (!writes.length) continue;

      // Push, then settle each answer
      const response = await this.client.push(
        create(PushRequestSchema, { spaceId: space.spaceId, records: writes }),
      );
      const scopes = new Set<DataScope>();
      for (const result of response.records) {
        const record = this.store.records.get(result.id);
        if (!record) continue;
        if (result.outcome.case === "change") {
          record.change = Number(result.outcome.value);
          // Edited again while it was on its way: send that too
          const now = canonicalJson(toPayload(record.state, record.collection, record.localId));
          record.dirty = now !== sent.get(record.recordId);
          this.store.putRecord(record);
          if (record.collection === "note" && record.state.deleted)
            await this.deleteDoc(record.localId);
        } else if (result.outcome.case === "current") {
          const current = result.outcome.value;
          if (current.change === 0n || current.envelope.length === 0) {
            record.change = 0;
            this.store.putRecord(record);
            continue;
          }
          const payload = await this.openRecord(space, record.recordId, current.envelope);
          if (payload && this.store.merge(record.recordId, payload, Number(current.change))) {
            for (const scope of SCOPES[record.collection] ?? []) scopes.add(scope);
          } else if (!payload) {
            record.change = Number(current.change);
            this.store.putRecord(record);
          }
        }
      }
      if (scopes.size) this.hooks.changed([...scopes], []);
    }
  }

  /** Sends the note-body updates made here. */
  private async pushDocs(space: SpaceKeys): Promise<void> {
    const waiting = [...this.store.docs.values()].filter((doc) => doc.pending.length > 0);
    for (const doc of waiting) {
      const updates = doc.pending.slice(0, BATCH);
      const envelopes = updates.map((update) =>
        this.seal(space, Kinds.DocumentUpdate, doc.noteId, update),
      );
      if (envelopes.some((envelope) => envelope.length > MAX_UPDATE_BYTES)) {
        throw new ServerError(
          413,
          "too_large",
          "One change is too large to sync from the browser. Make it in Cilica on your computer instead.",
        );
      }
      const response = await this.client.push(
        create(PushRequestSchema, {
          spaceId: space.spaceId,
          docs: [create(DocAppendSchema, { docId: doc.noteId, envelopes })],
        }),
      );
      doc.pending.splice(0, updates.length);
      const appended = response.docs.find((result) => result.docId === doc.noteId);
      // Ours follow straight on from what's applied: they're applied already
      if (appended && Number(appended.firstSeq) === doc.appliedSeq + 1) {
        doc.appliedSeq = Number(appended.lastSeq);
        doc.headSeq = Math.max(doc.headSeq, doc.appliedSeq);
      }
      this.store.saveDoc(doc);
    }
  }

  /** Deletes a note body for good on the server and here. */
  private async deleteDoc(noteId: string): Promise<void> {
    try {
      await this.client.deleteDoc(noteId);
    } catch (error) {
      if (!(error instanceof ServerError) || error.status !== 404) throw error;
    }
    this.store.dropDoc(noteId);
  }

  /** Seals content for the personal space at its current epoch, signed by this browser. */
  private seal(space: SpaceKeys, kind: Kind, object: string, content: Uint8Array): Uint8Array {
    const key = space.keys.get(space.epoch);
    if (!key)
      throw new ServerError(
        0,
        "locked",
        "This browser doesn't hold the current key. Reload the page.",
      );
    return this.core.seal({
      deviceSecret: this.identity.deviceSecret,
      kind,
      spaceId: space.spaceId,
      epoch: space.epoch,
      objectId: object,
      authorDeviceId: this.identity.deviceId,
      key,
      content,
    });
  }

  // ---------- Realtime ---------- //

  /** Opens the realtime socket, and opens it again when it closes. */
  private connect(): void {
    if (this.stopped || typeof WebSocket === "undefined") return;
    void (async () => {
      let url: string;
      try {
        const { ticket } = await this.client.realtimeTicket();
        url = this.client.realtimeUrl(ticket);
      } catch (error) {
        if (error instanceof ServerError && error.sessionEnded) return this.hooks.sessionEnded();
        return this.reconnect(15_000);
      }
      if (this.stopped) return;
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      this.socket = socket;
      socket.onopen = () => {
        this.subscribe();
        this.soon(0);
        this.extension?.connected();
        this.ping = setInterval(
          () => this.send({ case: "ping", value: create(PingSchema) }),
          PING_MS,
        );
      };
      socket.onmessage = (event) => void this.receive(event.data);
      socket.onclose = () => {
        if (this.ping) clearInterval(this.ping);
        this.ping = null;
        if (this.socket === socket) this.socket = null;
        this.reconnect(5000);
      };
    })();
  }

  /** Opens the socket again after a pause with jitter. */
  private reconnect(delayMs: number): void {
    if (this.stopped) return;
    if (this.socketTimer) clearTimeout(this.socketTimer);
    this.socketTimer = setTimeout(() => this.connect(), delayMs * (0.8 + Math.random() * 0.4));
  }

  /** Follows the personal space and the open notes on the socket. */
  private subscribe(): void {
    if (!this.keys.unlocked() || this.socket?.readyState !== WebSocket.OPEN) return;
    this.keys.personalKeys().then(
      (keys) => {
        // Only notes the server has: a new note's log starts with its first push
        const docs = this.followed.filter((id) => (this.store.docs.get(id)?.appliedSeq ?? 0) > 0);
        const shared = this.extension;
        this.send({
          case: "subscribe",
          value: create(SubscribeSchema, {
            spaceIds: [keys.spaceId, ...(shared?.spaceIds() ?? [])],
            docIds: [...docs, ...(shared?.docIds(this.followed) ?? [])],
          }),
        });
      },
      () => {
        // Locked again meanwhile: the next connection subscribes
      },
    );
  }

  /** Sends one frame. */
  private send(message: ClientFrame["message"]): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.frameRef = (this.frameRef + 1) % 0xffff_ffff;
    this.socket.send(
      toBinary(ClientFrameSchema, create(ClientFrameSchema, { ref: this.frameRef, message })),
    );
  }

  /** Handles one frame from the server. */
  private async receive(data: unknown): Promise<void> {
    if (!(data instanceof ArrayBuffer)) return;
    let frame: ReturnType<typeof fromBinary<typeof ServerFrameSchema>>;
    try {
      frame = fromBinary(ServerFrameSchema, new Uint8Array(data));
    } catch {
      return;
    }
    const message = frame.message;
    switch (message.case) {
      case "spaceChanged":
        if (this.extension?.spaceChanged(message.value.spaceId)) return;
        return this.soon(0);
      case "updates":
        if (this.extension?.updates(message.value.docId, message.value.updates)) return;
        return this.liveUpdates(message.value.docId, message.value.updates).catch(() =>
          this.soon(0),
        );
      case "presence":
        return this.extension?.presence(message.value.docId, message.value.envelope);
      case "sharesChanged":
        return this.extension?.sharesChanged();
      case "entitlementsChanged":
        return this.hooks.entitlementsChanged();
      case "goingAway":
        this.socket?.close();
        return this.reconnect(message.value.retryAfterMs || 5000);
      default:
        return;
    }
  }
}
