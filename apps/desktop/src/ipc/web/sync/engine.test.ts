// @vitest-environment node
/**
 * The sync engine in an open page while the account moves to new keys (crypto.md §15): a round
 * that meets the rotation follows it behind the scenes and sends what was edited meanwhile, and
 * one that can't says why and keeps the edits. The crypto is the real web core.
 */
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { testCore } from "../core/testing";
import type { Keys } from "../keys";
import type { ServerClient } from "../server/client";
import { rotation } from "../testing";
import { Vault } from "../vault/vault";
import { SyncEngine } from "./engine";
import { MemoryVault, SyncStore } from "./store";

const core = testCore();
const fixture = rotation(core);
const engines: SyncEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
});

/** A browser unlocked at generation 0, its synced copy and its engine, against `server`. */
async function openPage(server: ReturnType<typeof fixture.server>) {
  const keys = await fixture.keptBrowser(server, await Vault.open(new IDBFactory()));
  expect((await keys.check()).type).toBe("ready");
  const store = await SyncStore.load(new MemoryVault(), fixture.BROWSER);
  const engine = new SyncEngine(core, server as unknown as ServerClient, keys, store, {
    changed: () => {},
    status: () => {},
    entitlementsChanged: () => {},
    sessionEnded: () => {},
  });
  engines.push(engine);
  const statuses: string[] = [];
  keys.onChange((status) => statuses.push(status.type));
  return { keys, store, engine, statuses };
}

/** A local edit to a note's title. */
function rename(keys: Keys, store: SyncStore, noteId: string, title: string) {
  store.edit("note", noteId, () => keys.recordId("note", noteId), { title });
}

describe("SyncEngine when the account moves to new keys", () => {
  it("follows them behind the scenes and sends edits made before and during it", async () => {
    const server = fixture.server({ generation: 0 });
    const { keys, store, engine, statuses } = await openPage(server);

    // Edited before the rotation reaches this page, and again while it collects the new keys
    rename(keys, store, "note-a", "Before");
    server.rotate();
    server.collecting = () => rename(keys, store, "note-b", "During");
    await engine.drain();

    // Synced under the new keys without leaving ready
    expect(engine.status()).toEqual({ type: "synced" });
    expect(keys.unlocked()?.generation).toBe(1);
    expect(server.collected).toEqual([1]);
    expect(statuses.every((type) => type === "ready")).toBe(true);
    expect((await keys.personalKeys()).keys.get(1)).toEqual(server.spaceKeys[1]);

    // Both edits went up, sealed at the new epoch
    const sent = server.pushed.flatMap((push) => push.records);
    expect(sent.map((record) => record.id).sort()).toEqual(
      [keys.recordId("note", "note-a"), keys.recordId("note", "note-b")].sort(),
    );
    for (const record of sent) expect(core.header(record.envelope).epoch).toBe(1);
    expect(store.recordFor("note", "note-a")?.dirty).toBe(false);
    expect(store.recordFor("note", "note-b")?.dirty).toBe(false);
  });

  it("says when following them needs the person, and keeps the edits", async () => {
    // The rotation left no keys for this browser
    const server = fixture.server({ generation: 0 });
    const { keys, store, engine } = await openPage(server);
    rename(keys, store, "note-a", "Waiting");
    server.handoffLeft = false;
    server.rotate();
    await engine.drain();

    // The page asks to unlock again, and sync says why it stopped
    const status = keys.current();
    expect(status.type === "needs_unlock" && status.problem).toContain("none were left");
    const sync = engine.status();
    expect(sync.type === "problem" && sync.message).toContain("none were left");

    // Nothing went up under the old keys, and the edit is still waiting
    expect(server.pushed).toEqual([]);
    expect(store.recordFor("note", "note-a")?.dirty).toBe(true);
  });
});
