/**
 * The web editor's connection to the server it is served from (docs/sync/server-api.md).
 *
 * Every request goes to the same origin with the browser's own session cookie; no account token
 * is ever held in script. Requests made as this browser's device carry `X-Cilica-Device`, which
 * also makes them non-simple, so another site can't forge one. Redirects are never followed, and
 * nothing is cached by the browser.
 *
 * The share page has no account: it proves a link and then sends that link session's token
 * (`Authorization: Bearer cilica-link.…`, held in memory only) instead of a cookie.
 */
import { type DescMessage, fromBinary, type MessageShape, toBinary } from "@bufbuild/protobuf";
import {
  type BlobTicket,
  BlobTicketSchema,
  type Changes,
  ChangesSchema,
  type DocLog,
  DocLogSchema,
  type PushRequest,
  PushRequestSchema,
  type PushResponse,
  PushResponseSchema,
} from "./proto/cilica/sync/v1/sync_pb";

// ---------- Errors ---------- //

/** A request the server refused or couldn't be sent. `message` is written for people. */
export class ServerError extends Error {
  constructor(
    /** HTTP status, or 0 when the server couldn't be reached. */
    readonly status: number,
    /** The server's error code (`sync_unavailable`, `keys_exist`, …), or `offline`. */
    readonly code: string,
    message: string,
    /** How long the server asked to wait before trying again, in milliseconds. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "ServerError";
  }

  /** The session ended (signed out elsewhere, or it expired). */
  get sessionEnded(): boolean {
    return this.status === 401;
  }

  /** Worth trying again later on its own: offline, rate limited or the server is busy. */
  get transient(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

const OFFLINE = "Can't reach the server. Check your connection; changes wait here until it's back.";
const WRONG_PASSWORD = "That password isn't right. Check it and try again.";

// ---------- Wire types ---------- //

/** `GET /api/v1/me`. */
export interface MeWire {
  account: {
    id: string;
    email: string;
    name?: string;
    emailVerified?: boolean;
  };
  entitlements: {
    plan: { id: string; name: string };
    addons?: { id: string; name: string }[];
    features?: Record<string, boolean>;
    quotas?: Record<string, number | undefined>;
    state: "active" | "grace" | "lapsed";
    validUntil: string | null;
  };
  usage?: {
    period: { start: string; end: string };
    aiCredits?: number;
    transcriptionSeconds?: number;
    storageBytes?: number;
  } | null;
}

/** `GET /.well-known/cilica`. */
export interface CapabilitiesWire {
  name: string;
  version: string;
  protocol: { current: number; minimum: number };
  signIn: {
    password: boolean;
    passkey: boolean;
    social: string[];
  };
  signUp: "open" | "invite" | "domains" | "closed";
  features: Record<string, { details?: Record<string, unknown> }>;
  links: {
    upgrade?: string;
    billing?: string;
    privacy?: string;
    support?: string;
  };
  limits: { maxUploadBytes: number };
}

/** A device as the key directory lists it. Bytes are base64url. */
export interface ListedDeviceWire {
  id: string;
  name: string;
  platform: string;
  signPk: string;
  encPk: string;
  certificate: string;
  certifiedAtMs: number;
  /** The account key generation that certified it; 0 when not listed. */
  generation?: number;
  createdAt?: string;
  lastSeenAt?: string;
  revokedAt?: string;
  /**
   * For a removed device, the removing device's signed statement (crypto.md §21); `null` for
   * removals made before statements.
   */
  removal?: (RemovalWire & { deviceId: string }) | null;
}

/** A device's signed statement that it removed another (crypto.md §21). */
export interface RemovalWire {
  atMs: number;
  signature: string;
}

/** A rotation statement with the `sign_pk || enc_pk` it moved from (crypto.md §15). */
export interface RotationWire {
  statement: string;
  previous: string;
}

/** An account's published keys and how they got there. */
export interface AccountKeysWire {
  signPk: string;
  encPk: string;
  generation?: number;
  rotations?: RotationWire[];
}

/** `GET /api/v1/keys`. */
export interface KeyStatusWire {
  account: AccountKeysWire | null;
  hasRecovery: boolean;
  recoveryVersion?: number;
  /** How many passkeys can unlock the account. */
  passkeys?: number;
  /** When the account last started over, so keys pinned before it are known to be gone. */
  startedOverAt?: string | null;
  /** Whether signing in with the password unlocks the account (crypto.md §20). */
  passwordUnlock?: boolean;
  devices: ListedDeviceWire[];
  removedDevices: ListedDeviceWire[];
}

/** Where an account stands before starting over (`GET /api/v1/keys/start-over`). */
export interface StartOverCheckWire {
  email: string;
  /** Whether encryption is set up at all. */
  hasKeys: boolean;
  /** Whether this session signed in recently enough to start over. */
  fresh: boolean;
  /** Devices that still hold the keys, newest first. */
  devices: { name: string; platform: string; lastSeenAt: string }[];
  /** How many passkeys can unlock the account. */
  unlockingPasskeys: number;
}

/** One of the account's passkeys (`GET /api/v1/keys/passkeys`). */
export interface PasskeyWire {
  id: string;
  name: string | null;
  credentialId: string;
  createdAt: string | null;
  unlock: { certificate: string; lastUsedAt: string | null } | null;
}

/** A WebAuthn options document from Better Auth's passkey routes, as JSON. */
export type WebAuthnOptionsJson = Record<string, unknown>;

/** This device as it introduces itself. */
export interface DeviceWire {
  id: string;
  name: string;
  platform: "web";
  signPk: string;
  encPk: string;
}

/** `GET /api/v1/keys/password`: what lets the password unlock (crypto.md §20). */
export interface PasswordUnlockWire {
  publicKey: string;
  certificate: string;
  wrap: string;
  generation: number;
  /** The password's endorsement of the account's keys; `null` when set up before endorsements. */
  endorsement?: EndorsementWire | null;
}

/** The password's signature on the account's keys at a generation (crypto.md §20). */
export interface EndorsementWire {
  generation: number;
  signature: string;
}

/** A space the account belongs to, with its newest grant. */
export interface SpaceWire {
  spaceId: string;
  epoch: number;
  role: number;
  wrapped: string;
  grantedBy: string;
  signature: string;
  kind: string;
  currentEpoch: number;
  ownerId: string;
}

/** A shared note as `GET /api/v1/shares` lists it. */
export interface ShareWire {
  spaceId: string;
  role: number;
  epoch: number;
  ownerId: string;
  ownerName: string;
  hasKey: boolean;
  rotationNeeded: boolean;
  createdAt: string;
}

/** An invite waiting for the person to have keys. */
export interface ShareInviteWire {
  id: string;
  spaceId: string;
  role: number;
  ownerName: string;
  createdAt: string;
  expiresAt: string;
}

/** A person in a shared space's roster. */
export interface RosterPersonWire {
  userId: string;
  name: string;
  email: string | null;
  member: boolean;
  role: number | null;
  addedAt: string | null;
  hasKey: boolean;
  keys: AccountKeysWire | null;
  devices: {
    id: string;
    signPk: string;
    encPk: string;
    certificate: string;
    certifiedAtMs: number;
    generation: number;
    removed: boolean;
    /** Another device's signed statement that it removed this one (crypto.md §21), if any. */
    removal?: (RemovalWire & { deviceId: string }) | null;
  }[];
}

/** A grant as the roster lists it. */
export interface GrantWire {
  userId: string;
  epoch: number;
  role: number;
  grantedBy: string;
  wrapped: string;
  signature: string;
}

/** `GET /api/v1/shares/{space}` and `GET /api/v1/links/{link}/roster`. */
export interface RosterWire {
  space: {
    id: string;
    ownerId: string;
    epoch: number;
    rotationNeeded: boolean;
    createdAt: string;
  };
  role: number;
  people: RosterPersonWire[];
  grants: GrantWire[];
  invites: {
    id: string;
    email: string;
    role: number;
    createdAt: string;
    expiresAt: string;
  }[];
  link: {
    id: string;
    role: number;
    certificate: string;
    sealedSecret: string;
    secretEpoch: number;
    wrapEpoch: number;
    createdAt: string;
  } | null;
  links: { id: string; on: boolean; certificates: string[] }[];
  guests: { id: string; linkId: string; signPk: string; certificate: string }[];
}

/** `GET /api/v1/shares/pending`. */
export interface PendingWire {
  grants: {
    spaceId: string;
    userId: string;
    role: number;
    epoch: number;
    email: string | null;
    name: string;
    keys: AccountKeysWire | null;
    /** The owner's device's statement that it added them with `role` (crypto.md §19). */
    added: StatementWire | null;
  }[];
  rotations: { spaceId: string; epoch: number }[];
}

/** An owner's device saying it added someone's email with a role (crypto.md §19). */
export interface StatementWire {
  deviceId: string;
  atMs: number;
  signature: string;
}

/** A grant to send: the key for a member at an epoch. */
export interface GrantBody {
  userId: string;
  role: number;
  wrapped: string;
  signature: string;
}

/** A shared space's next epoch. */
export interface RotationBody {
  epoch: number;
  grants: GrantBody[];
  wrappedPrevious: string;
  link?: { wrap: string; sealedSecret: string };
}

/** `GET /api/v1/links/{link}`. `spaceId` is what the link's keys derive from. */
export interface LinkInfoWire {
  id: string;
  role: "viewer" | "editor";
  ownerName: string;
  spaceId?: string;
}

/** `POST /api/v1/links/{link}/session`. */
export interface LinkSessionWire {
  token: string;
  role: number;
  spaceId: string;
  actorId: string;
  guest: boolean;
  expiresAt: string;
  wrap: string;
  wrapEpoch: number;
}

// ---------- Client ---------- //

/** Options for one request. */
interface RequestOptions {
  /** Send as this browser's device (or, on the share page, its link session). */
  device?: boolean;
  /** Send with no cookie and no session at all (the share page's public link routes). */
  anonymous?: boolean;
  /** JSON body. */
  json?: unknown;
  /** Binary (protobuf) body. */
  binary?: Uint8Array;
}

/** Requests to the server, as the signed-in person and, once registered, as this browser. */
export class ServerClient {
  /** This browser's device id once it is registered for the session. */
  deviceId: string | null = null;
  /** A link session's token on the share page, which then stands in for the cookie and device. */
  linkToken: string | null = null;

  constructor(
    /** The server's origin. Empty means the page's own origin. */
    private readonly origin = "",
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
  ) {}

  // ---------- Account ---------- //

  /** The server's public description. */
  capabilities(): Promise<CapabilitiesWire> {
    return this.json("GET", "/.well-known/cilica");
  }

  /** The account, its plan and usage. Throws a 401 `ServerError` once the session ended. */
  me(): Promise<MeWire> {
    return this.json("GET", "/api/v1/me");
  }

  /** Ends the browser's session. */
  async signOut(): Promise<void> {
    await this.json("POST", "/api/auth/sign-out", { json: {} });
  }

  // ---------- Keys and devices ---------- //

  /** The account's key directory. */
  keyStatus(): Promise<KeyStatusWire> {
    return this.json("GET", "/api/v1/keys");
  }

  /** Sets up encryption for an account that has none, from this browser as its first device. */
  async initializeKeys(body: {
    signPk: string;
    encPk: string;
    recoveryWrap: string;
    device: DeviceWire & { certificate: string; certifiedAtMs: number };
    personalSpace: {
      id: string;
      grant: { wrapped: string; signature: string };
    };
    recoveryVersion?: number;
  }): Promise<void> {
    await this.json("POST", "/api/v1/keys", { json: body });
  }

  /** Replaces the recovery wrap (v2) after making a new recovery key. */
  async replaceRecovery(wrapped: string): Promise<void> {
    await this.json("PUT", "/api/v1/keys/recovery", {
      device: true,
      json: { wrapped, version: 2 },
    });
  }

  /** The bundle another device sealed to this one after the account's keys rotated. */
  handoff(): Promise<{
    handoff: { generation: number; sealed: string } | null;
  }> {
    return this.json("GET", "/api/v1/keys/handoff", { device: true });
  }

  /** This device kept the bundle of `generation`: the server drops what was sealed to it. */
  async collectedHandoff(generation: number): Promise<void> {
    await this.json("DELETE", `/api/v1/keys/handoff/${generation}`, {
      device: true,
    });
  }

  /** The account keys wrapped by the recovery key. */
  recoveryWrap(): Promise<{ wrapped: string }> {
    return this.json("GET", "/api/v1/keys/recovery");
  }

  // ---------- Password ---------- //

  /** Starts an OPAQUE sign-in for `email` (unknown emails get an answer that can't finish). */
  opaqueLogin(
    email: string,
    startLoginRequest: string,
  ): Promise<{ loginId: string; loginResponse: string }> {
    return this.json("POST", "/api/auth/opaque/login", {
      json: { email, startLoginRequest },
    });
  }

  /**
   * Finishes an OPAQUE sign-in. A wrong password is a 403 `wrong_password`, never the 401 that
   * would read as the session ending.
   */
  async opaqueLoginFinish(loginId: string, finishLoginRequest: string): Promise<void> {
    try {
      await this.json("POST", "/api/auth/opaque/login/finish", {
        json: { loginId, finishLoginRequest },
      });
    } catch (error) {
      if (error instanceof ServerError && error.status === 401) {
        throw new ServerError(403, "wrong_password", WRONG_PASSWORD);
      }
      throw error;
    }
  }

  /** The bundle sealed to the password's key, or a 404 `no_password_wrap`. */
  passwordUnlock(): Promise<PasswordUnlockWire> {
    return this.json("GET", "/api/v1/keys/password");
  }

  /** Lets the password unlock, or replaces what it unlocks with. */
  async setPasswordUnlock(body: {
    certificate: string;
    wrap: string;
    endorsement: EndorsementWire;
  }): Promise<void> {
    await this.json("PUT", "/api/v1/keys/password", { json: body });
  }

  // ---------- Passkeys and relays ---------- //

  /** The account's passkeys, and which of them unlock it. */
  passkeys(): Promise<{ passkeys: PasskeyWire[] }> {
    return this.json("GET", "/api/v1/keys/passkeys");
  }

  /** Lets one of the account's passkeys unlock it. */
  async allowPasskey(id: string, body: { certificate: string; wrap: string }): Promise<void> {
    await this.json("PUT", `/api/v1/keys/passkeys/${encodeURIComponent(id)}`, {
      json: body,
    });
  }

  /** The bundle sealed to the passkey with this credential, and notes it as used. */
  passkeyWrap(
    credentialId: string,
  ): Promise<{ passkeyId: string; wrap: string; generation: number }> {
    const query = new URLSearchParams({ credentialId });
    return this.json("GET", `/api/v1/keys/passkeys/wrap?${query}`);
  }

  /** Removes a passkey: it no longer signs in or unlocks. */
  async removePasskey(id: string): Promise<void> {
    await this.json("DELETE", `/api/v1/keys/passkeys/${encodeURIComponent(id)}`);
  }

  /** A relay's sealed bundle, or null while it's empty. */
  relay(id: string): Promise<{ sealed: string | null }> {
    return this.json("GET", `/api/v1/keys/relays/${encodeURIComponent(id)}`);
  }

  /** Fills an empty relay. */
  async fillRelay(id: string, sealed: string): Promise<void> {
    await this.json("PUT", `/api/v1/keys/relays/${encodeURIComponent(id)}`, {
      json: { sealed },
    });
  }

  /** Ends a relay once its bundle was read. */
  async endRelay(id: string): Promise<void> {
    await this.json("DELETE", `/api/v1/keys/relays/${encodeURIComponent(id)}`);
  }

  /** Better Auth's options for registering a passkey (needs a recent sign-in). */
  passkeyRegisterOptions(): Promise<WebAuthnOptionsJson> {
    return this.json("GET", "/api/auth/passkey/generate-register-options");
  }

  /** Registers the passkey the browser made. Returns the new passkey's row. */
  passkeyVerifyRegistration(response: unknown, name?: string): Promise<{ id: string } | null> {
    return this.json("POST", "/api/auth/passkey/verify-registration", {
      json: { response, ...(name ? { name } : {}) },
    });
  }

  /** Better Auth's options for signing in with a passkey. */
  passkeyAuthenticateOptions(): Promise<WebAuthnOptionsJson> {
    return this.json("GET", "/api/auth/passkey/generate-authenticate-options");
  }

  /** Signs in with the passkey assertion the browser made. */
  async passkeyVerifyAuthentication(response: unknown): Promise<void> {
    await this.json("POST", "/api/auth/passkey/verify-authentication", {
      json: { response },
    });
  }

  /** Where the account stands before starting over: what could still unlock it. */
  startOverCheck(): Promise<StartOverCheckWire> {
    return this.json("GET", "/api/v1/keys/start-over");
  }

  /**
   * Starts the account's notes over: the server deletes everything encrypted and the keys.
   * `confirm` is the phrase the person typed. Needs a sign-in in the last ten minutes.
   */
  async startOver(confirm: string): Promise<void> {
    await this.json("POST", "/api/v1/keys/start-over", { json: { confirm } });
  }

  /** The signed-in person, or null. */
  session(): Promise<{ user: { id: string; email: string } } | null> {
    return this.json("GET", "/api/auth/get-session");
  }

  /** Registers this browser after it unlocked with the recovery key. */
  async registerRecovered(
    device: DeviceWire & { certificate: string; certifiedAtMs: number },
  ): Promise<void> {
    await this.json("POST", "/api/v1/devices/recovered", { json: device });
  }

  /** A challenge to bind this registered device to the current session. */
  rebindChallenge(deviceId: string): Promise<{ challenge: string }> {
    return this.json("POST", `/api/v1/devices/${encodeURIComponent(deviceId)}/challenge`, {
      json: {},
    });
  }

  /** Binds this registered device to the current session with its signature. */
  async rebind(deviceId: string, challenge: string, signature: string): Promise<void> {
    await this.json("POST", `/api/v1/devices/${encodeURIComponent(deviceId)}/rebind`, {
      json: { challenge, signature },
    });
  }

  /**
   * Removes a device from the account and ends its session, with this device's signed statement
   * that it did (crypto.md §21).
   */
  async removeDevice(id: string, removal: RemovalWire): Promise<void> {
    await this.json("DELETE", `/api/v1/devices/${encodeURIComponent(id)}`, {
      device: true,
      json: removal,
    });
  }

  /** The spaces the account belongs to, with their newest grants. */
  spaces(): Promise<{ spaces: SpaceWire[] }> {
    return this.json("GET", "/api/v1/spaces", { device: true });
  }

  /** A space's epoch chain. */
  chain(spaceId: string): Promise<{ chain: { epoch: number; wrappedPrevious: string }[] }> {
    return this.json("GET", `/api/v1/spaces/${encodeURIComponent(spaceId)}/chain`, {
      device: true,
    });
  }

  // ---------- Sharing ---------- //

  /** Notes shared with the account, and invites waiting for it. */
  shares(): Promise<{ shared: ShareWire[]; invites: ShareInviteWire[] }> {
    return this.json("GET", "/api/v1/shares", { device: true });
  }

  /** What the owner's devices owe: keys for members waiting, spaces needing a new key. */
  sharesPending(): Promise<PendingWire> {
    return this.json("GET", "/api/v1/shares/pending", { device: true });
  }

  /** A shared space's roster. */
  roster(spaceId: string): Promise<RosterWire> {
    return this.json("GET", `/api/v1/shares/${encodeURIComponent(spaceId)}`, {
      device: true,
    });
  }

  /** Stops sharing (the owner). */
  async stopSharing(spaceId: string): Promise<void> {
    await this.json("DELETE", `/api/v1/shares/${encodeURIComponent(spaceId)}`, {
      device: true,
    });
  }

  /**
   * Adds someone by email with the owner's device's statement that it did: a member to wrap the
   * key for, an invite, or nobody with that email (nothing created). `invite` asks to invite them
   * to sign up, where the server allows it.
   */
  addPerson(
    spaceId: string,
    email: string,
    role: number,
    invite: boolean,
    added: StatementWire,
  ): Promise<{
    member?: { userId: string; role: number; epoch: number };
    invite?: { id: string };
    noAccount?: { email: string; canSignUp: boolean };
  }> {
    return this.json("POST", `/api/v1/shares/${encodeURIComponent(spaceId)}/people`, {
      device: true,
      json: { email, role, invite, added },
    });
  }

  /** People in the account's organisations whose name or email has `query` in it. */
  searchPeople(query: string): Promise<{
    people: Array<{ userId: string; name: string; email: string }>;
  }> {
    return this.json("GET", `/api/v1/shares/people?q=${encodeURIComponent(query)}`, {
      device: true,
    });
  }

  /** The key for a member at the current epoch. */
  async grantPerson(spaceId: string, body: GrantBody & { epoch: number }): Promise<void> {
    await this.json(
      "POST",
      `/api/v1/shares/${encodeURIComponent(spaceId)}/people/${encodeURIComponent(body.userId)}/grant`,
      { device: true, json: body },
    );
  }

  /**
   * A new role for a member with the owner's device's statement for it, and for someone who holds
   * the key, a grant at it.
   */
  async setPersonRole(
    spaceId: string,
    body: { userId: string; role: number; added: StatementWire } & (
      | { epoch: number; wrapped: string; signature: string }
      | Record<never, never>
    ),
  ): Promise<void> {
    await this.json(
      "PUT",
      `/api/v1/shares/${encodeURIComponent(spaceId)}/people/${encodeURIComponent(body.userId)}`,
      { device: true, json: body },
    );
  }

  /** Removes someone (the owner), or leaves (anyone else, naming themselves). */
  async removePerson(spaceId: string, userId: string): Promise<void> {
    await this.json(
      "DELETE",
      `/api/v1/shares/${encodeURIComponent(spaceId)}/people/${encodeURIComponent(userId)}`,
      { device: true },
    );
  }

  /** Cancels an invite. */
  async cancelInvite(spaceId: string, inviteId: string): Promise<void> {
    await this.json(
      "DELETE",
      `/api/v1/shares/${encodeURIComponent(spaceId)}/invites/${encodeURIComponent(inviteId)}`,
      { device: true },
    );
  }

  /** Moves a shared space to its next key. */
  async rotateShare(spaceId: string, body: RotationBody): Promise<void> {
    await this.json("POST", `/api/v1/shares/${encodeURIComponent(spaceId)}/rotate`, {
      device: true,
      json: body,
    });
  }

  /** A rotation that makes `userId` the owner. */
  async transferShare(spaceId: string, body: RotationBody & { userId: string }): Promise<void> {
    await this.json("POST", `/api/v1/shares/${encodeURIComponent(spaceId)}/owner`, {
      device: true,
      json: body,
    });
  }

  /** Turns the link on. */
  async createLink(
    spaceId: string,
    body: {
      id: string;
      role: number;
      certificate: string;
      wrap: string;
      sealedSecret: string;
      epoch: number;
    },
  ): Promise<void> {
    await this.json("POST", `/api/v1/shares/${encodeURIComponent(spaceId)}/link`, {
      device: true,
      json: body,
    });
  }

  /** Changes what the link allows. */
  async setLinkRole(spaceId: string, role: number, certificate: string): Promise<void> {
    await this.json("PUT", `/api/v1/shares/${encodeURIComponent(spaceId)}/link`, {
      device: true,
      json: { role, certificate },
    });
  }

  /** Turns the link off. */
  async deleteLink(spaceId: string): Promise<void> {
    await this.json("DELETE", `/api/v1/shares/${encodeURIComponent(spaceId)}/link`, {
      device: true,
    });
  }

  /** Whether the web editor opens for this person, and for what. */
  webEditor(): Promise<{
    state: string;
    scope?: "full" | "shared";
    upgradeUrl?: string | null;
  }> {
    return this.json("GET", "/api/v1/web-editor");
  }

  // ---------- Links, without an account ---------- //

  /** What a link is, or a 404 when it was turned off. */
  linkInfo(linkId: string): Promise<LinkInfoWire> {
    return this.json("GET", `/api/v1/links/${encodeURIComponent(linkId)}`, {
      anonymous: true,
    });
  }

  /** A challenge to sign with the link's key. */
  linkChallenge(linkId: string): Promise<{ challenge: string }> {
    return this.json("POST", `/api/v1/links/${encodeURIComponent(linkId)}/challenge`, {
      anonymous: true,
      json: {},
    });
  }

  /** Opens a link session, with a guest key for someone editing. */
  linkSession(
    linkId: string,
    body: {
      challenge: string;
      signature: string;
      guest?: { id: string; signPk: string; certificate: string };
    },
  ): Promise<LinkSessionWire> {
    return this.json("POST", `/api/v1/links/${encodeURIComponent(linkId)}/session`, {
      anonymous: true,
      json: body,
    });
  }

  /** The roster, through the link session. */
  linkRoster(linkId: string): Promise<RosterWire> {
    return this.json("GET", `/api/v1/links/${encodeURIComponent(linkId)}/roster`, {
      device: true,
    });
  }

  /** The epoch chain, through the link session. */
  linkChain(linkId: string): Promise<{ chain: { epoch: number; wrappedPrevious: string }[] }> {
    return this.json("GET", `/api/v1/links/${encodeURIComponent(linkId)}/chain`, {
      device: true,
    });
  }

  // ---------- Sync ---------- //

  /** Sends records and document updates. */
  push(request: PushRequest): Promise<PushResponse> {
    return this.proto("POST", "/api/v1/sync/push", PushResponseSchema, {
      device: true,
      binary: toBinary(PushRequestSchema, request),
    });
  }

  /** What changed in a space after `since`. */
  changes(spaceId: string, since: bigint, limit: number): Promise<Changes> {
    const query = new URLSearchParams({
      since: since.toString(),
      limit: String(limit),
    });
    return this.proto(
      "GET",
      `/api/v1/sync/spaces/${encodeURIComponent(spaceId)}/changes?${query}`,
      ChangesSchema,
      { device: true },
    );
  }

  /** A note body's log after `after`. */
  docLog(docId: string, after: bigint): Promise<DocLog> {
    const query = new URLSearchParams({ after: after.toString() });
    return this.proto(
      "GET",
      `/api/v1/sync/docs/${encodeURIComponent(docId)}?${query}`,
      DocLogSchema,
      {
        device: true,
      },
    );
  }

  /** Deletes a note body for good. */
  async deleteDoc(docId: string): Promise<void> {
    await this.request("DELETE", `/api/v1/sync/docs/${encodeURIComponent(docId)}`, {
      device: true,
    });
  }

  /** Where to download a blob from. */
  blobTicket(blobId: string): Promise<BlobTicket> {
    return this.proto("GET", `/api/v1/sync/blobs/${encodeURIComponent(blobId)}`, BlobTicketSchema, {
      device: true,
    });
  }

  /** A blob's encrypted bytes from its ticket: this server's own endpoint or pre-signed storage. */
  async blobBytes(ticket: BlobTicket): Promise<Uint8Array> {
    const url = new URL(ticket.url, this.origin || globalThis.location?.origin);
    const sameOrigin = url.origin === (this.origin || globalThis.location?.origin);
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: ticket.method || "GET",
        headers: ticket.headers,
        // Storage elsewhere gets no cookie; this server's own endpoint checks the ticket
        credentials: sameOrigin ? "same-origin" : "omit",
        redirect: "error",
        cache: "no-store",
      });
    } catch {
      throw new ServerError(0, "offline", OFFLINE);
    }
    if (!response.ok) throw await errorFrom(response);
    return new Uint8Array(await response.arrayBuffer());
  }

