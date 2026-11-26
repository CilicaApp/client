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
