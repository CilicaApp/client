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
   * Everything an account's first device makes: the account's and this device's keys, the
   * device's certificate, the recovery key and its wrap, and the personal space's epoch-0 key
   * granted to the account as owner.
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
      account,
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
      !account ||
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
      accountSecret: account,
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

  /** A new recovery key and the account keys wrapped by it. */
  newRecovery(accountSecret: Uint8Array, accountId: string): { code: string; wrap: Uint8Array } {
    const [code, wrap] = this.run("new_recovery", accountSecret, uuidBytes(accountId));
    if (!code || !wrap) throw new CoreError("empty_reply");
    return { code: fromUtf8(code), wrap };
  }

  /** The public keys of a 64-byte device or account secret. */
  publicKeys(secret: Uint8Array): PublicKeys {
    const [signPk, encPk] = this.run("public_keys", secret);
    if (!signPk || !encPk) throw new CoreError("empty_reply");
    return { signPk, encPk };
  }

  /** The six-digit pairing code both devices show (crypto.md §13), as `"042 917"`. */
  pairingCode(accountId: string, deviceId: string, keys: PublicKeys): string {
    return fromUtf8(
      this.one("pairing_code", uuidBytes(accountId), uuidBytes(deviceId), keys.signPk, keys.encPk),
    );
  }

  /** Opens the account keys another device sealed to this one and checks its certificate. */
  openApproval(input: {
    deviceSecret: Uint8Array;
    accountId: string;
    deviceId: string;
    sealed: Uint8Array;
    certificate: Uint8Array;
    certifiedAtMs: number;
    pinned: PublicKeys;
  }): Uint8Array {
    return this.one(
      "open_approval",
      input.deviceSecret,
      uuidBytes(input.accountId),
      uuidBytes(input.deviceId),
      input.sealed,
      input.certificate,
      be64(input.certifiedAtMs),
      input.pinned.signPk,
      input.pinned.encPk,
    );
  }

  /** Opens the account keys with the recovery key. Fails with `recovery_typo` or `account_keys`. */
  recoveryOpen(code: string, accountId: string, wrap: Uint8Array, pinned: PublicKeys): Uint8Array {
    return this.one(
      "recovery_open",
      utf8(code),
      uuidBytes(accountId),
      wrap,
      pinned.signPk,
      pinned.encPk,
    );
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

  /** Approves a new device: the account keys sealed to it and its certificate. */
  sealAccountKeys(
    accountSecret: Uint8Array,
    accountId: string,
    deviceId: string,
    keys: PublicKeys,
    certifiedAtMs: number,
  ): { sealed: Uint8Array; certificate: Uint8Array } {
    const [sealed, certificate] = this.run(
      "seal_account_keys",
      accountSecret,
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
