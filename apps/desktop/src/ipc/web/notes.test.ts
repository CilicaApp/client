// @vitest-environment node
/**
 * Notes in the browser: rows shaped like the desktop's tables, bodies as Yjs documents read by
 * the web core, every change a local edit queued for sync.
 */
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { fromBase64, toBase64 } from "@/features/note/noteDoc";
import { findNotes } from "@/ipc/local/search";
import { testCore } from "./core/testing";
import { NotesError, stamp, WebNotes } from "./notes";
import { WebSettings } from "./settings";
import { recordValues } from "./sync/record";
import { SyncStore } from "./sync/store";
import { Vault } from "./vault/vault";

const core = testCore();
const DEVICE = "019a0000-0000-7000-8000-0000000000aa";
let store: SyncStore;
let notes: WebNotes;
let writes: number;

beforeEach(async () => {
  const vault = await Vault.open(new IDBFactory());
  store = await SyncStore.load(vault, DEVICE);
  writes = 0;
  let next = 0;
  notes = new WebNotes(
    store,
    core,
    (collection, id) => `${collection}-${id}-${next++}`,
    new Set(),
    () => {
      writes += 1;
    },
  );
});

/** A record's values, or `null`. */
function stateOf(collection: string, localId: string) {
  const record = store.recordFor(collection, localId);
  return record ? recordValues(record.state) : null;
}

/** Types `text` into a fresh editor replica of the note and returns the update it sends. */
function typeInto(noteId: string, text: string): string {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, fromBase64(notes.docUpdate(noteId, null)));
  const fragment = doc.getXmlFragment("default");
  let update: Uint8Array | null = null;
  doc.on("update", (u: Uint8Array) => {
    update = u;
  });
  doc.transact(() => {
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText(text)]);
    fragment.insert(fragment.length, [paragraph]);
  });
  return toBase64(update as unknown as Uint8Array);
}

describe("WebNotes", () => {
  it("makes notes the desktop can write: every column, a time-ordered id, microseconds", () => {
    const note = notes.create(null);
    expect(note.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    const record = store.recordFor("note", note.id);
    expect(record?.dirty).toBe(true);
    const values = record ? recordValues(record.state) : null;
    expect(values).toMatchObject({
      title: "",
      kind: "manual",
      position: 1,
      transcript_timed: 1,
      deleted_at: null,
    });
    expect(String(values?.created_at)).toMatch(/\.\d{6}Z$/);
    expect(writes).toBe(1);
  });

  it("takes the editor's typing, reads the Markdown with the web core and queues the update", () => {
    const note = notes.create(null);
    notes.rename(note.id, "Plan");
    const saved = notes.applyDocUpdate(note.id, typeInto(note.id, "Ship the web editor."));
    expect(saved.body_md).toBe("Ship the web editor.");
    expect(saved.summary.snippet).toBe("Ship the web editor.");
    expect(store.doc(note.id).pending).toHaveLength(1);

    // A replica that has everything gets nothing new back
    const replica = new Y.Doc();
    Y.applyUpdate(replica, fromBase64(notes.docUpdate(note.id, null)));
    const missing = notes.docUpdate(note.id, toBase64(Y.encodeStateVector(replica)));
    const before = Y.encodeStateVector(replica);
    Y.applyUpdate(replica, fromBase64(missing));
    expect(Y.encodeStateVector(replica)).toEqual(before);
  });

  it("writes Markdown as the smallest edit and keeps properties in the record", () => {
    const note = notes.create(null);
    notes.applyDocUpdate(note.id, typeInto(note.id, "First line."));
    notes.setBody(note.id, "---\naliases: [Roadmap]\n---\n\nFirst line, changed.");
    const read = notes.note(note.id);
    expect(read.body_md).toBe("---\naliases: [Roadmap]\n---\n\nFirst line, changed.");
    expect(stateOf("note", note.id)?.properties).toBe("aliases: [Roadmap]");
  });

  it("moves notes, trashes, restores and deletes them for good as tombstones", () => {
    const category = notes.createCategory("Work");
    const a = notes.create(category.id);
    const b = notes.create(null);
    notes.trashMany([a.id]);
    expect(notes.trash().map((n) => n.id)).toEqual([a.id]);
    notes.restoreMany([a.id]);
    expect(notes.note(a.id).category_id).toBe(category.id);

    // Deleting a category moves its notes to Notes
    notes.deleteCategory(category.id);
    expect(notes.note(a.id).category_id).toBeNull();
    expect(store.recordFor("category", category.id)?.state.deleted).toBeTruthy();

    notes.trashMany([b.id]);
    expect(notes.deleteMany([a.id])).toBe(0);
    expect(notes.deleteMany([b.id])).toBe(1);
    expect(store.recordFor("note", b.id)?.state.deleted).toBeTruthy();
    expect(() => notes.note(b.id)).toThrow(NotesError);
  });

  it("is searchable with the shared in-memory search", () => {
    const note = notes.create(null);
    notes.rename(note.id, "Groceries");
    notes.applyDocUpdate(note.id, typeInto(note.id, "Milk and eggs."));
    const hits = findNotes(notes, { text: "eggs" }, 10);
    expect(hits.map((h) => h.note.id)).toEqual([note.id]);
    expect(hits[0]?.excerpt).toContain("<mark>eggs</mark>");
  });

  it("refuses empty names and missing notes with messages for people", () => {
    expect(() => notes.createCategory("  ")).toThrow("Give the category a name.");
    expect(() => notes.note("missing")).toThrow("That note no longer exists");
  });

  it("dates its changes like the desktop", () => {
    expect(stamp(Date.UTC(2026, 10, 26, 10, 0, 0, 123))).toBe("2026-11-26T10:00:00.123000Z");
  });
});

describe("WebSettings", () => {
  it("reads synced settings over defaults, and syncs back only what the record carries", () => {
    const at = "000000000001000000000000";
    store.putRecord({
      recordId: "setting-record",
      collection: "setting",
      localId: "settings",
      change: 3,
      dirty: false,
      state: {
        fields: { "/appearance/theme": ["ridgeline", at], "/appearance/scheme": ["dark", at] },
        deleted: null,
      },
    });
    const settings = new WebSettings(store, () => "setting-record", {});
    expect(settings.current().appearance).toMatchObject({ theme: "ridgeline", scheme: "dark" });

    const { settings: next, local } = settings.update({
      appearance: { theme: "plain" },
      launch_at_login: true,
    });
    expect(next.appearance.theme).toBe("plain");
    expect(store.recordFor("setting", "settings")?.dirty).toBe(true);
    const synced = stateOf("setting", "settings");
    expect(Object.keys(synced ?? {}).sort()).toEqual(["/appearance/scheme", "/appearance/theme"]);
    expect(local.launch_at_login).toBe(true);
  });
});
