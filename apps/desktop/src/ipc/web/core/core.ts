/**
 * The web editor's core: `crates/web` compiled to WebAssembly (`bun run web-core`), the same
 * encryption (docs/sync/crypto.md) and Markdown (`cilica-notedoc`) the desktop app runs natively.
 *
 * `WebCore` gives each operation a typed method. Requests and replies use the framing in
 * `crates/web/src/abi.rs`; nothing is kept in the module between calls, so every key the backend
 * holds lives in `KeyVault` and is passed in per call.
 */
import { be32, be64, bytesUuid, concat, fromUtf8, readBe32, utf8, uuidBytes } from "../bytes";

/** What the generated glue (`wasm/cilica_web.js`) exports. */
export interface CoreGlue {
  default(input?: { module_or_path?: unknown }): Promise<unknown>;
  initSync(input: { module: BufferSource }): unknown;
  call(request: Uint8Array): Uint8Array;
}

/** A refused operation. `code` is one of `crates/web/src/abi.rs`'s codes, such as `envelope`. */
export class CoreError extends Error {
  constructor(readonly code: string) {
    super(`The web core refused the request (${code}).`);
    this.name = "CoreError";
  }
}

/** What an envelope carries (crypto.md §7). */
export const Kind = { DocumentUpdate: 1, DocumentSnapshot: 2, Record: 3, Presence: 4 } as const;
export type Kind = (typeof Kind)[keyof typeof Kind];

/** A signing and an encryption public key, 32 bytes each. */
/** Which way a relayed bundle travels: `1` unlocks a new device, `2` adds a passkey. */
export const RelayPurpose = { Unlock: 1, AddPasskey: 2 } as const;
export type RelayPurpose = (typeof RelayPurpose)[keyof typeof RelayPurpose];

export interface PublicKeys {
  signPk: Uint8Array;
  encPk: Uint8Array;
}

/** An envelope's claimed header, for routing. Trusted only once `open` succeeds. */
export interface EnvelopeHeader {
  kind: number;
  spaceId: string;
  epoch: number;
  objectId: string;
  authorDeviceId: string;
}

/** What an account bundle holds (crypto.md §15). */
export interface Bundle {
  generation: number;
  /** The account keys of this generation, `sign_seed || enc_secret`. */
  accountSecret: Uint8Array;
  /** The key record ids derive from, the same at every generation. */
  recordKey: Uint8Array;
  /** The bundle knows the recovery key's public half, so it can wrap for recovery again. */
  knowsRecovery: boolean;
}

/** What the server lists about a shared space, for the core to verify (crypto.md §17). */
export interface RosterInput {
  spaceId: string;
  /**
   * Account keys this browser already trusts (its own account's, its contacts', a space's owners'):
   * someone whose keys don't reach their pin counts for nothing.
   */
  pins: ({ accountId: string } & PublicKeys)[];
  people: {
    accountId: string;
    keys: {
      signPk: Uint8Array;
      encPk: Uint8Array;
      generation: number;
      rotations: { statement: Uint8Array; previous: Uint8Array }[];
    };
    devices: {
      id: string;
      signPk: Uint8Array;
      encPk: Uint8Array;
      certifiedAtMs: number;
      /** The certificate's 64-byte signature. */
      certificate: Uint8Array;
      generation: number;
      /** Another device's signed statement that it removed this one (crypto.md §21), if any. */
      removal: { deviceId: string; atMs: number; signature: Uint8Array } | null;
    }[];
  }[];
  /** Encoded grants (crypto.md §4). */
  grants: Uint8Array[];
  links: { id: string; certificates: Uint8Array[] }[];
  /** Encoded guest certificates. */
  guests: Uint8Array[];
}

/** Someone the server lists as waiting for a space's key at its current epoch (crypto.md §19). */
export interface WaitingInput {
  epoch: number;
  accountId: string;
  /** The role the server lists. */
  role: number;
  /** Their latest removal or role change this browser knows of, in Unix milliseconds. */
  notBeforeMs: number;
  /** This browser removed them after their latest grant, so only a statement signed since counts. */
  removed: boolean;
  /** The owner's device's statement, with the email it was signed for, when the server kept one. */
  added: { email: string; deviceId: string; atMs: number; signature: Uint8Array } | null;
}

/** Someone the roster vouched for. */
export interface RosterAuthor {
  signPk: Uint8Array;
  /** The account a device belongs to, `null` for a link's guest. */
  accountId: string | null;
  /** The link a guest came through. */
  linkId: string | null;
  /** Epochs a device may write content at. */
  epochs: Set<number>;
  /** A guest whose link lets it edit. */
  guestWrites: boolean;
}

/**
 * A shared space's roster as the core verified it: who owned each epoch, each account's role at
 * each epoch, and who may sign content or presence. Answers the questions `cilica_crypto::Roster`
 * answers, from the core's own answers.
 */
export class VerifiedRoster {
  constructor(
    readonly owners: Map<number, string>,
    private readonly roles: Map<string, number>,
    readonly authors: Map<string, RosterAuthor>,
  ) {}

