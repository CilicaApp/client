/**
 * The web editor's backend: every command in bindings.ts, implemented in the browser against the
 * server the page came from (docs/proposals/server-plan.md §18, phase 7). The UI is the desktop
 * app's own; `client.ts` hands it this backend in the web build, the same way the browser
 * preview gets the mock.
 *
 * Signing in is the server's (the page only opens with a session). Unlocking is this browser's:
 * `Keys` gets the account's keys from another device's approval or the recovery key. Once
 * unlocked, `SyncEngine` keeps `SyncStore` in step with the server and `WebNotes` reads and edits
 * it. What a browser can't do (recording, local models, imports, the tray, files, updates) answers
 * plainly that it isn't available here, and the UI hides it (`app/platform.ts`).
 */

import { webScope } from "@/app/platform";
import { fromBase64, toBase64 } from "@/features/note/noteDoc";
import { backlinks, buildGraph, neighbourhood } from "@/ipc/local/links";
import { summaryOf } from "@/ipc/local/notes";
import { findNotes, searchFacets, searchNotes } from "@/ipc/local/search";
import { defaultSettings } from "@/ipc/local/settings";
import type {
  AccountStatus,
  AppError,
  BackendEvent,
  Commands,
  DataScope,
  DeviceApprovalRequest,
  Entitlements,
  ServerFeature,
  ServerInfo,
  SettingsInput,
  SyncOverview,
} from "@/ipc/types";
import { findUnlinked, linkKey, withoutAddedLink } from "@/lib/links";
import { linkTarget, listProperty, RELATED, setListProperty, UNRELATED } from "@/lib/properties";
import { fromBase64Url } from "./bytes";
import { CoreError, loadWebCore, type WebCore } from "./core/core";
import { browserOs, deviceName } from "./device";
import { Keys, KeysError } from "./keys";
import { NotesError, WebNotes } from "./notes";
import { PasskeyError } from "./passkeys";
import { type CapabilitiesWire, type MeWire, ServerClient, ServerError } from "./server/client";
import { WebSettings } from "./settings";
import { removedNotice, SharingError, WebSharing } from "./sharing/sharing";
import { SyncEngine } from "./sync/engine";
import { recordValues } from "./sync/record";
import { SyncStore } from "./sync/store";
import { UNAVAILABLE_HERE, unavailableCommands } from "./unavailable";
import { Vault } from "./vault/vault";

/** Where the browser goes to sign in, coming back to the editor after. */
export const SIGN_IN_PATH = "/signin?next=%2Fapp";
/** How often to look for new devices waiting for approval while the page is visible. */
const APPROVALS_MS = 30_000;
/** How long signing out waits for local changes to reach the server. */
const DRAIN_MS = 10_000;

/** The backend as `client.ts` uses it. */
export interface WebBackend {
  commands: Commands;
  subscribe(handler: (event: BackendEvent) => void): () => void;
}

/** What only exists once this browser is unlocked. */
interface Unlocked {
  /** The device the notes were opened as. */
  deviceId: string;
  store: SyncStore;
  notes: WebNotes;
  settings: WebSettings;
  engine: SyncEngine;
  sharing: WebSharing;
}

/** Choices kept in this browser only. */
interface LocalPrefs {
  collapsed: string[];
  settings: SettingsInput;
}

/** Each command as a function returning its value or a promise of it. */
type Impl = {
  [K in keyof Commands]: (
    ...args: Parameters<Commands[K]>
  ) => Awaited<ReturnType<Commands[K]>> | Promise<Awaited<ReturnType<Commands[K]>>>;
};

// ---------- The backend ---------- //

/** The web backend's state and its commands. */
class WebBackendService {
  private readonly subscribers = new Set<(event: BackendEvent) => void>();
  private unlocked: Unlocked | null = null;
  private opening: Promise<void> | null = null;
  private approvals: DeviceApprovalRequest[] = [];
  private approvalsTimer: ReturnType<typeof setInterval> | null = null;
  private lastSettings = "";
  /** The encryption status last followed. */
  private encryption: AccountEncryption["type"] | null = null;

