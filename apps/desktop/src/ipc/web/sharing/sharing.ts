/**
 * Shared notes in the signed-in web editor (docs/proposals/server-plan.md §9; docs/sync/crypto.md
 * §4–§6, §10, §14–§17; docs/sync/server-api.md › Sharing): the web counterpart of
 * `cilica_sync::Sharing`.
 *
 * Each shared note is a space of its own, synced beside the personal space: this browser opens its
 * key from the grant made for the account (checked against the roster the web core verifies), reads
 * the note's record and body, sends edits when the roster says this person may write, and follows
 * open notes and presence on the engine's socket. As the owner's device it hands the key to members
 * waiting for it and moves spaces to a new key when someone left, was removed, the link was turned
 * off or a member's keys rotated. Everyone it wraps a key for has their account keys pinned on first
 * sight (`sharing:contacts` in the vault); a later change that doesn't follow from the pin through
 * verified rotations stops sharing with them until the person compares safety codes.
 *
 * Sharing a note that isn't shared yet (moving it into a space of its own) starts in the desktop
 * app; once shared, the owner can manage it here.
 */
import type {
  AddedPerson,
  ChangedOwnerKeys,
  LinkAccess,
  NoteSharing,
  PersonSuggestion,
  SharedNote,
  SharePerson,
  ShareRole,
  ToastRequest,
} from "@/ipc/types";
import { displayTitle } from "@/lib/format";
import { fromBase64Url, newId, toBase64Url } from "../bytes";
import type { PublicKeys, VerifiedRoster, WebCore } from "../core/core";
import { type Identity, type Keys, lineageOf } from "../keys";
import { SHARED_NOTE_FIELDS, type SharedNoteSource } from "../notes";
import {
  type AccountKeysWire,
  type PendingWire,
  type RosterWire,
  type ServerClient,
  ServerError,
  type ShareWire,
  type StatementWire,
} from "../server/client";
import type { DocUpdate } from "../server/proto/cilica/sync/v1/sync_pb";
import type { RealtimeExtension } from "../sync/engine";
import { type FieldValue, recordValues } from "../sync/record";
import { SyncStore } from "../sync/store";
import type { Vault } from "../vault/vault";
import { grantBytes, type Pin, rosterInput, SharedSpace } from "./space";

/** Role bytes (crypto.md §4). */
const VIEWER = 1;
const EDITOR = 2;
const OWNER = 3;
/** Wait after an edit before sending it. */
const PUSH_DELAY_MS = 800;
/** Look at what's shared again this often, in case the socket missed something. */
const REFRESH_MS = 5 * 60_000;

/** Sharing a note that isn't shared yet. */
export const SHARE_FROM_APP =
  "Sharing a note starts in Cilica on your computer. Once it's shared, you can manage who has it here too.";

/** A contact's account keys as this browser pinned them (crypto.md §17, Pinned contacts). */
interface StoredContact {
  signPk: string;
  encPk: string;
  generation: number;
}

/**
 * When someone was last removed from a space or had their role changed, as this browser knows it
 * (crypto.md §19, `sharing:departures`): a statement that added them signed before then doesn't
 * bring them back.
 */
interface Departure {
  /** Unix milliseconds. */
  atMs: number;
  /** The epoch of their last grant when this browser removed them or saw they no longer held one. */
  afterEpoch: number | null;
  /** This browser removed them after that grant, so it no longer speaks for them. */
  removed: boolean;
}

/** What the sharing service tells the rest of the backend. */
export interface SharingHooks {
  /** What's shared changed: refetch the share dialog (for a note, or all) and Shared with me. */
  sharingChanged(noteId: string | null): void;
  /** Shared notes' records or bodies changed: rebuild and refetch them. */
  notesChanged(noteIds: string[]): void;
  /** Someone's presence in a note, opened and checked. */
  presence(noteId: string, author: string, update: Uint8Array): void;
  /** This person's own fields of a note moved back to the personal space (stopping sharing). */
  personalChanged(): void;
  /** Someone else's note went from this browser because they stopped sharing it: say so once. */
  removed(ownerName: string, title: string): void;
}

/** What the account may do with sharing on this server, from `/me`. */
export interface SharingFeatures {
  sharing: boolean;
  links: boolean;
}

/** "Sam Lee stopped sharing “Launch plan” with you", and what that did in this browser. */
export function removedNotice(ownerName: string, title: string): ToastRequest {
  return {
    kind: "info",
    title: `${ownerName.trim() || "The owner"} stopped sharing “${displayTitle(title)}” with you`,
    description: "It's been removed from this browser.",
    action_label: null,
    action: null,
  };
}

/** Refused, with a message for people. */
export class SharingError extends Error {
  constructor(
    readonly code: "invalid" | "conflict" | "permission_denied" | "not_found" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "SharingError";
  }
}

/**
 * An owner's keys changed in a way that doesn't verify from their pin: the note stays closed until
 * this person compares safety codes with them (`owner`) and accepts (crypto.md §17). Carries the
 * roster as listed, for the share dialog and Shared with me to show it.
 */
export class OwnerKeysChanged extends SharingError {
  constructor(
    readonly wire: RosterWire,
    readonly owner: string,
  ) {
    super("invalid", OWNER_KEYS);
    this.name = "OwnerKeysChanged";
  }
}

/** A contact's keys checked against the pin. */
interface Contact {
  keys: PublicKeys;
  /** Their keys changed in a way that didn't verify from the pin. */
  changed: boolean;
}

// ---------- The service ---------- //

/** Shared notes for one unlocked account. */
export class WebSharing implements RealtimeExtension {
  private readonly spaces = new Map<string, SharedSpace>();
  private shares: ShareWire[] = [];
  private contacts: Record<string, StoredContact> = {};
  /** Each space's epoch-0 owner, pinned the first time its roster verified here. */
  private owners: Record<string, string> = {};
  /** Departures by `"{space} {account}"`. */
  private departures: Record<string, Departure> = {};
  /**
   * Spaces this account stopped sharing, here or on another of its devices (`sharing:stopped`):
   * never opened again, so a server can't replay one to take the note back in.
   */
  private stopped = new Set<string>();
  /**
   * Spaces that didn't open in the last look because an owner's keys changed without verifying,
   * with what Shared with me shows to compare.
   */
  private readonly changedOwners = new Map<string, ChangedOwnerKeys>();
  private loaded = false;
  private refreshing: Promise<void> | null = null;
  private again = false;
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private sendPresence: (docId: string, envelope: Uint8Array) => boolean = () => false;
  private resubscribe: () => void = () => {};

  constructor(
    private readonly core: WebCore,
    private readonly client: ServerClient,
    private readonly keys: Keys,
    private readonly vault: Vault,
    private readonly me: { id: string; name: string },
    private readonly personal: SyncStore,
    private readonly personalRecordId: (collection: string, localId: string) => string,
    private readonly features: () => SharingFeatures,
    private readonly hooks: SharingHooks,
  ) {}

  /** This browser's identity as it is now: it changes when the account moves to new keys. */
  private get identity(): Identity {
    return this.keys.requireUnlocked();
  }