  /** Reads the core's reply: owners, roles, then one value per author. */
  static decode(values: Uint8Array[]): VerifiedRoster {
    const [owners, roles, ...authors] = values;
    if (!owners || !roles) throw new CoreError("empty_reply");
    const byEpoch = new Map<number, string>();
    for (let at = 0; at + 20 <= owners.length; at += 20) {
      byEpoch.set(readBe32(owners.slice(at, at + 4)), bytesUuid(owners.slice(at + 4, at + 20)));
    }
    const roleMap = new Map<string, number>();
    for (let at = 0; at + 21 <= roles.length; at += 21) {
      const account = bytesUuid(roles.slice(at, at + 16));
      roleMap.set(`${account}/${readBe32(roles.slice(at + 16, at + 20))}`, roles[at + 20] ?? 0);
    }
    const authorMap = new Map<string, RosterAuthor>();
    for (const value of authors) {
      const id = bytesUuid(value.slice(0, 16));
      const guest = value[48] === 1;
      const other = bytesUuid(value.slice(49, 65));
      const epochs = new Set<number>();
      if (!guest) {
        for (let at = 66; at + 4 <= value.length; at += 4)
          epochs.add(readBe32(value.slice(at, at + 4)));
      }
      authorMap.set(id, {
        signPk: value.slice(16, 48),
        accountId: guest ? null : other,
        linkId: guest ? other : null,
        epochs,
        guestWrites: guest && value[65] === 1,
      });
    }
    return new VerifiedRoster(byEpoch, roleMap, authorMap);
  }

  /** The owner at an epoch. */
  owner(epoch: number): string | null {
    return this.owners.get(epoch) ?? null;
  }

  /** An account's verified role at an epoch (1 viewer, 2 editor, 3 owner). */
  role(accountId: string, epoch: number): number | null {
    return this.roles.get(`${accountId}/${epoch}`) ?? null;
  }

  /** The latest epoch at which an account held a verified grant (`Roster::last_grant`). */
  lastGrant(accountId: string): number | null {
    let latest: number | null = null;
    for (const key of this.roles.keys()) {
      const [account, at] = key.split("/");
      if (account === accountId && (latest === null || Number(at) > latest)) latest = Number(at);
    }
    return latest;
  }

  /**
   * When an account holds no verified grant at `epoch` but held one before, the latest epoch it
   * did (`Roster::dropped_after`): removed, left, or waiting again after its keys changed.
   */
  droppedAfter(accountId: string, epoch: number): number | null {
    return this.role(accountId, epoch) === null ? this.lastGrant(accountId) : null;
  }

  /** The key to check content (kinds 1–3) at `epoch` against, when `author` may write it. */
  writer(author: string, epoch: number): Uint8Array | null {
    const entry = this.authors.get(author);
    if (!entry) return null;
    const allowed = entry.accountId ? entry.epochs.has(epoch) : entry.guestWrites;
    return allowed ? entry.signPk : null;
  }

  /** The key to check presence against: anyone in the roster. */
  present(author: string): RosterAuthor | null {
    return this.authors.get(author) ?? null;
  }
}

/** The `roster` operation's arguments for what the server listed (`RosterInput::read`). */
function rosterArgs(input: RosterInput): Uint8Array[] {
  const args: Uint8Array[] = [uuidBytes(input.spaceId), be32(input.pins.length)];
  for (const pin of input.pins) args.push(uuidBytes(pin.accountId), pin.signPk, pin.encPk);
  args.push(be32(input.people.length));
  for (const person of input.people) {
    args.push(
      uuidBytes(person.accountId),
      person.keys.signPk,
      person.keys.encPk,
      be32(person.keys.generation),
      be32(person.keys.rotations.length),
      ...person.keys.rotations.flatMap((rotation) => [rotation.statement, rotation.previous]),
      be32(person.devices.length),
    );
    for (const device of person.devices) {
      args.push(
        uuidBytes(device.id),
        device.signPk,
        device.encPk,
        be64(device.certifiedAtMs),
        device.certificate,
        be32(device.generation),
        ...(device.removal
          ? [
              Uint8Array.of(1),
              uuidBytes(device.removal.deviceId),
              be64(device.removal.atMs),
              device.removal.signature,
            ]
          : [Uint8Array.of(0)]),
      );
    }
  }
  args.push(be32(input.grants.length), ...input.grants, be32(input.links.length));
  for (const link of input.links) {
    args.push(uuidBytes(link.id), be32(link.certificates.length), ...link.certificates);
  }
  args.push(be32(input.guests.length), ...input.guests);
  return args;
}

// ---------- Framing ---------- //

/** `op_len(u8) || op || count(u16) || count × (len(u32) || bytes)`. */
export function encodeRequest(op: string, args: Uint8Array[]): Uint8Array {
  const name = utf8(op);
  const count = new Uint8Array(2);
  new DataView(count.buffer).setUint16(0, args.length);
  return concat(
    Uint8Array.of(name.length),
    name,
    count,
    ...args.flatMap((arg) => [be32(arg.length), arg]),
  );
}