  private constructor(
    private readonly core: WebCore,
    private readonly client: ServerClient,
    private vault: Vault,
    private me: MeWire,
    private readonly capabilities: CapabilitiesWire,
    private readonly keys: Keys,
    private checkedAt: string,
    /** The web editor opens only what's shared with this person (their plan doesn't include it). */
    private readonly onlyShared: boolean,
  ) {}

  /** Signs in from the page's session, opens this browser's vault and checks its keys. */
  static async start(): Promise<WebBackendService> {
    const core = await loadWebCore();
    const client = new ServerClient();
    let me: MeWire;
    try {
      me = await client.me();
    } catch (error) {
      if (error instanceof ServerError && error.sessionEnded) goSignIn();
      throw error;
    }
    const capabilities = await client.capabilities();

    // A vault left by another account is no use to this one
    let vault = await Vault.open();
    const owner = await vault.get<string>("account");
    if (owner && owner !== me.account.id) {
      vault.close();
      await Vault.wipe();
      vault = await Vault.open();
    }
    await vault.write([["account", me.account.id]]);

    const keys = new Keys(core, client, vault, me.account.id, deviceName(), capabilities.name);
    const service = new WebBackendService(
      core,
      client,
      vault,
      me,
      capabilities,
      keys,
      new Date().toISOString(),
      webScope.onlyShared,
    );
    keys.onChange((status) => service.encryptionChanged(status));
    await service.checkKeys();
    return service;
  }

  /** Subscribes to backend events. */
  subscribe(handler: (event: BackendEvent) => void): () => void {
    this.subscribers.add(handler);
    return () => this.subscribers.delete(handler);
  }

  /** Sends an event to every subscriber. */
  private emit(event: BackendEvent): void {
    for (const handler of [...this.subscribers]) handler(event);
  }

  // ---------- Unlocking ---------- //

  /**
   * Follows the encryption status: tells the UI, and opens the notes once unlocked. When the
   * status comes back to ready with the notes open (the person unlocked again from the page's
   * dialog), sync carries on at once: with the same notes on the same device, or opened again as
   * the device this browser now is.
   */
  private encryptionChanged(status: AccountEncryption): void {
    this.emit({ type: "encryption_changed", status });
    const was = this.encryption;
    this.encryption = status.type;
    if (status.type !== "ready") return;
    const unlocked = this.unlocked;
    if (unlocked && this.keys.unlocked()?.deviceId === unlocked.deviceId) {
      if (was !== "ready") {
        unlocked.engine.now();
        unlocked.sharing.poke();
      }
      return;
    }
    this.opening ??= (unlocked ? this.close(unlocked) : Promise.resolve())
      .then(() => this.open())
      .finally(() => {
        this.opening = null;
      });
  }

  /** Checks this browser's keys; a session the server ended goes to signing in again. */
  private async checkKeys(): Promise<AccountEncryption> {
    try {
      return await this.keys.check();
    } catch (error) {
      if (!(error instanceof ServerError && error.sessionEnded)) throw error;
      this.sessionEnded();
      return this.keys.current();
    }
  }

  /**
   * The server ended this browser's session (it was removed, or signed out elsewhere). Before
   * the notes open that's straight to signing in. With them open, sync stops and the keys are put
   * away, and the page asks the person to sign in again, rather than leaving under them.
   */
  private sessionEnded(): void {
    const unlocked = this.unlocked;
    if (!unlocked) {
      goSignIn();
      return;
    }
    void this.close(unlocked);
    this.keys.lockDown();
  }

  /** Stops syncing the open notes and puts them away, once what's waiting is saved in the vault. */
  private async close(unlocked: Unlocked): Promise<void> {
    unlocked.engine.stop();
    unlocked.sharing.close();
    if (this.approvalsTimer) clearInterval(this.approvalsTimer);
    this.approvalsTimer = null;
    if (this.unlocked === unlocked) this.unlocked = null;
    await unlocked.store.flush();
  }