  // ---------- Lifecycle ---------- //

  /** Opens what's kept, then looks at what's shared now and every few minutes. */
  async start(socket: {
    sendPresence(docId: string, envelope: Uint8Array): boolean;
    resubscribe(): void;
  }): Promise<void> {
    this.sendPresence = (docId, envelope) => socket.sendPresence(docId, envelope);
    this.resubscribe = () => socket.resubscribe();
    this.contacts = (await this.vault.get<Record<string, StoredContact>>("sharing:contacts")) ?? {};
    this.owners = (await this.vault.get<Record<string, string>>("sharing:owners")) ?? {};
    this.departures = (await this.vault.get<Record<string, Departure>>("sharing:departures")) ?? {};
    this.stopped = new Set((await this.vault.get<string[]>("sharing:stopped")) ?? []);
    const kept = (await this.vault.get<ShareWire[]>("sharing:shares")) ?? [];
    for (const share of kept) if (share.hasKey) await this.openKept(share);
    this.shares = kept;
    this.loaded = true;
    // What's kept shows at once, before the network answers
    if (this.spaces.size) this.hooks.notesChanged([]);
    this.refresh();
    this.refreshTimer = setInterval(() => this.refresh(), REFRESH_MS);
  }

  /** Stops timers. What's kept stays. */
  close(): void {
    if (this.pushTimer) clearTimeout(this.pushTimer);
    if (this.refreshTimer) clearInterval(this.refreshTimer);
  }

  /** The shared notes this browser holds, for `WebNotes`. */
  notes(): Map<string, SharedNoteSource> {
    const out = new Map<string, SharedNoteSource>();
    for (const space of this.spaces.values()) {
      const noteId = space.noteId;
      const recordId = this.recordIds.get(space.spaceId);
      if (!noteId || !recordId) continue;
      out.set(noteId, {
        noteId,
        store: space.store,
        recordId,
        canEdit: space.canWrite(),
      });
    }
    return out;
  }

  /** The note ids this browser holds that are shared. */
  sharedNoteIds(): Set<string> {
    return new Set(this.notes().keys());
  }

  /** Each space's note record id, worked out once its epoch-0 key is known. */
  private readonly recordIds = new Map<string, string>();

  // ---------- Refreshing ---------- //

  /** Looks at what's shared with the account, opens new keys, does the owner's work, pulls. */
  refresh(): void {
    if (!this.loaded) return;
    if (this.refreshing) {
      this.again = true;
      return;
    }
    this.refreshing = this.round()
      .catch((error) => {
        if (!(error instanceof ServerError && error.transient))
          console.warn("Shared notes couldn't be brought up to date.", messageOf(error));
      })
      .finally(() => {
        this.refreshing = null;
        if (this.again) {
          this.again = false;
          this.refresh();
        }
      });
  }

  /** Waits for a refresh in progress (tests, and commands that need the latest). */
  async settled(): Promise<void> {
    while (this.refreshing) await this.refreshing;
  }

  /** One look at everything shared. */
  private async round(): Promise<void> {
    const shared = (await this.client.shares()).shared.filter(
      (share) => !this.stopped.has(share.spaceId),
    );
    const before = new Set(this.spaces.keys());

    // Spaces without a key here are forgotten; one gone from the list entirely is someone
    // else's note they stopped sharing with this person (or removed them from), so it goes, or
    // this account's own that it stopped sharing elsewhere, so it never opens again
    for (const spaceId of before) {
      if (shared.some((share) => share.spaceId === spaceId && share.hasKey)) continue;
      const kept = this.shares.find((share) => share.spaceId === spaceId);
      const gone = !shared.some((s) => s.spaceId === spaceId);
      if (kept?.ownerId === this.me.id && gone) await this.markStopped(spaceId);
      const lost = kept && kept.ownerId !== this.me.id && gone;
      const removed = lost ? this.removeCopy(spaceId) : null;
      await this.forget(spaceId);
      if (removed !== null && kept) this.hooks.removed(kept.ownerName, removed);
    }

    // New or rotated keys, then each space's changes
    const changedNotes: string[] = [];
    for (const share of shared) {
      if (!share.hasKey) continue;
      try {
        const space = await this.openShare(share);
        this.changedOwners.delete(share.spaceId);
        if (!space) continue;
        const change = await space.pull();
        if ((change.record || change.body) && space.noteId) changedNotes.push(space.noteId);
        await this.ensureRecordId(space);
      } catch (error) {
        // A space whose roster this browser can't trust stays as it is; the others go on
        if (!(error instanceof SharingError)) throw error;
        if (error instanceof OwnerKeysChanged) this.noteOwnerKeys(share.spaceId, error);
        console.warn("A shared note couldn't be opened this round.", messageOf(error));
      }
    }
    this.shares = shared;
    await this.vault.write([["sharing:shares", shared]]);
    for (const spaceId of this.changedOwners.keys())
      if (!shared.some((share) => share.spaceId === spaceId && share.hasKey))
        this.changedOwners.delete(spaceId);

    // The owner's device: keys for members waiting, new keys where needed
    if (shared.some((share) => share.ownerId === this.me.id)) await this.ownerDuties();

    const now = new Set(this.spaces.keys());
    const membership = before.size !== now.size || [...now].some((id) => !before.has(id));
    if (membership) this.resubscribe();
    if (changedNotes.length || membership) this.hooks.notesChanged(changedNotes);
    this.hooks.sharingChanged(null);
  }

  /** Keeps what Shared with me shows for a space that didn't open because an owner's keys changed. */
  private noteOwnerKeys(spaceId: string, changed: OwnerKeysChanged): void {
    const person = changed.wire.people.find((p) => p.userId === changed.owner);
    const keys = person?.keys ? this.contact(changed.owner, person.keys, false).keys : null;
    const safetyCode = keys ? this.safetyCodeWith(changed.owner, keys) : null;
    if (!person || !safetyCode) return;
    this.changedOwners.set(spaceId, {
      user_id: changed.owner,
      name: person.name,
      safety_code: safetyCode,
    });
  }

  /** Opens a kept space from the vault without the network (its key from the store's last grant). */
  private async openKept(share: ShareWire): Promise<void> {
    const kept = await this.vault.get<Record<string, string>>(`sharing:keys:${share.spaceId}`);
    if (!kept) return;
    const space = await this.makeSpace(share.spaceId);
    for (const [epoch, key] of Object.entries(kept))
      space.setKey(Number(epoch), fromBase64Url(key));
    this.spaces.set(share.spaceId, space);
    const recordId = await this.vault.get<string>(`sharing:record:${share.spaceId}`);
    if (recordId) this.recordIds.set(share.spaceId, recordId);
  }

