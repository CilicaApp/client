/**
 * The share page's backend (docs/sync/server-api.md › Links, without an account; crypto.md §6,
 * §16, §17): someone with a link opens a shared note without an account.
 *
 * The link's secret is the URL fragment. It stays in memory, is never stored, logged or sent
 * anywhere, and only ever reaches the web core as text.
 * Opening: ask what the link is (a 404 means it was turned off), prove the link by signing the
 * server's challenge with the key the secret derives, open the space key from the link's wrap,
 * verify the roster, then read the note and follow it live. On an editing link the person first
 * gives a name; this page then makes a guest key the link vouches for, registers it with the
 * session, and writes as that guest. The note is kept in memory only.
 *
 * The space's first owner and every owner's account keys are pinned in this browser the first
 * time a link to the space opens (`link:owners:<space>`, crypto.md §16–§17); a later roster that
 * names another first owner, or keys that don't follow from the pinned ones, doesn't open.
 *
 * When the link is turned off (a 403, or the socket closing with 4403) the page says so and stops.
 */
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import * as Y from "yjs";
import { fromBase64, toBase64 } from "@/features/note/noteDoc";
import { summaryOf } from "@/ipc/local/notes";
import type { Note, NoteBodySaved } from "@/ipc/types";
import { fromBase64Url, newId, toBase64Url } from "../bytes";
import { CoreError, type VerifiedRoster, type WebCore } from "../core/core";
import { stamp } from "../notes";
import { type LinkInfoWire, type RosterWire, ServerClient, ServerError } from "../server/client";
import {
  type ClientFrame,
  ClientFrameSchema,
  PingSchema,
  PresenceSchema,
  ServerFrameSchema,
  SubscribeSchema,
} from "../server/proto/cilica/sync/v1/sync_pb";
import { type Pin, SharedSpace } from "../sharing/space";
import { recordValues } from "../sync/record";
import { MemoryVault, type StoreVault, SyncStore } from "../sync/store";
import { Vault } from "../vault/vault";

/** Wait after an edit before sending it, so typing goes up in batches. */
const PUSH_DELAY_MS = 600;
/** Heartbeat on the socket. */
const PING_MS = 30_000;
/** The close code the server uses when the link was turned off. */
const LINK_OFF = 4403;

// ---------- State ---------- //

/** Where opening the link stands, for the page. */
export type LinkState =
  | { type: "opening" }
  /** The address isn't a whole link. */
  | { type: "incomplete" }
  /** The link was turned off, or never existed. */
  | { type: "off" }
  /** An editing link: the person gives the name others see first. */
  | { type: "needs_name"; ownerName: string }
  | { type: "open"; note: SharedLinkNote }
  | { type: "problem"; message: string };

/** The note as the page shows it. */
export interface SharedLinkNote {
  noteId: string | null;
  title: string;
  ownerName: string;
  /** The person may edit (an editing link, with their guest key registered). */
  canEdit: boolean;
  /** This person, for presence: their guest id and the name they gave. */
  me: { id: string; name: string } | null;
  /** Bumped whenever the note changed elsewhere, so the editor catches up. */
  revision: number;
}

/** A link's id and secret, read from the page's address. */
export interface LinkAddress {
  linkId: string;
  fragment: string;
}

/** Reads `/shared/<link id>#<secret>`, or `null` when the address isn't one. */
export function parseLinkAddress(path: string, hash: string): LinkAddress | null {
  const match = /^\/shared\/([0-9a-fA-F-]{36})\/?$/.exec(path);
  const fragment = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!match?.[1] || !/^[A-Za-z0-9_-]{43}$/.test(fragment)) return null;
  return { linkId: match[1].toLowerCase(), fragment };
}

/** The link to open the same note in the desktop app (it doesn't handle it yet). */
export function appLink(address: LinkAddress): string {
  return `cilica://shared/${address.linkId}#${address.fragment}`;
}

/** A space's owners as this browser first saw them through a link. */
interface PinnedOwners {
  /** The epoch-0 owner. */
  first: string;
  /** Each owner's account keys, base64url, by account. */
  keys: Record<string, { signPk: string; encPk: string }>;
}