  /** Opens the synced copy and starts syncing it. */
  private async open(): Promise<void> {
    const identity = this.keys.unlocked();
    if (!identity) return;
    const store = await SyncStore.load(this.vault, identity.deviceId);
    const prefs = (await this.vault.get<LocalPrefs>("prefs")) ?? {
      collapsed: [],
      settings: {},
    };
    let engine: SyncEngine | null = null;
    let sharing: WebSharing | null = null;
    const recordId = (collection: string, localId: string) =>
      this.keys.recordId(collection, localId);
    const notes = new WebNotes(
      store,
      this.core,
      recordId,
      new Set(prefs.collapsed),
      ({ collapsed }) => {
        engine?.poke();
        sharing?.poke();
        if (collapsed) void this.savePrefs();
      },
      () => sharing?.notes() ?? new Map(),
      this.onlyShared,
    );
    const settings = new WebSettings(store, () => recordId("setting", "settings"), prefs.settings);
    engine = new SyncEngine(this.core, this.client, this.keys, store, {
      changed: (scopes, noteIds) => this.dataArrived(scopes, noteIds),
      status: (status) => this.emit({ type: "sync_changed", status }),
      entitlementsChanged: () => void this.refreshAccount(),
      sessionEnded: () => this.sessionEnded(),
    });
    sharing = new WebSharing(
      this.core,
      this.client,
      this.keys,
      this.vault,
      { id: identity.accountId, name: this.me.account.name ?? "" },
      store,
      recordId,
      () => this.sharingFeatures(),
      {
        sharingChanged: (noteId) => this.emit({ type: "sharing_changed", note_id: noteId }),
        notesChanged: (noteIds) => this.dataArrived(["notes"], noteIds),
        presence: (noteId, author, update) =>
          this.emit({
            type: "presence",
            note_id: noteId,
            author,
            update: toBase64(update),
          }),
        personalChanged: () => engine?.poke(),
        removed: (ownerName, title) =>
          this.emit({ type: "toast", toast: removedNotice(ownerName, title) }),
      },
    );
    this.unlocked = { deviceId: identity.deviceId, store, notes, settings, engine, sharing };
    this.lastSettings = JSON.stringify(settings.current());
    engine.extend(sharing);
    engine.start();
    void sharing.start(engine);
    this.watchApprovals();
    this.emit({
      type: "data_changed",
      scopes: ["notes", "categories", "trash"],
      note_id: null,
    });
    this.emit({ type: "settings_changed", settings: settings.current() });
  }

  /** Sync brought changes: rebuild the notes, refetch what changed, and the settings if they did. */
  private dataArrived(scopes: DataScope[], noteIds: string[]): void {
    const unlocked = this.unlocked;
    if (!unlocked) return;
    unlocked.notes.rebuild();
    const notes = noteIds.length === 1 ? (noteIds[0] ?? null) : null;
    this.emit({
      type: "data_changed",
      scopes: [...new Set<DataScope>([...scopes, "notes"])],
      note_id: notes,
    });
    for (const id of noteIds.length > 1 ? noteIds : [])
      this.emit({ type: "data_changed", scopes: ["notes"], note_id: id });
    const settings = unlocked.settings.current();
    const text = JSON.stringify(settings);
    if (text !== this.lastSettings) {
      this.lastSettings = text;
      this.emit({ type: "settings_changed", settings });
    }
  }

  /** What this account may do with sharing here: the server's features and the plan's. */
  private sharingFeatures() {
    const has = (name: string) =>
      !!this.capabilities.features[name] && !!this.me.entitlements.features?.[name];
    return {
      sharing: has("sharing"),
      links: has("sharing") && has("linkSharing"),
    };
  }