  /** The space for a share, with its current key opened from the account's grant. */
  private async openShare(share: ShareWire): Promise<SharedSpace | null> {
    let space = this.spaces.get(share.spaceId);
    // A space's epoch never goes back: an older one would seal under a key removed people hold
    if (space?.currentKey() && share.epoch < space.epoch) {
      console.warn(
        "The server listed a shared note at an older key than this browser has; left out.",
      );
      return null;
    }
    if (space?.currentKey() && space.epoch === share.epoch) return space;
    space ??= await this.makeSpace(share.spaceId);
    const roster = await space.loadRoster(true);
    const key = this.openGrant(space, roster, share.epoch);
    if (!key) return null;
    // A new key counts only when it chains back through the one held here
    try {
      await space.adoptKey(share.epoch, key);
    } catch {
      console.warn("A shared note's new key doesn't follow from the one before it; left out.");
      return null;
    }
    this.spaces.set(share.spaceId, space);
    await this.saveKeys(space);
    return space;
  }

  /**
   * Opens this account's grant at `epoch`, when the roster verified it: one a device of the space's
   * owner signed (at this epoch, or the one before while ownership moves), never another member's.
   */
  private openGrant(space: SharedSpace, roster: VerifiedRoster, epoch: number): Uint8Array | null {
    if (roster.role(this.me.id, epoch) === null) return null;
    const owners = [roster.owner(epoch), epoch > 0 ? roster.owner(epoch - 1) : null];
    const devices = space.rosterWire?.people.flatMap((person) => person.devices) ?? [];
    for (const grant of space.rosterWire?.grants ?? []) {
      if (grant.userId !== this.me.id || grant.epoch !== epoch) continue;
      const granter = roster.present(grant.grantedBy);
      const device = devices.find((d) => d.id === grant.grantedBy);
      if (!granter?.accountId || !owners.includes(granter.accountId) || !device) continue;
      try {
        return this.core.openGrant({
          accountSecret: this.identity.accountSecret,
          memberAccountId: this.me.id,
          grant: grantBytes(space.spaceId, grant),
          granter: { signPk: granter.signPk, encPk: fromBase64Url(device.encPk) },
          spaceId: space.spaceId,
          epoch,
        }).key;
      } catch {
        // Sealed to keys this browser doesn't hold (before a rotation): the owner's computer re-shares
      }
    }
    return null;
  }

  /**
   * A space object with its store, reading its roster and chain as this account, and checking them
   * against what this browser pinned.
   */
  private async makeSpace(spaceId: string): Promise<SharedSpace> {
    const store = await SyncStore.load(
      this.vault,
      this.identity.deviceId,
      `shared/${spaceId}/`,
      lineageOf(this.core, this.identity),
    );
    return new SharedSpace(
      this.core,
      this.client,
      spaceId,
      store,
      {
        roster: () => this.client.roster(spaceId),
        chain: () => this.client.chain(spaceId),
        pins: async (wire) => this.pins(wire),
        checkOwners: (roster, wire) => this.checkOwners(spaceId, roster, wire),
        adopt: (noteId, roster) => this.mayAdopt(noteId, roster),
      },
      { id: this.identity.deviceId, secret: this.identity.deviceSecret },
    );
  }

  /** Works out the note's record id once the epoch-0 key is reachable. */
  private async ensureRecordId(space: SharedSpace): Promise<void> {
    if (this.recordIds.has(space.spaceId) || !space.noteId) return;
    const recordId = await space.recordId("note", space.noteId);
    this.recordIds.set(space.spaceId, recordId);
    await this.vault.write([[`sharing:record:${space.spaceId}`, recordId]]);
  }

  /** Keeps a space's keys in the vault. */
  private async saveKeys(space: SharedSpace): Promise<void> {
    const keys: Record<string, string> = {};
    for (let epoch = 0; epoch <= space.epoch; epoch += 1) {
      const key = await space.keyAt(epoch).catch(() => null);
      if (key) keys[String(epoch)] = toBase64Url(key);
    }
    await this.vault.write([[`sharing:keys:${space.spaceId}`, keys]]);
  }

  /**
   * Drops this person's own fields of a shared note they lost access to, as leaving does, and
   * returns its title for the notice, or `null` when the note never arrived here.
   */
  private removeCopy(spaceId: string): string | null {
    const space = this.spaces.get(spaceId);
    const noteId = space?.noteId;
    if (!space || !noteId) return null;
    const record = space.store.recordFor("note", noteId);
    const title = (record ? recordValues(record.state) : null)?.title;
    if (this.personal.recordFor("note", noteId)) this.personal.remove("note", noteId);
    this.hooks.personalChanged();
    return typeof title === "string" ? title : "";
  }

  /** Notes that this account stopped sharing a space. */
  private async markStopped(spaceId: string): Promise<void> {
    this.stopped.add(spaceId);
    await this.vault.write([["sharing:stopped", [...this.stopped]]]);
  }

  /** Forgets a space this account is no longer in, with everything this browser kept for it. */
  private async forget(spaceId: string): Promise<void> {
    const space = this.spaces.get(spaceId);
    this.spaces.delete(spaceId);
    this.recordIds.delete(spaceId);
    space?.wipe();
    await space?.store.clear();
    await this.vault.write([
      [`sharing:keys:${spaceId}`, null],
      [`sharing:record:${spaceId}`, null],
    ]);
  }

  // ---------- Pushing ---------- //