/** Where owners are pinned: this browser's vault, or memory where it can't be opened. */
async function keptPins(): Promise<StoreVault> {
  try {
    return await Vault.open();
  } catch {
    return new MemoryVault();
  }
}

/** The server didn't accept the link's proof: the address is missing part of its secret. */
class IncompleteLink extends Error {
  constructor() {
    super("The link is incomplete.");
    this.name = "IncompleteLink";
  }
}

// ---------- The link ---------- //

/** One shared link opened in this page. */
export class SharedLink {
  private state: LinkState = { type: "opening" };
  private readonly listeners = new Set<() => void>();
  private info: LinkInfoWire | null = null;
  private space: SharedSpace | null = null;
  private guest: { id: string; secret: Uint8Array; name: string } | null = null;
  private socket: WebSocket | null = null;
  private ping: ReturnType<typeof setInterval> | null = null;
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly presenceListeners = new Set<(author: string, update: Uint8Array) => void>();
  private stopped = false;
  private revision = 0;
  private frameRef = 0;
  private noteRecordId: string | null = null;
  private pinVault: Promise<StoreVault> | null = null;

  constructor(
    private readonly core: WebCore,
    private readonly address: LinkAddress,
    private readonly client: ServerClient = new ServerClient(),
    /** Where the space's owners are pinned. */
    private readonly openPins: () => Promise<StoreVault> = keptPins,
  ) {}

  // ---------- State ---------- //

  /** Where opening stands. */
  current(): LinkState {
    return this.state;
  }

  /** Calls `listener` whenever the state changes. Returns a function that stops it. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Changes the state and tells the listeners. */
  private set(state: LinkState): void {
    if (this.stopped && state.type !== "off") return;
    this.state = state;
    for (const listener of [...this.listeners]) listener();
  }

  // ---------- Opening ---------- //

  /** Asks what the link is: an editing link waits for a name, a view link opens. */
  async start(): Promise<void> {
    try {
      this.core.linkSignPk(this.address.fragment, "00000000-0000-0000-0000-000000000000");
    } catch {
      return this.set({ type: "incomplete" });
    }
    try {
      this.info = await this.client.linkInfo(this.address.linkId);
    } catch (error) {
      return this.failed(error);
    }
    if (this.info.role === "editor") {
      return this.set({ type: "needs_name", ownerName: this.info.ownerName });
    }
    await this.open(null);
  }

  /**
   * Proves the link and opens the note. With a name (an editing link), makes a guest key the
   * link vouches for and registers it with the session, so this person writes as that guest.
   */
  async open(name: string | null): Promise<void> {
    const info = this.info;
    if (!info) return;
    const spaceId = info.spaceId;
    if (!spaceId) {
      return this.set({
        type: "problem",
        message:
          "This server can't open shared links yet. Ask whoever runs it to update Cilica's server.",
      });
    }
    this.set({ type: "opening" });
    try {
      // A guest identity for someone editing, kept in memory only
      const trimmed = name?.trim() ?? "";
      if (trimmed && info.role === "editor") {
        const keys = this.core.deviceNew();
        this.guest = { id: newId(), secret: keys.secret, name: trimmed };
      }
      await this.openSession(spaceId);

      // The note, read and checked, then followed live
      const space = this.space;
      if (!space) return;
      await space.pull();
      if (space.noteId) this.noteRecordId = await space.recordId("note", space.noteId);
      this.showNote();
      this.connect();
    } catch (error) {
      this.failed(error);
    }
  }

