// @vitest-environment node
/**
 * Unlocking a browser: approval from another device (with matching pairing codes), the recovery
 * key, keys pinned on first sight, the personal space key opened from a certified device's grant,
 * and removing the browser. A stand-in server answers like the real one; the crypto is the real
 * web core, with crates/crypto's test vectors for the account.
 */
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it } from "vitest";
import { bytesUuid, fromBase64Url, toBase64Url } from "./bytes";
import { testCore } from "./core/testing";
import { Keys } from "./keys";
import type { ServerClient } from "./server/client";
import { Vault } from "./vault/vault";

const core = testCore();
const VECTORS = join(import.meta.dirname, "../../../../../crates/crypto/tests/vectors");
const hex = (v: unknown) =>
  Uint8Array.from(String(v).match(/../g) ?? [], (h) => Number.parseInt(h, 16));
const vector = (name: string) => JSON.parse(readFileSync(join(VECTORS, `${name}.json`), "utf8"));

// The account from the grant vector: its keys, a granting device and a space. The vector's grant
// is an editor's, so the browser opens the key and then refuses it as the personal space's (only
// an owner grant is); the end-to-end run covers a real personal space.
const grantVector = vector("space_key_grant");
const ACCOUNT = bytesUuid(hex(grantVector.member_account_id));
const accountSecret = hex(grantVector.member_account_keys);
const accountPublic = core.publicKeys(accountSecret);
const GRANTER = bytesUuid(hex(grantVector.granter_device_id));
const granterKeys = core.publicKeys(hex(grantVector.granter_device_keys));
const grant = hex(grantVector.grant);

/** A server holding one account with one computer, answering the routes `Keys` calls. */
function fakeServer(options: { hasAccountKeys?: boolean } = {}) {
  const devices = [
    {
      id: GRANTER,
      name: "Desktop",
      platform: "macos",
      signPk: toBase64Url(granterKeys.signPk),
      encPk: toBase64Url(granterKeys.encPk),
      certificate: toBase64Url(core.certify(accountSecret, ACCOUNT, GRANTER, granterKeys, 1)),
      certifiedAtMs: 1,
    },
  ];
  const approvals = new Map<
    string,
    { device: Record<string, string>; answer?: Record<string, unknown> }
  >();
  const server = {
    deviceId: null as string | null,
    removed: [] as string[],
    registered: [] as Record<string, unknown>[],
    keyStatus: async () => ({
      account:
        options.hasAccountKeys === false
          ? null
          : { signPk: toBase64Url(accountPublic.signPk), encPk: toBase64Url(accountPublic.encPk) },
      hasRecovery: true,
      devices,
      removedDevices: [],
    }),
    requestApproval: async (device: Record<string, string>) => {
      approvals.set(device.id as string, { device });
      return { id: device.id as string, expiresAt: new Date(Date.now() + 600_000).toISOString() };
    },
    approvalResult: async (id: string) => approvals.get(id)?.answer ?? { status: "pending" },
    cancelApproval: async (id: string) => void approvals.delete(id),
    spaces: async () => ({
      spaces: [
        {
          spaceId: bytesUuid(grant.slice(0, 16)),
          epoch: grantVector.epoch,
          role: grantVector.role,
          grantedBy: GRANTER,
          wrapped: toBase64Url(grant.slice(53, 133)),
          signature: toBase64Url(grant.slice(133)),
          kind: "personal",
          currentEpoch: grantVector.epoch,
          ownerId: ACCOUNT,
        },
      ],
    }),
    registerRecovered: async (device: Record<string, unknown>) => {
      server.registered.push(device);
      devices.push(device as never);
    },
    removeDevice: async (id: string) => void server.removed.push(id),
    /** The desktop approves a waiting browser: account keys sealed to it, its certificate. */
    approveAll(secret: Uint8Array = accountSecret, at = 2) {
      for (const [id, entry] of approvals) {
        const keys = {
          signPk: fromBase64Url(String(entry.device.signPk)),
          encPk: fromBase64Url(String(entry.device.encPk)),
        };
        const { sealed, certificate } = core.sealAccountKeys(secret, ACCOUNT, id, keys, at);
        entry.answer = {
          status: "approved",
          sealedAccountKeys: toBase64Url(sealed),
          certificate: toBase64Url(certificate),
          certifiedAtMs: at,
        };
        devices.push({
          ...entry.device,
          certificate: toBase64Url(certificate),
          certifiedAtMs: at,
        } as never);
      }
    },
    /** What the browser would show on the desktop for each request. */
    pairingCodes: () =>
      [...approvals.entries()].map(([id, { device }]) =>
        core.pairingCode(ACCOUNT, id, {
          signPk: fromBase64Url(String(device.signPk)),
          encPk: fromBase64Url(String(device.encPk)),
        }),
      ),
  };
  return server;
}

