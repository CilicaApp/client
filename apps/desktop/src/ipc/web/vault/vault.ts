/**
 * Everything the web editor keeps in this browser, encrypted at rest (docs/proposals/server-plan.md
 * §3, §6): the device and account keys, the space keys and the local cache of synced content.
 *
 * A random AES-256-GCM key, created non-extractable with WebCrypto, is kept in IndexedDB; every
 * other value is JSON encrypted under it, with its own name as associated data so values can't be
 * swapped between entries. Script on this origin can use the key but never read it out, and
 * nothing secret goes to localStorage, cookies or URLs. Wiping deletes the whole database.
 */
import { fromUtf8, utf8 } from "../bytes";
import { Database } from "./idb";

/** Where the wrapping key lives in the `meta` store. */
const WRAP_KEY = "wrap-key";

/** One encrypted value as stored. */
interface SealedValue {
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

/** The browser's encrypted store. */
export class Vault {
  private constructor(
    private readonly db: Database,
    private readonly key: CryptoKey,
  ) {}

  /** Opens the store, creating its non-extractable wrapping key the first time. */
  static async open(factory?: IDBFactory): Promise<Vault> {
    const db = await Database.open(factory);
    let key = await db.get<CryptoKey>("meta", WRAP_KEY);
    if (!key) {
      const fresh = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]);
      // Two tabs opening an empty store together both use the first key stored
      key = await db.putIfAbsent("meta", WRAP_KEY, fresh);
    }
    return new Vault(db, key);
  }

  /** Deletes everything this browser keeps: keys, cache and the wrapping key itself. */
  static async wipe(factory?: IDBFactory): Promise<void> {
    await Database.destroy(factory);
  }

  /** The value stored as `name`, or `undefined` (also when it doesn't decrypt). */
  async get<T>(name: string): Promise<T | undefined> {
    const sealed = await this.db.get<SealedValue>("sealed", name);
    return sealed ? this.open<T>(name, sealed) : undefined;
  }

  /** Every value whose name starts with `prefix`, by name. Values that don't decrypt are left out. */
  async entries<T>(prefix: string): Promise<Map<string, T>> {
    const rows = await this.db.entries<SealedValue>("sealed", prefix);
    const opened = await Promise.all(rows.map(([name, sealed]) => this.open<T>(name, sealed)));
    const out = new Map<string, T>();
    rows.forEach(([name], i) => {
      const value = opened[i];
      if (value !== undefined) out.set(name, value);
    });
    return out;
  }

  /** Stores and deletes values in one transaction; `null` deletes. */
  async write(changes: [string, unknown][]): Promise<void> {
    const sealed = await Promise.all(
      changes.map(
        async ([name, value]): Promise<[string, SealedValue | null]> => [
          name,
          value === null ? null : await this.seal(name, value),
        ],
      ),
    );
    await this.db.write("sealed", sealed);
  }

  /** Closes the connection; the data stays. */
  close(): void {
    this.db.close();
  }

  /** Encrypts a value under the wrapping key, bound to its name. */
  private async seal(name: string, value: unknown): Promise<SealedValue> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = utf8(JSON.stringify(value));
    try {
      const data = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: utf8(name) },
        this.key,
        plaintext,
      );
      return { iv, data };
    } finally {
      plaintext.fill(0);
    }
  }

  /** Decrypts a stored value, or `undefined` when it was tampered with or moved. */
  private async open<T>(name: string, sealed: SealedValue): Promise<T | undefined> {
    try {
      const plaintext = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: sealed.iv, additionalData: utf8(name) },
          this.key,
          sealed.data,
        ),
      );
      try {
        return JSON.parse(fromUtf8(plaintext)) as T;
      } finally {
        plaintext.fill(0);
      }
    } catch {
      return undefined;
    }
  }
}