  /** Signs the challenge, opens a session (with the guest key), and opens the space key. */
  private async openSession(spaceId: string): Promise<void> {
    const { linkId, fragment } = this.address;
    const { challenge } = await this.client.linkChallenge(linkId);
    const signature = this.core.linkSession(fragment, spaceId, linkId, fromBase64Url(challenge));
    const guest = this.guest
      ? (() => {
          const keys = this.core.publicKeys(this.guest.secret);
          const certificate = this.core.linkCertifyGuest({
            fragment,
            spaceId,
            linkId,
            guestId: this.guest.id,
            guestSignPk: keys.signPk,
            createdAtMs: Date.now(),
          });
          return {
            id: this.guest.id,
            signPk: toBase64Url(keys.signPk),
            certificate: toBase64Url(certificate),
          };
        })()
      : undefined;
    const session = await this.client
      .linkSession(linkId, { challenge, signature: toBase64Url(signature), guest })
      .catch((error: unknown) => {
        // A signature the link's key doesn't check out under: the secret is wrong, not the link
        if (error instanceof ServerError && error.status === 403 && !this.client.linkToken)
          throw new IncompleteLink();
        throw error;
      });
    if (session.spaceId !== spaceId) throw new CoreError("link_wrap");
    this.client.linkToken = session.token;

    // The space key from the link's wrap, and the note's records kept in memory
    let key: Uint8Array;
    try {
      key = this.core.linkOpen(
        fragment,
        spaceId,
        session.wrapEpoch,
        linkId,
        fromBase64Url(session.wrap),
      );
    } catch {
      throw new CoreError("link_wrap");
    }
    if (!this.space) {
      const author =
        this.guest && session.guest ? { id: this.guest.id, secret: this.guest.secret } : null;
      const store = await SyncStore.load(new MemoryVault(), author?.id ?? session.actorId);
      this.space = new SharedSpace(
        this.core,
        this.client,
        spaceId,
        store,
        {
          roster: () => this.client.linkRoster(linkId),
          chain: () => this.client.linkChain(linkId),
          pins: () => this.pins(spaceId),
          checkOwners: (roster, wire) => this.checkOwners(spaceId, roster, wire),
        },
        author,
      );
    }
    await this.space.loadRoster(true);
    // The link's key counts only when it chains back through the one held here
    await this.space.adoptKey(session.wrapEpoch, key);
  }

  // ---------- Pinned owners ---------- //

  /** The owners' keys pinned for a space, for the roster to check them against. */
  private async pins(spaceId: string): Promise<Pin[]> {
    const pinned = await this.pinned(spaceId);
    return Object.entries(pinned?.keys ?? {}).map(([accountId, keys]) => ({
      accountId,
      signPk: fromBase64Url(keys.signPk),
      encPk: fromBase64Url(keys.encPk),
    }));
  }

  /**
   * Checks a verified roster's owners against those pinned the first time (crypto.md §17): the
   * same first owner, and every owner's keys following from their pin (the roster left out anyone
   * whose don't). Pins what's new; refuses anything else.
   */
  private async checkOwners(
    spaceId: string,
    roster: VerifiedRoster,
    wire: RosterWire,
  ): Promise<void> {
    const first = roster.owner(0);
    const pinned = await this.pinned(spaceId);
    if (!first || (pinned && pinned.first !== first)) throw new CoreError("roster");
    const next: PinnedOwners = { first, keys: { ...pinned?.keys } };
    for (const owner of new Set(roster.owners.values())) {
      const keys = wire.people.find((person) => person.userId === owner)?.keys;
      if (!keys) throw new CoreError("roster");
      next.keys[owner] ??= { signPk: keys.signPk, encPk: keys.encPk };
    }
    if (pinned && Object.keys(next.keys).length === Object.keys(pinned.keys).length) return;
    await (await this.pinStore()).write([[`link:owners:${spaceId}`, next]]);
  }

  /** The owners pinned for a space, if a link to it opened here before. */
  private async pinned(spaceId: string): Promise<PinnedOwners | undefined> {
    return (await this.pinStore()).get<PinnedOwners>(`link:owners:${spaceId}`);
  }

  /** Where owners are pinned, opened once. */
  private pinStore(): Promise<StoreVault> {
    this.pinVault ??= this.openPins();
    return this.pinVault;
  }

  /** Shows the note as it now reads. */
  private showNote(): void {
    const space = this.space;
    if (!space || !this.info) return;
    const record = space.noteId ? space.store.recordFor("note", space.noteId) : undefined;
    const values = record ? recordValues(record.state) : null;
    this.revision += 1;
    this.set({
      type: "open",
      note: {
        noteId: space.noteId,
        title: typeof values?.title === "string" ? values.title : "",
        ownerName: this.info.ownerName,
        canEdit: !!this.guest && space.canWrite(),
        me: this.guest ? { id: this.guest.id, name: this.guest.name } : null,
        revision: this.revision,
      },
    });
  }