let factory: IDBFactory;
beforeEach(() => {
  factory = new IDBFactory();
});

/** Resolves once the status becomes `type` (the browser looks for an answer every 3 seconds). */
function settled(keys: Keys, type: string): Promise<void> {
  return new Promise((resolve) => {
    if (keys.current().type === type) return resolve();
    const stop = keys.onChange((status) => {
      if (status.type !== type) return;
      stop();
      resolve();
    });
  });
}

/** Keys for the account against `server`, with a fresh vault. */
async function keysFor(server: ReturnType<typeof fakeServer>) {
  const vault = await Vault.open(factory);
  return {
    vault,
    keys: new Keys(
      core,
      server as unknown as ServerClient,
      vault,
      ACCOUNT,
      "Chrome on macOS",
      "Cilica",
    ),
  };
}

describe("Keys", { timeout: 10_000 }, () => {
  it("pins the account's keys and is approved by another device with the same pairing code", async () => {
    const server = fakeServer();
    const { keys } = await keysFor(server);
    expect((await keys.check()).type).toBe("needs_unlock");

    const waiting = await keys.requestApproval();
    expect(waiting.type).toBe("awaiting_approval");
    const code = waiting.type === "awaiting_approval" ? waiting.pairing_code : "";
    expect(server.pairingCodes()).toEqual([code]);

    server.approveAll();
    await settled(keys, "unavailable");
    const status = keys.current();
    expect(status.type === "unavailable" && status.problem).toContain("couldn't verify");
    expect(keys.unlocked()).toBeNull();
  });

  it("refuses account keys that aren't the pinned ones", async () => {
    const server = fakeServer();
    const { keys } = await keysFor(server);
    await keys.check();
    await keys.requestApproval();
    // A server sealing keys of its own to the browser
    server.approveAll(new Uint8Array(core.deviceNew().secret));
    await settled(keys, "needs_unlock");
    const status = keys.current();
    expect(status.type).toBe("needs_unlock");
    expect(status.type === "needs_unlock" && status.problem).toContain("couldn't verify");
    expect(keys.unlocked()).toBeNull();
  });

  it("notices when the server's keys for the account change", async () => {
    const server = fakeServer();
    const { keys } = await keysFor(server);
    await keys.check();
    const swapped = core.deviceNew();
    server.keyStatus = async () => ({
      account: { signPk: toBase64Url(swapped.signPk), encPk: toBase64Url(swapped.encPk) },
      hasRecovery: true,
      devices: [],
      removedDevices: [],
    });
    expect((await keys.check()).type).toBe("keys_changed");
  });

  it("asks for a computer when the account has no keys yet", async () => {
    const { keys } = await keysFor(fakeServer({ hasAccountKeys: false }));
    expect((await keys.check()).type).toBe("needs_set_up");
  });

  it("unlocks with the recovery key and registers a device the account certified", async () => {
    const recovery = vector("recovery");
    const recoveryAccount = bytesUuid(hex(recovery.account_id));
    const recoverySecret = hex(recovery.account_keys);
    const pub = core.publicKeys(recoverySecret);
    const server = fakeServer();
    server.keyStatus = async () => ({
      account: { signPk: toBase64Url(pub.signPk), encPk: toBase64Url(pub.encPk) },
      hasRecovery: true,
      devices: [],
      removedDevices: [],
    });
    Object.assign(server, {
      recoveryWrap: async () => ({ wrapped: toBase64Url(hex(recovery.wrap)) }),
    });
    const vault = await Vault.open(factory);
    const keys = new Keys(
      core,
      server as unknown as ServerClient,
      vault,
      recoveryAccount,
      "Firefox on Linux",
      "Cilica",
    );
    await keys.check();

    await expect(keys.recover("not a key")).rejects.toThrow("typo");
    await keys.recover(recovery.recovery_code);
    const device = server.registered[0] as Record<string, string | number>;
    expect(device.platform).toBe("web");
    expect(
      core.verifyCertificate({
        accountId: recoveryAccount,
        deviceId: String(device.id),
        keys: {
          signPk: fromBase64Url(String(device.signPk)),
          encPk: fromBase64Url(String(device.encPk)),
        },
        certifiedAtMs: Number(device.certifiedAtMs),
        certificate: fromBase64Url(String(device.certificate)),
        pinned: pub,
      }),
    ).toBe(true);
  });

  it("keeps its keys in the vault only, and forgets them when it's removed", async () => {
    const server = fakeServer();
    const { keys, vault } = await keysFor(server);
    await keys.check();
    await keys.requestApproval();
    server.approveAll();
    await settled(keys, "unavailable");
    const stored = await vault.get<{ deviceId: string; accountSecret: string }>("keys:identity");
    expect(fromBase64Url(String(stored?.accountSecret))).toEqual(accountSecret);

    // A second visit finds the keys in the vault without asking for approval again
    const again = new Keys(
      core,
      server as unknown as ServerClient,
      vault,
      ACCOUNT,
      "Chrome on macOS",
      "Cilica",
    );
    expect((await again.check()).type).not.toBe("needs_unlock");

    await again.removeThisBrowser();
    expect(server.removed).toEqual([stored?.deviceId]);
    expect(again.current().type).toBe("off");
  });
});

