/**
 * One shared note's space in the browser (docs/sync/crypto.md §5, §7, §14 v2, §17): its keys by
 * epoch, its roster verified by the web core, and its records and note body kept in a `SyncStore`
 * of its own. The signed-in web editor and the share page both use it; they differ only in where
 * the current key comes from (a grant, or the link's wrap) and who writes (this browser's device,
 * or a link's guest).
 *
 * Every envelope is checked before it is opened: its kind, space and object, then an author the
 * roster vouches for (an editor's or owner's device, or a guest of an editing link, for content;
 * anyone in the roster for presence), the signature, and only then decryption under the key of its
 * epoch. Anything that fails is left out and never applied.
 */
import { create } from "@bufbuild/protobuf";
import { be32, concat, fromBase64Url, fromUtf8, utf8, uuidBytes } from "../bytes";
import {
  CoreError,
  type Kind,
  Kind as Kinds,
  type PublicKeys,
  type RosterInput,
  type VerifiedRoster,
  type WaitingInput,
  type WebCore,
} from "../core/core";
import { type GrantWire, type RosterWire, type ServerClient, ServerError } from "../server/client";
import {
  DocAppendSchema,
  type DocUpdate,
  PushRequestSchema,
  type RecordWrite,
  RecordWriteSchema,
} from "../server/proto/cilica/sync/v1/sync_pb";
import { canonicalJson, type Payload, parsePayload, toPayload } from "../sync/record";
import type { StoredDoc, SyncStore } from "../sync/store";

/** Most changes asked for per pull. */
const PAGE = 500;
/** Most items per push. */
const BATCH = 500;
/** Rounds of merge-and-retry before leaving conflicts for the next round. */
const CAS_ATTEMPTS = 5;
/** Largest sealed update the server takes in a log. */
const MAX_UPDATE_BYTES = 1024 * 1024 - 4096;

/** Who writes in the space from here: this browser's device, or a link's guest. */
export interface SpaceAuthor {
  id: string;
  /** Its 64-byte key pair; only the signing half matters for a guest. */
  secret: Uint8Array;
}

/** An envelope that may open once this browser knows more: a newer key, author or role. */
export const NOT_YET = Symbol("not yet");

/** Account keys this browser already trusts for one account (crypto.md §17). */
export type Pin = { accountId: string } & PublicKeys;

/** Where a space's roster and key chain come from: the account's routes or the link session's. */
export interface SpaceSource {
  roster(): Promise<RosterWire>;
  chain(): Promise<{ chain: { epoch: number; wrappedPrevious: string }[] }>;
  /**
   * The account keys this browser already trusts for people a roster lists (crypto.md §17): its
   * own account's, and those pinned on first sight. Someone whose keys don't reach theirs counts
   * for nothing.
   */
  pins(wire: RosterWire): Promise<Pin[]>;
  /**
   * Checks the owners a roster verified against what was pinned the first time (the space's first
   * owner, and each owner's keys), pinning what's new; throws when something differs.
   */
  checkOwners(roster: VerifiedRoster, wire: RosterWire): Promise<void>;
  /**
   * Whether a space that holds no note yet may take `noteId` as its note. Without it, it takes
   * the first that arrives.
   */
  adopt?(noteId: string, roster: VerifiedRoster): boolean;
}

/** What a pull or live update changed. */
export interface SpaceChange {
  /** The note's record (title and details) changed. */
  record: boolean;
  /** The note's body changed. */
  body: boolean;
}

// ---------- Wire helpers ---------- //

/** The encoded grant (crypto.md §4) for a grant as the roster lists it. */
export function grantBytes(spaceId: string, grant: GrantWire): Uint8Array {
  return concat(
    uuidBytes(spaceId),
    be32(grant.epoch),
    uuidBytes(grant.userId),
    Uint8Array.of(grant.role),
    uuidBytes(grant.grantedBy),
    fromBase64Url(grant.wrapped),
    fromBase64Url(grant.signature),
  );
}

