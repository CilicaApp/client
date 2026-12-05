/**
 * An account that moves to new keys, for tests of `Keys` and of what follows them: the rotation in
 * crates/crypto's `account_rotation` vector, a desktop and this browser certified under each
 * generation, and a server that answers the key, space and sync routes from memory. The crypto is
 * the real web core.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { bytesUuid, toBase64Url } from "./bytes";
import type { PublicKeys, WebCore } from "./core/core";
import { Keys } from "./keys";
import type { ServerClient } from "./server/client";
import {
  ChangesSchema,
  type PushRequest,
  PushResponseSchema,
  RecordResultSchema,
} from "./server/proto/cilica/sync/v1/sync_pb";
import type { Vault } from "./vault/vault";

const VECTORS = join(import.meta.dirname, "../../../../../crates/crypto/tests/vectors");

/** Bytes from a test vector's hex. */
export const hex = (value: unknown) =>
  Uint8Array.from(String(value).match(/../g) ?? [], (h) => Number.parseInt(h, 16));

/** One of crates/crypto's test vectors. */
export const vector = (name: string) =>
  JSON.parse(readFileSync(join(VECTORS, `${name}.json`), "utf8"));

/** `sign_pk || enc_pk`. */
export function concatKeys(keys: PublicKeys): Uint8Array {
  const out = new Uint8Array(64);
  out.set(keys.signPk, 0);
  out.set(keys.encPk, 32);
  return out;
}