/** What a first device publishes. */
type InitBody = Parameters<ServerClient["initializeKeys"]>[0];

/** A server for an account with no keys yet, which keeps what the first device publishes. */
function freshServer() {
  const ACCOUNT_ID = "019a0000-0000-7000-8000-00000000f1f1";
  let init: InitBody | null = null;
  const server = {
    accountId: ACCOUNT_ID,
    deviceId: null as string | null,
    init: () => init,
    approved: [] as Record<string, unknown>[],
    pending: [] as Record<string, string>[],
    recoveryWraps: [] as string[],
    keyStatus: async () => ({
      account: init ? { signPk: init.signPk, encPk: init.encPk } : null,
      hasRecovery: init !== null,
      devices: init ? [init.device] : [],
      removedDevices: [],
    }),
    initializeKeys: async (body: InitBody) => {
      init = body;
    },
    spaces: async () => ({
      spaces: init
        ? [
            {
              spaceId: init.personalSpace.id,
              epoch: 0,
              role: 3,
              grantedBy: init.device.id,
              wrapped: init.personalSpace.grant.wrapped,
              signature: init.personalSpace.grant.signature,
              kind: "personal",
              currentEpoch: 0,
              ownerId: ACCOUNT_ID,
            },
          ]
        : [],
    }),
    pendingApprovals: async () => ({ approvals: server.pending }),
    approve: async (id: string, body: Record<string, unknown>) =>
      void server.approved.push({ id, ...body }),
    replaceRecovery: async (wrapped: string) => void server.recoveryWraps.push(wrapped),
  };
  return server;
}