/**
 * What the server listed about a space, decoded for the web core to verify against the keys this
 * browser trusts (`pins`).
 */
export function rosterInput(spaceId: string, wire: RosterWire, pins: Pin[] = []): RosterInput {
  return {
    spaceId,
    pins,
    people: wire.people.flatMap((person) =>
      person.keys
        ? [
            {
              accountId: person.userId,
              keys: {
                signPk: fromBase64Url(person.keys.signPk),
                encPk: fromBase64Url(person.keys.encPk),
                generation: person.keys.generation ?? 0,
                rotations: (person.keys.rotations ?? []).map((rotation) => ({
                  statement: fromBase64Url(rotation.statement),
                  previous: fromBase64Url(rotation.previous),
                })),
              },
              devices: person.devices.map((device) => ({
                id: device.id,
                signPk: fromBase64Url(device.signPk),
                encPk: fromBase64Url(device.encPk),
                certifiedAtMs: device.certifiedAtMs,
                certificate: fromBase64Url(device.certificate),
                generation: device.generation ?? 0,
                removal: device.removal
                  ? {
                      deviceId: device.removal.deviceId,
                      atMs: device.removal.atMs,
                      signature: fromBase64Url(device.removal.signature),
                    }
                  : null,
              })),
            },
          ]
        : [],
    ),
    grants: wire.grants.map((grant) => grantBytes(spaceId, grant)),
    links: wire.links.map((link) => ({
      id: link.id,
      certificates: link.certificates.map(fromBase64Url),
    })),
    guests: wire.guests.map((guest) => fromBase64Url(guest.certificate)),
  };
}

// ---------- The space ---------- //

/** A shared space: keys, roster, and the note it holds. */
export class SharedSpace {
  /** The note this space holds, once its record or body has been seen. */
  noteId: string | null = null;
  /** The roster as last verified. */
  roster: VerifiedRoster | null = null;
  /** The roster as the server last listed it (names, emails, the link, invites). */
  rosterWire: RosterWire | null = null;
  /** The newest epoch whose key this browser holds. */
  epoch = 0;
  private readonly keys = new Map<number, Uint8Array>();
  private links: Map<number, Uint8Array> | null = null;
  /** What the roster was last verified from. */
  private rosterFrom: RosterInput | null = null;
  private rosterAt = 0;

  constructor(
    private readonly core: WebCore,
    private readonly client: ServerClient,
    readonly spaceId: string,
    readonly store: SyncStore,
    private readonly source: SpaceSource,
    /** Who writes from here, or `null` to only read. */
    private author: SpaceAuthor | null,
  ) {
    // A note already kept here names itself
    this.noteId = store.live("note")[0]?.localId ?? [...store.docs.keys()][0] ?? null;
  }

  // ---------- Keys ---------- //

  /** Keeps a key this browser made or kept itself (a rotation it made, or the vault's copy). */
  setKey(epoch: number, key: Uint8Array): void {
    this.keys.set(epoch, key);
    if (epoch > this.epoch || this.keys.size === 1) this.epoch = epoch;
  }

  /**
   * Takes the key of an epoch opened from what the server sent (a grant, or the link's wrap) once
   * it chains back to epoch 0 through the key this browser already holds (crypto.md §5), keeping
   * every key on the way. Throws `epoch_chain` when it doesn't.
   */
  async adoptKey(epoch: number, key: Uint8Array): Promise<void> {
    const held = this.currentKey();
    const known = held ? { epoch: this.epoch, key: held } : null;
    if (known && known.epoch > epoch) throw new CoreError("epoch_chain");
    this.links = await this.fetchChain();
    const links = [...this.links].map(([at, link]) => ({ epoch: at, link }));
    const keys = this.core.chainBack(key, this.spaceId, epoch, known, links);
    for (const [at, each] of keys.entries()) this.setKey(at, each);
  }