  /** A refusal: the link turned off says so plainly; anything else says what went wrong. */
  private failed(error: unknown): void {
    if (error instanceof IncompleteLink) {
      this.set({ type: "incomplete" });
    } else if (error instanceof ServerError && (error.status === 404 || error.status === 403)) {
      this.turnedOff();
    } else if (error instanceof CoreError) {
      this.set({
        type: "problem",
        message:
          "This link doesn't open the note it points to. Ask whoever shared it to send it again.",
      });
    } else {
      this.set({
        type: "problem",
        message:
          error instanceof ServerError
            ? error.message
            : "Something went wrong while opening the note. Reload the page to try again.",
      });
    }
  }

  /** The link was turned off: stop everything and say so. */
  private turnedOff(): void {
    this.stop();
    this.state = { type: "off" };
    for (const listener of [...this.listeners]) listener();
  }

  /** Stops the socket and timers, and forgets the note and keys. */
  stop(): void {
    this.stopped = true;
    if (this.ping) clearInterval(this.ping);
    if (this.pushTimer) clearTimeout(this.pushTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.socket?.close();
    this.socket = null;
    this.space?.wipe();
    this.guest?.secret.fill(0);
    this.client.linkToken = null;
  }

  // ---------- Editing ---------- //

  /** The note body's document as the editor binds to it, through `NoteDocSession`. */
  docBackend() {
    return {
      /** What a replica with `stateVector` lacks (base64 v1). */
      load: async (noteId: string, stateVector: string | null): Promise<string> => {
        const state = this.requireSpace().store.doc(noteId).state;
        const diff = stateVector ? Y.diffUpdateV2(state, fromBase64(stateVector)) : state;
        return toBase64(Y.convertUpdateFormatV2ToV1(diff));
      },
      /** Takes in the editor's changes and sends them shortly. */
      save: async (noteId: string, update: string): Promise<NoteBodySaved> => {
        const space = this.requireSpace();
        if (!this.guest || !space.canWrite()) {
          throw new ServerError(403, "view_only", "This link only lets you view the note.");
        }
        space.store.applyDoc(noteId, [Y.convertUpdateFormatV1ToV2(fromBase64(update))], true);
        this.pushSoon();
        return { summary: summaryOf(this.noteRow(noteId)), body_md: "" };
      },
    };
  }

  /** Renames the note (an editing link). */
  rename(title: string): void {
    const space = this.requireSpace();
    const noteId = space.noteId;
    const recordId = this.noteRecordId;
    if (!noteId || !recordId || !this.guest || !space.canWrite()) return;
    space.store.edit("note", noteId, () => recordId, { title: title.trim(), updated_at: stamp() });
    this.pushSoon();
  }

  /** Sends what was edited here shortly. */
  private pushSoon(): void {
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => void this.push(), PUSH_DELAY_MS);
  }

  /** Sends what was edited here now. */
  async push(): Promise<void> {
    const space = this.space;
    if (!space || this.stopped) return;
    try {
      await space.push();
    } catch (error) {
      if (error instanceof ServerError && error.status === 401) return this.renew();
      if (error instanceof ServerError && (error.status === 403 || error.status === 404))
        return this.turnedOff();
      // Offline: it goes with the next edit or reconnection
      this.pushSoon();
    }
  }

  /** A row shaped like a note, for the editor's hooks. */
  private noteRow(noteId: string): Note {
    const record = this.space?.store.recordFor("note", noteId);
    const values = (record ? recordValues(record.state) : null) ?? {};
    const text = (value: unknown) => (typeof value === "string" ? value : "");
    return {
      id: noteId,
      title: text(values.title),
      body_md: "",
      snippet: text(values.snippet),
      category_id: null,
      kind: values.kind === "meeting" ? "meeting" : "manual",
      meeting_app: null,
      started_at: null,
      ended_at: null,
      position: 0,
      created_at: text(values.created_at) || stamp(0),
      updated_at: text(values.updated_at) || stamp(0),
      deleted_at: null,
    };
  }

  /** The space, or an error when the note isn't open. */
  private requireSpace(): SharedSpace {
    if (!this.space) throw new ServerError(0, "closed", "The note isn't open. Reload the page.");
    return this.space;
  }

