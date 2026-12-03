// @vitest-environment node
/**
 * The browser's encrypted store: values are ciphertext at rest under a key script can't read out,
 * can't be moved between names, and wiping leaves nothing behind.
 */
import { IDBFactory } from "fake-indexeddb";
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { DATABASE, Database } from "./idb";
import { Vault } from "./vault";

let factory: IDBFactory;

beforeEach(() => {
  factory = new IDBFactory();
});

/** What IndexedDB holds for a name, as raw stored bytes. */
async function rawBytes(name: string): Promise<Uint8Array> {
  const db = await Database.open(factory);
  const stored = await db.get<{ iv: Uint8Array; data: ArrayBuffer }>("sealed", name);
  db.close();
  if (!stored) throw new Error("nothing stored");
  return new Uint8Array(stored.data);
}

describe("Vault", () => {
  it("keeps values encrypted at rest and reads them back", async () => {
    const vault = await Vault.open(factory);
    await vault.write([["identity", { secret: "MARKER-SECRET-VALUE", n: 3 }]]);
    expect(await vault.get("identity")).toEqual({ secret: "MARKER-SECRET-VALUE", n: 3 });
    const raw = new TextDecoder().decode(await rawBytes("identity"));
    expect(raw).not.toContain("MARKER-SECRET-VALUE");
    vault.close();

    // A second open uses the same key
    const again = await Vault.open(factory);
    expect(await again.get("identity")).toEqual({ secret: "MARKER-SECRET-VALUE", n: 3 });
    again.close();
  });

  it("gives two tabs opening an empty store together the same key", async () => {
    const [first, second] = await Promise.all([Vault.open(factory), Vault.open(factory)]);
    await first.write([["identity", { n: 1 }]]);
    expect(await second.get("identity")).toEqual({ n: 1 });
    first.close();
    second.close();
  });

  it("uses a wrapping key that can't be exported", async () => {
    const vault = await Vault.open(factory);
    vault.close();
    const db = await Database.open(factory);
    const key = await db.get<CryptoKey>("meta", "wrap-key");
    db.close();
    expect(key?.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", key as CryptoKey)).rejects.toThrow();
  });

  it("refuses a value moved to another name or tampered with", async () => {
    const vault = await Vault.open(factory);
    await vault.write([
      ["a", { v: 1 }],
      ["b", { v: 2 }],
    ]);
    const db = await Database.open(factory);
    const a = await db.get("sealed", "a");
    await db.write("sealed", [["b", a]]);
    const stored = (await db.get("sealed", "a")) as { iv: Uint8Array; data: ArrayBuffer };
    const flipped = new Uint8Array(stored.data.slice(0));
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    await db.write("sealed", [["a", { iv: stored.iv, data: flipped.buffer }]]);
    db.close();
    expect(await vault.get("b")).toBeUndefined();
    expect(await vault.get("a")).toBeUndefined();
    vault.close();
  });

  it("lists by prefix and deletes with null", async () => {
    const vault = await Vault.open(factory);
    await vault.write([
      ["record:1", 1],
      ["record:2", 2],
      ["doc:1", 3],
    ]);
    await vault.write([["record:1", null]]);
    expect([...(await vault.entries("record:")).entries()]).toEqual([["record:2", 2]]);
    vault.close();
  });

  it("wipes everything, including the wrapping key", async () => {
    const vault = await Vault.open(factory);
    await vault.write([["identity", { secret: "x" }]]);
    vault.close();
    await Vault.wipe(factory);
    const names = await factory.databases();
    expect(names.map((d) => d.name)).not.toContain(DATABASE);
    const fresh = await Vault.open(factory);
    expect(await fresh.get("identity")).toBeUndefined();
    fresh.close();
  });
});
