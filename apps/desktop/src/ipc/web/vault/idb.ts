/**
 * A small promise wrapper over IndexedDB: one database with a few object stores keyed by string.
 * Values are whatever structured clone carries, so a non-extractable `CryptoKey` can be kept as is.
 */

/** The web editor's one database. Deleting it is what wipes this browser. */
export const DATABASE = "cilica-web";
const VERSION = 1;

/** The object stores: `meta` holds the wrapping key, `sealed` everything encrypted under it. */
export type StoreName = "meta" | "sealed";

/** Resolves an IndexedDB request. */
function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

/** Resolves when a transaction commits. */
function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction was aborted."));
  });
}

/** The open database. */
export class Database {
  private constructor(private readonly db: IDBDatabase) {}

  /** Opens (creating when needed) the web editor's database. */
  static open(factory: IDBFactory = indexedDB): Promise<Database> {
    const request = factory.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of ["meta", "sealed"] satisfies StoreName[]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      }
    };
    return done(request).then((db) => {
      const database = new Database(db);
      // Another tab deleting the database (signing out) closes this connection rather than block it
      db.onversionchange = () => db.close();
      return database;
    });
  }

  /** Deletes the database and everything in it. Resolves once it's gone. */
  static async destroy(factory: IDBFactory = indexedDB): Promise<void> {
    await done(factory.deleteDatabase(DATABASE));
  }

  /** One value, or `undefined`. */
  get<T>(store: StoreName, key: string): Promise<T | undefined> {
    return done(this.db.transaction(store).objectStore(store).get(key)) as Promise<T | undefined>;
  }

  /** Every key and value whose key starts with `prefix`, in key order. */
  async entries<T>(store: StoreName, prefix: string): Promise<[string, T][]> {
    const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
    const objects = this.db.transaction(store).objectStore(store);
    const [keys, values] = await Promise.all([
      done(objects.getAllKeys(range)),
      done(objects.getAll(range)),
    ]);
    return keys.map((key, i) => [String(key), values[i] as T]);
  }

  /** Writes and deletes in one transaction: a `null` value deletes its key. */
  async write(store: StoreName, changes: [string, unknown][]): Promise<void> {
    if (changes.length === 0) return;
    const tx = this.db.transaction(store, "readwrite");
    const objects = tx.objectStore(store);
    for (const [key, value] of changes) {
      if (value === null) objects.delete(key);
      else objects.put(value, key);
    }
    await committed(tx);
  }

  /** Stores `value` unless `key` already holds one, in one transaction. Resolves with what's stored. */
  async putIfAbsent<T>(store: StoreName, key: string, value: T): Promise<T> {
    const tx = this.db.transaction(store, "readwrite");
    const objects = tx.objectStore(store);
    let stored = value;
    const existing = objects.get(key);
    existing.onsuccess = () => {
      if (existing.result === undefined) objects.put(value, key);
      else stored = existing.result as T;
    };
    await committed(tx);
    return stored;
  }

  /** Closes the connection. */
  close(): void {
    this.db.close();
  }
}
