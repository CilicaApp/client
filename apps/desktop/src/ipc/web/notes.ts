/**
 * Notes and categories in the browser, read from the synced records and note bodies in
 * `SyncStore` and written back to them as local edits, so every change syncs like one made on a
 * computer. Rows take the shape the desktop's tables give them (`crates/store/src/sync/collections.rs`):
 * a note's columns are its record's fields, and its body is its Yjs document's Markdown (through
 * the web core, so it reads exactly as it does on the desktop) with its properties on top.
 *
 * Lists, search and links run on the shared in-memory implementations in `ipc/local/`.
 */
import * as Y from "yjs";
import { fromBase64, toBase64 } from "@/features/note/noteDoc";
import type { LinkIndex } from "@/ipc/local/links";
import { snippetFrom, summaryOf } from "@/ipc/local/notes";
import type { NoteIndex } from "@/ipc/local/search";
import type {
  Category,
  Note,
  NoteBodySaved,
  NoteSummary,
  NoteVersion,
  Person,
  Transcript,
} from "@/ipc/types";
import { joinProperties, splitProperties, withKeptProperties } from "@/lib/properties";
import { newId } from "./bytes";
import type { WebCore } from "./core/core";
import { type FieldValue, recordValues } from "./sync/record";
import type { StoredRecord, SyncStore } from "./sync/store";

/** A refused change, with a message for people. */
export class NotesError extends Error {
  constructor(
    readonly code: "not_found" | "invalid",
    message: string,
  ) {
    super(message);
    this.name = "NotesError";
  }
}

const NOTE_GONE = "That note no longer exists. It may have been deleted.";
const CATEGORY_GONE = "That category no longer exists. It may have been deleted.";

/** What a note made here starts with, for the columns the browser never edits. */
const NEW_NOTE_EXTRAS: Record<string, FieldValue> = {
  duration_ms: null,
  quotes_json: null,
  transcript_timed: 1,
  import_provider: null,
  import_id: null,
  speaker_detection: null,
  properties: null,
};

/** The current time as the desktop writes it: RFC 3339 with microseconds, in UTC. */
export function stamp(ms: number = Date.now()): string {
  return new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");
}

/** The browser's notes and categories, kept in step with the synced records. */
export class WebNotes implements NoteIndex, LinkIndex {
  readonly notes = new Map<string, Note>();
  readonly categories = new Map<string, Category>();
  /** Transcripts, versions and people don't open in the browser: search and links see none. */
  readonly transcripts = new Map<string, Transcript>();
  readonly versions: NoteVersion[] = [];
  readonly people: Person[] = [];
  private readonly markdownCache = new Map<string, { state: Uint8Array; markdown: string }>();
  /** This page's Yjs client id for edits made as Markdown (a restore, a linked mention). */
  private readonly clientId = crypto.getRandomValues(new Uint32Array(1))[0] ?? 1;

  constructor(
    private readonly store: SyncStore,
    private readonly core: WebCore,
    /** The server id of a row's record. */
    private readonly recordId: (collection: string, localId: string) => string,
    /** Categories folded in the sidebar here (view state, not synced). */
    private readonly collapsed: Set<string>,
    /** Called after every local write, to send it. */
    private readonly wrote: (scopes: { collapsed?: boolean }) => void,
  ) {
    this.rebuild();
  }

  // ---------- Reading ---------- //

  /** Rebuilds every note and category from the records (after sync brought changes). */
  rebuild(): void {
    this.categories.clear();
    for (const record of this.store.live("category")) {
      const values = recordValues(record.state) ?? {};
      this.categories.set(record.localId, {
        id: record.localId,
        name: text(values.name),
        position: number(values.position),
        collapsed: this.collapsed.has(record.localId),
      });
    }
    this.notes.clear();
    for (const record of this.store.live("note"))
      this.notes.set(record.localId, this.noteFrom(record));
  }

  /** Live notes in sidebar order: Notes first, then by category, by position, newest first. */
  list(): NoteSummary[] {
    const rank = (id: string | null) =>
      id === null
        ? Number.NEGATIVE_INFINITY
        : (this.categories.get(id)?.position ?? Number.POSITIVE_INFINITY);
    return [...this.notes.values()]
      .filter((note) => !note.deleted_at)
      .sort(
        (a, b) =>
          rank(a.category_id) - rank(b.category_id) ||
          String(a.category_id).localeCompare(String(b.category_id)) ||
          (a.position ?? 0) - (b.position ?? 0) ||
          b.created_at.localeCompare(a.created_at),
      )
      .map(summaryOf);
  }

