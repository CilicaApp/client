// @vitest-environment node
/**
 * The browser's synced copy across devices: when this browser is registered again as a new
 * device under the same account keys, the copy and its unsent edits carry on; a copy made under
 * other keys (the account started over) is dropped for good.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { MemoryVault, SyncStore } from "./store";

const OLD_DEVICE = "019a0000-0000-7000-8000-0000000000aa";
const NEW_DEVICE = "019a0000-0000-7000-8000-0000000000bb";
const LINEAGE = "019a0000-0000-8000-8000-00000000000a";

/** A copy kept by `OLD_DEVICE` with an unsent edit to a row and an unsent update to a body. */
async function keptCopy(lineage?: string) {
  const vault = new MemoryVault();
  const store = await SyncStore.load(vault, OLD_DEVICE, "", lineage);
  store.edit("note", "n1", () => "record-1", { title: "Draft" });
  const body = new Y.Doc();
  body.getText("body").insert(0, "Unsent");
  store.applyDoc("n1", [Y.encodeStateAsUpdateV2(body)], true);
  store.cursor = 7;
  store.saveMeta(OLD_DEVICE);
  await store.flush();
  return vault;
}

describe("SyncStore across devices", () => {
  it("keeps unsent edits when the browser comes back as a new device under the same keys", async () => {
    const vault = await keptCopy(LINEAGE);
    const store = await SyncStore.load(vault, NEW_DEVICE, "", LINEAGE);
    expect(store.cursor).toBe(7);
    expect(store.recordFor("note", "n1")).toMatchObject({ dirty: true, recordId: "record-1" });
    expect(store.docs.get("n1")?.pending).toHaveLength(1);

    // New edits come after the old device's
    const before = store.clock.latest();
    store.edit("note", "n1", () => "record-1", { title: "Final" });
    expect(store.clock.latest().slice(0, 16) > before.slice(0, 16)).toBe(true);
  });

  it("drops a copy made under other keys, for good", async () => {
    const vault = await keptCopy(LINEAGE);
    const store = await SyncStore.load(vault, NEW_DEVICE, "", "another-lineage");
    expect(store.records.size).toBe(0);
    expect(store.docs.size).toBe(0);
    expect(store.cursor).toBe(0);
    expect((await vault.entries("record:")).size).toBe(0);
    expect(await vault.get("sync:meta")).toBeUndefined();
  });

  it("keeps a copy from before lineages only for the device that made it", async () => {
    const vault = await keptCopy();
    expect((await SyncStore.load(vault, OLD_DEVICE, "", LINEAGE)).records.size).toBe(1);
    expect((await SyncStore.load(vault, NEW_DEVICE, "", LINEAGE)).records.size).toBe(0);
  });
});