/** Splits a reply into its values, or throws its error code as a `CoreError`. */
export function decodeReply(reply: Uint8Array): Uint8Array[] {
  const view = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
  const values: Uint8Array[] = [];
  let at = 3;
  for (let i = 0; i < view.getUint16(1); i += 1) {
    const len = view.getUint32(at);
    values.push(reply.slice(at + 4, at + 4 + len));
    at += 4 + len;
  }
  if (reply[0] !== 0) throw new CoreError(values[0] ? fromUtf8(values[0]) : "unknown");
  return values;
}

// ---------- Operations ---------- //

/** The operations, typed. Every byte array passed in may be wiped by the caller afterwards. */
export class WebCore {
  constructor(private readonly glue: Pick<CoreGlue, "call">) {}

  /** Runs one operation and returns its values. */
  private run(op: string, ...args: Uint8Array[]): Uint8Array[] {
    const request = encodeRequest(op, args);
    try {
      return decodeReply(this.glue.call(request));
    } finally {
      request.fill(0);
    }
  }

  /** The first value of an operation that returns exactly one. */
  private one(op: string, ...args: Uint8Array[]): Uint8Array {
    const [value] = this.run(op, ...args);
    if (!value) throw new CoreError("empty_reply");
    return value;
  }

  // Device keys and joining

  /** New keys for this browser: the 64-byte secret and its public keys. */
  deviceNew(): { secret: Uint8Array } & PublicKeys {
    const [secret, signPk, encPk] = this.run("device_new");
    if (!secret || !signPk || !encPk) throw new CoreError("empty_reply");
    return { secret, signPk, encPk };
  }

  /**
   * Everything an account's first device makes: the account's bundle (generation 0, knowing the
   * recovery key) and public keys, this device's keys and certificate, the recovery key and its v2
   * wrap, and the personal space's epoch-0 key granted to the account as owner.
   */
  setUp(input: { accountId: string; deviceId: string; certifiedAtMs: number; spaceId: string }) {
    const values = this.run(
      "set_up",
      uuidBytes(input.accountId),
      uuidBytes(input.deviceId),
      be64(input.certifiedAtMs),
      uuidBytes(input.spaceId),
    );
    const [
      bundle,
      signPk,
      encPk,
      device,
      deviceSign,
      deviceEnc,
      certificate,
      code,
      wrap,
      spaceKey,
      wrapped,
      signature,
    ] = values;
    if (
      !bundle ||
      !signPk ||
      !encPk ||
      !device ||
      !deviceSign ||
      !deviceEnc ||
      !certificate ||
      !code ||
      !wrap ||
      !spaceKey ||
      !wrapped ||
      !signature
    ) {
      throw new CoreError("empty_reply");
    }
    return {
      bundle,
      account: { signPk, encPk },
      deviceSecret: device,
      device: { signPk: deviceSign, encPk: deviceEnc },
      certificate,
      recoveryCode: fromUtf8(code),
      recoveryWrap: wrap,
      spaceKey,
      grant: { wrapped, signature },
    };
  }

  /** A new recovery key, the bundle wrapped by it (v2), and the bundle that now knows it. */
  newRecovery(
    bundle: Uint8Array,
    accountId: string,
  ): { code: string; wrap: Uint8Array; bundle: Uint8Array } {
    const [code, wrap, next] = this.run("new_recovery", bundle, uuidBytes(accountId));
    if (!code || !wrap || !next) throw new CoreError("empty_reply");
    return { code: fromUtf8(code), wrap, bundle: next };
  }

  /** The public keys of a 64-byte device or account secret. */
  publicKeys(secret: Uint8Array): PublicKeys {
    const [signPk, encPk] = this.run("public_keys", secret);
    if (!signPk || !encPk) throw new CoreError("empty_reply");
    return { signPk, encPk };
  }

  /**
   * Opens the recovery wrap (v1 or v2) and returns the bundle, which knows the recovery key. Fails
   * with `recovery_typo` or `account_keys`.
   */
  recoveryOpen(
    code: string,
    accountId: string,
    wrap: Uint8Array,
    pinned: PublicKeys,
    generation: number,
  ): Uint8Array {
    return this.one(
      "recovery_open",
      utf8(code),
      uuidBytes(accountId),
      wrap,
      pinned.signPk,
      pinned.encPk,
      be32(generation),
    );
  }

  // Passkeys and the key relay (crypto.md §11, §18)

  /** The PRF input every client asks a passkey to evaluate. */
  passkeyPrfSalt(): Uint8Array {
    return this.one("passkey_prf_salt");
  }

  /** The key a passkey's PRF output derives for the account, which the account certifies. */
  passkeyPublicKey(prf: Uint8Array, accountId: string): Uint8Array {
    return this.one("passkey_public_key", prf, uuidBytes(accountId));
  }