  /** Notes in Trash, most recently deleted first. */
  trash(): NoteSummary[] {
    return [...this.notes.values()]
      .filter((note) => note.deleted_at)
      .sort((a, b) => String(b.deleted_at).localeCompare(String(a.deleted_at)))
      .map(summaryOf);
  }

  /** Categories in order. */
  categoryList(): Category[] {
    return [...this.categories.values()].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  }

  /** A note, Trash included. */
  note(noteId: string): Note {
    const note = this.notes.get(noteId);
    if (!note) throw new NotesError("not_found", NOTE_GONE);
    return note;
  }

  /** A note that isn't in Trash. */
  live(noteId: string): Note {
    const note = this.note(noteId);
    if (note.deleted_at) {
      throw new NotesError("invalid", "That note is in Trash. Restore it first, then try again.");
    }
    return note;
  }

  // ---------- Notes ---------- //

  /** A new empty note at the top of its category (or of Notes). */
  create(categoryId: string | null): Note {
    if (categoryId !== null) this.category(categoryId);
    const now = stamp();
    const id = newId();
    const values: Record<string, FieldValue> = {
      ...NEW_NOTE_EXTRAS,
      title: "",
      category_id: categoryId,
      kind: "manual",
      meeting_app: null,
      started_at: null,
      ended_at: null,
      position: this.topPosition(categoryId),
      created_at: now,
      updated_at: now,
      deleted_at: null,
      snippet: "",
    };
    this.store.edit("note", id, () => this.recordId("note", id), values);
    this.wrote({});
    return this.refreshNote(id);
  }

  /** Renames a note. */
  rename(noteId: string, title: string): NoteSummary {
    const note = this.live(noteId);
    const next = title.trim();
    if (next === note.title) return summaryOf(note);
    return summaryOf(this.edit(note, { title: next, updated_at: stamp() }));
  }

  /** Moves a note into a category, at `position` or the top. */
  move(noteId: string, categoryId: string | null, position: number | null): NoteSummary {
    const note = this.live(noteId);
    if (categoryId !== null) this.category(categoryId);
    return summaryOf(
      this.edit(note, {
        category_id: categoryId,
        position: position ?? this.topPosition(categoryId, noteId),
      }),
    );
  }

  /** Moves several notes into a category together, in order, before `position` or at the top. */
  moveMany(noteIds: string[], categoryId: string | null, position: number | null): NoteSummary[] {
    if (categoryId !== null) this.category(categoryId);
    if (position !== null && !Number.isFinite(position)) {
      throw new NotesError("invalid", "That position is not a number. Try the move again.");
    }
    const moving = [...new Set(noteIds)].filter(
      (id) => !!this.notes.get(id) && !this.notes.get(id)?.deleted_at,
    );
    const staying = this.bucket(categoryId)
      .filter((note) => !moving.includes(note.id))
      .map((note) => note.position ?? 0);
    const count = moving.length;
    let positions: number[];
    if (position === null) {
      const top = staying.length ? Math.ceil(Math.min(...staying)) : count;
      positions = moving.map((_, i) => top - count + i);
    } else {
      const above = staying.filter((p) => p > position);
      const step = above.length ? (Math.min(...above) - position) / count : 1;
      positions = moving.map((_, i) => position + step * i);
    }
    return moving.map((id, i) =>
      summaryOf(this.edit(this.note(id), { category_id: categoryId, position: positions[i] ?? 0 })),
    );
  }

  /** Moves notes to Trash. Returns how many moved. */
  trashMany(noteIds: string[]): number {
    let moved = 0;
    for (const id of noteIds) {
      const note = this.notes.get(id);
      if (!note || note.deleted_at) continue;
      this.edit(note, { deleted_at: stamp() });
      moved += 1;
    }
    return moved;
  }

  /** Restores notes from Trash to the top of their category (Notes when it's gone). */
  restoreMany(noteIds: string[]): NoteSummary[] {
    const restored: NoteSummary[] = [];
    for (const id of [...noteIds].reverse()) {
      const note = this.notes.get(id);
      if (!note?.deleted_at) continue;
      const category =
        note.category_id && this.categories.has(note.category_id) ? note.category_id : null;
      restored.push(
        summaryOf(
          this.edit(note, {
            deleted_at: null,
            category_id: category,
            position: this.topPosition(category, id),
          }),
        ),
      );
    }
    return restored.reverse();
  }

  /** Deletes notes in Trash for good, everywhere. Returns how many went. */
  deleteMany(noteIds: string[], onlyTrash = true): number {
    let removed = 0;
    for (const id of noteIds) {
      const note = this.notes.get(id);
      if (!note || (onlyTrash && !note.deleted_at)) continue;
      this.store.remove("note", id);
      this.notes.delete(id);
      removed += 1;
    }
    if (removed) this.wrote({});
    return removed;
  }