  /** Looks for devices waiting for approval while the page is visible. */
  private watchApprovals(): void {
    const look = () => {
      if (globalThis.document?.visibilityState === "hidden") return;
      this.keys.approvals().then(
        (requests) => {
          if (JSON.stringify(requests) === JSON.stringify(this.approvals)) return;
          this.approvals = requests;
          this.emit({ type: "device_approvals_changed", requests });
        },
        () => {
          // Offline: look again next time
        },
      );
    };
    look();
    if (this.approvalsTimer) clearInterval(this.approvalsTimer);
    this.approvalsTimer = setInterval(look, APPROVALS_MS);
  }

  /** The notes, or an error saying the browser has to be unlocked first. */
  private need(): Unlocked {
    if (!this.unlocked) throw appError("unavailable", "Unlock this browser first, then try again.");
    return this.unlocked;
  }

  /** Keeps this browser's own choices. */
  private async savePrefs(local?: SettingsInput): Promise<void> {
    const unlocked = this.unlocked;
    if (!unlocked) return;
    const current = (await this.vault.get<LocalPrefs>("prefs")) ?? {
      collapsed: [],
      settings: {},
    };
    const collapsed = unlocked.notes
      .categoryList()
      .filter((c) => c.collapsed)
      .map((c) => c.id);
    await this.vault.write([["prefs", { collapsed, settings: local ?? current.settings }]]);
  }

  // ---------- Account ---------- //

  /** The account as the app shows it. */
  accountStatus(): AccountStatus {
    const { account } = this.me;
    return {
      type: "signed_in",
      connection: {
        url: location.origin,
        server_name: this.capabilities.name,
        account_id: account.id,
        account_email: account.email,
        signed_in_at: this.checkedAt,
      },
      details: {
        server: serverInfo(this.capabilities),
        account: {
          id: account.id,
          email: account.email,
          name: account.name ?? "",
          email_verified: account.emailVerified ?? false,
        },
        entitlements: entitlements(this.me),
        checked_at: this.checkedAt,
      },
      problem: null,
    };
  }

  /** Asks the server about the account again. */
  async refreshAccount(): Promise<AccountStatus> {
    try {
      this.me = await this.client.me();
      this.checkedAt = new Date().toISOString();
    } catch (error) {
      if (error instanceof ServerError && error.sessionEnded) this.sessionEnded();
      throw error;
    }
    const status = this.accountStatus();
    this.emit({ type: "account_changed", status });
    return status;
  }

  /**
   * Signs out: sends what's waiting, removes this browser from the account (which ends its
   * session), wipes every key and the cache from this browser, and goes to the sign-in page.
   */
  async signOut(): Promise<AccountStatus> {
    const unlocked = this.unlocked;
    if (unlocked) {
      await Promise.race([
        Promise.all([unlocked.engine.drain(), unlocked.sharing.pushAll()]),
        sleep(DRAIN_MS),
      ]);
      await this.close(unlocked);
    }
    try {
      await this.keys.removeThisBrowser();
    } catch {
      // Removing it failed (offline): the session still ends, and the device can be removed elsewhere
    }
    await this.client.signOut().catch(() => {});
    this.keys.lockDown();
    this.vault.close();
    await Vault.wipe();
    location.replace("/signin");
    return { type: "local" };
  }

  // ---------- Commands ---------- //