  /** Opens the bundle sealed to a passkey. Fails with `account_keys` for the wrong passkey. */
  passkeyOpen(
    prf: Uint8Array,
    accountId: string,
    wrap: Uint8Array,
    expected: PublicKeys,
    generation: number,
  ): Uint8Array {
    return this.one(
      "passkey_open",
      prf,
      uuidBytes(accountId),
      wrap,
      expected.signPk,
      expected.encPk,
      be32(generation),
    );
  }

  /** Certifies a passkey's key for its credential and seals the bundle to it. */
  passkeyAdd(input: {
    bundle: Uint8Array;
    accountId: string;
    credentialId: string;
    passkeyPk: Uint8Array;
    createdAtMs: number;
  }): { certificate: Uint8Array; wrap: Uint8Array } {
    const [certificate, wrap] = this.run(
      "passkey_add",
      input.bundle,
      uuidBytes(input.accountId),
      utf8(input.credentialId),
      input.passkeyPk,
      be64(input.createdAtMs),
    );
    if (!certificate || !wrap) throw new CoreError("empty_reply");
    return { certificate, wrap };
  }

  // Password sign-in and unlock (crypto.md §20)

  /**
   * Starts an OPAQUE sign-in: the request for the server's `/opaque/login`, and the state to hand
   * back with its answer. The state is secret: wipe it once the sign-in finishes.
   */
  passwordLoginStart(password: string): { state: Uint8Array; request: Uint8Array } {
    const secret = utf8(password);
    try {
      const [state, request] = this.run("password_login_start", secret);
      if (!state || !request) throw new CoreError("empty_reply");
      return { state, request };
    } finally {
      secret.fill(0);
    }
  }

  /**
   * Finishes an OPAQUE sign-in with the server's answer: the finalization that proves the password
   * and the 64-byte export key the server never sees. A wrong password fails with `password`.
   */
  passwordLoginFinish(
    password: string,
    state: Uint8Array,
    response: Uint8Array,
  ): { finalization: Uint8Array; exportKey: Uint8Array } {
    const secret = utf8(password);
    try {
      const [finalization, exportKey] = this.run("password_login_finish", secret, state, response);
      if (!finalization || !exportKey) throw new CoreError("empty_reply");
      return { finalization, exportKey };
    } finally {
      secret.fill(0);
    }
  }

  /**
   * Opens the bundle sealed to the password's key, once its certificate verifies under the
   * expected keys (`certificate` otherwise) and, for a key that needs one, the password's
   * endorsement checks out (`password_endorsement` otherwise). Another password, or keys of
   * another generation, fail with `account_keys`. `current` is false when the unlock should be
   * written again: set up before endorsements, or endorsing older keys.
   */
  passwordOpen(input: {
    exportKey: Uint8Array;
    accountId: string;
    certificate: Uint8Array;
    wrap: Uint8Array;
    expected: PublicKeys;
    generation: number;
    /** The endorsement the server keeps, with the account's keys at its generation. */
    endorsement?: { generation: number; signature: Uint8Array; keys: PublicKeys };
  }): { bundle: Uint8Array; current: boolean } {
    const endorsed = input.endorsement
      ? [
          be32(input.endorsement.generation),
          input.endorsement.signature,
          input.endorsement.keys.signPk,
          input.endorsement.keys.encPk,
        ]
      : [];
    const [bundle, current] = this.run(
      "password_open",
      input.exportKey,
      uuidBytes(input.accountId),
      input.certificate,
      input.wrap,
      input.expected.signPk,
      input.expected.encPk,
      be32(input.generation),
      ...endorsed,
    );
    if (!bundle || !current) throw new CoreError("empty_reply");
    return { bundle, current: current[0] === 1 };
  }

  /**
   * Certifies the password's key with the account key, seals the bundle to it, and endorses the
   * bundle's keys at its generation with the password.
   */
  passwordAdd(input: {
    bundle: Uint8Array;
    exportKey: Uint8Array;
    accountId: string;
    createdAtMs: number;
  }): { certificate: Uint8Array; wrap: Uint8Array; endorsement: Uint8Array } {
    const [certificate, wrap, endorsement] = this.run(
      "password_add",
      input.bundle,
      input.exportKey,
      uuidBytes(input.accountId),
      be64(input.createdAtMs),
    );
    if (!certificate || !wrap || !endorsement) throw new CoreError("empty_reply");
    return { certificate, wrap, endorsement };
  }

  /** Whether the account certified this passkey. Fails with `certificate` when it didn't. */
  passkeyVerify(
    certificate: Uint8Array,
    accountId: string,
    credentialId: string,
    expected: PublicKeys,
  ): Uint8Array {
    return this.one(
      "passkey_verify",
      certificate,
      uuidBytes(accountId),
      utf8(credentialId),
      expected.signPk,
      expected.encPk,
    );
  }

  /** Seals a bundle into a relay under the secret from the link. */
  relaySeal(input: {
    key: Uint8Array;
    accountId: string;
    relayId: string;
    purpose: RelayPurpose;
    bundle: Uint8Array;
  }): Uint8Array {
    return this.one(
      "relay_seal",
      input.key,
      uuidBytes(input.accountId),
      uuidBytes(input.relayId),
      be32(input.purpose),
      input.bundle,
    );
  }