  /** Removes a new note that was left empty. Returns whether it was. */
  discardIfEmpty(noteId: string): boolean {
    const note = this.notes.get(noteId);
    if (!note || note.deleted_at || note.kind !== "manual") return false;
    if (note.title.trim() || note.body_md.trim()) return false;
    return this.deleteMany([noteId], false) === 1;
  }

  // ---------- Bodies ---------- //

  /** What an editor replica with `stateVector` lacks of a note's body (base64 v1). */
  docUpdate(noteId: string, stateVector: string | null): string {
    this.note(noteId);
    const state = this.store.doc(noteId).state;
    const diff = stateVector ? Y.diffUpdateV2(state, fromBase64(stateVector)) : state;
    return toBase64(Y.convertUpdateFormatV2ToV1(diff));
  }

  /** Takes in the editor's changes (base64 v1) and returns the Markdown they derive. */
  applyDocUpdate(noteId: string, update: string): NoteBodySaved {
    const note = this.live(noteId);
    const changed = this.store.applyDoc(
      noteId,
      [Y.convertUpdateFormatV1ToV2(fromBase64(update))],
      true,
    );
    return {
      summary: summaryOf(changed ? this.bodyChanged(note) : note),
      body_md: this.note(noteId).body_md,
    };
  }

  /** Writes a body as Markdown (a restore, a linked mention) as the smallest edit to its document. */
  setBody(noteId: string, markdown: string): NoteSummary {
    const note = this.live(noteId);
    const next = withKeptProperties(note.body_md, markdown);
    if (next === note.body_md) return summaryOf(note);
    const { yaml, body } = splitProperties(next);
    const updates = this.core.applyMarkdown(this.store.doc(noteId).state, body, this.clientId);
    if (updates.length) this.store.applyDoc(noteId, updates, true);
    const properties = yaml?.trim() ? yaml : null;
    if (properties !== this.propertiesOf(noteId))
      this.store.edit("note", noteId, () => this.recordId("note", noteId), { properties });
    return summaryOf(this.bodyChanged(note));
  }

  /** Changes a note's properties (the YAML block on top of its body). */
  setProperties(noteId: string, edit: (yaml: string) => string): NoteSummary {
    const note = this.live(noteId);
    const next = edit(this.propertiesOf(noteId) ?? "").trim();
    this.store.edit("note", noteId, () => this.recordId("note", noteId), {
      properties: next || null,
      updated_at: stamp(),
    });
    return summaryOf(this.refreshNote(note.id));
  }

  // ---------- Categories ---------- //

  /** A new category at the end. */
  createCategory(name: string): Category {
    const trimmed = requireName(name);
    const id = newId();
    this.store.edit("category", id, () => this.recordId("category", id), {
      name: trimmed,
      position: this.endPosition([...this.categories.values()].map((c) => c.position)),
    });
    this.rebuild();
    this.wrote({});
    return this.category(id);
  }

  /** Renames a category. */
  renameCategory(categoryId: string, name: string): Category {
    this.category(categoryId);
    this.store.edit("category", categoryId, () => this.recordId("category", categoryId), {
      name: requireName(name),
    });
    this.rebuild();
    this.wrote({});
    return this.category(categoryId);
  }

  /** Moves a category to `position`, or to the end. */
  reorderCategory(categoryId: string, position: number | null): Category {
    this.category(categoryId);
    const others = [...this.categories.values()]
      .filter((c) => c.id !== categoryId)
      .map((c) => c.position);
    this.store.edit("category", categoryId, () => this.recordId("category", categoryId), {
      position: position ?? this.endPosition(others),
    });
    this.rebuild();
    this.wrote({});
    return this.category(categoryId);
  }

  /** Folds or unfolds a category in this browser's sidebar. */
  setCollapsed(categoryId: string, collapsed: boolean): Category {
    const category = this.category(categoryId);
    if (collapsed) this.collapsed.add(categoryId);
    else this.collapsed.delete(categoryId);
    category.collapsed = collapsed;
    this.wrote({ collapsed: true });
    return category;
  }

  /** Deletes a category; its notes move to the end of Notes. */
  deleteCategory(categoryId: string): void {
    this.category(categoryId);
    let next = this.endPosition(this.bucket(null).map((note) => note.position));
    const moved = [...this.notes.values()]
      .filter((note) => note.category_id === categoryId)
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    for (const note of moved) {
      const values: Record<string, FieldValue> = { category_id: null };
      if (!note.deleted_at) {
        values.position = next;
        next += 1;
      }
      this.edit(note, values);
    }
    this.store.remove("category", categoryId);
    this.collapsed.delete(categoryId);
    this.rebuild();
    this.wrote({ collapsed: true });
  }