  /** Every command: the browser's own, then the ones a browser can't do. */
  commands(): Partial<Impl> {
    const notes = () => this.need().notes;
    const sync = () => this.need().engine;
    return {
      ...unavailableCommands(),

      // Notes
      listNotes: () => (this.unlocked ? this.unlocked.notes.list() : []),
      listTrash: () => (this.unlocked ? this.unlocked.notes.trash() : []),
      getNote: (noteId) => notes().note(noteId),
      createNote: (categoryId) => notes().create(categoryId),
      renameNote: (noteId, title) => notes().rename(noteId, title),
      updateNoteBody: (noteId, bodyMd) => notes().setBody(noteId, bodyMd),
      getNoteDocUpdate: (noteId, stateVector) => notes().docUpdate(noteId, stateVector),
      applyNoteDocUpdate: (noteId, update) => {
        const saved = notes().applyDocUpdate(noteId, update);
        sync().poke();
        return saved;
      },
      moveNote: (noteId, categoryId, position) => notes().move(noteId, categoryId, position),
      moveNotes: (noteIds, categoryId, position) => notes().moveMany(noteIds, categoryId, position),
      trashNote: (noteId) => {
        notes().note(noteId);
        notes().trashMany([noteId]);
        return null;
      },
      trashNotes: (noteIds) => notes().trashMany(noteIds),
      restoreNote: (noteId) => {
        const [restored] = notes().restoreMany([noteId]);
        return restored ?? summaryOf(notes().note(noteId));
      },
      restoreNotes: (noteIds) => notes().restoreMany(noteIds),
      deleteNoteForever: (noteId) => {
        notes().note(noteId);
        notes().deleteMany([noteId], false);
        return null;
      },
      deleteNotesForever: (noteIds) => notes().deleteMany(noteIds),
      discardEmptyNote: (noteId) => notes().discardIfEmpty(noteId),
      emptyTrash: () =>
        notes().deleteMany(
          notes()
            .trash()
            .map((note) => note.id),
        ),
      listNoteVersions: () => [],

      // Categories
      listCategories: () => (this.unlocked ? this.unlocked.notes.categoryList() : []),
      createCategory: (name) => notes().createCategory(name),
      renameCategory: (categoryId, name) => notes().renameCategory(categoryId, name),
      reorderCategory: (categoryId, position) => notes().reorderCategory(categoryId, position),
      setCategoryCollapsed: (categoryId, collapsed) => notes().setCollapsed(categoryId, collapsed),
      setCategoryColor: (categoryId, colorIndex) => notes().setColor(categoryId, colorIndex),
      deleteCategory: (categoryId) => {
        notes().deleteCategory(categoryId);
        return null;
      },

      // Search and links
      searchNotes: (query, limit) =>
        this.unlocked ? searchNotes(this.unlocked.notes, query, limit) : [],
      findNotes: (query, limit) =>
        this.unlocked ? findNotes(this.unlocked.notes, query, limit) : [],
      searchFacets: () =>
        this.unlocked
          ? searchFacets(this.unlocked.notes)
          : { tags: [], meeting_apps: [], import_providers: [] },
      getLinkGraph: (focus, depth) => {
        const graph = buildGraph(notes());
        if (focus === null) return graph;
        const start = graph.nodes.findIndex((node) => node.note_id === focus);
        if (start < 0) throw appError("not_found", "That note was not found.");
        return neighbourhood(graph, start, depth);
      },
      getBacklinks: (noteId) => backlinks(notes(), notes().note(noteId)),
      linkMention: (sourceNoteId, targetNoteId) => {
        const title = notes().note(targetNoteId).title;
        const source = notes().live(sourceNoteId);
        const hit = findUnlinked(source.body_md, title);
        if (!hit) throw appError("invalid", "That mention is no longer in the note.");
        const written = source.body_md.slice(hit.start, hit.end);
        const link = written === title ? `[[${title}]]` : `[[${title}|${written}]]`;
        return notes().setBody(
          sourceNoteId,
          source.body_md.slice(0, hit.start) + link + source.body_md.slice(hit.end),
        );
      },
      getLinkSuggestions: () => [],
      acceptLinkSuggestion: (noteId, targetNoteId) => {
        const title = this.suggestionTitle(noteId, targetNoteId);
        return notes().setProperties(noteId, (yaml) => {
          const key = linkKey(title);
          const related = listProperty(yaml, RELATED);
          if (!related.some((v) => linkKey(linkTarget(v)) === key)) related.push(`[[${title}]]`);
          const unrelated = listProperty(yaml, UNRELATED).filter(
            (v) => linkKey(linkTarget(v)) !== key,
          );
          return setListProperty(setListProperty(yaml, RELATED, related), UNRELATED, unrelated);
        });
      },
      dismissLinkSuggestion: (noteId, targetNoteId) => {
        const title = this.suggestionTitle(noteId, targetNoteId);
        return notes().setProperties(noteId, (yaml) => {
          const unrelated = listProperty(yaml, UNRELATED);
          if (!unrelated.some((v) => linkKey(linkTarget(v)) === linkKey(title)))
            unrelated.push(title);
          return setListProperty(yaml, UNRELATED, unrelated);
        });
      },
      removeRelatedLink: (noteId, target) =>
        notes().setProperties(noteId, (yaml) => {
          const next = withoutAddedLink(yaml, target);
          if (next === null)
            throw new NotesError(
              "invalid",
              "That link is written in the note's text, so it can't be removed from here. Delete it in the note instead.",
            );
          return next;
        }),

      // Settings and app
      getSettings: () => (this.unlocked ? this.unlocked.settings.current() : defaultSettings(true)),
      updateSettings: (input) => {
        const unlocked = this.need();
        const { settings, local } = unlocked.settings.update(input);
        void this.savePrefs(local);
        if (unlocked.settings.dirty()) unlocked.engine.poke();
        this.lastSettings = JSON.stringify(settings);
        this.emit({ type: "settings_changed", settings });
        return settings;
      },
      getAppInfo: () => ({
        version: this.capabilities.version,
        os: browserOs(),
        arch: "web",
        has_window_material: false,
        data_dir: "",
      }),
      showMainWindow: () => null,
      titleBarDoubleClick: () => null,

      // Account
      accountStatus: () => this.accountStatus(),
      accountRefresh: () => this.refreshAccount(),
      accountSignOut: () => this.signOut(),

      // Encryption and devices
      encryptionStatus: () => this.keys.current(),
      encryptionRefresh: () => this.checkKeys(),
      encryptionStartFresh: () => this.keys.startFresh(),
      encryptionSetUp: () => this.keys.setUp(),
      encryptionNewRecoveryKey: () => this.keys.newRecoveryKey(),
      encryptionRequestApproval: () => this.keys.requestApproval(),
      encryptionCancelApproval: () => this.keys.cancelApproval(),
      encryptionRecover: (recoveryKey) => this.keys.recover(recoveryKey),
      encryptionConfirmRecoveryKey: () => this.keys.confirmRecoveryKey(),
      encryptionUnlockWithPasskey: () => this.keys.unlockWithPasskey(),
      encryptionOpenPasskeyPage: () => {
        throw appError(
          "invalid",
          "The passkey prompt opens right here. Choose Use your passkey again.",
        );
      },
      passkeysList: () => this.keys.passkeyList(),
      passkeysAdd: async () => ({
        type: "added",
        passkeys: await this.keys.addPasskey(),
      }),
      passkeysRemove: (id) => this.keys.removePasskey(id),
      devicesList: () => this.keys.devices(),
      devicesRemove: async (id) => {
        if (id !== this.keys.unlocked()?.deviceId) {
          throw appError(
            "unavailable",
            "Remove other devices in Cilica on your computer, which also changes your encryption key.",
          );
        }
        await this.signOut();
        return [];
      },
      devicesApprovals: () => this.keys.approvals(),
      devicesApprove: (id) => this.keys.approve(id),
      devicesDeny: (id) => this.keys.deny(id),

      // Sync
      syncStatus: () => (this.unlocked ? this.unlocked.engine.status() : { type: "off" }),
      syncOverview: (): SyncOverview => ({
        status: this.unlocked ? this.unlocked.engine.status() : { type: "off" },
        last_synced_at: this.unlocked?.engine.lastSyncedAt() ?? null,
        storage_used_bytes: this.me.usage?.storageBytes ?? null,
        storage_quota_bytes: this.me.entitlements.quotas?.storageBytes ?? null,
        back_up_recordings: false,
      }),
      syncNow: () => {
        this.need().engine.now();
        return null;
      },
      syncFollowNotes: (noteIds) => {
        this.unlocked?.engine.follow(noteIds);
        return null;
      },
      syncFetchAttachment: async (name) => {
        await this.attachment(name);
        return true;
      },

      // Sharing
      sharingGet: (noteId) => {
        notes().note(noteId);
        return this.need().sharing.get(noteId);
      },
      sharingAddPerson: (noteId, email, role, invite) =>
        this.need().sharing.addPerson(noteId, email, role, invite),
      sharingSearchPeople: (query) => this.need().sharing.searchPeople(query),
      sharingSetRole: (noteId, userId, role) => this.need().sharing.setRole(noteId, userId, role),
      sharingRemovePerson: (noteId, userId) => this.need().sharing.removePerson(noteId, userId),
      sharingCancelInvite: (noteId, inviteId) => this.need().sharing.cancelInvite(noteId, inviteId),
      sharingSetLink: (noteId, access) => this.need().sharing.setLink(noteId, access),
      sharingTransfer: (noteId, userId) => this.need().sharing.transfer(noteId, userId),
      sharingTrustNewKeys: (noteId, userId) => this.need().sharing.trustNewKeys(noteId, userId),
      sharingStop: async (noteId) => {
        await this.need().sharing.stop(noteId);
        return null;
      },
      sharingLeave: async (noteId) => {
        await this.need().sharing.leave(noteId);
        return null;
      },
      sharingSharedWithMe: () => (this.unlocked ? this.unlocked.sharing.sharedWithMe() : []),
      sharingPresence: (noteId, update) => {
        this.unlocked?.sharing.sendOwnPresence(noteId, fromBase64(update));
        return null;
      },
    };
  }