describe("Keys as the account's first device", () => {
  it("sets up the account's keys, the recovery key and the personal space", async () => {
    const server = freshServer();
    const vault = await Vault.open(factory);
    const keys = new Keys(
      core,
      server as unknown as ServerClient,
      vault,
      server.accountId,
      "Chrome on macOS",
      "Cilica",
    );
    expect((await keys.check()).type).toBe("needs_set_up");

    const { code } = await keys.setUp();
    expect(keys.current()).toEqual({ type: "ready", recovery_key_saved: false });
    const init = server.init();
    if (!init) throw new Error("nothing was published");
    const published = { signPk: fromBase64Url(init.signPk), encPk: fromBase64Url(init.encPk) };
    expect(init.device.platform).toBe("web");

    // The certificate verifies under the published keys, the recovery key opens their wrap,
    // and the personal space key opens from the owner grant
    expect(
      core.verifyCertificate({
        accountId: server.accountId,
        deviceId: init.device.id,
        keys: {
          signPk: fromBase64Url(init.device.signPk),
          encPk: fromBase64Url(init.device.encPk),
        },
        certifiedAtMs: init.device.certifiedAtMs,
        certificate: fromBase64Url(init.device.certificate),
        pinned: published,
      }),
    ).toBe(true);
    expect(
      core.recoveryOpen(code, server.accountId, fromBase64Url(init.recoveryWrap), published),
    ).toEqual(keys.unlocked()?.accountSecret);
    expect((await keys.personalKeys()).epoch).toBe(0);

    // Saved once confirmed, and the keys are in the vault for the next visit
    await keys.confirmRecoveryKey();
    expect(keys.current()).toEqual({ type: "ready", recovery_key_saved: true });
    const again = new Keys(
      core,
      server as unknown as ServerClient,
      vault,
      server.accountId,
      "Chrome on macOS",
      "Cilica",
    );
    expect(await again.check()).toEqual({ type: "ready", recovery_key_saved: true });
  });

  it("approves a new device with the pairing code of that device's keys", async () => {
    const server = freshServer();
    const vault = await Vault.open(factory);
    const keys = new Keys(
      core,
      server as unknown as ServerClient,
      vault,
      server.accountId,
      "Chrome on macOS",
      "Cilica",
    );
    await keys.check();
    await keys.setUp();
    const published = core.publicKeys(keys.unlocked()?.accountSecret ?? new Uint8Array());

    // A computer asks to join: the request has its own id, the device another
    const computer = core.deviceNew();
    const deviceId = "019a0000-0000-7000-8000-00000000c0c0";
    server.pending.push({
      id: "019a0000-0000-7000-8000-00000000a0a0",
      deviceId,
      name: "Ada's Mac",
      platform: "macos",
      signPk: toBase64Url(computer.signPk),
      encPk: toBase64Url(computer.encPk),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const [request] = await keys.approvals();
    expect(request?.pairing_code).toBe(core.pairingCode(server.accountId, deviceId, computer));

    await keys.approve("019a0000-0000-7000-8000-00000000a0a0");
    const answer = server.approved[0] as {
      id: string;
      sealedAccountKeys: string;
      certificate: string;
      certifiedAtMs: number;
    };
    expect(answer.id).toBe("019a0000-0000-7000-8000-00000000a0a0");
    const opened = core.openApproval({
      deviceSecret: computer.secret,
      accountId: server.accountId,
      deviceId,
      sealed: fromBase64Url(answer.sealedAccountKeys),
      certificate: fromBase64Url(answer.certificate),
      certifiedAtMs: answer.certifiedAtMs,
      pinned: published,
    });
    expect(opened).toEqual(keys.unlocked()?.accountSecret);

    // A new recovery key replaces the wrap and has to be confirmed again
    const { code } = await keys.newRecoveryKey();
    expect(
      core.recoveryOpen(
        code,
        server.accountId,
        fromBase64Url(server.recoveryWraps[0] ?? ""),
        published,
      ),
    ).toEqual(opened);
    expect(keys.current()).toEqual({ type: "ready", recovery_key_saved: false });
  });
});