/** The rotated account, its devices, and servers and browsers for it. */
export function rotation(core: WebCore) {
  const v = vector("account_rotation");
  const account = bytesUuid(hex(v.account_id));
  const first = hex(v.previous_keys);
  const firstPub = core.publicKeys(first);
  const nextBundle = hex(v.next_bundle);
  const next = core.bundleOpen(nextBundle);
  const nextPub = core.publicKeys(next.accountSecret);
  const DESKTOP = "019a0000-0000-7000-8000-0000000000d1";
  const BROWSER = "019a0000-0000-7000-8000-0000000000b1";
  const OLD = "019a0000-0000-7000-8000-0000000000a1";
  const SPACE = "019a0000-0000-7000-8000-0000000000e1";
  const desktop = core.deviceNew();
  const browser = core.deviceNew();
  const old = core.deviceNew();
  const pair = (keys: PublicKeys) => ({
    signPk: toBase64Url(keys.signPk),
    encPk: toBase64Url(keys.encPk),
  });
  const NAMES: Record<string, string> = {
    [DESKTOP]: "Desktop",
    [BROWSER]: "Chrome on macOS",
    [OLD]: "Old laptop",
  };

  /** A device as the key directory lists it, certified under `generation`. */
  const listed = (id: string, keys: typeof desktop, generation = 1) => ({
    id,
    name: NAMES[id] ?? id,
    platform: id === BROWSER ? "web" : "macos",
    ...pair(keys),
    certificate: toBase64Url(
      core.certify(generation === 1 ? next.accountSecret : first, account, id, keys, 7),
    ),
    certifiedAtMs: 7,
    generation,
  });

  /**
   * `listed`, removed from the account by the desktop, with its signed statement (crypto.md §21).
   */
  const removedBy = (id: string, keys: typeof desktop, generation = 1) => ({
    ...listed(id, keys, generation),
    removal: {
      deviceId: DESKTOP,
      atMs: 9,
      signature: toBase64Url(
        core.removalSign({
          deviceSecret: desktop.secret,
          deviceId: DESKTOP,
          accountId: account,
          removedId: id,
          signedAtMs: 9,
        }),
      ),
    },
  });

  /**
   * A server for the account at `generation`: once rotated, by `statement`, the personal space is
   * at epoch 1 and the new keys wait sealed to this browser. `rotate` moves a generation-0 server
   * on, the way another device removing one does.
   */
  function server(options: { generation?: 0 | 1; statement?: Uint8Array } = {}) {
    const statement = options.statement ?? hex(v.statement);
    const spaceKeys = [core.spaceKeyNew(), core.spaceKeyNew()];
    let change = 0n;
    const server = {
      deviceId: null as string | null,
      generation: options.generation ?? 1,
      collected: [] as number[],
      devices: [] as ReturnType<typeof listed>[],
      removedDevices: [] as (ReturnType<typeof listed> & {
        removal?: ReturnType<typeof removedBy>["removal"];
      })[],
      /** The device that granted the personal space's current key. */
      granter: { id: DESKTOP, secret: desktop.secret },
      /** Whether the rotation left the new keys sealed to this browser. */
      handoffLeft: true,
      /** Runs as this browser collects the new keys, mid-way through following them. */
      collecting: () => {},
      pushed: [] as PushRequest[],
      /** The personal space's key at each epoch. */
      spaceKeys,

      /** Moves the account to generation 1, re-certifying the desktop and this browser. */
      rotate() {
        server.generation = 1;
        server.devices = [listed(DESKTOP, desktop), listed(BROWSER, browser)];
      },

      keyStatus: async () => ({
        account:
          server.generation === 1
            ? {
                ...pair(nextPub),
                generation: 1,
                rotations: [
                  {
                    statement: toBase64Url(statement),
                    previous: toBase64Url(concatKeys(firstPub)),
                  },
                ],
              }
            : { ...pair(firstPub), generation: 0, rotations: [] },
        hasRecovery: true,
        devices: server.devices,
        removedDevices: server.removedDevices,
      }),
      spaces: async () => {
        const epoch = server.generation;
        const grant = core.grant({
          deviceSecret: server.granter.secret,
          deviceId: server.granter.id,
          key: spaceKeys[epoch] as Uint8Array,
          spaceId: SPACE,
          epoch,
          memberAccountId: account,
          member: epoch === 1 ? nextPub : firstPub,
          role: 3,
        });
        return {
          spaces: [
            {
              spaceId: SPACE,
              epoch,
              role: 3,
              grantedBy: server.granter.id,
              wrapped: toBase64Url(grant.wrapped),
              signature: toBase64Url(grant.signature),
              kind: "personal",
              currentEpoch: epoch,
              ownerId: account,
            },
          ],
        };
      },
      handoff: async () => {
        server.collecting();
        const left = server.generation === 1 && server.handoffLeft;
        return {
          handoff: left
            ? {
                generation: 1,
                sealed: toBase64Url(
                  core.sealAccountKeys(nextBundle, account, BROWSER, browser, 7).sealed,
                ),
              }
            : null,
        };
      },
      collectedHandoff: async (generation: number) => void server.collected.push(generation),
      /** Devices removed through this server, with the statement each came with. */
      removals: [] as { id: string; removal: { atMs: number; signature: string } }[],
      removeDevice: async (id: string, removal: { atMs: number; signature: string }) =>
        void server.removals.push({ id, removal }),

      // Sync: nothing to pull, and every push taken
      changes: async (spaceId: string) => create(ChangesSchema, { spaceId, cursor: change }),
      push: async (request: PushRequest) => {
        server.pushed.push(request);
        change += 1n;
        return create(PushResponseSchema, {
          change,
          records: request.records.map((record) =>
            create(RecordResultSchema, {
              id: record.id,
              outcome: { case: "change", value: change },
            }),
          ),
        });
      },
    };
    server.devices = [
      listed(DESKTOP, desktop, server.generation),
      listed(BROWSER, browser, server.generation),
    ];
    return server;
  }

  /** A browser that kept generation 0 the way phase 7 stored it (bare account keys, no generation). */
  async function keptBrowser(on: ReturnType<typeof server>, vault: Vault): Promise<Keys> {
    await vault.write([
      [
        "keys:identity",
        {
          accountId: account,
          deviceId: BROWSER,
          deviceSecret: toBase64Url(browser.secret),
          accountSecret: toBase64Url(first),
        },
      ],
      ["keys:pin", { accountId: account, ...pair(firstPub) }],
    ]);
    return new Keys(core, on as unknown as ServerClient, vault, account, "Chrome", "Cilica");
  }

  return {
    v,
    account,
    firstPub,
    next,
    nextPub,
    DESKTOP,
    BROWSER,
    OLD,
    SPACE,
    old,
    browser,
    pair,
    listed,
    removedBy,
    server,
    keptBrowser,
  };
}
