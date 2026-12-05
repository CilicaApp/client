/**
 * Notes and categories in the browser, read from the synced records and note bodies in
 * `SyncStore` and written back to them as local edits, so every change syncs like one made on a
 * computer. Rows take the shape the desktop's tables give them (`crates/store/src/sync/collections.rs`):
 * a note's columns are its record's fields, and its body is its Yjs document's Markdown (through
 * the web core, so it reads exactly as it does on the desktop) with its properties on top.
 *
 * Lists, search and links run on the shared in-memory implementations in `ipc/local/`.
 *
 * A shared note lives in a space of its own (`ipc/web/sharing`): its own fields (title, kind,
 * meeting times, properties…) and body come from that space's store, while its category, order
 * and Trash state stay this person's own, in the personal space, as on the desktop.
 */
import * as Y from "yjs";
import { fromBase64, toBase64 } from "@/features/note/noteDoc";
import type { LinkIndex } from "@/ipc/local/links";
import { snippetFrom, summaryOf } from "@/ipc/local/notes";
import type { NoteIndex } from "@/ipc/local/search";
import type {
  Category,
  CategoryColor,
  Note,
  NoteBodySaved,
  NoteSummary,
  NoteVersion,
  Person,
  Transcript,
} from "@/ipc/types";
import { joinProperties, splitProperties, withKeptProperties } from "@/lib/properties";
import { normalizeHex } from "@/ui/color";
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
const VIEW_ONLY =
  "You can view this note but not change it. Ask whoever shared it to make you an editor.";

/** The note fields that are the note's own and go to everyone in it (`crates/store/src/sync/shared.rs`). */
export const SHARED_NOTE_FIELDS = new Set([
  "title",
  "kind",
  "meeting_app",
  "started_at",
  "ended_at",
  "duration_ms",
  "created_at",
  "updated_at",
  "quotes_json",
  "transcript_timed",
  "speaker_detection",
  "snippet",
  "properties",
]);

/** A shared note this browser holds. */
export interface SharedNoteSource {
  noteId: string;
  /** The space's store: the note's own record and its body. */
  store: SyncStore;
  /** The server id of the note's record in its space. */
  recordId: string;
  canEdit: boolean;
}