  /** Opens a relayed bundle, checked to hold the account's keys at `generation`. */
  relayOpen(input: {
    key: Uint8Array;
    accountId: string;
    relayId: string;
    purpose: RelayPurpose;
    sealed: Uint8Array;
    expected: PublicKeys;
    generation: number;
  }): Uint8Array {
    return this.one(
      "relay_open",
      input.key,
      uuidBytes(input.accountId),
      uuidBytes(input.relayId),
      be32(input.purpose),
      input.sealed,
      input.expected.signPk,
      input.expected.encPk,
      be32(input.generation),
    );
  }

  // The account bundle and its generations

  /** The generation-0 bundle for account keys kept before bundles existed. */
  bundleFirst(accountId: string, accountSecret: Uint8Array): Uint8Array {
    return this.one("bundle_first", uuidBytes(accountId), accountSecret);
  }

  /** What a bundle holds: its generation, the account secret, the record-id key, the recovery key. */
  bundleOpen(bundle: Uint8Array): Bundle {
    const [generation, accountSecret, recordKey, recovery] = this.run("bundle_open", bundle);
    if (!generation || !accountSecret || !recordKey || !recovery)
      throw new CoreError("empty_reply");
    return {
      generation: readBe32(generation),
      accountSecret,
      recordKey,
      knowsRecovery: recovery.length > 0,
    };
  }

  /** Opens a bundle sealed to this device (a rotation's handoff) for the generation followed. */
  openBundle(input: {
    deviceSecret: Uint8Array;
    accountId: string;
    deviceId: string;
    sealed: Uint8Array;
    expected: PublicKeys;
    generation: number;
  }): Uint8Array {
    return this.one(
      "open_bundle",
      input.deviceSecret,
      uuidBytes(input.accountId),
      uuidBytes(input.deviceId),
      input.sealed,
      input.expected.signPk,
      input.expected.encPk,
      be32(input.generation),
    );
  }

  /**
   * Follows rotation statements from the keys pinned at `from` (crypto.md §15). Fails with
   * `account_rotation` when one doesn't verify.
   */
  followRotations(
    accountId: string,
    pinned: PublicKeys,
    from: number,
    statements: Uint8Array[],
  ): { keys: PublicKeys; generation: number } {
    const [signPk, encPk, generation] = this.run(
      "follow_rotations",
      uuidBytes(accountId),
      pinned.signPk,
      pinned.encPk,
      be32(from),
      ...statements,
    );
    if (!signPk || !encPk || !generation) throw new CoreError("empty_reply");
    return { keys: { signPk, encPk }, generation: readBe32(generation) };
  }

  /**
   * An account's keys at every generation, verified through its rotations to the published keys
   * (crypto.md §15, §17). Fails with `account_rotation`.
   */
  accountHistory(
    accountId: string,
    published: PublicKeys,
    generation: number,
    rotations: { statement: Uint8Array; previous: Uint8Array }[],
  ): PublicKeys[] {
    return this.run(
      "account_history",
      uuidBytes(accountId),
      published.signPk,
      published.encPk,
      be32(generation),
      ...rotations.flatMap((rotation) => [rotation.statement, rotation.previous]),
    ).map((pair) => ({ signPk: pair.slice(0, 32), encPk: pair.slice(32, 64) }));
  }

  /** The server id of a record from the bundle's record-id key (crypto.md §14). */
  recordIdKey(recordKey: Uint8Array, collection: string, localId: string): string {
    return bytesUuid(this.one("record_id_key", recordKey, utf8(collection), utf8(localId)));
  }

  /** The account's signature certifying a device's keys (crypto.md §1). */
  certify(
    accountSecret: Uint8Array,
    accountId: string,
    deviceId: string,
    keys: PublicKeys,
    certifiedAtMs: number,
  ): Uint8Array {
    return this.one(
      "certify",
      accountSecret,
      uuidBytes(accountId),
      uuidBytes(deviceId),
      keys.signPk,
      keys.encPk,
      be64(certifiedAtMs),
    );
  }

  /** Whether a listed device's certificate verifies under the pinned account keys. */
  verifyCertificate(input: {
    accountId: string;
    deviceId: string;
    keys: PublicKeys;
    certifiedAtMs: number;
    certificate: Uint8Array;
    pinned: PublicKeys;
  }): boolean {
    try {
      this.run(
        "verify_certificate",
        uuidBytes(input.accountId),
        uuidBytes(input.deviceId),
        input.keys.signPk,
        input.keys.encPk,
        be64(input.certifiedAtMs),
        input.certificate,
        input.pinned.signPk,
        input.pinned.encPk,
      );
      return true;
    } catch (error) {
      if (error instanceof CoreError) return false;
      throw error;
    }
  }