  /** Local edits were made: send them shortly. */
  poke(): void {
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => void this.pushAll(), PUSH_DELAY_MS);
  }

  /** Sends every shared space's edits now. */
  async pushAll(): Promise<void> {
    for (const space of this.spaces.values()) {
      try {
        const change = await space.push();
        if (change.record && space.noteId) this.hooks.notesChanged([space.noteId]);
      } catch (error) {
        if (error instanceof ServerError && error.transient) this.poke();
        else console.warn("A shared note's changes couldn't be sent.", messageOf(error));
      }
    }
  }

  // ---------- Realtime ---------- //

  /** Shared spaces to follow on the socket. */
  spaceIds(): string[] {
    return [...this.spaces.keys()];
  }

  /** Of the notes open, the shared ones the server has. */
  docIds(followed: string[]): string[] {
    const shared = this.notes();
    return followed.filter((id) => (shared.get(id)?.store.docs.get(id)?.appliedSeq ?? 0) > 0);
  }

  /** A shared space changed: pull it. */
  spaceChanged(spaceId: string): boolean {
    const space = this.spaces.get(spaceId);
    if (!space) return false;
    void space.pull().then(
      (change) => {
        if ((change.record || change.body) && space.noteId) this.hooks.notesChanged([space.noteId]);
      },
      () => this.refresh(),
    );
    return true;
  }

  /** Updates for a shared note's body: applied when they follow on. */
  updates(docId: string, updates: DocUpdate[]): boolean {
    const space = this.spaceOfNote(docId);
    if (!space) return false;
    void space.liveUpdates(docId, updates).then(
      (changed) => changed && this.hooks.notesChanged([docId]),
      () => this.refresh(),
    );
    return true;
  }

  /** Someone's presence in a shared note, checked against the roster. */
  presence(docId: string, envelope: Uint8Array): void {
    const space = this.spaceOfNote(docId);
    if (!space) return;
    void space.openPresence(docId, envelope).then((opened) => {
      if (opened) this.hooks.presence(docId, opened.author, opened.update);
    });
  }

  /** What's shared changed: look again. */
  sharesChanged(): void {
    this.refresh();
  }

  /** The socket came back: catch up. */
  connected(): void {
    this.refresh();
  }

  /** This person's presence in a note: sealed and sent; ignored for notes that aren't shared. */
  sendOwnPresence(noteId: string, update: Uint8Array): void {
    const space = this.spaceOfNote(noteId);
    if (!space?.currentKey()) return;
    this.sendPresence(noteId, space.presence(noteId, update));
  }

  // ---------- Reading ---------- //

  /** Notes others shared with this person, including ones still waiting for a key. */
  sharedWithMe(): SharedNote[] {
    return this.shares
      .filter((share) => share.ownerId !== this.me.id)
      .map((share) => {
        const space = this.spaces.get(share.spaceId);
        const record = space?.noteId ? space.store.recordFor("note", space.noteId) : undefined;
        const values = record ? recordValues(record.state) : null;
        return {
          note_id: space?.noteId && values ? space.noteId : null,
          space_id: share.spaceId,
          title: typeof values?.title === "string" ? values.title : "",
          owner_name: share.ownerName,
          role: roleName(share.role),
          waiting_for_key: !share.hasKey || !space?.currentKey(),
          // A note that opened here asks in its share dialog instead
          owner_keys_changed: space ? null : (this.changedOwners.get(share.spaceId) ?? null),
          shared_at: share.createdAt,
        };
      });
  }

  /** What the share dialog shows for a note. */
  async get(noteId: string): Promise<NoteSharing> {
    const space = this.spaceOfNote(noteId);
    if (!space) return this.unshared(noteId);
    const { wire, open } = await this.listed(space);
    const isOwner = wire.space.ownerId === this.me.id;
    const owner = wire.people.find((person) => person.userId === wire.space.ownerId);
    const myKeys = this.myKeys();

    // People, the owner first, each with a safety code to compare
    const people: SharePerson[] = wire.people
      .filter((person) => person.member && person.role !== null)
      .sort((a, b) => (b.role ?? 0) - (a.role ?? 0) || a.name.localeCompare(b.name))
      .map((person) => {
        const you = person.userId === this.me.id;
        const contact = !you && person.keys ? this.contact(person.userId, person.keys, true) : null;
        return {
          user_id: person.userId,
          name: person.name,
          email: isOwner ? person.email : null,
          role: roleName(person.role ?? VIEWER),
          is_you: you,
          waiting_for_key: !person.hasKey,
          safety_code:
            contact && myKeys
              ? this.core.safetyCode(this.me.id, myKeys, person.userId, contact.keys)
              : null,
          key_changed: contact?.changed ?? false,
        };
      });

    // The link to copy, when it's on and the note opens
    let linkUrl: string | null = null;
    if (wire.link && open) {
      const fragment = await this.linkFragment(space, wire).catch(() => null);
      if (fragment)
        linkUrl = `${globalThis.location?.origin ?? ""}/shared/${wire.link.id}#${fragment}`;
    }
    const features = this.features();
    return {
      note_id: noteId,
      shared: true,
      role: roleName(wire.role || OWNER),
      owner_name: owner?.name ?? "",
      people,
      invites: wire.invites.map((invite) => ({
        id: invite.id,
        email: invite.email,
        role: roleName(invite.role),
        expires_at: invite.expiresAt,
      })),
      link: wire.link ? (wire.link.role >= EDITOR ? "edit" : "view") : "off",
      link_url: linkUrl,
      waiting_for_key: false,
      offer: {
        people: isOwner && features.sharing,
        links: isOwner && features.links,
        reason: !isOwner
          ? `Only ${owner?.name || "the owner"} can change who has this note.`
          : !features.sharing
            ? "Your plan doesn't include sharing. Upgrade to add people."
            : !features.links
              ? "Your plan doesn't include sharing by link."
              : null,
      },
    };
  }

  /** The share dialog for a note that isn't shared: sharing it starts on a computer. */
  private unshared(noteId: string): NoteSharing {
    return {
      note_id: noteId,
      shared: false,
      role: "owner",
      owner_name: this.me.name,
      people: [],
      invites: [],
      link: "off",
      link_url: null,
      waiting_for_key: false,
      offer: { people: false, links: false, reason: SHARE_FROM_APP },
    };
  }

  /**
   * A space's roster fetched fresh, and whether the note opens with it: an owner whose keys changed
   * without verifying keeps it closed, and the roster as listed is what the share dialog shows.
   */
  private async listed(
    space: SharedSpace,
  ): Promise<{ wire: RosterWire; open: boolean; owner: string | null }> {
    try {
      await space.loadRoster(true);
      return { wire: space.rosterWire as RosterWire, open: true, owner: null };
    } catch (error) {
      if (error instanceof OwnerKeysChanged)
        return { wire: error.wire, open: false, owner: error.owner };
      throw error;
    }
  }

  // ---------- Managing (the owner) ---------- //

  /**
   * Adds someone by email, with this device's statement that the owner did (crypto.md §19); a
   * member with keys gets the key at once, an account still setting up an invite. Nobody with that
   * email comes back as `no_account`, with nothing created; `invite` then invites them to sign up,
   * where the server allows it.
   */
  async addPerson(
    noteId: string,
    email: string,
    role: ShareRole,
    invite: boolean,
  ): Promise<AddedPerson> {
    const space = this.ownedSpace(noteId);
    const statement = this.statementFor(space, email.trim(), roleByte(role));
    const added = await this.client.addPerson(
      space.spaceId,
      email.trim(),
      roleByte(role),
      invite,
      statement,
    );
    if (added.member) {
      await space.loadRoster(true);
      await this.grantWaiting(space.spaceId);
    }
    this.hooks.sharingChanged(noteId);
    const noAccount = added.noAccount
      ? { email: added.noAccount.email, can_sign_up: added.noAccount.canSignUp }
      : null;
    return { sharing: await this.get(noteId), no_account: noAccount };
  }

  /** People in this person's organisations whose name or email has `query` in it, to add. */
  async searchPeople(query: string): Promise<PersonSuggestion[]> {
    const { people } = await this.client.searchPeople(query.trim());
    return people.map((person) => ({
      user_id: person.userId,
      name: person.name,
      email: person.email,
    }));
  }

  /**
   * Changes someone's role. Raising it, or changing it for someone still waiting, sends this
   * device's statement that the owner did (crypto.md §19) and, for someone who holds the key, a
   * grant at the current epoch. Lowering it for someone who holds the key moves the note to a new
   * key with their grant at the lower role, so what they wrote before stays theirs to have written
   * and nothing new from them counts at the old role.
   */
  async setRole(noteId: string, userId: string, role: ShareRole): Promise<NoteSharing> {
    const space = this.ownedSpace(noteId);
    if (role === "owner") return this.transfer(noteId, userId);
    const roster = await space.loadRoster(true);
    const wire = space.rosterWire as RosterWire;
    const person = wire.people.find((p) => p.userId === userId && p.member);
    if (!person) throw new SharingError("not_found", "That person no longer has this note.");
    const held = roster.role(userId, space.epoch);
    if (person.hasKey && held !== null && roleByte(role) < held) {
      // No statement from before this counts for them any more
      await this.departed(space.spaceId, userId, Date.now());
      await this.rotate(space, { kind: "lower", userId, role: roleByte(role) });
    } else {
      if (!person.email) throw new SharingError("invalid", UNLISTED);
      const added = this.statementFor(space, person.email, roleByte(role));
      await this.departed(space.spaceId, userId, added.atMs);
      if (!person.hasKey) {
        // Someone still waiting gets the key at the new role once it reaches them
        await this.client.setPersonRole(space.spaceId, { userId, role: roleByte(role), added });
      } else {
        const key = space.currentKey();
        if (!person.keys || !key) throw new SharingError("unavailable", MISSING_KEY);
        const contact = this.contact(userId, person.keys, true);
        if (contact.changed) throw new SharingError("invalid", keyChanged(person.name));
        const grant = this.grantFor(space, key, userId, contact.keys, roleByte(role));
        await this.client.setPersonRole(space.spaceId, { ...grant, epoch: space.epoch, added });
      }
    }
    this.hooks.sharingChanged(noteId);
    return this.get(noteId);
  }

  /** Removes someone, then moves the note to a new key they never get. */
  async removePerson(noteId: string, userId: string): Promise<NoteSharing> {
    const space = this.ownedSpace(noteId);
    // No statement from before this, nor the grant they held, brings them back
    const lastGrant = (await space.loadRoster(true)).lastGrant(userId);
    await this.departed(space.spaceId, userId, Date.now(), lastGrant);
    await this.client.removePerson(space.spaceId, userId);
    await this.rotate(space, { kind: "without", userId });
    this.hooks.sharingChanged(noteId);
    return this.get(noteId);
  }

  /** Cancels an invite nobody took up. */
  async cancelInvite(noteId: string, inviteId: string): Promise<NoteSharing> {
    const space = this.ownedSpace(noteId);
    await this.client.cancelInvite(space.spaceId, inviteId);
    this.hooks.sharingChanged(noteId);
    return this.get(noteId);
  }

  /** General access: only people added, or anyone with the link who can view or edit. */
  async setLink(noteId: string, access: LinkAccess): Promise<NoteSharing> {
    const space = this.ownedSpace(noteId);
    await space.loadRoster(true);
    const wire = space.rosterWire as RosterWire;
    const key = space.currentKey();
    if (!key) throw new SharingError("unavailable", MISSING_KEY);
    if (access === "off") {
      if (wire.link) {
        await this.client.deleteLink(space.spaceId);
        // Its holders can't read anything new
        await this.rotate(space);
      }
    } else {
      const role = access === "edit" ? EDITOR : VIEWER;
      if (wire.link) {
        const fragment = await this.linkFragment(space, wire);
        const certificate = this.linkCertificate(space, wire.link.id, role, fragment);
        await this.client.setLinkRole(space.spaceId, role, toBase64Url(certificate));
      } else {
        const fragment = this.core.linkNew();
        const id = newId();
        await this.client.createLink(space.spaceId, {
          id,
          role,
          certificate: toBase64Url(this.linkCertificate(space, id, role, fragment)),
          wrap: toBase64Url(this.core.linkWrap(fragment, space.spaceId, space.epoch, id, key)),
          sealedSecret: toBase64Url(
            this.core.linkSealSecret(fragment, space.spaceId, space.epoch, id, key),
          ),
          epoch: space.epoch,
        });
      }
    }
    this.hooks.sharingChanged(noteId);
    return this.get(noteId);
  }

  /** Makes another member the owner; this person becomes an editor. */
  async transfer(noteId: string, userId: string): Promise<NoteSharing> {
    const space = this.ownedSpace(noteId);
    await this.rotate(space, { kind: "transfer", userId });
    this.refresh();
    this.hooks.sharingChanged(noteId);
    return this.get(noteId);
  }

  /**
   * After the person compared `safetyCode`: their current keys become the pin, and sharing goes on.
   * Keys that changed again since are refused.
   */
  async trustNewKeys(noteId: string, userId: string, safetyCode: string): Promise<NoteSharing> {
    const space = this.spaceOfNote(noteId);
    if (!space) throw new SharingError("not_found", NOT_SHARED);
    const { wire, open } = await this.listed(space);
    await this.pinCurrent(wire, userId, safetyCode);
    if (wire.space.ownerId === this.me.id) await this.grantWaiting(space.spaceId);
    // An owner accepted: the note opens again on the next look
    if (!open) this.refresh();
    this.hooks.sharingChanged(noteId);
    return this.get(noteId);
  }

  /**
   * After comparing safety codes, accepts the new keys of the owner of a note in Shared with me
   * that hasn't opened here, and it opens on the next look. `safetyCode` is the code the person
   * compared: keys that changed again since are refused, never accepted unseen.
   */
  async trustOwnerKeys(spaceId: string, userId: string, safetyCode: string): Promise<void> {
    const space = this.spaces.get(spaceId) ?? (await this.makeSpace(spaceId));
    const { wire, open, owner } = await this.listed(space);
    // Nothing to pin when it opens already: accepted here or in the share dialog
    if (!open) {
      if (owner !== userId)
        throw new SharingError("invalid", "There are no new keys to confirm for that person.");
      await this.pinCurrent(wire, userId, safetyCode);
    }
    this.changedOwners.delete(spaceId);
    this.refresh();
    this.hooks.sharingChanged(null);
  }

  /**
   * Pins someone's current keys from a roster once the person compared `safetyCode`, only when
   * it's the code for those keys: keys that changed again since are refused, never pinned unseen.
   */
  private async pinCurrent(wire: RosterWire, userId: string, safetyCode: string): Promise<void> {
    const person = wire.people.find((p) => p.userId === userId);
    if (!person?.keys) throw new SharingError("not_found", "That person has no keys to trust yet.");
    const history = this.history(userId, person.keys);
    const keys = history?.[history.length - 1];
    if (!history || !keys) {
      throw new SharingError(
        "invalid",
        `${person.name || "Their"} keys don't verify on their own. Ask them to check their devices in Cilica.`,
      );
    }
    if (this.safetyCodeWith(userId, keys) !== safetyCode)
      throw new SharingError("conflict", codeChanged(person.name));
    await this.pin(userId, keys, history.length - 1);
  }

  /** The safety code this account compares with someone whose keys are `keys`. */
  private safetyCodeWith(userId: string, keys: PublicKeys): string | null {
    const mine = this.myKeys();
    return mine ? this.core.safetyCode(this.me.id, mine, userId, keys) : null;
  }

  /**
   * Stops sharing a note this person owns: the space and everything in it go, and the note comes
   * back into this person's own space with its body, from this browser's copy.
   */
  async stop(noteId: string): Promise<void> {
    const space = this.ownedSpace(noteId);
    const record = space.store.recordFor("note", noteId);
    const values = (record ? recordValues(record.state) : null) ?? {};
    const body = space.store.docs.get(noteId)?.state ?? null;
    await this.client.stopSharing(space.spaceId);
    await this.markStopped(space.spaceId);

    // Back into the personal space: its own fields, then its whole body as one update to send
    const own: Record<string, FieldValue> = {};
    for (const [name, value] of Object.entries(values))
      if (SHARED_NOTE_FIELDS.has(name)) own[name] = value;
    this.personal.edit("note", noteId, () => this.personalRecordId("note", noteId), own);
    if (body) this.personal.applyDoc(noteId, [body], true);
    await this.forget(space.spaceId);
    this.shares = this.shares.filter((share) => share.spaceId !== space.spaceId);
    this.resubscribe();
    this.hooks.personalChanged();
    this.hooks.notesChanged([noteId]);
    this.hooks.sharingChanged(noteId);
  }

  /** Leaves a note someone else shared; the copy here goes. */
  async leave(noteId: string): Promise<void> {
    const space = this.spaceOfNote(noteId);
    if (!space) throw new SharingError("not_found", NOT_SHARED);
    if (space.rosterWire?.space.ownerId === this.me.id) {
      throw new SharingError(
        "invalid",
        "You own this note, so you can't leave it. Stop sharing it, or make someone else the owner first.",
      );
    }
    await this.client.removePerson(space.spaceId, this.me.id);
    if (this.personal.recordFor("note", noteId)) this.personal.remove("note", noteId);
    await this.forget(space.spaceId);
    this.shares = this.shares.filter((share) => share.spaceId !== space.spaceId);
    this.resubscribe();
    this.hooks.personalChanged();
    this.hooks.notesChanged([noteId]);
    this.hooks.sharingChanged(noteId);
  }

  // ---------- The owner's device ---------- //

  /** Keys for members waiting for them, and new keys for spaces that need one. */
  private async ownerDuties(): Promise<void> {
    const pending = await this.client.sharesPending();
    for (const spaceId of new Set(pending.grants.map((grant) => grant.spaceId)))
      await this.grantWaiting(spaceId, pending);
    for (const rotation of pending.rotations) {
      const space = this.spaces.get(rotation.spaceId);
      if (space) await this.rotate(space).catch((error) => this.rotationFailed(error));
    }
  }

  /**
   * Wraps the current key for every member of a space waiting for it whom the owner added
   * (`waitingRole`) and whose keys check out.
   */
  private async grantWaiting(spaceId: string, pending?: PendingWire): Promise<void> {
    const space = this.spaces.get(spaceId);
    const key = space?.currentKey();
    if (!space || !key) return;
    const list = pending ?? (await this.client.sharesPending());
    const waitingHere = list.grants.filter(
      (waiting) => waiting.spaceId === spaceId && waiting.epoch === space.epoch,
    );
    if (waitingHere.length === 0) return;
    await space.loadRoster();
    for (const waiting of waitingHere) {
      if (!waiting.keys) continue;
      const role = await this.waitingRole(space, waiting);
      if (role === null) {
        console.warn(
          "Someone waiting for a shared note's key wasn't added by its owner; left them waiting.",
        );
        continue;
      }
      const contact = this.contact(waiting.userId, waiting.keys, true);
      // A key change that didn't verify: nothing new for them until the person confirms
      if (contact.changed) continue;
      const grant = this.grantFor(space, key, waiting.userId, contact.keys, role);
      await this.client.grantPerson(spaceId, { ...grant, epoch: waiting.epoch });
    }
  }

  /**
   * Moves a space to its next key (crypto.md §17): a grant to everyone `nextRoles` keeps, at their
   * current published keys, the previous key chained under the new one, and the link re-wrapped
   * when it's on.
   */
  private async rotate(space: SharedSpace, rotation: Rotation = { kind: "renew" }): Promise<void> {
    const roster = await space.loadRoster(true);
    const wire = space.rosterWire as RosterWire;
    const epoch = wire.space.epoch;
    const current = await space.keyAt(epoch);
    if (!current) throw new SharingError("unavailable", MISSING_KEY);
    const next = this.core.spaceKeyNew();
    const nextEpoch = epoch + 1;
    const myKeys = this.myKeys();

    // Grants for everyone who keeps access, each at their current keys
    const grants = [];
    for (const [userId, role] of nextRoles(roster, wire, this.me.id, rotation)) {
      const person = wire.people.find((p) => p.userId === userId);
      const you = userId === this.me.id;
      const contact = !you && person?.keys ? this.contact(userId, person.keys, true) : null;
      const memberKeys = you ? myKeys : contact && !contact.changed ? contact.keys : null;
      if (!memberKeys) {
        // Their keys changed without verifying: they wait until the person confirms, unless this
        // rotation is for them
        if (rotation.kind !== "renew" && rotation.kind !== "without" && rotation.userId === userId)
          throw new SharingError("invalid", keyChanged(person?.name ?? ""));
        continue;
      }
      grants.push(this.grantFor(space, next, userId, memberKeys, role, nextEpoch));
    }

    // The chain, and the link's key re-wrapped while it's on
    const body = {
      epoch: nextEpoch,
      grants,
      wrappedPrevious: toBase64Url(
        this.core.chainPrevious(next, space.spaceId, nextEpoch, current),
      ),
      ...(wire.link
        ? await (async () => {
            const link = wire.link as NonNullable<RosterWire["link"]>;
            const fragment = await this.linkFragment(space, wire);
            return {
              link: {
                wrap: toBase64Url(
                  this.core.linkWrap(fragment, space.spaceId, nextEpoch, link.id, next),
                ),
                sealedSecret: toBase64Url(
                  this.core.linkSealSecret(fragment, space.spaceId, nextEpoch, link.id, next),
                ),
              },
            };
          })()
        : {}),
    };
    if (rotation.kind === "transfer")
      await this.client.transferShare(space.spaceId, { ...body, userId: rotation.userId });
    else await this.client.rotateShare(space.spaceId, body);
    space.setKey(nextEpoch, next);
    await this.saveKeys(space);
    await space.loadRoster(true);
  }

  /** A rotation that didn't go through is tried again on the next look. */
  private rotationFailed(error: unknown): void {
    console.warn("A shared note's new key couldn't be made yet.", messageOf(error));
  }

  // ---------- Contacts ---------- //

  /**
   * A contact's current keys, checked against the pin (crypto.md §17): pinned on first sight, the
   * pin moving on quietly through verified rotations; anything else is a change that didn't verify.
   * With `save`, a first sight or a move is kept.
   */
  private contact(userId: string, wire: AccountKeysWire, save: boolean): Contact {
    const history = this.history(userId, wire);
    const current = history?.[history.length - 1];
    const pin = this.contacts[userId];
    if (!history || !current) {
      return {
        keys: { signPk: fromBase64Url(wire.signPk), encPk: fromBase64Url(wire.encPk) },
        changed: true,
      };
    }
    const generation = history.length - 1;
    if (pin) {
      const pinned = history[pin.generation];
      const onPath =
        !!pinned &&
        toBase64Url(pinned.signPk) === pin.signPk &&
        toBase64Url(pinned.encPk) === pin.encPk;
      if (!onPath) return { keys: current, changed: true };
      if (pin.generation === generation) return { keys: current, changed: false };
    }
    if (save) void this.pin(userId, current, generation);
    return { keys: current, changed: false };
  }

  /**
   * The account keys this browser trusts for the people a roster lists (crypto.md §17): its own
   * account's, and each contact's pin.
   */
  private pins(wire: RosterWire): Pin[] {
    const pins: Pin[] = [];
    const mine = this.myKeys();
    if (mine) pins.push({ accountId: this.me.id, ...mine });
    for (const person of wire.people) {
      const pin = this.contacts[person.userId];
      if (person.userId === this.me.id || !pin) continue;
      pins.push({
        accountId: person.userId,
        signPk: fromBase64Url(pin.signPk),
        encPk: fromBase64Url(pin.encPk),
      });
    }
    return pins;
  }

  /**
   * Checks a roster's owners (crypto.md §17), as listed when trusting only this account's own keys:
   * the space's first owner is the one pinned the first time, and every owner's keys follow from
   * their pin, both pinned on first sight. An owner whose keys changed without verifying throws
   * `OwnerKeysChanged`, so the note stays closed until this person compares safety codes and
   * accepts; the roster verified against every pin must then agree on the first owner.
   */
  private async checkOwners(
    spaceId: string,
    roster: VerifiedRoster,
    wire: RosterWire,
  ): Promise<void> {
    if (this.stopped.has(spaceId)) throw new SharingError("invalid", STOPPED);
    const mine = this.myKeys();
    const own = mine ? [{ accountId: this.me.id, ...mine }] : [];
    const listed = this.core.roster(rosterInput(spaceId, wire, own));
    const first = listed.owner(0);
    if (!first) throw new SharingError("invalid", NO_OWNER);
    const pinned = this.owners[spaceId];
    if (pinned && pinned !== first) throw new SharingError("invalid", OTHER_OWNER);
    for (const owner of new Set(listed.owners.values())) {
      if (owner === this.me.id) continue;
      const keys = wire.people.find((person) => person.userId === owner)?.keys;
      if (!keys) throw new SharingError("invalid", NO_OWNER);
      if (this.contact(owner, keys, true).changed) throw new OwnerKeysChanged(wire, owner);
    }
    if (roster.owner(0) !== first) throw new SharingError("invalid", NO_OWNER);
    if (pinned) return;
    this.owners[spaceId] = first;
    await this.vault.write([["sharing:owners", this.owners]]);
  }

  /**
   * Whether a space that holds no note yet may take `noteId` as its note (crypto.md §17): never one
   * another space here holds, nor one this browser keeps as this person's own unless they shared
   * it, so a server can't pull someone's own note into a space.
   */
  private mayAdopt(noteId: string, roster: VerifiedRoster): boolean {
    if (this.spaceOfNote(noteId)) return false;
    return !this.personal.recordFor("note", noteId) || roster.owner(0) === this.me.id;
  }

  /** Someone's keys at every generation, verified through their rotations, or `null`. */
  private history(userId: string, wire: AccountKeysWire): PublicKeys[] | null {
    try {
      return this.core.accountHistory(
        userId,
        { signPk: fromBase64Url(wire.signPk), encPk: fromBase64Url(wire.encPk) },
        wire.generation ?? 0,
        (wire.rotations ?? []).map((rotation) => ({
          statement: fromBase64Url(rotation.statement),
          previous: fromBase64Url(rotation.previous),
        })),
      );
    } catch {
      return null;
    }
  }

  /** Pins a contact's keys. */
  private async pin(userId: string, keys: PublicKeys, generation: number): Promise<void> {
    this.contacts[userId] = {
      signPk: toBase64Url(keys.signPk),
      encPk: toBase64Url(keys.encPk),
      generation,
    };
    await this.vault.write([["sharing:contacts", this.contacts]]);
  }

  // ---------- Departures ---------- //

  /**
   * The role someone waiting for a space's current key may get (crypto.md §19), or `null`: never
   * ownership, and only for someone the server still lists as a member.
   */
  private async waitingRole(
    space: SharedSpace,
    waiting: PendingWire["grants"][number],
  ): Promise<number | null> {
    const wire = space.rosterWire;
    const roster = space.roster;
    if (!wire || !roster || (waiting.role !== VIEWER && waiting.role !== EDITOR)) return null;
    if (!wire.people.some((p) => p.userId === waiting.userId && p.member)) return null;
    const epoch = wire.space.epoch;
    const departure = await this.departure(
      space.spaceId,
      waiting.userId,
      roster.droppedAfter(waiting.userId, epoch),
    );
    const added = waiting.added;
    return space.waitingRole({
      epoch,
      accountId: waiting.userId,
      role: waiting.role,
      notBeforeMs: departure.atMs,
      removed: departure.removed,
      added:
        added && waiting.email
          ? {
              email: waiting.email,
              deviceId: added.deviceId,
              atMs: added.atMs,
              signature: fromBase64Url(added.signature),
            }
          : null,
    });
  }

  /**
   * When someone was last removed from a space or had their role changed, and whether this
   * browser removed them after the grant they last held (`droppedAfter`, when the roster shows
   * them without it). A drop this browser hadn't seen yet is noted now.
   */
  private async departure(
    spaceId: string,
    userId: string,
    droppedAfter: number | null,
  ): Promise<Departure> {
    const name = `${spaceId} ${userId}`;
    const entry = this.departures[name] ?? { atMs: 0, afterEpoch: null, removed: false };
    if (droppedAfter === null || entry.afterEpoch === droppedAfter) return entry;
    const seen = {
      atMs: Math.max(entry.atMs, Date.now()),
      afterEpoch: droppedAfter,
      removed: false,
    };
    this.departures[name] = seen;
    await this.vault.write([["sharing:departures", this.departures]]);
    return seen;
  }

  /**
   * This browser removed someone from a space (after the grant they last held, at `lastGrant`)
   * or changed their role, at `atMs`.
   */
  private async departed(
    spaceId: string,
    userId: string,
    atMs: number,
    lastGrant: number | null = null,
  ): Promise<void> {
    const name = `${spaceId} ${userId}`;
    const entry = this.departures[name] ?? { atMs: 0, afterEpoch: null, removed: false };
    this.departures[name] = {
      atMs: Math.max(entry.atMs, atMs),
      ...(lastGrant === null
        ? { afterEpoch: entry.afterEpoch, removed: entry.removed }
        : { afterEpoch: lastGrant, removed: true }),
    };
    await this.vault.write([["sharing:departures", this.departures]]);
  }

  // ---------- Helpers ---------- //

  /** The space of a shared note this browser holds. */
  private spaceOfNote(noteId: string): SharedSpace | null {
    for (const space of this.spaces.values()) if (space.noteId === noteId) return space;
    return null;
  }

  /** The space of a note this person owns, or a refusal saying why not. */
  private ownedSpace(noteId: string): SharedSpace {
    const space = this.spaceOfNote(noteId);
    if (!space) throw new SharingError("unavailable", SHARE_FROM_APP);
    const owner =
      space.rosterWire?.space.ownerId ??
      this.shares.find((s) => s.spaceId === space.spaceId)?.ownerId;
    if (owner !== this.me.id) {
      throw new SharingError("permission_denied", "Only the note's owner can change who has it.");
    }
    if (!space.currentKey()) throw new SharingError("unavailable", MISSING_KEY);
    return space;
  }

  /** This account's current published keys, as this browser followed them. */
  private myKeys(): PublicKeys | null {
    const generations = this.keys.generations();
    return generations[generations.length - 1] ?? null;
  }

  /** A grant of `key` at `epoch` (the space's current one unless given), ready to send. */
  private grantFor(
    space: SharedSpace,
    key: Uint8Array,
    userId: string,
    keys: PublicKeys,
    role: number,
    epoch = space.epoch,
  ) {
    const grant = this.core.grant({
      deviceSecret: this.identity.deviceSecret,
      deviceId: this.identity.deviceId,
      key,
      spaceId: space.spaceId,
      epoch,
      memberAccountId: userId,
      member: keys,
      role,
    });
    return {
      userId,
      role,
      wrapped: toBase64Url(grant.wrapped),
      signature: toBase64Url(grant.signature),
    };
  }

  /** This device's statement that the owner added `email` to a space with `role` (crypto.md §19). */
  private statementFor(space: SharedSpace, email: string, role: number): StatementWire {
    if (role >= OWNER) throw new SharingError("invalid", ONE_OWNER);
    const atMs = Date.now();
    const signature = this.core.memberSign({
      deviceSecret: this.identity.deviceSecret,
      deviceId: this.identity.deviceId,
      spaceId: space.spaceId,
      email,
      role,
      signedAtMs: atMs,
    });
    return { deviceId: this.identity.deviceId, atMs, signature: toBase64Url(signature) };
  }

  /** The link's secret, opened from what's kept for members. */
  private async linkFragment(space: SharedSpace, wire: RosterWire): Promise<string> {
    const link = wire.link;
    if (!link) throw new SharingError("not_found", "The link is off.");
    const key = await space.keyAt(link.secretEpoch);
    if (!key) throw new SharingError("unavailable", MISSING_KEY);
    return this.core.linkOpenSecret(
      key,
      space.spaceId,
      link.secretEpoch,
      link.id,
      fromBase64Url(link.sealedSecret),
    );
  }

  /** This device certifying the link's key with a role. */
  private linkCertificate(space: SharedSpace, linkId: string, role: number, fragment: string) {
    return this.core.linkCertify({
      deviceSecret: this.identity.deviceSecret,
      deviceId: this.identity.deviceId,
      spaceId: space.spaceId,
      linkId,
      role,
      fragment,
    });
  }
}

