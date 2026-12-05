/**
 * End-to-end encryption in this browser (docs/sync/crypto.md, docs/proposals/server-plan.md §6),
 * the web counterpart of `crates/sync/src/keys`: the account's public keys pinned on first sight,
 * set up from this browser as the account's first device (keys, recovery key, personal space),
 * or this browser unlocked by the password, a passkey or the recovery key, the personal space's
 * keys opened from grants by certified devices, and removing this browser. The account's keys move to a new generation when a device is removed
 * (crypto.md §15): this browser follows the signed statements from the keys it pinned, collects
 * the new bundle sealed to it, and checks every device certificate under the generation it names.
 * Only a device certified under the current generation, and never one this browser saw removed,
 * counts as current: certified, and trusted to grant the personal space's keys. An open page
 * follows a rotation as soon as it meets one (`directory`): the sync engine and the shared notes
 * read the identity through `requireUnlocked`, so they carry on with the new keys.
 *
 * Signing in unlocks when it can: a password or passkey sign-in on the server's page leaves its
 * secret for this page (`signInSecret`), which opens the bundle sealed to it. Otherwise the
 * browser gets the account's keys from what the password, a passkey or the recovery key opens,
 * or from a device that already holds them (a rotation's handoff). Secret keys live in the
 * `Vault`, and in memory while the page is open; they're never sent anywhere and never cross IPC.
 */
import type { AccountDevice, AccountPasskey, EncryptionStatus, RecoveryKey } from "@/ipc/types";
import {
  be32,
  concat,
  fromBase64Url,
  newId,
  sameBytes,
  toBase64Url,
  uuidBytes,
  wipe,
} from "./bytes";
import { CoreError, type PublicKeys, type WebCore } from "./core/core";
import { allowPasskey, Passkeys } from "./passkeys";
import {
  type KeyStatusWire,
  type ListedDeviceWire,
  type PasswordUnlockWire,
  type RemovalWire,
  type ServerClient,
  ServerError,
  type SpaceWire,
} from "./server/client";
import { takePasswordSecret, takeSignInSecret } from "./signInSecret";
import type { Vault } from "./vault/vault";

/** The personal space's kind in `/api/v1/spaces`. */
const PERSONAL = "personal";
/** Role byte of a space owner (crypto.md §4). */
const OWNER = 3;

// ---------- Stored values ---------- //

/** This browser's identity, as the vault keeps it. Secrets are base64url. */
interface StoredIdentity {
  accountId: string;
  deviceId: string;
  deviceSecret: string;
  /** Kept before bundles existed: the generation-0 account keys. */
  accountSecret?: string;
  /** The account bundle (crypto.md §15). */
  bundle?: string;
}

/** The account's public keys as first seen, moved on through verified rotations. */
interface StoredPin {
  accountId: string;
  signPk: string;
  encPk: string;
  /** The generation those keys are; 0 when kept before generations existed. */
  generation?: number;
}

/** The devices this browser saw removed from the account. */
interface StoredRemoved {
  accountId: string;
  ids: string[];
}

/** The personal space's keys by epoch. */
interface StoredSpace {
  spaceId: string;
  epoch: number;
  keys: Record<string, string>;
}

/** This browser unlocked: its identity, open in memory. */
export interface Identity {
  accountId: string;
  deviceId: string;
  deviceSecret: Uint8Array;
  /** The account bundle this browser holds (crypto.md §15). */
  bundle: Uint8Array;
  /** The bundle's generation. */
  generation: number;
  /** The account keys of that generation, `sign_seed || enc_secret`. */
  accountSecret: Uint8Array;
  /** The key record ids derive from, the same at every generation (crypto.md §14). */
  recordKey: Uint8Array;
}

/** The personal space and its keys, current epoch first. */
export interface SpaceKeys {
  spaceId: string;
  epoch: number;
  keys: Map<number, Uint8Array>;
}

/** The account's devices whose certificates verify, current and removed (for older content). */
export interface TrustedDevices {
  current: Map<string, PublicKeys & { name: string }>;
  removed: Map<string, PublicKeys & { name: string }>;
}

/** Errors with messages for people, as `encryption_*` commands reject with them. */
export class KeysError extends Error {
  constructor(
    readonly code: "invalid" | "conflict" | "permission_denied" | "unavailable" | "not_implemented",
    message: string,
  ) {
    super(message);
    this.name = "KeysError";
  }
}

const UNVERIFIED =
  "Cilica couldn't verify the keys the server sent, so it didn't use them. Try again, and if it keeps happening, ask whoever runs the server.";
const REMOVED =
  "This browser was removed from your account. Unlock it again with your password, a passkey or your recovery key.";
const PASSWORD_CANNOT_UNLOCK =
  "Your password couldn't unlock your notes in this browser. Use a passkey or your recovery key instead.";

// ---------- Keys ---------- //

/** This browser's keys and the state of unlocking it. */
export class Keys {
  private status: EncryptionStatus = { type: "checking" };
  private identity: Identity | null = null;
  private space: SpaceKeys | null = null;
  private pinned: PublicKeys | null = null;
  /** The generation of the pinned keys. */
  private pinnedGeneration = 0;
  /** The account's keys at every generation, verified through its rotations. */
  private history: PublicKeys[] = [];
  /**
   * Devices this browser saw removed from the account, with a removal a device of the account
   * signed: never current again (crypto.md §15, §21).
   */
  private removed = new Set<string>();
  /**
   * The password's secret from signing in, kept in memory until this browser is unlocked: it
   * unlocks, or turns password unlock on once another way has. Locking or signing out forgets it.
   */
  private password: Uint8Array | null = null;
  /** Whether signing in with the password unlocks the account, from the key directory. */
  private passwordUnlock = false;
  /** A recovery key made here hasn't been confirmed as saved yet. */
  private recoveryUnsaved = false;
  /** The key check in flight; everyone who asks meanwhile waits for the same one. */
  private checking: Promise<EncryptionStatus> | null = null;
  private readonly listeners = new Set<(status: EncryptionStatus) => void>();

  /** The ways in, from the key directory. */
  private ways = { recoveryKey: false, passkey: false, password: false };
  private readonly passkeys: Passkeys;

  constructor(
    private readonly core: WebCore,
    private readonly client: ServerClient,
    private readonly vault: Vault,
    /** The signed-in account's id. */
    private readonly accountId: string,
    /** How this browser introduces itself, for example "Firefox on macOS". */
    private readonly deviceName: string,
    /** The server's name, for messages. */
    private readonly serverName: string,
  ) {
    this.passkeys = new Passkeys(client, core.passkeyPrfSalt());
  }

