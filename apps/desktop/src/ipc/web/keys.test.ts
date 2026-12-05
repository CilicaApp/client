// @vitest-environment node
/**
 * Unlocking a browser: the password just signed in with (its export key left by the sign-in page),
 * the recovery key, keys pinned on first sight, the personal space key opened from a certified
 * device's grant, turning password unlock on, and removing the browser. A stand-in server answers like the real one; the crypto is the real
 * web core, with crates/crypto's test vectors for the account.
 */
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bytesUuid, fromBase64Url, toBase64Url } from "./bytes";
import { testCore } from "./core/testing";
import { Keys } from "./keys";
import { type KeyStatusWire, type ServerClient, ServerError } from "./server/client";
import { claimSignInSecret } from "./signInSecret";
import { hex, rotation, vector } from "./testing";
import { Vault } from "./vault/vault";

const core = testCore();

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

/** The export key a password sign-in gives, as the sign-in page leaves it. */
const EXPORT_KEY = new Uint8Array(64).fill(5);

/** What the server's sign-in page leaves after a password sign-in. */
function signedInWithPassword(exportKey = EXPORT_KEY): void {
  sessionStorage.setItem(
    "cilica.password-unlock",
    JSON.stringify({ exportKey: toBase64Url(exportKey), at: Date.now() }),
  );
}

/** The wire answer for a bundle sealed to `exportKey`'s key by `secret`'s account keys. */
function passwordWrap(accountId: string, secret: Uint8Array, exportKey = EXPORT_KEY) {
  const bundle = core.bundleFirst(accountId, secret);
  const { certificate, wrap, endorsement } = core.passwordAdd({
    bundle,
    exportKey,
    accountId,
    createdAtMs: 1,
  });
  return {
    publicKey: "",
    certificate: toBase64Url(certificate),
    wrap: toBase64Url(wrap),
    generation: 0,
    endorsement: { generation: 0, signature: toBase64Url(endorsement) } as {
      generation: number;
      signature: string;
    } | null,
  };
}

/** What a device sends to let the password unlock. */
interface PasswordBody {
  certificate: string;
  wrap: string;
  endorsement: { generation: number; signature: string };
}

/** The server's answer when the password doesn't unlock. */
const NO_PASSWORD_WRAP = new ServerError(404, "no_password_wrap", "Not found.");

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
  const server = {
    deviceId: null as string | null,
    removed: [] as string[],
    registered: [] as Record<string, unknown>[],
    /** What the password unlocks, when it does. */
    password: null as ReturnType<typeof passwordWrap> | null,
    keyStatus: async (): Promise<KeyStatusWire> => ({
      account:
        options.hasAccountKeys === false
          ? null
          : {
              signPk: toBase64Url(accountPublic.signPk),
              encPk: toBase64Url(accountPublic.encPk),
            },
      hasRecovery: true,
      passwordUnlock: server.password !== null,
      devices,
      removedDevices: [],
    }),
    passwordUnlock: async () => {
      if (!server.password) throw NO_PASSWORD_WRAP;
      return server.password;
    },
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
    /** A computer turns password unlock on with `secret`'s account keys. */
    sealToPassword(secret: Uint8Array = accountSecret) {
      server.password = passwordWrap(ACCOUNT, secret);
    },
  };
  return server;
}