  /** The bundle sealed to a device and its certificate, as the app hands a rotation over. */
  sealAccountKeys(
    bundle: Uint8Array,
    accountId: string,
    deviceId: string,
    keys: PublicKeys,
    certifiedAtMs: number,
  ): { sealed: Uint8Array; certificate: Uint8Array } {
    const [sealed, certificate] = this.run(
      "seal_account_keys",
      bundle,
      uuidBytes(accountId),
      uuidBytes(deviceId),
      keys.signPk,
      keys.encPk,
      be64(certifiedAtMs),
    );
    if (!sealed || !certificate) throw new CoreError("empty_reply");
    return { sealed, certificate };
  }

  /** Signs the server's challenge to bind this device to a new session (crypto.md §12). */
  rebind(deviceSecret: Uint8Array, deviceId: string, challenge: Uint8Array): Uint8Array {
    return this.one("rebind", deviceSecret, uuidBytes(deviceId), challenge);
  }

  /** This device's signature saying it removed a device from the account (crypto.md §21). */
  removalSign(input: {
    deviceSecret: Uint8Array;
    deviceId: string;
    accountId: string;
    removedId: string;
    signedAtMs: number;
  }): Uint8Array {
    return this.one(
      "removal_sign",
      input.deviceSecret,
      uuidBytes(input.deviceId),
      uuidBytes(input.accountId),
      uuidBytes(input.removedId),
      be64(input.signedAtMs),
    );
  }

  /**
   * Whether a device's statement that it removed another verifies under `signerSignPk`, the
   * signer's certified key, which the caller has checked (crypto.md §21).
   */
  verifyRemoval(input: {
    accountId: string;
    removedId: string;
    signerId: string;
    signedAtMs: number;
    signature: Uint8Array;
    signerSignPk: Uint8Array;
  }): boolean {
    try {
      this.run(
        "removal_verify",
        uuidBytes(input.accountId),
        uuidBytes(input.removedId),
        uuidBytes(input.signerId),
        be64(input.signedAtMs),
        input.signature,
        input.signerSignPk,
      );
      return true;
    } catch (error) {
      if (error instanceof CoreError) return false;
      throw error;
    }
  }

  // Space keys

  /** Opens a space-key grant made for this account by a certified device (crypto.md §4). */
  openGrant(input: {
    accountSecret: Uint8Array;
    memberAccountId: string;
    grant: Uint8Array;
    granter: PublicKeys;
    spaceId: string;
    epoch: number;
  }): { key: Uint8Array; role: number } {
    const [key, role] = this.run(
      "open_grant",
      input.accountSecret,
      uuidBytes(input.memberAccountId),
      input.grant,
      input.granter.signPk,
      input.granter.encPk,
      uuidBytes(input.spaceId),
      be32(input.epoch),
    );
    if (!key || !role) throw new CoreError("empty_reply");
    return { key, role: role[0] ?? 0 };
  }

  /** The key of the epoch before `epoch`, from its chain link (crypto.md §5). */
  openChain(key: Uint8Array, spaceId: string, epoch: number, link: Uint8Array): Uint8Array {
    return this.one("open_chain", key, uuidBytes(spaceId), be32(epoch), link);
  }

  // Shared spaces

  /** A new random space key, for a new epoch. */
  spaceKeyNew(): Uint8Array {
    return this.one("space_key_new");
  }

  /** The space key sealed to a member's account key and signed by this device (crypto.md §4). */
  grant(input: {
    deviceSecret: Uint8Array;
    deviceId: string;
    key: Uint8Array;
    spaceId: string;
    epoch: number;
    memberAccountId: string;
    member: PublicKeys;
    role: number;
  }): { wrapped: Uint8Array; signature: Uint8Array } {
    const [wrapped, signature] = this.run(
      "grant",
      input.deviceSecret,
      uuidBytes(input.deviceId),
      input.key,
      uuidBytes(input.spaceId),
      be32(input.epoch),
      uuidBytes(input.memberAccountId),
      input.member.signPk,
      input.member.encPk,
      Uint8Array.of(input.role),
    );
    if (!wrapped || !signature) throw new CoreError("empty_reply");
    return { wrapped, signature };
  }

  /** The previous epoch's key sealed under the new one, `epoch` being the new key's (§5). */
  chainPrevious(key: Uint8Array, spaceId: string, epoch: number, previous: Uint8Array) {
    return this.one("chain_previous", key, uuidBytes(spaceId), be32(epoch), previous);
  }

  /** A shared space's record id, from its epoch-0 key (crypto.md §14 v2). */
  spaceRecordId(epochZero: Uint8Array, spaceId: string, collection: string, localId: string) {
    return bytesUuid(
      this.one("space_record_id", epochZero, uuidBytes(spaceId), utf8(collection), utf8(localId)),
    );
  }

  // Links and guests (crypto.md §6, §16). A link secret travels as its fragment only.

  /** A new link secret, as the URL fragment. */
  linkNew(): string {
    return fromUtf8(this.one("link_new"));
  }