  /** Calls `listener` whenever the status changes. Returns a function that stops it. */
  onChange(listener: (status: EncryptionStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Where unlocking stands. */
  current(): EncryptionStatus {
    return this.status;
  }

  /** The unlocked identity, or `null` while locked. */
  unlocked(): Identity | null {
    return this.status.type === "ready" ? this.identity : null;
  }

  /**
   * The unlocked identity, or a `KeysError` saying the browser is locked. Read it each time it's
   * used rather than keeping it: it changes when the account moves to new keys (crypto.md §15).
   */
  requireUnlocked(): Identity {
    const identity = this.unlocked();
    if (!identity) throw new KeysError("unavailable", "Unlock this browser first, then try again.");
    return identity;
  }

  /** The server id of the record for a row (crypto.md §14), from the unlocked identity. */
  recordId(collection: string, localId: string): string {
    return this.core.recordIdKey(this.requireUnlocked().recordKey, collection, localId);
  }

  // ---------- Checking ---------- //

  /**
   * Loads what this browser holds and checks it against the server's key directory: follows the
   * account to new keys, or says why it can't. One at a time.
   */
  check(): Promise<EncryptionStatus> {
    this.checking ??= this.checkNow().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  /** The work of `check`. */
  private async checkNow(): Promise<EncryptionStatus> {
    await this.loadStored();

    // Ask the server; when it can't be reached, keys already here keep working
    let directory: KeyStatusWire;
    try {
      directory = await this.client.keyStatus();
    } catch (error) {
      if (sessionEnded(error)) throw error;
      if (error instanceof ServerError && error.transient && this.identity && this.space) {
        this.client.deviceId = this.identity.deviceId;
        return this.set(this.ready());
      }
      return this.set({ type: "unavailable", problem: messageOf(error) });
    }

    // No keys on the account: this is its first device, and setting up creates them
    if (!directory.account) {
      if (this.pinned) return this.goneOrChanged(directory.startedOverAt);
      await this.forgetIdentity();
      return this.set({ type: "needs_set_up" });
    }

    // The account's keys must be the ones seen before (pinned on first sight), or follow from
    // them through rotations that verify (crypto.md §15)
    const published = {
      signPk: fromBase64Url(directory.account.signPk),
      encPk: fromBase64Url(directory.account.encPk),
    };
    const generation = directory.account.generation ?? 0;
    const rotations = (directory.account.rotations ?? []).map((rotation) => ({
      statement: fromBase64Url(rotation.statement),
      previous: fromBase64Url(rotation.previous),
    }));
    try {
      this.history = this.core.accountHistory(this.accountId, published, generation, rotations);
    } catch {
      return this.keysChanged();
    }
    const startedOverAt = directory.startedOverAt;
    if (this.pinned) {
      if (this.pinnedGeneration > generation) return this.goneOrChanged(startedOverAt);
      const reached = this.followFromPin(rotations);
      if (!reached || reached.generation !== generation || !samePair(reached.keys, published))
        return this.goneOrChanged(startedOverAt);
    } else if (
      this.identity &&
      !samePair(
        this.core.publicKeys(this.identity.accountSecret),
        this.history[this.identity.generation] ?? published,
      )
    ) {
      return this.goneOrChanged(startedOverAt);
    }
    if (!this.pinned || this.pinnedGeneration !== generation) await this.pin(published, generation);
    this.passwordUnlock = directory.passwordUnlock ?? false;
    this.ways = {
      recoveryKey: directory.hasRecovery,
      passkey: (directory.passkeys ?? 0) > 0 && Passkeys.supported(),
      password: this.passwordUnlock,
    };
    this.holdPassword();

    // No keys here: the password or a passkey from signing in unlocks straight away
    if (!this.identity) {
      if (this.ways.password && this.password) {
        return this.unlockWithHeldPassword().catch((error: unknown) => {
          if (sessionEnded(error)) throw error;
          return this.set(this.locked(messageOf(error)));
        });
      }
      const touch = this.ways.passkey ? takeSignInSecret() : null;
      if (!touch) return this.set(this.locked(null));
      return this.unlockWithTouch(touch).catch((error: unknown) =>
        this.set(this.locked(messageOf(error))),
      );
    }

    // Keys here: still on the account, and attached to this session. Only a removal a device of
    // the account signed counts (crypto.md §21); without one the server is misbehaving, and the
    // keys stay
    if (!directory.devices.some((device) => device.id === this.identity?.deviceId)) {
      if (!this.signedRemovals(directory).has(this.identity.deviceId))
        return this.set({ type: "unavailable", problem: UNVERIFIED });
      await this.forgetIdentity();
      return this.set(this.locked(REMOVED));
    }
    try {
      await this.bind(this.identity);
      if (this.identity.generation < generation) {
        const problem = await this.collectHandoff(this.identity, generation);
        if (problem) {
          await this.forgetIdentity();
          return this.set(this.locked(problem));
        }
      }
      await this.openPersonal(async () => directory);
    } catch (error) {
      if (sessionEnded(error)) throw error;
      if (error instanceof ServerError && error.transient && this.space) {
        return this.set(this.ready());
      }
      return this.set({ type: "unavailable", problem: messageOf(error) });
    }
    this.set(this.ready());
    await this.signOldRemovals(this.identity, directory);
    await this.adoptPassword();
    return this.status;
  }

  /**
   * After the account started over: forgets the keys this browser saw before and held, then
   * checks again, which lands on setting up (or unlocking, when another device already made new
   * keys). Does nothing in any other status.
   */
  async startFresh(): Promise<EncryptionStatus> {
    if (this.status.type !== "started_over") return this.status;
    await this.forgetIdentity();
    this.pinned = null;
    this.pinnedGeneration = 0;
    this.history = [];
    this.removed = new Set();
    await this.vault.write([
      ["keys:pin", null],
      ["keys:removed", null],
    ]);
    return this.check();
  }

  // ---------- First device ---------- //

  /**
   * Sets up encryption for an account that has none, from this browser as its first device: the
   * account's keys, this browser's keys and certificate, the recovery key and the personal space.
   * Returns the recovery key to show once.
   */
  async setUp(): Promise<RecoveryKey> {
    if (this.status.type !== "needs_set_up") {
      throw new KeysError(
        "conflict",
        "Encryption is already set up for this account. Unlock this browser with your password, a passkey or your recovery key.",
      );
    }
    const deviceId = newId();
    const spaceId = newId();
    const certifiedAtMs = Date.now();
    const made = this.core.setUp({
      accountId: this.accountId,
      deviceId,
      certifiedAtMs,
      spaceId,
    });
    const identity = this.identityFrom(deviceId, made.deviceSecret, made.bundle);

    // Keep the keys before publishing them, so a lost answer can't leave the account with keys
    // no device holds; until the recovery key is confirmed, it counts as unsaved
    this.identity = identity;
    this.space = { spaceId, epoch: 0, keys: new Map([[0, made.spaceKey]]) };
    this.recoveryUnsaved = true;
    await this.saveIdentity(identity);
    await this.saveSpace();

    // Publish. Only a refusal means it certainly didn't land; otherwise the next check finds out
    try {
      await this.client.initializeKeys({
        signPk: toBase64Url(made.account.signPk),
        encPk: toBase64Url(made.account.encPk),
        recoveryWrap: toBase64Url(made.recoveryWrap),
        recoveryVersion: 2,
        device: {
          ...this.introduce(deviceId, made.device),
          certificate: toBase64Url(made.certificate),
          certifiedAtMs,
        },
        personalSpace: {
          id: spaceId,
          grant: {
            wrapped: toBase64Url(made.grant.wrapped),
            signature: toBase64Url(made.grant.signature),
          },
        },
      });
    } catch (error) {
      if (
        error instanceof ServerError &&
        error.status >= 400 &&
        error.status < 500 &&
        !error.sessionEnded
      ) {
        await this.forgetIdentity();
        await this.check();
      }
      throw error;
    }

    await this.pin(made.account, 0);
    this.history = [made.account];
    this.client.deviceId = deviceId;
    this.set(this.ready());

    // Signed up with a password: from now on it unlocks the new keys too
    this.holdPassword();
    await this.adoptPassword();
    return { code: made.recoveryCode };
  }

  /** Makes a new recovery key; the old one stops working. Returns the new key to show once. */
  async newRecoveryKey(): Promise<RecoveryKey> {
    const identity = this.requireUnlocked();
    const made = this.core.newRecovery(identity.bundle, identity.accountId);
    await this.client.replaceRecovery(toBase64Url(made.wrap));
    // The bundle now knows the new recovery key, so a rotation can wrap for it again
    const next = this.identityFrom(identity.deviceId, identity.deviceSecret, made.bundle);
    this.identity = next;
    await this.saveIdentity(next, false);
    await this.setRecoveryUnsaved(true);
    return { code: made.code };
  }

  /** The person confirmed they saved the recovery key shown to them. */
  async confirmRecoveryKey(): Promise<EncryptionStatus> {
    await this.setRecoveryUnsaved(false);
    return this.status;
  }

  // ---------- Password ---------- //

  /** Unlocks this browser with the account's password, from the locked screen (crypto.md §20). */
  async unlockWithPassword(password: string): Promise<EncryptionStatus> {
    if (this.status.type === "ready") return this.status;
    if (this.status.type === "keys_changed")
      throw new KeysError("conflict", keysChangedMessage(this.status.server_name));
    const exportKey = await this.provePassword(password);
    try {
      await this.openWithPassword(exportKey);
    } finally {
      wipe(exportKey);
    }
    return this.status;
  }

  /**
   * Signs in with the password again (OPAQUE: the password never leaves this browser) and returns
   * its 64-byte export key. A wrong password fails with a `KeysError` that says so.
   */
  private async provePassword(password: string): Promise<Uint8Array> {
    const session = await this.client.session();
    if (!session) throw new KeysError("permission_denied", SIGNED_OUT);
    const { state, request } = this.core.passwordLoginStart(password);
    try {
      const { loginId, loginResponse } = await this.client.opaqueLogin(
        session.user.email,
        toBase64Url(request),
      );
      let finished: { finalization: Uint8Array; exportKey: Uint8Array };
      try {
        finished = this.core.passwordLoginFinish(password, state, fromBase64Url(loginResponse));
      } catch (error) {
        if (error instanceof CoreError) throw new KeysError("invalid", WRONG_PASSWORD);
        throw error;
      }
      try {
        await this.client.opaqueLoginFinish(loginId, toBase64Url(finished.finalization));
      } catch (error) {
        wipe(finished.exportKey);
        if (error instanceof ServerError && error.code === "wrong_password")
          throw new KeysError("invalid", WRONG_PASSWORD);
        throw error;
      }
      return finished.exportKey;
    } finally {
      wipe(state);
    }
  }

  /** Unlocks with the password's secret from signing in, which is then forgotten. */
  private async unlockWithHeldPassword(): Promise<EncryptionStatus> {
    const held = this.password;
    this.password = null;
    if (!held) return this.set(this.locked(null));
    try {
      await this.openWithPassword(held);
    } finally {
      wipe(held);
    }
    return this.status;
  }

  /**
   * Opens the bundle sealed to the password's key, after checking the account certified that key
   * and the password endorsed the keys (or keys they follow from), then registers this browser
   * with it and brings the unlock up to date if it needs it. When the password can't unlock (it's
   * off, or the password changed since it was set up) says so, and the other ways still work.
   */
  private async openWithPassword(exportKey: Uint8Array): Promise<void> {
    const pinned = this.pinned;
    if (!pinned) throw new KeysError("unavailable", UNVERIFIED);
    let wire: PasswordUnlockWire;
    try {
      wire = await this.client.passwordUnlock();
    } catch (error) {
      if (error instanceof ServerError && error.status === 404)
        throw new KeysError("invalid", PASSWORD_CANNOT_UNLOCK);
      throw error;
    }
    if (wire.generation !== this.pinnedGeneration)
      throw new KeysError("invalid", PASSWORD_CANNOT_UNLOCK);
    let opened: { bundle: Uint8Array; current: boolean };
    try {
      opened = this.openPasswordWire(wire, exportKey, pinned, this.pinnedGeneration);
    } catch (error) {
      if (
        error instanceof CoreError &&
        (error.code === "certificate" || error.code === "password_endorsement")
      )
        throw new KeysError("unavailable", UNVERIFIED);
      throw new KeysError("invalid", PASSWORD_CANNOT_UNLOCK);
    }
    this.forgetPassword();
    this.passwordUnlock = true;
    await this.registerSelfCertified(opened.bundle);
    if (!opened.current) await this.sealToPassword(exportKey).catch(() => undefined);
  }

  /**
   * Opens what the server keeps for the password with its endorsement, which is checked against
   * the account's keys at its generation from the verified history (crypto.md §20).
   */
  private openPasswordWire(
    wire: PasswordUnlockWire,
    exportKey: Uint8Array,
    expected: PublicKeys,
    generation: number,
  ) {
    const keys = wire.endorsement ? this.history[wire.endorsement.generation] : undefined;
    return this.core.passwordOpen({
      exportKey,
      accountId: this.accountId,
      certificate: fromBase64Url(wire.certificate),
      wrap: fromBase64Url(wire.wrap),
      expected,
      generation,
      endorsement:
        wire.endorsement && keys
          ? {
              generation: wire.endorsement.generation,
              signature: fromBase64Url(wire.endorsement.signature),
              keys,
            }
          : undefined,
    });
  }

  /**
   * Turns password unlock on with the password just signed in with, if there is one, or writes it
   * again when it isn't as this build writes it: done quietly once this browser is unlocked.
   */
  private async adoptPassword(): Promise<void> {
    const held = this.password;
    if (!held) return;
    this.password = null;
    try {
      if (this.unlocked() && !(await this.passwordCurrent(held))) await this.sealToPassword(held);
    } catch {
      // It stays as it was; the next sign-in tries again
    } finally {
      wipe(held);
    }
  }

  /**
   * Whether the password unlock the server keeps is this password's, as this build writes it,
   * for the keys this browser holds: the password opens it and endorses those keys.
   */
  private async passwordCurrent(exportKey: Uint8Array): Promise<boolean> {
    if (!this.passwordUnlock) return false;
    const identity = this.requireUnlocked();
    try {
      const wire = await this.client.passwordUnlock();
      const keys = this.core.publicKeys(identity.accountSecret);
      return this.openPasswordWire(wire, exportKey, keys, identity.generation).current;
    } catch (error) {
      if (sessionEnded(error)) throw error;
      return false;
    }
  }

  /**
   * Certifies the password's key with the account key, seals the bundle to it and endorses the
   * bundle's keys with the password.
   */
  private async sealToPassword(exportKey: Uint8Array): Promise<void> {
    const identity = this.requireUnlocked();
    const { certificate, wrap, endorsement } = this.core.passwordAdd({
      bundle: identity.bundle,
      exportKey,
      accountId: this.accountId,
      createdAtMs: Date.now(),
    });
    await this.client.setPasswordUnlock({
      certificate: toBase64Url(certificate),
      wrap: toBase64Url(wrap),
      endorsement: { generation: identity.generation, signature: toBase64Url(endorsement) },
    });
    this.passwordUnlock = true;
    this.ways = { ...this.ways, password: true };
    if (this.status.type === "ready") this.set(this.ready());
  }

  /** Takes the password's secret the sign-in page left, if any, in place of one held before. */
  private holdPassword(): void {
    const left = takePasswordSecret();
    if (!left) return;
    this.forgetPassword();
    this.password = left;
  }

  /** Forgets the password's secret from signing in. */
  private forgetPassword(): void {
    wipe(this.password);
    this.password = null;
  }

  // ---------- Recovery key ---------- //

  /** Unlocks this browser with the recovery key, then certifies and registers it. */
  async recover(recoveryKey: string): Promise<EncryptionStatus> {
    if (this.status.type === "ready") return this.status;
    if (this.status.type === "keys_changed")
      throw new KeysError("conflict", keysChangedMessage(this.status.server_name));
    const pinned = this.pinned;
    if (!pinned) throw new KeysError("unavailable", UNVERIFIED);

    // Open the bundle (v1 or v2); a typo is caught before anything is sent
    const { wrapped } = await this.client.recoveryWrap();
    let bundle: Uint8Array;
    try {
      bundle = this.core.recoveryOpen(
        recoveryKey,
        this.accountId,
        fromBase64Url(wrapped),
        pinned,
        this.pinnedGeneration,
      );
    } catch (error) {
      if (error instanceof CoreError && error.code === "recovery_typo") {
        throw new KeysError(
          "invalid",
          "The recovery key has a typo. Check it against the one you saved, then try again.",
        );
      }
      throw new KeysError(
        "invalid",
        "That recovery key doesn't unlock this account. Check it's the one you saved for this account, then try again.",
      );
    }

    await this.registerSelfCertified(bundle);
    return this.status;
  }

  // ---------- Passkeys ---------- //

  /** Unlocks this browser with one of the account's passkeys (crypto.md §11). */
  async unlockWithPasskey(): Promise<EncryptionStatus> {
    if (this.status.type === "ready") return this.status;
    if (this.status.type === "keys_changed")
      throw new KeysError("conflict", keysChangedMessage(this.status.server_name));
    const { passkeys } = await this.client.passkeys();
    const unlocking = passkeys
      .filter((passkey) => passkey.unlock)
      .map((passkey) => passkey.credentialId);
    if (unlocking.length === 0) {
      throw new KeysError(
        "invalid",
        "None of your passkeys can unlock your notes yet. Use another way, then add a passkey in Settings.",
      );
    }
    return this.unlockWithTouch(await this.passkeys.touch(unlocking));
  }

  /** The account's passkeys, newest first; one that unlocks is `verified` only if the account certified it. */
  async passkeyList(): Promise<AccountPasskey[]> {
    const identity = this.requireUnlocked();
    const published = this.core.publicKeys(identity.accountSecret);
    const { passkeys } = await this.client.passkeys();
    return passkeys
      .map((passkey) => ({
        id: passkey.id,
        name: passkey.name?.trim() || null,
        added_at: passkey.createdAt ?? new Date().toISOString(),
        last_used_at: passkey.unlock?.lastUsedAt ?? null,
        unlocks: passkey.unlock !== null,
        verified:
          !passkey.unlock ||
          this.certifiedPasskey(passkey.unlock.certificate, passkey.credentialId, published),
      }))
      .sort((a, b) => b.added_at.localeCompare(a.added_at));
  }

  /** Adds a passkey that signs in and unlocks: registers it, then seals the bundle to its key. */
  async addPasskey(): Promise<AccountPasskey[]> {
    const identity = this.requireUnlocked();
    const touch = await this.passkeys.register();
    try {
      await allowPasskey(this.core, this.client, {
        accountId: this.accountId,
        bundle: identity.bundle,
        ...touch,
      });
    } finally {
      wipe(touch.prf);
    }
    return this.passkeyList();
  }

  /** Removes a passkey. One that unlocked has the account's keys changed by a desktop device next. */
  async removePasskey(id: string): Promise<AccountPasskey[]> {
    await this.client.removePasskey(id);
    return this.passkeyList();
  }

  /** Opens the bundle sealed to a touched passkey and registers this browser with it. */
  private async unlockWithTouch(touch: {
    credentialId: string;
    prf: Uint8Array;
  }): Promise<EncryptionStatus> {
    const pinned = this.pinned;
    if (!pinned) throw new KeysError("unavailable", UNVERIFIED);
    let bundle: Uint8Array;
    try {
      const { wrap } = await this.client.passkeyWrap(touch.credentialId);
      bundle = this.core.passkeyOpen(
        touch.prf,
        this.accountId,
        fromBase64Url(wrap),
        pinned,
        this.pinnedGeneration,
      );
    } catch (error) {
      if (error instanceof ServerError && error.status === 404) {
        throw new KeysError(
          "invalid",
          "That passkey can't unlock your notes yet. Use another way, then add it in Settings.",
        );
      }
      if (error instanceof CoreError) throw new KeysError("unavailable", UNVERIFIED);
      throw error;
    } finally {
      wipe(touch.prf);
    }
    await this.registerSelfCertified(bundle);
    return this.status;
  }

  /** Whether the account's key certified this passkey's key. */
  private certifiedPasskey(
    certificate: string,
    credentialId: string,
    published: PublicKeys,
  ): boolean {
    try {
      this.core.passkeyVerify(fromBase64Url(certificate), this.accountId, credentialId, published);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Finishes unlocking with a bundle this browser opened itself (the recovery key, or a passkey):
   * certifies new keys for it with the account key and registers it, then unlocks.
   */
  private async registerSelfCertified(bundle: Uint8Array): Promise<void> {
    const { accountSecret } = this.core.bundleOpen(bundle);
    const device = this.core.deviceNew();
    const deviceId = newId();
    const certifiedAtMs = Date.now();
    const certificate = this.core.certify(
      accountSecret,
      this.accountId,
      deviceId,
      device,
      certifiedAtMs,
    );
    try {
      await this.client.registerRecovered({
        ...this.introduce(deviceId, device),
        certificate: toBase64Url(certificate),
        certifiedAtMs,
      });
    } catch (error) {
      wipe(device.secret, accountSecret, bundle);
      throw error;
    }
    wipe(accountSecret);
    await this.unlock(this.identityFrom(deviceId, device.secret, bundle));
    await this.adoptPassword();
  }

  // ---------- Devices ---------- //

  /** The account's devices, this browser first, each marked by whether it's current. */
  async devices(): Promise<AccountDevice[]> {
    const directory = await this.directory();
    const { current } = await this.trustedIn(directory);
    const own = this.identity?.deviceId;
    const devices = directory.devices.map((device) => ({
      id: device.id,
      name: device.name,
      platform: device.platform,
      added_at: device.createdAt ?? new Date(device.certifiedAtMs).toISOString(),
      last_seen_at: device.lastSeenAt ?? device.createdAt ?? new Date().toISOString(),
      this_device: device.id === own,
      verified: current.has(device.id),
    }));
    return devices.sort((a, b) => Number(b.this_device) - Number(a.this_device));
  }

  /** The account's public keys at every generation (oldest first), as last checked. */
  generations(): PublicKeys[] {
    return this.history;
  }

  /** The account's devices whose certificates verify, for checking who wrote what. */
  async trustedDevices(): Promise<TrustedDevices> {
    return this.trustedIn(await this.directory());
  }

  /**
   * The key directory, once this browser has caught up with it. When it lists the account at a
   * generation newer than this browser followed (another device removed one, crypto.md §15), the
   * key check runs again: it follows the signed statements, opens the bundle sealed to this
   * browser and swaps in the new identity. When that needs the person (to unlock again, or the
   * change didn't verify), the status says so and this throws.
   */
  private async directory(): Promise<KeyStatusWire> {
    const directory = await this.client.keyStatus();
    if ((directory.account?.generation ?? 0) < this.history.length) return directory;
    const status = await this.check();
    if (status.type !== "ready") throw new KeysError("unavailable", problemOf(status));
    return this.client.keyStatus();
  }

  /**
   * A directory's devices whose certificates verify under the generation they name. A device is
   * current only with a certificate of the account's current generation, when no device of the
   * account signed its removal and this browser never saw it removed (crypto.md §15, §21). Every
   * other one counts as removed, whatever the server says: what it wrote before still opens.
   */
  private async trustedIn(directory: KeyStatusWire): Promise<TrustedDevices> {
    await this.rememberRemoved([...this.signedRemovals(directory)]);
    const generation = directory.account?.generation ?? 0;
    const trusted = (device: ListedDeviceWire) => ({ ...listedKeys(device), name: device.name });
    const removed = new Map(
      directory.removedDevices
        .filter((device) => this.verifies(device))
        .map((device) => [device.id, trusted(device)]),
    );
    const current = new Map<string, PublicKeys & { name: string }>();
    for (const device of directory.devices) {
      if (!this.verifies(device)) continue;
      if ((device.generation ?? 0) === generation && !this.removed.has(device.id))
        current.set(device.id, trusted(device));
      else if (!removed.has(device.id)) removed.set(device.id, trusted(device));
    }
    return { current, removed };
  }

  /**
   * The devices a directory lists as removed whose removal a device of the account signed
   * (crypto.md §21): the statement verifies under the signer's certified key, and the signer's
   * certificate is of a generation no older than the removed device's, so a device removed earlier
   * can't sign away one that joined or stayed after it. The server can't remove anyone on its own.
   */
  private signedRemovals(directory: KeyStatusWire): Set<string> {
    // Every listed device whose certificate verifies, with its newest generation
    const certified = new Map<string, { signPk: Uint8Array; generation: number }>();
    for (const device of [...directory.devices, ...directory.removedDevices]) {
      const generation = device.generation ?? 0;
      if ((certified.get(device.id)?.generation ?? -1) >= generation || !this.verifies(device))
        continue;
      certified.set(device.id, { signPk: fromBase64Url(device.signPk), generation });
    }

    // Each removal whose signer could remove that device and signed it
    const signed = new Set<string>();
    for (const device of directory.removedDevices) {
      const removal = device.removal;
      const target = certified.get(device.id);
      const signer = removal ? certified.get(removal.deviceId) : undefined;
      if (!removal || !target || !signer || signer.generation < target.generation) continue;
      const verified = this.core.verifyRemoval({
        accountId: this.accountId,
        removedId: device.id,
        signerId: removal.deviceId,
        signedAtMs: removal.atMs,
        signature: fromBase64Url(removal.signature),
        signerSignPk: signer.signPk,
      });
      if (verified) signed.add(device.id);
    }
    return signed;
  }

  /** Remembers devices the account removed, keeping them in the vault when any is new. */
  private async rememberRemoved(ids: string[]): Promise<void> {
    const fresh = ids.filter((id) => !this.removed.has(id));
    if (!fresh.length) return;
    for (const id of fresh) this.removed.add(id);
    const stored: StoredRemoved = { accountId: this.accountId, ids: [...this.removed] };
    await this.vault.write([["keys:removed", stored]]);
  }

  /**
   * Removes this browser from the account (which also ends its session). Other devices are removed
   * from Cilica on a computer, which then changes the personal space key.
   */
  async removeThisBrowser(): Promise<void> {
    const identity = this.identity;
    if (identity)
      await this.client.removeDevice(identity.deviceId, this.removal(identity, identity.deviceId));
    this.lockDown();
  }

  /**
   * Signs the removal of devices this browser remembers as removed from before removals were
   * signed (crypto.md §21), so the account's other devices believe them too. Only devices in this
   * browser's own record (which takes in only removals a device of the account signed, or ones it
   * saw before statements existed) that the server lists as removed without a statement: never one
   * it lists as current, never this browser, and never on the server's word alone. One that fails
   * waits for the next check.
   */
  private async signOldRemovals(identity: Identity, directory: KeyStatusWire): Promise<void> {
    const current = new Set(directory.devices.map((device) => device.id));
    const unsigned = directory.removedDevices.filter(
      (device) =>
        !device.removal &&
        this.removed.has(device.id) &&
        device.id !== identity.deviceId &&
        !current.has(device.id),
    );
    for (const device of unsigned) {
      try {
        await this.client.removeDevice(device.id, this.removal(identity, device.id));
      } catch (error) {
        if (sessionEnded(error)) throw error;
      }
    }
  }

  /** This browser's signed statement that it removed `removedId` (crypto.md §21). */
  private removal(identity: Identity, removedId: string): RemovalWire {
    const atMs = Date.now();
    const signature = this.core.removalSign({
      deviceSecret: identity.deviceSecret,
      deviceId: identity.deviceId,
      accountId: this.accountId,
      removedId,
      signedAtMs: atMs,
    });
    return { atMs, signature: toBase64Url(signature) };
  }

  // ---------- Space keys ---------- //

  /**
   * The personal space and its key at the current epoch, opened from its grant when it moved on.
   * A new epoch often comes with new account keys, which this browser follows first.
   */
  personalKeys(): Promise<SpaceKeys> {
    return this.openPersonal(() => this.directory());
  }

  /** `personalKeys`, asking `directory` for the key directory only when the epoch moved on. */
  private async openPersonal(directory: () => Promise<KeyStatusWire>): Promise<SpaceKeys> {
    if (!this.identity) throw new KeysError("unavailable", "This browser isn't unlocked yet.");
    const { spaces } = await this.client.spaces();
    const personal = spaces.find(
      (space) => space.kind === PERSONAL && space.ownerId === this.accountId,
    );
    if (!personal || personal.epoch !== personal.currentEpoch)
      throw new KeysError("unavailable", UNVERIFIED);
    const kept = () =>
      this.space?.spaceId === personal.spaceId && this.space.epoch === personal.currentEpoch
        ? this.space
        : null;
    const known = kept();
    if (known) return known;

    // The grant must come from a current device the account certified, as owner. Following new
    // account keys may have opened it already
    const trusted = await this.trustedIn(await directory());
    const followed = kept();
    if (followed) return followed;
    const identity = this.identity;
    if (!identity) throw new KeysError("unavailable", "This browser isn't unlocked yet.");
    const granter = trusted.current.get(personal.grantedBy);
    if (!granter) throw new KeysError("unavailable", UNVERIFIED);
    let opened: { key: Uint8Array; role: number };
    try {
      opened = this.core.openGrant({
        accountSecret: identity.accountSecret,
        memberAccountId: this.accountId,
        grant: grantBytes(personal, this.accountId),
        granter,
        spaceId: personal.spaceId,
        epoch: personal.epoch,
      });
    } catch {
      throw new KeysError("unavailable", UNVERIFIED);
    }
    if (opened.role !== OWNER) throw new KeysError("unavailable", UNVERIFIED);

    // Keep it with the keys already known for older epochs
    const keys = new Map(this.space?.spaceId === personal.spaceId ? this.space.keys : []);
    keys.set(personal.epoch, opened.key);
    this.space = { spaceId: personal.spaceId, epoch: personal.epoch, keys };
    await this.saveSpace();
    return this.space;
  }

  /** The key for an older epoch of the personal space, walking its chain back. `null` if unknown. */
  async epochKey(epoch: number): Promise<Uint8Array | null> {
    const space = this.space;
    if (!space) return null;
    const known = space.keys.get(epoch);
    if (known) return known;
    if (epoch > space.epoch) return null;
    const { chain } = await this.client.chain(space.spaceId);
    const links = new Map(chain.map((link) => [link.epoch, fromBase64Url(link.wrappedPrevious)]));
    for (let at = space.epoch; at > epoch; at -= 1) {
      const key = space.keys.get(at);
      const link = links.get(at);
      if (!key || !link) return null;
      if (!space.keys.has(at - 1)) {
        try {
          space.keys.set(at - 1, this.core.openChain(key, space.spaceId, at, link));
        } catch {
          return null;
        }
      }
    }
    await this.saveSpace();
    return space.keys.get(epoch) ?? null;
  }

  // ---------- Locking ---------- //

  /** Forgets every key in memory (the caller wipes the vault). */
  lockDown(): void {
    this.forgetPassword();
    if (this.identity) wipeIdentity(this.identity);
    for (const key of this.space?.keys.values() ?? []) wipe(key);
    this.identity = null;
    this.space = null;
    this.client.deviceId = null;
    this.set({ type: "off" });
  }

  // ---------- Helpers ---------- //

  /** Keeps a freshly unlocked identity and becomes ready. */
  private async unlock(identity: Identity): Promise<void> {
    this.identity = identity;
    this.space = null;
    this.recoveryUnsaved = false;
    await this.saveIdentity(identity);
    this.client.deviceId = identity.deviceId;
    try {
      await this.personalKeys();
      this.set(this.ready());
    } catch (error) {
      this.set({ type: "unavailable", problem: messageOf(error) });
    }
  }

  /** Locked, with the ways in this account has and why the last attempt didn't work. */
  private locked(problem: string | null): EncryptionStatus {
    return {
      type: "needs_unlock",
      has_recovery_key: this.ways.recoveryKey,
      has_passkey: this.ways.passkey,
      has_password: this.ways.password,
      problem,
    };
  }

  /** Ready, saying whether a recovery key made here still has to be confirmed as saved. */
  private ready(): EncryptionStatus {
    return {
      type: "ready",
      recovery_key_saved: !this.recoveryUnsaved,
      password_unlock: this.passwordUnlock,
    };
  }

  /** Keeps whether a recovery key made here is unsaved, and says so while ready. */
  private async setRecoveryUnsaved(unsaved: boolean): Promise<void> {
    this.recoveryUnsaved = unsaved;
    await this.vault.write([["keys:recovery-unsaved", unsaved]]);
    if (this.status.type === "ready") this.set(this.ready());
  }

  /**
   * Keeps this browser's identity, dropping the space keys of an earlier one unless `sameDevice`
   * (a new bundle for the same browser keeps them).
   */
  private async saveIdentity(identity: Identity, fresh = true): Promise<void> {
    const stored: StoredIdentity = {
      accountId: identity.accountId,
      deviceId: identity.deviceId,
      deviceSecret: toBase64Url(identity.deviceSecret),
      bundle: toBase64Url(identity.bundle),
    };
    await this.vault.write([
      ["keys:identity", stored],
      ...(fresh ? ([["keys:space", null]] as [string, unknown][]) : []),
      ["keys:recovery-unsaved", this.recoveryUnsaved],
    ]);
  }

  /** An identity from a device's keys and the bundle it holds. */
  private identityFrom(deviceId: string, deviceSecret: Uint8Array, bundle: Uint8Array): Identity {
    const parts = this.core.bundleOpen(bundle);
    return {
      accountId: this.accountId,
      deviceId,
      deviceSecret,
      bundle,
      generation: parts.generation,
      accountSecret: parts.accountSecret,
      recordKey: parts.recordKey,
    };
  }

  /** Follows the account's rotation statements from the pinned keys, or `null` when they don't verify. */
  private followFromPin(rotations: { statement: Uint8Array }[]) {
    if (!this.pinned) return null;
    try {
      return this.core.followRotations(
        this.accountId,
        this.pinned,
        this.pinnedGeneration,
        rotations.map((rotation) => rotation.statement),
      );
    } catch {
      return null;
    }
  }

  /**
   * After the account moved to new keys, collects the bundle another device sealed to this
   * browser, checks it holds the keys this browser followed to, keeps it and tells the server.
   * Returns what to tell the person when there's none for it (it was removed, or missed it).
   */
  private async collectHandoff(identity: Identity, generation: number): Promise<string | null> {
    const { handoff } = await this.client.handoff();
    const expected = handoff ? this.history[handoff.generation] : undefined;
    if (!handoff || !expected || handoff.generation <= identity.generation) return MISSED_KEYS;
    let bundle: Uint8Array;
    try {
      bundle = this.core.openBundle({
        deviceSecret: identity.deviceSecret,
        accountId: identity.accountId,
        deviceId: identity.deviceId,
        sealed: fromBase64Url(handoff.sealed),
        expected,
        generation: handoff.generation,
      });
    } catch {
      throw new KeysError("unavailable", UNVERIFIED);
    }
    const next = this.identityFrom(identity.deviceId, identity.deviceSecret, bundle);
    if (next.generation !== generation) return MISSED_KEYS;
    wipe(identity.accountSecret, identity.bundle);
    this.identity = next;
    await this.saveIdentity(next, false);
    await this.client.collectedHandoff(handoff.generation);
    return null;
  }

  /**
   * Reads the pin, identity, space keys and removed devices kept for this account. Another
   * account's are wiped.
   */
  private async loadStored(): Promise<void> {
    const [pin, stored, space, unsaved, removed] = await Promise.all([
      this.vault.get<StoredPin>("keys:pin"),
      this.vault.get<StoredIdentity>("keys:identity"),
      this.vault.get<StoredSpace>("keys:space"),
      this.vault.get<boolean>("keys:recovery-unsaved"),
      this.vault.get<StoredRemoved>("keys:removed"),
    ]);
    this.recoveryUnsaved = unsaved === true;
    this.removed = new Set(removed?.accountId === this.accountId ? removed.ids : []);
    this.pinned =
      pin?.accountId === this.accountId
        ? { signPk: fromBase64Url(pin.signPk), encPk: fromBase64Url(pin.encPk) }
        : null;
    this.pinnedGeneration = pin?.accountId === this.accountId ? (pin.generation ?? 0) : 0;
    const bundle =
      stored?.bundle !== undefined
        ? fromBase64Url(stored.bundle)
        : stored?.accountSecret !== undefined
          ? this.core.bundleFirst(this.accountId, fromBase64Url(stored.accountSecret))
          : null;
    if (stored && stored.accountId === this.accountId && bundle) {
      this.identity = this.identityFrom(
        stored.deviceId,
        fromBase64Url(stored.deviceSecret),
        bundle,
      );
      this.space = space
        ? {
            spaceId: space.spaceId,
            epoch: space.epoch,
            keys: new Map(
              Object.entries(space.keys).map(([epoch, key]) => [Number(epoch), fromBase64Url(key)]),
            ),
          }
        : null;
      this.client.deviceId = stored.deviceId;
    } else {
      this.identity = null;
      this.space = null;
    }
  }

  /** Pins the account's public keys on first sight, or moves the pin on after a verified rotation. */
  private async pin(keys: PublicKeys, generation: number): Promise<void> {
    this.pinned = keys;
    this.pinnedGeneration = generation;
    const stored: StoredPin = {
      accountId: this.accountId,
      signPk: toBase64Url(keys.signPk),
      encPk: toBase64Url(keys.encPk),
      generation,
    };
    await this.vault.write([["keys:pin", stored]]);
  }

  /** Keeps the personal space's keys. */
  private async saveSpace(): Promise<void> {
    const space = this.space;
    if (!space) return;
    const stored: StoredSpace = {
      spaceId: space.spaceId,
      epoch: space.epoch,
      keys: Object.fromEntries(
        [...space.keys].map(([epoch, key]) => [String(epoch), toBase64Url(key)]),
      ),
    };
    await this.vault.write([["keys:space", stored]]);
  }

  /** Forgets this browser's identity (it's no use any more), keeping the pin. */
  private async forgetIdentity(): Promise<void> {
    if (this.identity) wipeIdentity(this.identity);
    this.identity = null;
    this.space = null;
    this.client.deviceId = null;
    this.recoveryUnsaved = false;
    await this.vault.write([
      ["keys:identity", null],
      ["keys:space", null],
      ["keys:recovery-unsaved", null],
    ]);
  }

  /** Makes sure this session is bound to the registered device, re-binding it if not (§12). */
  private async bind(identity: Identity): Promise<void> {
    this.client.deviceId = identity.deviceId;
    try {
      await this.client.spaces();
      return;
    } catch (error) {
      if (!(error instanceof ServerError) || error.status !== 403) throw error;
    }
    const { challenge } = await this.client.rebindChallenge(identity.deviceId);
    const signature = this.core.rebind(
      identity.deviceSecret,
      identity.deviceId,
      fromBase64Url(challenge),
    );
    await this.client.rebind(identity.deviceId, challenge, toBase64Url(signature));
  }

  /** Whether a listed device's certificate verifies under the account's keys of the generation it names. */
  private verifies(device: ListedDeviceWire): boolean {
    const keys = this.history[device.generation ?? 0] ?? (device.generation ? null : this.pinned);
    if (!keys) return false;
    try {
      return this.core.verifyCertificate({
        accountId: this.accountId,
        deviceId: device.id,
        keys: listedKeys(device),
        certifiedAtMs: device.certifiedAtMs,
        certificate: fromBase64Url(device.certificate),
        pinned: keys,
      });
    } catch {
      return false;
    }
  }

  /**
   * The keys seen before are gone. When the account started over, that's said, and the person
   * continues with `startFresh`; otherwise the keys changed underneath this browser.
   */
  private goneOrChanged(startedOverAt: string | null | undefined): EncryptionStatus {
    if (!startedOverAt) return this.keysChanged();
    this.client.deviceId = null;
    return this.set({
      type: "started_over",
      server_name: this.serverName,
      at: startedOverAt,
    });
  }

  /** The server's keys for the account aren't the pinned ones: stop using them. */
  private keysChanged(): EncryptionStatus {
    this.client.deviceId = null;
    return this.set({ type: "keys_changed", server_name: this.serverName });
  }

  /** This browser as it introduces itself to the account. */
  private introduce(id: string, keys: PublicKeys) {
    return {
      id,
      name: this.deviceName,
      platform: "web" as const,
      signPk: toBase64Url(keys.signPk),
      encPk: toBase64Url(keys.encPk),
    };
  }

  /** Changes the status and tells the listeners. */
  private set(status: EncryptionStatus): EncryptionStatus {
    this.status = status;
    for (const listener of [...this.listeners]) listener(status);
    return status;
  }
}

// ---------- Helpers ---------- //

const MISSED_KEYS =
  "Your account moved to new keys and none were left for this browser. Unlock it again with your password, a passkey or your recovery key.";
const WRONG_PASSWORD = "That password isn't right. Check it and try again.";
const SIGNED_OUT = "You've been signed out. Sign in again to keep going.";

/**
 * A name for the line of account keys `identity` belongs to: the same through rotations and for
 * every device, different once the account starts over. The synced copy is kept under it, so it
 * outlives this browser registering again as a new device. Derived one way from the record-id key
 * (crypto.md §14).
 */
export function lineageOf(core: WebCore, identity: Identity): string {
  return core.recordIdKey(identity.recordKey, "sync", "lineage");
}

/** Wipes an identity's secrets from memory. */
function wipeIdentity(identity: Identity): void {
  wipe(identity.deviceSecret, identity.accountSecret, identity.bundle, identity.recordKey);
}

/** What to say when the server's keys for the account changed. */
function keysChangedMessage(server: string): string {
  return `The encryption keys ${server} gave for your account don't match the ones this browser saw before, so Cilica stopped using them. Ask whoever runs the server what changed.`;
}

/** A listed device's public keys. */
function listedKeys(device: { signPk: string; encPk: string }): PublicKeys {
  return {
    signPk: fromBase64Url(device.signPk),
    encPk: fromBase64Url(device.encPk),
  };
}

/** The encoded grant (crypto.md §4) for a space's newest grant, as the server lists it. */
function grantBytes(space: SpaceWire, member: string): Uint8Array {
  return concat(
    uuidBytes(space.spaceId),
    be32(space.epoch),
    uuidBytes(member),
    Uint8Array.of(space.role),
    uuidBytes(space.grantedBy),
    fromBase64Url(space.wrapped),
    fromBase64Url(space.signature),
  );
}

/** Byte equality of two key pairs. */
function samePair(a: PublicKeys, b: PublicKeys): boolean {
  return sameBytes(a.signPk, b.signPk) && sameBytes(a.encPk, b.encPk);
}

/** Whether a request failed because the server ended this browser's session. */
function sessionEnded(error: unknown): boolean {
  return error instanceof ServerError && error.sessionEnded;
}

/** What to tell the person when a status that isn't `ready` stops a step. */
function problemOf(status: EncryptionStatus): string {
  switch (status.type) {
    case "needs_unlock":
      return status.problem ?? KEYS_MOVED_ON;
    case "unavailable":
      return status.problem;
    case "keys_changed":
      return keysChangedMessage(status.server_name);
    default:
      return KEYS_MOVED_ON;
  }
}

const KEYS_MOVED_ON =
  "Your account moved to new keys, and this browser needs you to unlock it again before it can sync.";

/** A message for people from anything a step threw. */
export function messageOf(error: unknown): string {
  if (error instanceof ServerError || error instanceof KeysError) return error.message;
  return "Something went wrong while unlocking this browser. Reload the page and try again.";
}