  /** The newest key, or `null` before any arrived. */
  currentKey(): Uint8Array | null {
    return this.keys.get(this.epoch) ?? null;
  }

  /**
   * The key of an epoch, walking the chain back from the newest (crypto.md §5): a newer key this
   * browser holds opens every older one.
   */
  async keyAt(epoch: number): Promise<Uint8Array | null> {
    const known = this.keys.get(epoch);
    if (known) return known;
    if (epoch > this.epoch || epoch < 0) return null;
    for (const refetch of [false, true]) {
      if (!this.links || refetch) this.links = await this.fetchChain();
      for (let at = this.epoch; at > epoch; at -= 1) {
        if (this.keys.has(at - 1)) continue;
        const key = this.keys.get(at);
        const link = this.links.get(at);
        if (!key || !link) break;
        try {
          this.keys.set(at - 1, this.core.openChain(key, this.spaceId, at, link));
        } catch {
          return null;
        }
      }
      const found = this.keys.get(epoch);
      if (found) return found;
    }
    return null;
  }

  /** The chain's links by epoch, as the server lists them now. */
  private async fetchChain(): Promise<Map<number, Uint8Array>> {
    const { chain } = await this.source.chain();
    return new Map(chain.map((link) => [link.epoch, fromBase64Url(link.wrappedPrevious)]));
  }

  /** The server id of a record in this space (crypto.md §14 v2), from the epoch-0 key. */
  async recordId(collection: string, localId: string): Promise<string> {
    const zero = await this.keyAt(0);
    if (!zero) throw new ServerError(0, "locked", MISSING_KEY);
    return this.core.spaceRecordId(zero, this.spaceId, collection, localId);
  }

  /** Forgets the keys (leaving the space). */
  wipe(): void {
    for (const key of this.keys.values()) key.fill(0);
    this.keys.clear();
  }

  // ---------- Roster ---------- //

  /** Fetches and verifies the roster, at most once every few seconds unless `force`. */
  async loadRoster(force = false): Promise<VerifiedRoster> {
    if (this.roster && !force && Date.now() - this.rosterAt < 5000) return this.roster;
    const wire = await this.source.roster();
    // A space's epoch never goes back: an older one would seal under a key removed people hold
    if (this.currentKey() && wire.space.epoch < this.epoch)
      throw new ServerError(409, "older_epoch", OLDER_EPOCH);
    // Everyone checked against the keys pinned for them, and the owners against those first seen
    const input = rosterInput(this.spaceId, wire, await this.source.pins(wire));
    const roster = this.core.roster(input);
    await this.source.checkOwners(roster, wire);
    this.rosterFrom = input;
    this.rosterWire = wire;
    this.roster = roster;
    this.rosterAt = Date.now();
    return roster;
  }

  /**
   * The role someone waiting for the current key may get (crypto.md §19), checked against the
   * roster as last verified, or `null`.
   */
  waitingRole(waiting: WaitingInput): number | null {
    return this.rosterFrom ? this.core.waitingRole(this.rosterFrom, waiting) : null;
  }

  /** Whether this browser may write content at the newest epoch. */
  canWrite(): boolean {
    return !!this.author && !!this.roster?.writer(this.author.id, this.epoch);
  }

  /** Changes who writes from here (a guest key registered with the session). */
  setAuthor(author: SpaceAuthor | null): void {
    this.author = author;
  }

  // ---------- Opening ---------- //

  /** Opens an envelope of `kind` for `object` in this space, or `null` when it doesn't (yet). */
  async open(envelope: Uint8Array, kind: Kind, object: string): Promise<Uint8Array | null> {
    const opened = await this.read(envelope, kind, object);
    return opened instanceof Uint8Array ? opened : null;
  }