  // ---------- Presence ---------- //

  /** Presence through this link (editing links only: viewing doesn't show anyone). */
  presenceTransport() {
    return {
      send: (update: Uint8Array) => {
        const space = this.space;
        const noteId = space?.noteId;
        if (!space || !noteId || !this.guest) return;
        try {
          const envelope = space.presence(noteId, update);
          this.send({
            case: "presence",
            value: create(PresenceSchema, { docId: noteId, envelope }),
          });
        } catch {
          // Presence is best effort
        }
      },
      subscribe: (listener: (author: string, update: Uint8Array) => void) => {
        this.presenceListeners.add(listener);
        return () => {
          this.presenceListeners.delete(listener);
        };
      },
    };
  }

  // ---------- Realtime ---------- //

  /** Opens the socket for the note, and opens it again when it drops. */
  private connect(): void {
    if (this.stopped || typeof WebSocket === "undefined") return;
    void (async () => {
      let url: string;
      try {
        const { ticket } = await this.client.realtimeTicket();
        url = this.client.realtimeUrl(ticket);
      } catch (error) {
        if (error instanceof ServerError && error.status === 401) return this.renew();
        if (error instanceof ServerError && error.status === 403) return this.turnedOff();
        return this.reconnect(15_000);
      }
      if (this.stopped) return;
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      this.socket = socket;
      socket.onopen = () => {
        const space = this.space;
        if (!space) return;
        this.send({
          case: "subscribe",
          value: create(SubscribeSchema, {
            spaceIds: [space.spaceId],
            docIds: space.noteId ? [space.noteId] : [],
          }),
        });
        this.ping = setInterval(
          () => this.send({ case: "ping", value: create(PingSchema) }),
          PING_MS,
        );
        // Catch up with anything missed while away
        void this.catchUp();
      };
      socket.onmessage = (event) => void this.receive(event.data);
      socket.onclose = (event) => {
        if (this.ping) clearInterval(this.ping);
        this.ping = null;
        if (this.socket === socket) this.socket = null;
        if (event.code === LINK_OFF) return this.turnedOff();
        this.reconnect(5000);
      };
    })();
  }

  /** Opens the socket again after a pause with jitter. */
  private reconnect(delayMs: number): void {
    if (this.stopped) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delayMs * (0.8 + Math.random() * 0.4));
  }

  /** The session ran out: prove the link again, keeping the same guest. */
  private async renew(): Promise<void> {
    const spaceId = this.info?.spaceId;
    if (!spaceId || this.stopped) return;
    try {
      await this.openSession(spaceId);
      this.connect();
    } catch (error) {
      this.failed(error);
    }
  }

  /** Pulls and sends, after the socket (re)connects. */
  private async catchUp(): Promise<void> {
    const space = this.space;
    if (!space) return;
    try {
      const change = await space.pull();
      if (change.record || change.body) this.showNote();
      await this.push();
    } catch (error) {
      if (error instanceof ServerError && error.status === 401) return this.renew();
      if (error instanceof ServerError && (error.status === 403 || error.status === 404))
        this.turnedOff();
    }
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
    const space = this.space;
    if (!(data instanceof ArrayBuffer) || !space) return;
    let frame: ReturnType<typeof fromBinary<typeof ServerFrameSchema>>;
    try {
      frame = fromBinary(ServerFrameSchema, new Uint8Array(data));
    } catch {
      return;
    }
    const message = frame.message;
    try {
      switch (message.case) {
        case "spaceChanged": {
          const change = await space.pull();
          if (change.record || change.body) this.showNote();
          return;
        }
        case "updates": {
          if (await space.liveUpdates(message.value.docId, message.value.updates)) this.showNote();
          return;
        }
        case "presence": {
          const opened = await space.openPresence(message.value.docId, message.value.envelope);
          if (!opened) return;
          for (const listener of [...this.presenceListeners])
            listener(opened.author, opened.update);
          return;
        }
        case "goingAway":
          this.socket?.close();
          return this.reconnect(message.value.retryAfterMs || 5000);
        default:
          return;
      }
    } catch (error) {
      if (error instanceof ServerError && (error.status === 403 || error.status === 404))
        this.turnedOff();
    }
  }
}