  /** A one-minute ticket for the realtime socket. */
  realtimeTicket(): Promise<{ ticket: string }> {
    return this.json("POST", "/api/v1/realtime/ticket", {
      device: true,
      json: {},
    });
  }

  /** The realtime socket's address for a ticket. */
  realtimeUrl(ticket: string): string {
    const base = new URL(this.origin || globalThis.location.origin);
    base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
    base.pathname = "/api/v1/realtime";
    base.search = new URLSearchParams({ ticket }).toString();
    return base.toString();
  }

  // ---------- Transport ---------- //

  /** A JSON request, returning the JSON reply (or nothing for an empty one). */
  private async json<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.request(method, path, options);
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** A protobuf request, decoding the reply as `schema`. */
  private async proto<S extends DescMessage>(
    method: string,
    path: string,
    schema: S,
    options: RequestOptions,
  ): Promise<MessageShape<S>> {
    const response = await this.request(method, path, options);
    return fromBinary(schema, new Uint8Array(await response.arrayBuffer()));
  }

  /** Sends one request and turns a refusal into a `ServerError`. */
  private async request(method: string, path: string, options: RequestOptions): Promise<Response> {
    const headers = new Headers({
      accept: "application/json, application/x-protobuf",
    });
    let body: BodyInit | undefined;
    if (options.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(options.json);
    } else if (options.binary) {
      headers.set("content-type", "application/x-protobuf");
      body = options.binary as Uint8Array<ArrayBuffer>;
    }
    if (this.linkToken && !options.anonymous) {
      headers.set("authorization", `Bearer ${this.linkToken}`);
    } else if (options.device) {
      if (!this.deviceId) {
        throw new ServerError(403, "no_device", "This browser isn't set up for this account yet.");
      }
      headers.set("x-cilica-device", this.deviceId);
    }

    let response: Response;
    try {
      response = await this.fetcher(`${this.origin}${path}`, {
        method,
        headers,
        body,
        // The share page never sends the account's cookie: a link is all it has
        credentials: this.linkToken || options.anonymous ? "omit" : "same-origin",
        redirect: "error",
        cache: "no-store",
      });
    } catch {
      throw new ServerError(0, "offline", OFFLINE);
    }
    if (!response.ok) throw await errorFrom(response);
    return response;
  }
}

/** The `ServerError` for a refused response, from the server's error body when it has one. */
async function errorFrom(response: Response): Promise<ServerError> {
  const retry = response.headers.get("retry-after");
  const retryAfterMs = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : null;
  let code = `http_${response.status}`;
  let message = "The server couldn't do that. Try again in a moment.";
  try {
    const body = (await response.json()) as {
      error?: { code?: string; message?: string } | string;
      code?: string;
      message?: string;
    };
    if (body.error && typeof body.error === "object") {
      code = body.error.code ?? code;
      message = body.error.message ?? message;
    } else {
      code = body.code ?? code;
      message = body.message ?? message;
    }
  } catch {
    // Not JSON: keep the generic message
  }
  if (response.status === 401) message = "You've been signed out. Sign in again to keep going.";
  return new ServerError(response.status, code, message, retryAfterMs);
}