  /**
   * Opens an envelope of `kind` for `object` in this space when the roster says its author may
   * write it (or, for presence, is in the space), signature first. An author the roster doesn't
   * know yet makes it fetch the roster once more. An author, role or key still unknown at this
   * browser's newest epoch or a later one is `NOT_YET` (a member added or raised since, or a key
   * not here yet), so what follows it waits; anything else that fails never opens (`null`).
   */
  async read(
    envelope: Uint8Array,
    kind: Kind,
    object: string,
  ): Promise<Uint8Array | typeof NOT_YET | null> {
    let header: ReturnType<WebCore["header"]>;
    try {
      header = this.core.header(envelope);
    } catch {
      return null;
    }
    if (header.kind !== kind || header.spaceId !== this.spaceId || header.objectId !== object)
      return null;
    const signer = (roster: VerifiedRoster) =>
      kind === Kinds.Presence
        ? (roster.present(header.authorDeviceId)?.signPk ?? null)
        : roster.writer(header.authorDeviceId, header.epoch);
    let signPk = signer(await this.loadRoster());
    if (!signPk) signPk = signer(await this.loadRoster(true));
    const key = await this.keyAt(header.epoch);
    if (!signPk || !key) {
      if (header.epoch >= this.epoch || !key) return NOT_YET;
      console.warn("Left out an update from someone this note's roster doesn't vouch for.");
      return null;
    }
    try {
      return this.core.openSigned({
        envelope,
        kind,
        spaceId: this.spaceId,
        objectId: object,
        signPk,
        key,
      });
    } catch {
      console.warn("Left out an update that didn't verify.");
      return null;
    }
  }

  /** Someone's presence in the note: who sent it and the awareness update, once it verifies. */
  async openPresence(
    docId: string,
    envelope: Uint8Array,
  ): Promise<{ author: string; update: Uint8Array } | null> {
    let author: string;
    try {
      author = this.core.header(envelope).authorDeviceId;
    } catch {
      return null;
    }
    if (author === this.author?.id) return null;
    const update = await this.open(envelope, Kinds.Presence, docId);
    return update ? { author, update } : null;
  }

  /** This browser's presence in the note, sealed (presence is never stored). */
  presence(docId: string, update: Uint8Array): Uint8Array {
    return this.seal(Kinds.Presence, docId, update);
  }

  // ---------- Pulling ---------- //

  /**
   * Reads what changed in the space since the cursor, page by page. A body that waited last time,
   * on someone or a key this browser didn't know yet, is read again first. A record that may open
   * once this browser knows more holds the cursor just before it, so the next pull reads it again.
   */
  async pull(): Promise<SpaceChange> {
    const change: SpaceChange = { record: false, body: false };
    for (const doc of [...this.store.docs.values()])
      if (doc.headSeq > doc.appliedSeq && (await this.fetchDoc(doc))) change.body = true;
    for (;;) {
      const changes = await this.client.changes(this.spaceId, BigInt(this.store.cursor), PAGE);
      let waiting: number | null = null;
      for (const record of changes.records) {
        const at = Number(record.change);
        const stored = this.store.records.get(record.id);
        if (stored && stored.change >= at) continue;
        const payload = await this.openRecord(record.id, record.envelope);
        if (payload === NOT_YET) waiting = Math.min(waiting ?? at, at);
        else if (payload && this.store.merge(record.id, payload, at)) change.record = true;
      }
      for (const head of changes.docs) {
        if (!(await this.holds(head.docId))) continue;
        if (head.deleted) {
          if (this.store.docs.has(head.docId)) change.body = true;
          this.store.dropDoc(head.docId);
          continue;
        }
        const doc = this.store.doc(head.docId);
        doc.headSeq = Math.max(doc.headSeq, Number(head.seq));
        if (doc.headSeq > doc.appliedSeq && (await this.fetchDoc(doc))) change.body = true;
      }
      this.store.cursor = cursorAfter(Number(changes.cursor), waiting);
      this.store.saveMeta(this.author?.id ?? "reader");
      if (!changes.more || waiting !== null) break;
    }
    await this.store.flush();
    return change;
  }