  /** The link signing key's public half. Fails with `link_secret` for a fragment that isn't one. */
  linkSignPk(fragment: string, spaceId: string): Uint8Array {
    return this.one("link_sign_pk", utf8(fragment), uuidBytes(spaceId));
  }

  /** The signature over the server's challenge that proves the link without showing it. */
  linkSession(fragment: string, spaceId: string, linkId: string, challenge: Uint8Array) {
    return this.one(
      "link_session",
      utf8(fragment),
      uuidBytes(spaceId),
      uuidBytes(linkId),
      challenge,
    );
  }

  /** The space key wrapped by the link. */
  linkWrap(fragment: string, spaceId: string, epoch: number, linkId: string, key: Uint8Array) {
    return this.one(
      "link_wrap",
      utf8(fragment),
      uuidBytes(spaceId),
      be32(epoch),
      uuidBytes(linkId),
      key,
    );
  }

  /** The space key the link wraps. Fails with `link_wrap`. */
  linkOpen(fragment: string, spaceId: string, epoch: number, linkId: string, wrap: Uint8Array) {
    return this.one(
      "link_open",
      utf8(fragment),
      uuidBytes(spaceId),
      be32(epoch),
      uuidBytes(linkId),
      wrap,
    );
  }

  /** This owner's device certifying a link's key with a role (1 view, 2 edit). */
  linkCertify(input: {
    deviceSecret: Uint8Array;
    deviceId: string;
    spaceId: string;
    linkId: string;
    role: number;
    fragment: string;
  }): Uint8Array {
    return this.one(
      "link_certify",
      input.deviceSecret,
      uuidBytes(input.deviceId),
      uuidBytes(input.spaceId),
      uuidBytes(input.linkId),
      Uint8Array.of(input.role),
      utf8(input.fragment),
    );
  }

  /** The link vouching for a guest's signing key. */
  linkCertifyGuest(input: {
    fragment: string;
    spaceId: string;
    linkId: string;
    guestId: string;
    guestSignPk: Uint8Array;
    createdAtMs: number;
  }): Uint8Array {
    return this.one(
      "link_certify_guest",
      utf8(input.fragment),
      uuidBytes(input.spaceId),
      uuidBytes(input.linkId),
      uuidBytes(input.guestId),
      input.guestSignPk,
      be64(input.createdAtMs),
    );
  }

  /** The link secret sealed for members under the space key. */
  linkSealSecret(
    fragment: string,
    spaceId: string,
    epoch: number,
    linkId: string,
    key: Uint8Array,
  ) {
    return this.one(
      "link_seal_secret",
      utf8(fragment),
      uuidBytes(spaceId),
      be32(epoch),
      uuidBytes(linkId),
      key,
    );
  }

  /** A member opening the link secret, as its fragment. Fails with `link_wrap`. */
  linkOpenSecret(
    key: Uint8Array,
    spaceId: string,
    epoch: number,
    linkId: string,
    sealed: Uint8Array,
  ): string {
    return fromUtf8(
      this.one("link_open_secret", key, uuidBytes(spaceId), be32(epoch), uuidBytes(linkId), sealed),
    );
  }

  // Rosters

  /** A shared space's roster, verified from the signatures alone (crypto.md §17). */
  roster(input: RosterInput): VerifiedRoster {
    return VerifiedRoster.decode(this.run("roster", ...rosterArgs(input)));
  }

  /**
   * The role someone waiting for a space's key may get (crypto.md §19), or `null`: the role they're
   * listed with when a current device of an account that has owned the space signed that it added
   * them with it, no earlier than `notBeforeMs`; otherwise, for someone granted the key before and
   * not removed since, no more than their latest verified grant. The caller checks the server
   * still lists them as a member.
   */
  waitingRole(roster: RosterInput, waiting: WaitingInput): number | null {
    const added = waiting.added;
    const [role] = this.run(
      "waiting_role",
      ...rosterArgs(roster),
      be32(waiting.epoch),
      uuidBytes(waiting.accountId),
      Uint8Array.of(waiting.role),
      be64(waiting.notBeforeMs),
      Uint8Array.of(waiting.removed ? 1 : 0),
      Uint8Array.of(added ? 1 : 0),
      ...(added
        ? [utf8(added.email), uuidBytes(added.deviceId), be64(added.atMs), added.signature]
        : []),
    );
    return role?.length ? (role[0] ?? null) : null;
  }

  /**
   * Every key of a space from epoch 0 to `epoch` (`key`'s), opened down its chain (crypto.md §5).
   * When this browser already holds the key of an epoch (`known`), the chain must arrive at it.
   * Fails with `epoch_chain`.
   */
  chainBack(
    key: Uint8Array,
    spaceId: string,
    epoch: number,
    known: { epoch: number; key: Uint8Array } | null,
    links: { epoch: number; link: Uint8Array }[],
  ): Uint8Array[] {
    return this.run(
      "chain_back",
      key,
      uuidBytes(spaceId),
      be32(epoch),
      ...(known ? [Uint8Array.of(1), be32(known.epoch), known.key] : [Uint8Array.of(0)]),
      ...links.flatMap((link) => [be32(link.epoch), link.link]),
    );
  }

