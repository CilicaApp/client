/**
 * Note documents in the mock (`get_note_doc_update`, `apply_note_doc_update`): one Y.Doc per
 * note, built from its Markdown with the editor's own schema, as Rust builds it with
 * crates/notedoc, and Markdown derived back from it. A body written elsewhere in the mock (the
 * assistant, a restore, a summary) is brought into the document the next time the editor
 * catches up, as one change.
 *
 * The editor's schema is loaded on first use, so the mock stays light for tests that never open
 * a note.
 *
 * `docs` lets other mock modules write to a document directly, as someone else in a shared note
 * would (sharing.ts): `open` hands over the document, `commit` brings what was written into the
 * note's body and tells the editor to catch up.
 */
import type { Editor } from "@tiptap/core";
import * as Y from "yjs";
import { FRAGMENT, fromBase64, toBase64 } from "@/features/note/noteDoc";
import type { NoteBodySaved, NoteSummary } from "@/ipc/types";
import { bodyOf } from "@/lib/properties";
import { requireNote } from "./notes";
import type { MockContext } from "./state";

interface Entry {
  doc: Y.Doc;
  /** The note's `body_md` the document was last in step with. */
  body: string;
}

/** Markdown in and out of Yjs fragments, through a headless editor with the note schema. */
interface Codec {
  write(markdown: string, fragment: Y.XmlFragment): void;
  read(fragment: Y.XmlFragment): string;
}

let codec: Promise<Codec> | null = null;

function loadCodec(): Promise<Codec> {
  codec ??= Promise.all([
    import("@tiptap/core"),
    import("@tiptap/y-tiptap"),
    import("@/features/note/editor/extensions"),
  ]).then(([{ Editor }, yTiptap, { noteExtensions }]) => {
    const editor: Editor = new Editor({ extensions: noteExtensions() });
    return {
      write(markdown, fragment) {
        const json = editor.markdown?.parse(markdown) ?? { type: "doc", content: [] };
        yTiptap.prosemirrorToYXmlFragment(editor.schema.nodeFromJSON(json), fragment);
      },
      read(fragment) {
        const node = yTiptap.yXmlFragmentToProseMirrorRootNode(fragment, editor.schema);
        return editor.markdown?.serialize(node.toJSON()) ?? "";
      },
    };
  });
  return codec;
}

export function noteDocCommands(
  ctx: MockContext,
  saveBody: (noteId: string, markdown: string) => NoteSummary,
) {
  const docs = new Map<string, Entry>();

  /** The note's document, in step with its body. */
  async function entryFor(noteId: string): Promise<Entry> {
    const note = requireNote(ctx.state, noteId);
    const { write } = await loadCodec();
    let entry = docs.get(noteId);
    if (!entry) {
      entry = { doc: new Y.Doc(), body: note.body_md };
      const fragment = entry.doc.getXmlFragment(FRAGMENT);
      entry.doc.transact(() => write(bodyOf(note.body_md), fragment));
      docs.set(noteId, entry);
    } else if (entry.body !== note.body_md) {
      const fragment = entry.doc.getXmlFragment(FRAGMENT);
      entry.doc.transact(() => write(bodyOf(note.body_md), fragment));
      entry.body = note.body_md;
    }
    return entry;
  }

  return {
    docs: {
      async open(noteId: string): Promise<Y.Doc> {
        return (await entryFor(noteId)).doc;
      },
      async commit(noteId: string): Promise<void> {
        const entry = await entryFor(noteId);
        const { read } = await loadCodec();
        saveBody(noteId, read(entry.doc.getXmlFragment(FRAGMENT)));
        entry.body = requireNote(ctx.state, noteId).body_md;
        ctx.emit({ type: "data_changed", scopes: ["notes"], note_id: noteId });
      },
    },

    async getNoteDocUpdate(noteId: string, stateVector: string | null): Promise<string> {
      const { doc } = await entryFor(noteId);
      const update = stateVector
        ? Y.encodeStateAsUpdate(doc, fromBase64(stateVector))
        : Y.encodeStateAsUpdate(doc);
      return toBase64(update);
    },

    async applyNoteDocUpdate(noteId: string, update: string): Promise<NoteBodySaved> {
      const entry = await entryFor(noteId);
      Y.applyUpdate(entry.doc, fromBase64(update));
      const { read } = await loadCodec();
      const summary = saveBody(noteId, read(entry.doc.getXmlFragment(FRAGMENT)));
      entry.body = requireNote(ctx.state, noteId).body_md;
      return { summary, body_md: entry.body };
    },
  };
}