  /**
   * Opens a record envelope and checks the record is the one its id says, or `NOT_YET` while its
   * author, role or key isn't known here yet.
   */
  private async openRecord(
    recordId: string,
    envelope: Uint8Array,
  ): Promise<Payload | typeof NOT_YET | null> {
    const plaintext = await this.read(envelope, Kinds.Record, recordId);
    if (!(plaintext instanceof Uint8Array)) return plaintext;
    const payload = parsePayload(fromUtf8(plaintext));
    if (!payload || (await this.recordId(payload.collection, payload.id)) !== recordId) {
      console.warn("A record didn't match its id; left out.");
      return null;
    }
    if (!(await this.holds(payload.id))) return null;
    return payload;
  }

  /**
   * Whether `noteId` is the note this space holds. A space that holds none yet takes the first
   * that arrives, when its source lets it (never one this browser keeps elsewhere, crypto.md §17).
   * A space holds one note, so a record or body naming another is refused rather than written over
   * a note here.
   */
  private async holds(noteId: string): Promise<boolean> {
    if (this.noteId === null) {
      const roster = await this.loadRoster();
      if (this.source.adopt && !this.source.adopt(noteId, roster)) {
        console.warn("A shared note's space named a note this browser keeps elsewhere; left out.");
        return false;
      }
      this.noteId = noteId;
    }
    if (this.noteId === noteId) return true;
    console.warn("A shared note's space named another note; left out.");
    return false;
  }

  /**
   * Reads a note body's log after what's applied and merges it in, up to the first update that may
   * open once this browser knows more (the next look). Returns whether it changed.
   */
  private async fetchDoc(doc: StoredDoc): Promise<boolean> {
    let changed = false;
    for (;;) {
      const log = await this.client.docLog(doc.noteId, BigInt(doc.appliedSeq));
      const entries = [
        ...(log.snapshot ? [{ kind: Kinds.DocumentSnapshot, ...log.snapshot }] : []),
        ...log.updates.map((update) => ({ kind: Kinds.DocumentUpdate, ...update })),
      ];
      const updates: Uint8Array[] = [];
      let last = doc.appliedSeq;
      let waiting = false;
      for (const entry of entries) {
        const opened = await this.read(entry.envelope, entry.kind, doc.noteId);
        if (opened === NOT_YET) {
          waiting = true;
          break;
        }
        if (opened) updates.push(opened);
        last = Math.max(last, Number(entry.seq));
      }
      if (last <= doc.appliedSeq) return changed;
      if (this.store.applyDoc(doc.noteId, updates, false)) changed = true;
      doc.appliedSeq = last;
      doc.headSeq = Math.max(doc.headSeq, last);
      this.store.saveDoc(doc);
      if (waiting || !log.more) return changed;
    }
  }

  /** Updates from the socket: applied when they follow on, else a pull. Returns whether the body changed. */
  async liveUpdates(docId: string, updates: DocUpdate[]): Promise<boolean> {
    const doc = this.store.docs.get(docId);
    if (!doc) return (await this.pull()).body;
    const fresh = updates.filter((update) => Number(update.seq) > doc.appliedSeq);
    if (!fresh.length) return false;
    const first = Math.min(...fresh.map((update) => Number(update.seq)));
    if (first !== doc.appliedSeq + 1) return (await this.pull()).body;
    // All or nothing: one that may open later leaves the lot to a pull
    const opened: Uint8Array[] = [];
    for (const update of fresh) {
      const bytes = await this.read(update.envelope, Kinds.DocumentUpdate, docId);
      if (bytes === NOT_YET) return (await this.pull()).body;
      if (bytes) opened.push(bytes);
    }
    const changed = this.store.applyDoc(docId, opened, false);
    doc.appliedSeq = Math.max(...fresh.map((update) => Number(update.seq)));
    doc.headSeq = Math.max(doc.headSeq, doc.appliedSeq);
    this.store.saveDoc(doc);
    return changed;
  }

  // ---------- Pushing ---------- //