  /** Opens an envelope whose author's signing key the roster vouched for (crypto.md §7). */
  openSigned(input: {
    envelope: Uint8Array;
    kind: Kind;
    spaceId: string;
    objectId: string;
    signPk: Uint8Array;
    key: Uint8Array;
    framed?: boolean;
  }): Uint8Array {
    return this.one(
      "open_signed",
      input.envelope,
      Uint8Array.of(input.kind),
      uuidBytes(input.spaceId),
      uuidBytes(input.objectId),
      input.signPk,
      input.key,
      Uint8Array.of(input.framed === false ? 0 : 1),
    );
  }

  /** This owner's device signing that it added `email` with `role` (1 viewer, 2 editor) (crypto.md §19). */
  memberSign(input: {
    deviceSecret: Uint8Array;
    deviceId: string;
    spaceId: string;
    email: string;
    role: number;
    signedAtMs: number;
  }): Uint8Array {
    return this.one(
      "member_sign",
      input.deviceSecret,
      uuidBytes(input.deviceId),
      uuidBytes(input.spaceId),
      utf8(input.email),
      Uint8Array.of(input.role),
      be64(input.signedAtMs),
    );
  }

  /** The twelve groups of five digits two people compare in person (crypto.md §10). */
  safetyCode(aId: string, a: PublicKeys, bId: string, b: PublicKeys): string {
    return fromUtf8(
      this.one("safety_code", uuidBytes(aId), a.signPk, a.encPk, uuidBytes(bId), b.signPk, b.encPk),
    );
  }

  // Content

  /** The server id of the record for a row (crypto.md §14). */
  recordId(accountSecret: Uint8Array, accountId: string, collection: string, localId: string) {
    return bytesUuid(
      this.one("record_id", accountSecret, uuidBytes(accountId), utf8(collection), utf8(localId)),
    );
  }

  /** Seals content in an envelope signed by this device (crypto.md §7), framed by default. */
  seal(input: {
    deviceSecret: Uint8Array;
    kind: Kind;
    spaceId: string;
    epoch: number;
    objectId: string;
    authorDeviceId: string;
    key: Uint8Array;
    content: Uint8Array;
    framed?: boolean;
  }): Uint8Array {
    return this.one(
      "seal",
      input.deviceSecret,
      Uint8Array.of(input.kind),
      uuidBytes(input.spaceId),
      be32(input.epoch),
      uuidBytes(input.objectId),
      uuidBytes(input.authorDeviceId),
      input.key,
      input.content,
      Uint8Array.of(input.framed === false ? 0 : 1),
    );
  }

  /** An envelope's claimed header. Throws `malformed` for anything that isn't one. */
  header(envelope: Uint8Array): EnvelopeHeader {
    const [kind, space, epoch, object, author] = this.run("header", envelope);
    if (!kind || !space || !epoch || !object || !author) throw new CoreError("empty_reply");
    return {
      kind: kind[0] ?? 0,
      spaceId: bytesUuid(space),
      epoch: readBe32(epoch),
      objectId: bytesUuid(object),
      authorDeviceId: bytesUuid(author),
    };
  }

  /** Verifies an envelope's author and context, then decrypts it (unframed by default). */
  open(input: {
    envelope: Uint8Array;
    kind: Kind;
    spaceId: string;
    objectId: string;
    author: PublicKeys;
    key: Uint8Array;
    framed?: boolean;
  }): Uint8Array {
    return this.one(
      "open",
      input.envelope,
      Uint8Array.of(input.kind),
      uuidBytes(input.spaceId),
      uuidBytes(input.objectId),
      input.author.signPk,
      input.author.encPk,
      input.key,
      Uint8Array.of(input.framed === false ? 0 : 1),
    );
  }

  /** A file's bytes from its encrypted blob (crypto.md §8). */
  blobOpen(key: Uint8Array, blobId: string, sealed: Uint8Array): Uint8Array {
    return this.one("blob_open", key, uuidBytes(blobId), sealed);
  }

  // Note bodies

  /** The Markdown the editor writes for the document these v2 updates build. */
  markdown(updates: Uint8Array[]): string {
    return fromUtf8(this.one("markdown", ...updates));
  }

  /** The v2 updates that change a document to `markdown` with the smallest edit, as `clientId`. */
  applyMarkdown(state: Uint8Array, markdown: string, clientId: number): Uint8Array[] {
    return this.run("apply_markdown", state, utf8(markdown), be32(clientId));
  }
}

// ---------- Loading ---------- //

let loading: Promise<WebCore> | null = null;

/** The core, loaded once: the browser fetches the module next to the bundle (`application/wasm`). */
export function loadWebCore(): Promise<WebCore> {
  loading ??= import("./wasm/cilica_web.js").then(async (glue: CoreGlue) => {
    await glue.default();
    return new WebCore(glue);
  });
  return loading;
}