  /** The title a link suggestion is about, checking both notes. */
  private suggestionTitle(noteId: string, targetNoteId: string): string {
    if (noteId === targetNoteId) throw appError("invalid", "A note cannot link to itself.");
    const title = this.need().notes.note(targetNoteId).title.trim();
    if (!title)
      throw appError(
        "invalid",
        "That note has no title yet, so there is nothing to link to. Give it a title first.",
      );
    return title;
  }

  // ---------- Attachments ---------- //

  private readonly files = new Map<string, Promise<string>>();

  /** A `blob:` URL for an image in a note (`<hash>.<ext>`), fetched and decrypted once. */
  attachment(name: string): Promise<string> {
    let url = this.files.get(name);
    if (!url) {
      url = this.fetchAttachment(name);
      this.files.set(name, url);
      url.catch(() => this.files.delete(name));
    }
    return url;
  }

  /** Fetches and decrypts an image from its file record. */
  private async fetchAttachment(name: string): Promise<string> {
    const { store, engine } = this.need();
    const record = store.recordFor("attachment", name);
    const values = record ? recordValues(record.state) : null;
    if (!values || typeof values.blob !== "string" || typeof values.key !== "string") {
      throw appError(
        "not_found",
        "That image hasn't reached the server yet. It shows here once the computer it's on has synced.",
      );
    }
    const bytes = await engine.fileBytes(values.blob, fromBase64Url(values.key));
    return URL.createObjectURL(
      new Blob([bytes as Uint8Array<ArrayBuffer>], { type: imageType(name) }),
    );
  }
}