  /** A category. */
  category(categoryId: string): Category {
    const category = this.categories.get(categoryId);
    if (!category) throw new NotesError("not_found", CATEGORY_GONE);
    return category;
  }

  // ---------- Helpers ---------- //

  /** Writes changed columns of a note to its record and returns the note as it now reads. */
  private edit(note: Note, values: Record<string, FieldValue>): Note {
    this.store.edit("note", note.id, () => this.recordId("note", note.id), values);
    this.wrote({});
    return this.refreshNote(note.id);
  }

  /** The body changed: move `updated_at` and, for notes Cilica didn't summarise, the snippet. */
  private bodyChanged(note: Note): Note {
    const fresh = this.refreshNote(note.id);
    const values: Record<string, FieldValue> = { updated_at: stamp() };
    if (fresh.kind !== "meeting" || !fresh.snippet) values.snippet = snippetFrom(fresh.body_md);
    return this.edit(fresh, values);
  }

  /** Reads one note again from its record and body. */
  private refreshNote(noteId: string): Note {
    const record = this.store.recordFor("note", noteId);
    if (!record || record.state.deleted) {
      this.notes.delete(noteId);
      throw new NotesError("not_found", NOTE_GONE);
    }
    const note = this.noteFrom(record);
    this.notes.set(noteId, note);
    return note;
  }

  /** A note as the UI shows it, from its record and body. */
  private noteFrom(record: StoredRecord): Note {
    const values = recordValues(record.state) ?? {};
    const category =
      typeof values.category_id === "string" && this.categories.has(values.category_id)
        ? values.category_id
        : null;
    const properties =
      typeof values.properties === "string" && values.properties.trim() ? values.properties : null;
    const markdown = this.markdownOf(record.localId);
    return {
      id: record.localId,
      title: text(values.title),
      body_md: properties ? joinProperties(properties, markdown) : markdown,
      snippet: text(values.snippet),
      category_id: category,
      kind: values.kind === "meeting" ? "meeting" : "manual",
      meeting_app: optionalText(values.meeting_app),
      started_at: optionalText(values.started_at),
      ended_at: optionalText(values.ended_at),
      position: number(values.position),
      created_at: text(values.created_at) || stamp(0),
      updated_at: text(values.updated_at) || text(values.created_at) || stamp(0),
      deleted_at: optionalText(values.deleted_at),
    };
  }

  /** A note's properties as its record holds them. */
  private propertiesOf(noteId: string): string | null {
    const record = this.store.recordFor("note", noteId);
    const value = record ? recordValues(record.state)?.properties : null;
    return typeof value === "string" && value.trim() ? value : null;
  }

  /** The Markdown of a note's body, derived by the web core and kept until the body changes. */
  private markdownOf(noteId: string): string {
    const doc = this.store.docs.get(noteId);
    if (!doc) return "";
    const cached = this.markdownCache.get(noteId);
    if (cached?.state === doc.state) return cached.markdown;
    let markdown = "";
    try {
      markdown = this.core.markdown([doc.state]);
    } catch {
      console.warn("A note body couldn't be read; showing it empty.");
    }
    this.markdownCache.set(noteId, { state: doc.state, markdown });
    return markdown;
  }

  /** Live notes in a category (or in Notes). */
  private bucket(categoryId: string | null): Note[] {
    return [...this.notes.values()].filter(
      (note) => !note.deleted_at && note.category_id === categoryId,
    );
  }

  /** A position above every note in the category. */
  private topPosition(categoryId: string | null, exceptId?: string): number {
    const positions = this.bucket(categoryId)
      .filter((note) => note.id !== exceptId)
      .map((note) => note.position ?? 0);
    return positions.length ? Math.min(...positions) - 1 : 1;
  }

  /** A position after every one given. */
  private endPosition(positions: (number | null)[]): number {
    const known = positions.filter((p): p is number => p !== null);
    return known.length ? Math.max(...known) + 1 : 1;
  }
}

// ---------- Values ---------- //

/** A text field, or empty. */
function text(value: FieldValue | undefined): string {
  return typeof value === "string" ? value : "";
}

/** A nullable text field. */
function optionalText(value: FieldValue | undefined): string | null {
  return typeof value === "string" ? value : null;
}

/** A number field, or 0. */
function number(value: FieldValue | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** A category name, trimmed, or a `NotesError` when it's empty. */
function requireName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new NotesError("invalid", "Give the category a name.");
  return trimmed;
}