  /** Sends records and body updates made here, when this browser may write. */
  async push(): Promise<SpaceChange> {
    const change: SpaceChange = { record: false, body: false };
    if (!this.author) return change;
    await this.loadRoster();
    if (!this.canWrite()) return change;
    change.record = await this.pushRecords();
    await this.pushDocs();
    await this.store.flush();
    return change;
  }

  /** Records with local edits, compare-and-set; a conflict merges theirs and sends again. */
  private async pushRecords(): Promise<boolean> {
    let merged = false;
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const dirty = [...this.store.records.values()]
        .filter((record) => record.dirty)
        .slice(0, BATCH);
      if (!dirty.length) return merged;

      // Seal each record as it is now
      const sent = new Map<string, string>();
      const writes: RecordWrite[] = [];
      for (const record of dirty) {
        const payload = canonicalJson(toPayload(record.state, record.collection, record.localId));
        sent.set(record.recordId, payload);
        writes.push(
          create(RecordWriteSchema, {
            id: record.recordId,
            baseChange: BigInt(record.change),
            envelope: this.seal(Kinds.Record, record.recordId, utf8(payload)),
            tombstone: record.state.deleted !== null,
          }),
        );
      }

      // Push, then settle each answer
      const response = await this.client.push(
        create(PushRequestSchema, { spaceId: this.spaceId, records: writes }),
      );
      for (const result of response.records) {
        const record = this.store.records.get(result.id);
        if (!record) continue;
        if (result.outcome.case === "change") {
          record.change = Number(result.outcome.value);
          const now = canonicalJson(toPayload(record.state, record.collection, record.localId));
          record.dirty = now !== sent.get(record.recordId);
          this.store.putRecord(record);
        } else if (result.outcome.case === "current") {
          const current = result.outcome.value;
          if (current.change === 0n || current.envelope.length === 0) {
            record.change = 0;
            this.store.putRecord(record);
            continue;
          }
          const opened = await this.openRecord(record.recordId, current.envelope);
          const payload = opened === NOT_YET ? null : opened;
          if (payload && this.store.merge(record.recordId, payload, Number(current.change))) {
            merged = true;
          } else if (!payload) {
            record.change = Number(current.change);
            this.store.putRecord(record);
          }
        }
      }
    }
    return merged;
  }

  /** The note-body updates made here. */
  private async pushDocs(): Promise<void> {
    for (const doc of [...this.store.docs.values()].filter((d) => d.pending.length > 0)) {
      const updates = doc.pending.slice(0, BATCH);
      const envelopes = updates.map((update) =>
        this.seal(Kinds.DocumentUpdate, doc.noteId, update),
      );
      if (envelopes.some((envelope) => envelope.length > MAX_UPDATE_BYTES)) {
        throw new ServerError(
          413,
          "too_large",
          "One change is too large to send from the browser. Make it in Cilica on your computer instead.",
        );
      }
      const response = await this.client.push(
        create(PushRequestSchema, {
          spaceId: this.spaceId,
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

  /** Seals content at the newest epoch, signed by whoever writes from here. */
  private seal(kind: Kind, object: string, content: Uint8Array): Uint8Array {
    const key = this.currentKey();
    if (!key || !this.author) throw new ServerError(0, "locked", MISSING_KEY);
    return this.core.seal({
      deviceSecret: this.author.secret,
      kind,
      spaceId: this.spaceId,
      epoch: this.epoch,
      objectId: object,
      authorDeviceId: this.author.id,
      key,
      content,
    });
  }
}

/**
 * Where the cursor goes after a page of changes (the server reads after it): the page's end, or
 * just before the first record that waited.
 */
export function cursorAfter(page: number, waiting: number | null): number {
  return waiting === null ? page : Math.min(page, waiting - 1);
}

const MISSING_KEY = "This browser doesn't hold the note's current key yet. Reload the page.";
const OLDER_EPOCH =
  "The server listed this note at an older key than this browser holds, so it was left as it is. Try again later.";