/** The encryption status type the backend follows. */
type AccountEncryption = ReturnType<Keys["current"]>;

// ---------- Mapping ---------- //

/** Feature names from the server in the app's stable order. */
const FEATURES: [string, ServerFeature][] = [
  ["sync", "sync"],
  ["backup", "backup"],
  ["webEditor", "web_editor"],
  ["sharing", "sharing"],
  ["linkSharing", "link_sharing"],
  ["collaboration", "collaboration"],
  ["transcription", "transcription"],
  ["ai", "ai"],
  ["remoteTasks", "remote_tasks"],
];

/** The server as the app shows it, from its capabilities. */
function serverInfo(caps: CapabilitiesWire): ServerInfo {
  return {
    url: location.origin,
    name: caps.name,
    version: caps.version,
    sign_in: {
      password: caps.signIn.password,
      magic_link: caps.signIn.magicLink,
      passkey: caps.signIn.passkey,
      social: caps.signIn.social,
    },
    sign_up: caps.signUp,
    features: FEATURES.filter(([name]) => caps.features[name]).map(([, feature]) => feature),
    links: {
      upgrade: caps.links.upgrade ?? null,
      billing: caps.links.billing ?? null,
      privacy: caps.links.privacy ?? null,
      support: caps.links.support ?? null,
    },
    max_upload_bytes: caps.limits.maxUploadBytes,
    ai_models: [],
    transcription: null,
  };
}