/** The shared notes this browser holds, by note id. */
export type SharedNotesSource = () => Map<string, SharedNoteSource>;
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
    /** The shared notes, each in its own space. */
    private readonly shared: SharedNotesSource = () => new Map(),
    /** Only notes shared with this person show and can be made (a plan with the web editor for shared notes only). */
    private readonly onlyShared = false,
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
        color_index: colorIndex(values.color_index),
        color_hex: colorHex(values.color_hex),
      });
    }
    this.notes.clear();
    const shared = this.shared();
    for (const record of this.store.live("note")) {
      if (this.onlyShared && !shared.has(record.localId)) continue;
      this.notes.set(record.localId, this.noteFrom(record));
    }
    for (const source of shared.values()) {
      const note = this.sharedNoteFrom(source);
      if (note) this.notes.set(source.noteId, note);
    }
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
    if (this.onlyShared) {
      throw new NotesError(
        "invalid",
        "Your plan opens notes shared with you in the browser. Write your own notes in Cilica on your computer.",
      );
    }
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
      if (this.shared().has(id)) {
        throw new NotesError(
          "invalid",
          "That note is shared. Stop sharing it, or leave it, before deleting it for good.",
        );
      }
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
    const state = this.bodyStore(noteId).doc(noteId).state;
    const diff = stateVector ? Y.diffUpdateV2(state, fromBase64(stateVector)) : state;
    return toBase64(Y.convertUpdateFormatV2ToV1(diff));
  }

  /** Takes in the editor's changes (base64 v1) and returns the Markdown they derive. */
  applyDocUpdate(noteId: string, update: string): NoteBodySaved {
    const note = this.live(noteId);
    this.requireEditable(noteId);
    const changed = this.bodyStore(noteId).applyDoc(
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
    this.requireEditable(noteId);
    const { yaml, body } = splitProperties(next);
    const store = this.bodyStore(noteId);
    const updates = this.core.applyMarkdown(store.doc(noteId).state, body, this.clientId);
    if (updates.length) store.applyDoc(noteId, updates, true);
    const properties = yaml?.trim() ? yaml : null;
    if (properties !== this.propertiesOf(noteId)) this.writeNote(noteId, { properties });
    return summaryOf(this.bodyChanged(note));
  }

  /** Changes a note's properties (the YAML block on top of its body). */
  setProperties(noteId: string, edit: (yaml: string) => string): NoteSummary {
    const note = this.live(noteId);
    const next = edit(this.propertiesOf(noteId) ?? "").trim();
    this.writeNote(noteId, { properties: next || null, updated_at: stamp() });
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

  /** Gives a category one of the sixteen colours or a custom hex colour, or takes it off with null. */
  setColor(categoryId: string, color: CategoryColor | null): Category {
    this.category(categoryId);
    let index: number | null = null;
    let hex: string | null = null;
    if (color?.kind === "palette") {
      if (!Number.isInteger(color.index) || color.index < 1 || color.index > 16)
        throw new NotesError("invalid", "Pick a colour from 1 to 16.");
      index = color.index;
    } else if (color?.kind === "custom") {
      hex = normalizeHex(color.hex);
      if (!hex) throw new NotesError("invalid", "Use a hex colour with six digits, like #3b82f6.");
    }
    this.store.edit("category", categoryId, () => this.recordId("category", categoryId), {
      color_index: index,
      color_hex: hex,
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
    this.writeNote(note.id, values);
    this.wrote({});
    return this.refreshNote(note.id);
  }

  /**
   * Writes a note's columns: for a shared note, its own fields to its space (only for someone who
   * may edit it) and the rest (category, order, Trash) to this person's own space.
   */
  private writeNote(noteId: string, values: Record<string, FieldValue>): void {
    const shared = this.shared().get(noteId);
    if (!shared) {
      this.store.edit("note", noteId, () => this.recordId("note", noteId), values);
      return;
    }
    const own = Object.entries(values).filter(([name]) => SHARED_NOTE_FIELDS.has(name));
    const personal = Object.entries(values).filter(([name]) => !SHARED_NOTE_FIELDS.has(name));
    if (own.length) {
      // Moving `updated_at` alone along with a personal change isn't an edit of the note
      const edits = own.filter(([name]) => name !== "updated_at" || personal.length === 0);
      if (edits.length && !shared.canEdit) throw new NotesError("invalid", VIEW_ONLY);
      if (edits.length)
        shared.store.edit("note", noteId, () => shared.recordId, Object.fromEntries(own));
    }
    if (personal.length)
      this.store.edit(
        "note",
        noteId,
        () => this.recordId("note", noteId),
        Object.fromEntries(personal),
      );
  }

  /** Throws when the note is shared with this person to view only. */
  private requireEditable(noteId: string): void {
    const shared = this.shared().get(noteId);
    if (shared && !shared.canEdit) throw new NotesError("invalid", VIEW_ONLY);
  }

  /** The store that holds a note's body: its space's for a shared note. */
  private bodyStore(noteId: string): SyncStore {
    return this.shared().get(noteId)?.store ?? this.store;
  }

  /** A shared note from its own record in its space and this person's own fields here. */
  private sharedNoteFrom(source: SharedNoteSource): Note | null {
    const own = source.store.recordFor("note", source.noteId);
    const ownValues = own ? (recordValues(own.state) ?? null) : {};
    if (ownValues === null) return null;
    const personal = this.store.recordFor("note", source.noteId);
    const personalValues = personal ? (recordValues(personal.state) ?? {}) : {};
    const merged: Record<string, FieldValue> = {};
    for (const [name, value] of Object.entries(personalValues))
      if (!SHARED_NOTE_FIELDS.has(name)) merged[name] = value;
    Object.assign(merged, ownValues);
    return this.noteFromValues(source.noteId, merged);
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
    const shared = this.shared().get(noteId);
    if (shared) {
      const note = this.sharedNoteFrom(shared);
      if (!note) throw new NotesError("not_found", NOTE_GONE);
      this.notes.set(noteId, note);
      return note;
    }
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
    return this.noteFromValues(record.localId, recordValues(record.state) ?? {});
  }

  /** A note as the UI shows it, from its columns and body. */
  private noteFromValues(noteId: string, values: Record<string, FieldValue>): Note {
    const category =
      typeof values.category_id === "string" && this.categories.has(values.category_id)
        ? values.category_id
        : null;
    const properties =
      typeof values.properties === "string" && values.properties.trim() ? values.properties : null;
    const markdown = this.markdownOf(noteId);
    return {
      id: noteId,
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
    const record = this.bodyStore(noteId).recordFor("note", noteId);
    const value = record ? recordValues(record.state)?.properties : null;
    return typeof value === "string" && value.trim() ? value : null;
  }

  /** The Markdown of a note's body, derived by the web core and kept until the body changes. */
  private markdownOf(noteId: string): string {
    const doc = this.bodyStore(noteId).docs.get(noteId);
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

/** A category's palette colour, 1 to 16, or null for none. */
function colorIndex(value: FieldValue | undefined): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 16
    ? value
    : null;
}

/** A category's custom colour as `#rrggbb`, or null for none. */
function colorHex(value: FieldValue | undefined): string | null {
  return typeof value === "string" ? normalizeHex(value) : null;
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
