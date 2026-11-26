/**
 * The web editor's connection to the server it is served from (docs/sync/server-api.md).
 *
 * Every request goes to the same origin with the browser's own session cookie; nothing else
 * authenticates it and no token is ever held in script. Requests made as this browser's device
 * carry `X-Cilica-Device`, which also makes them non-simple, so another site can't forge one.
 * Redirects are never followed, and nothing is cached by the browser.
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

// ---------- Wire types ---------- //

/** `GET /api/v1/me`. */
export interface MeWire {
  account: { id: string; email: string; name?: string; emailVerified?: boolean };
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
  signIn: { password: boolean; magicLink: boolean; passkey: boolean; social: string[] };
  signUp: "open" | "invite" | "domains" | "closed";
  features: Record<string, { details?: Record<string, unknown> }>;
  links: { upgrade?: string; billing?: string; privacy?: string; support?: string };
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
  createdAt?: string;
  lastSeenAt?: string;
  revokedAt?: string;
}

/** `GET /api/v1/keys`. */
export interface KeyStatusWire {
  account: { signPk: string; encPk: string } | null;
  hasRecovery: boolean;
  devices: ListedDeviceWire[];
  removedDevices: ListedDeviceWire[];
}

/** This device as it introduces itself. */
export interface DeviceWire {
  id: string;
  name: string;
  platform: "web";
  signPk: string;
  encPk: string;
}

/** `GET /api/v1/devices/approvals/{id}/result`. */
export type ApprovalResultWire =
  | { status: "pending" | "denied" | "expired" }
  | { status: "approved"; sealedAccountKeys: string; certificate: string; certifiedAtMs: number };

/** A request waiting for this device to approve it. */
export interface PendingApprovalWire {
  /** The request's id, which approving and denying name. */
  id: string;
  /** The new device's id, which its pairing code and certificate are for. */
  deviceId: string;
  name: string;
  platform: string;
  signPk: string;
  encPk: string;
  createdAt?: string;
  requestedAt?: string;
  expiresAt: string;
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

// ---------- Client ---------- //

/** Options for one request. */
interface RequestOptions {
  /** Send as this browser's device. */
  device?: boolean;
  /** JSON body. */
  json?: unknown;
  /** Binary (protobuf) body. */
  binary?: Uint8Array;
}

/** Requests to the server, as the signed-in person and, once registered, as this browser. */
export class ServerClient {
  /** This browser's device id once it is registered for the session. */
  deviceId: string | null = null;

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
    personalSpace: { id: string; grant: { wrapped: string; signature: string } };
  }): Promise<void> {
    await this.json("POST", "/api/v1/keys", { json: body });
  }

  /** Replaces the recovery wrap after making a new recovery key. */
  async replaceRecovery(wrapped: string): Promise<void> {
    await this.json("PUT", "/api/v1/keys/recovery", { device: true, json: { wrapped } });
  }

  /** Asks the account's devices to approve this one. */
  requestApproval(device: DeviceWire): Promise<{ id: string; expiresAt: string }> {
    return this.json("POST", "/api/v1/devices/approvals", { json: device });
  }

  /** The answer to this browser's approval request. */
  approvalResult(id: string): Promise<ApprovalResultWire> {
    return this.json("GET", `/api/v1/devices/approvals/${encodeURIComponent(id)}/result`);
  }

  /** Ends this browser's approval request. */
  async cancelApproval(id: string): Promise<void> {
    await this.json("DELETE", `/api/v1/devices/approvals/${encodeURIComponent(id)}`);
  }

  /** The account keys wrapped by the recovery key. */
  recoveryWrap(): Promise<{ wrapped: string }> {
    return this.json("GET", "/api/v1/keys/recovery");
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

  /** New devices waiting for approval. */
  pendingApprovals(): Promise<{ approvals: PendingApprovalWire[] }> {
    return this.json("GET", "/api/v1/devices/approvals", { device: true });
  }

  /** Approves a new device with the account keys sealed to it and its certificate. */
  async approve(
    id: string,
    body: { sealedAccountKeys: string; certificate: string; certifiedAtMs: number },
  ): Promise<void> {
    await this.json("POST", `/api/v1/devices/approvals/${encodeURIComponent(id)}/approve`, {
      device: true,
      json: body,
    });
  }

  /** Turns a new device down. */
  async deny(id: string): Promise<void> {
    await this.json("POST", `/api/v1/devices/approvals/${encodeURIComponent(id)}/deny`, {
      device: true,
      json: {},
    });
  }

  /** Removes a device from the account and ends its session. */
  async removeDevice(id: string): Promise<void> {
    await this.json("DELETE", `/api/v1/devices/${encodeURIComponent(id)}`, { device: true });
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
    const query = new URLSearchParams({ since: since.toString(), limit: String(limit) });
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
    return this.json("POST", "/api/v1/realtime/ticket", { device: true, json: {} });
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
    const headers = new Headers({ accept: "application/json, application/x-protobuf" });
    let body: BodyInit | undefined;
    if (options.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(options.json);
    } else if (options.binary) {
      headers.set("content-type", "application/x-protobuf");
      body = options.binary as Uint8Array<ArrayBuffer>;
    }
    if (options.device) {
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
        credentials: "same-origin",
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