/** What the account can use, from `/me`. */
function entitlements(me: MeWire): Entitlements {
  const e = me.entitlements;
  const quota = (name: string) => e.quotas?.[name] ?? null;
  return {
    plan: e.plan,
    addons: e.addons ?? [],
    features: FEATURES.filter(([name]) => e.features?.[name]).map(([, feature]) => feature),
    quotas: {
      storage_bytes: quota("storageBytes"),
      transcription_seconds_per_month: quota("transcriptionSecondsPerMonth"),
      ai_credits_per_month: quota("aiCreditsPerMonth"),
      seats: quota("seats"),
      remote_tasks: quota("remoteTasks"),
    },
    state: e.state,
    valid_until: e.validUntil,
    usage: me.usage
      ? {
          period_start: me.usage.period.start,
          period_end: me.usage.period.end,
          ai_credits: me.usage.aiCredits ?? null,
          transcription_seconds: me.usage.transcriptionSeconds ?? null,
          storage_bytes: me.usage.storageBytes ?? null,
        }
      : null,
  };
}

// ---------- Helpers ---------- //

/** The error a command rejects with, as Tauri would. */
function appError(code: AppError["code"], message: string): AppError {
  return { code, message };
}

/** Any error from the web backend as an `AppError` with a message for people. */
export function webAppError(error: unknown): AppError {
  if (error instanceof NotesError || error instanceof KeysError || error instanceof SharingError)
    return appError(error.code, error.message);
  if (error instanceof PasskeyError)
    return appError(
      error.code === "cancelled"
        ? "cancelled"
        : error.code === "unsupported"
          ? "unavailable"
          : "invalid",
      error.message,
    );
  if (error instanceof ServerError) {
    const code =
      error.status === 0
        ? "unavailable"
        : error.status === 404
          ? "not_found"
          : error.status === 409
            ? "conflict"
            : error.status === 403
              ? "permission_denied"
              : "upstream";
    return appError(code, error.message);
  }
  if (error instanceof CoreError)
    return appError(
      "invalid",
      "Something this browser received didn't verify, so it was left out. Reload the page and try again.",
    );
  if (error && typeof error === "object" && "code" in error && "message" in error)
    return error as AppError;
  return appError(
    "internal",
    "Something went wrong in the browser. Reload the page and try again.",
  );
}

/** Sends the browser to the server's sign-in page, coming back here after. */
export function goSignIn(): void {
  location.replace(SIGN_IN_PATH);
}

/** An image file's type from its extension. */
function imageType(name: string): string {
  const ext = name.split(".").pop() ?? "";
  return ext === "jpg" ? "image/jpeg" : `image/${ext}`;
}

/** Resolves after `ms`. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- Entry ---------- //

let starting: Promise<WebBackendService> | null = null;

/** The web backend, started once. */
export function webService(): Promise<WebBackendService> {
  starting ??= WebBackendService.start();
  return starting;
}

/** The backend for `client.ts`: every command, each rejecting with an `AppError`. */
export async function createWebBackend(names: (keyof Commands)[]): Promise<WebBackend> {
  const service = await webService();
  const impl = service.commands();
  const commands = Object.fromEntries(
    names.map((name) => [
      name,
      async (...args: unknown[]) => {
        const fn = impl[name] as ((...a: unknown[]) => unknown) | undefined;
        if (!fn) throw appError("not_implemented", UNAVAILABLE_HERE);
        try {
          return await fn(...args);
        } catch (error) {
          throw webAppError(error);
        }
      },
    ]),
  ) as unknown as Commands;
  return { commands, subscribe: (handler) => service.subscribe(handler) };
}