// ---------- Values ---------- //

const NOT_SHARED = "That note isn't shared.";
const OTHER_OWNER =
  "The server listed this note under a different owner from the one this browser first saw, so it was left as it is. Ask the owner to check the note in Cilica.";
const NO_OWNER =
  "The server listed this note without an owner this browser can verify, so it was left as it is. Ask the owner to check the note in Cilica.";
const OWNER_KEYS =
  "The owner's keys changed in a way this browser can't verify, so the note was left as it is. Ask the owner to check their devices in Cilica.";
const STOPPED =
  "You stopped sharing this note, so the server listing it again was ignored. Your note is as you left it.";
const ONE_OWNER =
  "A note has one owner. Add them as an editor, then make them the owner once the note has reached them.";
const UNLISTED =
  "The server didn't list that person's email, so their role was left as it is. Try again in a moment.";
const MISSING_KEY =
  "This browser doesn't hold the note's key yet. Wait a moment for it to arrive, then try again.";

/** What to say when someone hasn't received the note's key yet. */
function waitingForKey(name: string): string {
  return `${name || "They"} doesn't have the note yet. Try again once it has reached them.`;
}

/** What to say when someone's keys changed again after the person looked at their safety code. */
function codeChanged(name: string): string {
  return name
    ? `${name}'s keys changed again since you looked. Compare the new safety code with ${name}, then confirm.`
    : "Their keys changed again since you looked. Compare the new safety code with them, then confirm.";
}