let factory: IDBFactory;
beforeEach(() => {
  factory = new IDBFactory();
  sessionStorage.clear();
});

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
  it("unlocks with the password just signed in with and registers a device the account certified", async () => {
    const server = fakeServer();
    server.sealToPassword();
    const { keys } = await keysFor(server);
    signedInWithPassword();

    // The bundle opens and this browser registers; the vector's grant then isn't an owner's
    const status = await keys.check();
    expect(status.type === "unavailable" && status.problem).toContain("couldn't verify");
    const device = server.registered[0] as Record<string, string | number>;
    expect(device.platform).toBe("web");
    expect(
      core.verifyCertificate({
        accountId: ACCOUNT,
        deviceId: String(device.id),
        keys: {
          signPk: fromBase64Url(String(device.signPk)),
          encPk: fromBase64Url(String(device.encPk)),
        },
        certifiedAtMs: Number(device.certifiedAtMs),
        certificate: fromBase64Url(String(device.certificate)),
        pinned: accountPublic,
      }),
    ).toBe(true);
    expect(sessionStorage.getItem("cilica.password-unlock")).toBeNull();
  });

  it("refuses a password wrap the pinned keys didn't certify", async () => {
    const server = fakeServer();
    // A server sealing keys of its own to the password
    server.sealToPassword(new Uint8Array(core.deviceNew().secret));
    const { keys } = await keysFor(server);
    signedInWithPassword();
    const status = await keys.check();
    expect(status.type).toBe("needs_unlock");
    expect(status.type === "needs_unlock" && status.problem).toContain("couldn't verify");
    expect(server.registered).toEqual([]);
    expect(keys.unlocked()).toBeNull();
  });

  it("refuses keys the password never endorsed", async () => {
    const server = fakeServer();
    server.sealToPassword();
    if (server.password) server.password.endorsement = null;
    const { keys } = await keysFor(server);
    signedInWithPassword();
    const status = await keys.check();
    expect(status.type === "needs_unlock" && status.problem).toContain("couldn't verify");
    expect(server.registered).toEqual([]);
    expect(keys.unlocked()).toBeNull();
  });

  it("stays locked, saying why, when the password can't unlock", async () => {
    const server = fakeServer();
    server.sealToPassword();
    const { keys } = await keysFor(server);

    // Another password's key: it was set before a reset
    signedInWithPassword(new Uint8Array(64).fill(6));
    const status = await keys.check();
    expect(status.type === "needs_unlock" && status.has_password).toBe(true);
    expect(status.type === "needs_unlock" && status.problem).toContain("couldn't unlock");

    // Password unlock is off: the usual unlock screen, with nothing to say
    server.password = null;
    signedInWithPassword();
    expect(await keys.check()).toEqual({
      type: "needs_unlock",
      has_recovery_key: true,
      has_passkey: false,
      has_password: false,
      problem: null,
    });
    expect(server.registered).toEqual([]);
  });

  it("notices when the server's keys for the account change", async () => {
    const server = fakeServer();
    const { keys } = await keysFor(server);
    await keys.check();
    const swapped = core.deviceNew();
    server.keyStatus = async () => ({
      account: {
        signPk: toBase64Url(swapped.signPk),
        encPk: toBase64Url(swapped.encPk),
      },
      hasRecovery: true,
      devices: [],
      removedDevices: [],
    });
    expect((await keys.check()).type).toBe("keys_changed");
  });

  it("says the account started over when the pinned keys are gone, then makes way for new ones", async () => {
    const server = fakeServer();
    const { keys } = await keysFor(server);
    await keys.check();
    const at = "2026-11-30T09:00:00.000Z";
    server.keyStatus = async () => ({
      account: null,
      hasRecovery: false,
      startedOverAt: at,
      devices: [],
      removedDevices: [],
    });
    expect(await keys.check()).toEqual({
      type: "started_over",
      server_name: expect.any(String),
      at,
    });
    expect(keys.unlocked()).toBeNull();
    expect((await keys.startFresh()).type).toBe("needs_set_up");
  });

  it("still stops when pinned keys vanish without a start-over", async () => {
    const server = fakeServer();
    const { keys } = await keysFor(server);
    await keys.check();
    server.keyStatus = async () => ({
      account: null,
      hasRecovery: false,
      devices: [],
      removedDevices: [],
    });
    expect((await keys.check()).type).toBe("keys_changed");
    expect((await keys.startFresh()).type).toBe("keys_changed");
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
      account: {
        signPk: toBase64Url(pub.signPk),
        encPk: toBase64Url(pub.encPk),
      },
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
    server.sealToPassword();
    signedInWithPassword();
    expect((await keys.check()).type).toBe("unavailable");
    const stored = await vault.get<{ deviceId: string; bundle: string }>("keys:identity");
    expect(core.bundleOpen(fromBase64Url(String(stored?.bundle))).accountSecret).toEqual(
      accountSecret,
    );

    // A second visit finds the keys in the vault without unlocking again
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
    recoveryWraps: [] as string[],
    /** What the password unlocks, once a device turned it on. */
    password: null as PasswordBody | null,
    keyStatus: async () => ({
      account: init ? { signPk: init.signPk, encPk: init.encPk } : null,
      hasRecovery: init !== null,
      passwordUnlock: server.password !== null,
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
    setPasswordUnlock: async (body: PasswordBody) => {
      server.password = body;
    },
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
    expect(keys.current()).toEqual({
      type: "ready",
      recovery_key_saved: false,
      password_unlock: false,
    });
    const init = server.init();
    if (!init) throw new Error("nothing was published");
    const published = {
      signPk: fromBase64Url(init.signPk),
      encPk: fromBase64Url(init.encPk),
    };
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
    expect(init.recoveryVersion).toBe(2);
    expect(
      core.recoveryOpen(code, server.accountId, fromBase64Url(init.recoveryWrap), published, 0),
    ).toEqual(keys.unlocked()?.bundle);
    expect((await keys.personalKeys()).epoch).toBe(0);

    // Saved once confirmed, and the keys are in the vault for the next visit
    await keys.confirmRecoveryKey();
    expect(keys.current()).toEqual({
      type: "ready",
      recovery_key_saved: true,
      password_unlock: false,
    });
    const again = new Keys(
      core,
      server as unknown as ServerClient,
      vault,
      server.accountId,
      "Chrome on macOS",
      "Cilica",
    );
    expect(await again.check()).toEqual({
      type: "ready",
      recovery_key_saved: true,
      password_unlock: false,
    });
  });

  it("turns password unlock on after setting up, however long setting up took", async () => {
    const server = freshServer();
    const keys = new Keys(
      core,
      server as unknown as ServerClient,
      await Vault.open(factory),
      server.accountId,
      "Chrome on macOS",
      "Cilica",
    );
    signedInWithPassword();
    claimSignInSecret();
    expect((await keys.check()).type).toBe("needs_set_up");

    // An hour on the plan step, then setting up: the password still turns on
    const later = Date.now() + 60 * 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      expect(await keys.check()).toMatchObject({ type: "needs_set_up" });
      await keys.setUp();
      expect(keys.current()).toMatchObject({ type: "ready", password_unlock: true });
      expect(server.password?.endorsement.generation).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("turns password unlock on with the password just signed in with", async () => {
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

    // Signing in with the password while it's off turns it on: the bundle sealed to its key,
    // under a certificate from the account's keys
    signedInWithPassword();
    expect(await keys.check()).toMatchObject({ type: "ready", password_unlock: true });
    const sealed = server.password;
    if (!sealed) throw new Error("nothing was sealed to the password");
    expect(
      core.passwordOpen({
        exportKey: EXPORT_KEY,
        accountId: server.accountId,
        certificate: fromBase64Url(sealed.certificate),
        wrap: fromBase64Url(sealed.wrap),
        expected: published,
        generation: 0,
        endorsement: {
          generation: sealed.endorsement.generation,
          signature: fromBase64Url(sealed.endorsement.signature),
          keys: published,
        },
      }),
    ).toEqual({ bundle: keys.unlocked()?.bundle, current: true });

    // A new recovery key replaces the wrap and has to be confirmed again
    const { code } = await keys.newRecoveryKey();
    expect(
      core.recoveryOpen(
        code,
        server.accountId,
        fromBase64Url(server.recoveryWraps[0] ?? ""),
        published,
        0,
      ),
    ).toEqual(keys.unlocked()?.bundle);
    expect(keys.current()).toEqual({
      type: "ready",
      recovery_key_saved: false,
      password_unlock: true,
    });
  });
});

describe("Keys following the account's rotations", () => {
  const fixture = rotation(core);
  const { v, account, next, firstPub, nextPub, DESKTOP, BROWSER, OLD, old, browser } = fixture;
  const { listed, removedBy } = fixture;
  const rotatedServer = fixture.server;
  const keptBrowser = async (server: ReturnType<typeof rotatedServer>, vault?: Vault) =>
    fixture.keptBrowser(server, vault ?? (await Vault.open(factory)));

  it("follows a verified rotation, collects its handoff and checks devices by generation", async () => {
    const server = rotatedServer();
    const keys = await keptBrowser(server);
    expect((await keys.check()).type).toBe("ready");
    const identity = keys.unlocked();
    expect(identity?.generation).toBe(1);
    expect(identity?.accountSecret).toEqual(next.accountSecret);
    // Record ids carry on from generation 0
    expect(identity?.recordKey).toEqual(next.recordKey);
    expect(server.collected).toEqual([1]);
    expect(keys.generations()).toEqual([firstPub, nextPub]);
    const trusted = await keys.trustedDevices();
    expect([...trusted.current.keys()].sort()).toEqual([BROWSER, DESKTOP].sort());
  });

  it("stops when a rotation doesn't follow from the pinned keys", async () => {
    // A statement made by someone who never held the pinned keys
    const forged = hex(v.statement);
    forged[100] = (forged[100] ?? 0) ^ 1;
    const server = rotatedServer({ statement: forged });
    const keys = await keptBrowser(server);
    expect((await keys.check()).type).toBe("keys_changed");
    expect(server.collected).toEqual([]);
  });

  it("never trusts a device certified under an older generation, nor a key it grants", async () => {
    // A device the rotation left out, still listed with its generation-0 certificate, granted the
    // personal space's current key
    const server = rotatedServer();
    server.devices.push(listed(OLD, old, 0));
    server.granter = { id: OLD, secret: old.secret };
    const keys = await keptBrowser(server);
    const status = await keys.check();
    expect(status.type === "unavailable" && status.problem).toContain("couldn't verify");

    // What it wrote before still opens; it's not one of the account's devices now
    const trusted = await keys.trustedDevices();
    expect([...trusted.current.keys()].sort()).toEqual([BROWSER, DESKTOP].sort());
    expect(trusted.removed.has(OLD)).toBe(true);
  });

  it("forgets its keys only on a removal a device of the account signed", async () => {
    // The server leaves this browser out and lists it as removed, with no statement
    const server = rotatedServer();
    server.devices = server.devices.filter((device) => device.id !== BROWSER);
    server.removedDevices.push(listed(BROWSER, browser));
    const vault = await Vault.open(factory);
    const keys = await keptBrowser(server, vault);
    const status = await keys.check();
    expect(status.type === "unavailable" && status.problem).toContain("couldn't verify");
    expect(await vault.get("keys:identity")).toBeDefined();

    // Nor with one signed by a key that isn't the named device's
    const forged = removedBy(BROWSER, browser);
    server.removedDevices = [{ ...forged, removal: { ...forged.removal, deviceId: OLD } }];
    server.devices.push(listed(OLD, old));
    expect((await keys.check()).type).toBe("unavailable");
    expect(await vault.get("keys:identity")).toBeDefined();

    // The desktop removed it and signed that: it's gone
    server.removedDevices = [removedBy(BROWSER, browser)];
    const removed = await keys.check();
    expect(removed.type === "needs_unlock" && removed.problem).toContain("was removed");
    expect(await vault.get("keys:identity")).toBeUndefined();
  });

  it("still trusts a device the server lists as removed without a statement", async () => {
    const server = rotatedServer();
    server.devices.push(listed(OLD, old));
    server.removedDevices.push(listed(OLD, old));
    const keys = await keptBrowser(server);
    expect((await keys.check()).type).toBe("ready");
    expect((await keys.trustedDevices()).current.has(OLD)).toBe(true);
  });

  it("signs only the old removals it remembers, never a current device", async () => {
    // Removed before statements existed: the old laptop, which this browser remembers, and a
    // tablet it doesn't. It also remembers a laptop the server lists as current
    const TABLET = "019a0000-0000-7000-8000-0000000000e1";
    const LAPTOP = "019a0000-0000-7000-8000-0000000000e2";
    const server = rotatedServer();
    server.removedDevices.push(listed(OLD, old), listed(TABLET, old));
    server.devices.push(listed(LAPTOP, old));
    const vault = await Vault.open(factory);
    await vault.write([["keys:removed", { accountId: account, ids: [OLD, LAPTOP] }]]);
    const keys = await keptBrowser(server, vault);
    expect((await keys.check()).type).toBe("ready");

    // Only the old laptop's removal is signed, by this browser
    expect(server.removals.map((removal) => removal.id)).toEqual([OLD]);
    const [{ removal }] = server.removals as [(typeof server.removals)[number]];
    const verified = core.verifyRemoval({
      accountId: account,
      removedId: OLD,
      signerId: BROWSER,
      signedAtMs: removal.atMs,
      signature: fromBase64Url(removal.signature),
      signerSignPk: browser.signPk,
    });
    expect(verified).toBe(true);
  });

  it("never signs a removal on the server's word alone", async () => {
    // Listed as removed with no statement, and never seen removed here
    const server = rotatedServer();
    server.removedDevices.push(listed(OLD, old));
    const keys = await keptBrowser(server);
    expect((await keys.check()).type).toBe("ready");
    expect(server.removals).toEqual([]);
  });

  it("never trusts a device it saw removed again, even with a current certificate", async () => {
    const server = rotatedServer();
    server.removedDevices.push(removedBy(OLD, old));
    const vault = await Vault.open(factory);
    const keys = await keptBrowser(server, vault);
    expect((await keys.check()).type).toBe("ready");
    expect((await keys.trustedDevices()).removed.has(OLD)).toBe(true);

    // Later the server lists it as current again
    server.removedDevices.length = 0;
    server.devices.push(listed(OLD, old));

    // Remembered across visits: never current
    const again = new Keys(
      core,
      server as unknown as ServerClient,
      vault,
      account,
      "Chrome",
      "Cilica",
    );
    expect((await again.check()).type).toBe("ready");
    expect((await again.trustedDevices()).current.has(OLD)).toBe(false);
    expect((await again.devices()).find((device) => device.id === OLD)?.verified).toBe(false);
  });
});