/** What to say when someone's keys changed in a way that didn't verify. */
function keyChanged(name: string): string {
  return `${name || "Their"} keys changed. Compare safety codes with them, and confirm before sharing more.`;
}

/** Why a space moves to its next key, and what that changes for whom. */
type Rotation =
  /** Someone left, the link went off, or someone's account keys rotated: everyone keeps their role. */
  | { kind: "renew" }
  /** Someone was removed: they never get the new key. */
  | { kind: "without"; userId: string }
  /** Someone becomes the owner from the new epoch, and this person an editor. */
  | { kind: "transfer"; userId: string }
  /** Someone's role goes down to `role` from the new epoch. */
  | { kind: "lower"; userId: string; role: number };

/**
 * Who gets a space's next key, and at what role: everyone the server still lists as a member whose
 * grant at the current epoch verified, at the role that grant says or the lower one the server
 * lists, apart from anyone the rotation leaves out or lowers. People still waiting for a key stay
 * waiting, and nobody but the owner, or a transfer's new owner, is granted ownership.
 */
export function nextRoles(
  roster: VerifiedRoster,
  wire: RosterWire,
  me: string,
  rotation: Rotation,
): Map<string, number> {
  const roles = new Map<string, number>();
  for (const person of wire.people) {
    const role = person.member ? roster.role(person.userId, wire.space.epoch) : null;
    if (role !== null) roles.set(person.userId, Math.min(role, person.role ?? role));
  }
  if (rotation.kind === "without") roles.delete(rotation.userId);
  if (rotation.kind === "lower") {
    const role = roles.get(rotation.userId);
    if (role === undefined) {
      const name = wire.people.find((p) => p.userId === rotation.userId)?.name;
      throw new SharingError("invalid", waitingForKey(name ?? ""));
    }
    roles.set(rotation.userId, Math.min(role, rotation.role));
  }
  if (rotation.kind === "transfer") {
    if (!roles.has(rotation.userId)) {
      const name = wire.people.find((p) => p.userId === rotation.userId)?.name;
      throw new SharingError("invalid", waitingForKey(name ?? ""));
    }
    for (const userId of roles.keys()) {
      if (userId === rotation.userId) roles.set(userId, OWNER);
      else if (userId === me) roles.set(userId, EDITOR);
    }
  }
  return roles;
}

/** A role's name for the UI. */
export function roleName(byte: number): ShareRole {
  return byte >= OWNER ? "owner" : byte === EDITOR ? "editor" : "viewer";
}

/** A role's byte (crypto.md §4). */
export function roleByte(role: ShareRole): number {
  return role === "owner" ? OWNER : role === "editor" ? EDITOR : VIEWER;
}

/** A message for a log line, without anything secret. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
