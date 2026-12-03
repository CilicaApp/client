import { Editor } from "@tiptap/core";
import { createMockBackend, type MockBackend } from "@/ipc/mock";
import { noteExtensions } from "./editor/extensions";
import { fromBase64, type NoteDocBackend, NoteDocSession, toBase64 } from "./noteDoc";

/** The mock's two document commands, as the session calls them. */
function backendOf(mock: MockBackend): NoteDocBackend {
  return {
    load: (noteId, vector) => mock.commands.getNoteDocUpdate(noteId, vector),
    save: (noteId, update) => mock.commands.applyNoteDocUpdate(noteId, update),
  };
}

/** A note in the mock with `body`, and an editor bound to its document. */
async function openNote(body: string, hooks = {}) {
  const mock = createMockBackend({ seed: "empty", latencyMs: 0 });
  const note = await mock.commands.createNote(null);
  await mock.commands.updateNoteBody(note.id, body);
  const session = new NoteDocSession(note.id, backendOf(mock), hooks, 0);
  await session.open();
  const editor = new Editor({ extensions: noteExtensions({ document: session.doc }) });
  const bodyNow = async () => (await mock.commands.getNote(note.id)).body_md;
  return { mock, note, session, editor, bodyNow };
}

/** Type at the end of the first block, as a person would. */
function typeAtEndOfFirstBlock(editor: Editor, text: string) {
  const end = editor.state.doc.child(0).nodeSize - 1;
  editor.chain().setTextSelection(end).insertContent(text).run();
}

describe("a note's document in the editor", () => {
  it("encodes bytes as base64 and back", () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 251);
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
  });

  it("opens with the note's body and saves typing as its Markdown", async () => {
    const saved: string[] = [];
    const { editor, session, bodyNow } = await openNote("# Plan\n\n- ship", {
      onSaved: (s: { body_md: string }) => saved.push(s.body_md),
    });
    expect(editor.getMarkdown()).toBe("# Plan\n\n- ship");
    expect(session.isDirty()).toBe(false);

    typeAtEndOfFirstBlock(editor, " for Q3");
    expect(session.isDirty()).toBe(true);
    await session.flush();
    expect(session.isDirty()).toBe(false);
    expect(await bodyNow()).toBe("# Plan for Q3\n\n- ship");
    expect(saved).toEqual(["# Plan for Q3\n\n- ship"]);
    editor.destroy();
    session.destroy();
  });

  it("pulls a change made elsewhere and merges it with typing not yet saved", async () => {
    const remote = vi.fn();
    const { mock, note, editor, session, bodyNow } = await openNote("First\n\nSecond", {
      onRemoteChange: remote,
    });
    typeAtEndOfFirstBlock(editor, " typed");
    // Cilica rewrites the body while the typing is unsaved
    await mock.commands.updateNoteBody(note.id, "First\n\nSecond, edited");
    await session.pull();
    expect(remote).toHaveBeenCalledTimes(1);
    expect(editor.getMarkdown()).toBe("First typed\n\nSecond, edited");
    await session.flush();
    expect(await bodyNow()).toBe("First typed\n\nSecond, edited");

    // Nothing new: no change reported
    await session.pull();
    expect(remote).toHaveBeenCalledTimes(1);
    editor.destroy();
    session.destroy();
  });

  it("undoes only the editor's own changes, never one pulled from elsewhere", async () => {
    const { mock, note, editor, session } = await openNote("Alpha\n\nBeta");
    typeAtEndOfFirstBlock(editor, " one");
    await session.flush();
    await mock.commands.updateNoteBody(note.id, "Alpha one\n\nBeta, from Cilica");
    await session.pull();
    editor.commands.undo();
    expect(editor.getMarkdown()).toBe("Alpha\n\nBeta, from Cilica");
    editor.destroy();
    session.destroy();
  });

  it("keeps a change whose save failed and sends it with the next one", async () => {
    const mock = createMockBackend({ seed: "empty", latencyMs: 0 });
    const note = await mock.commands.createNote(null);
    const real = backendOf(mock);
    let fail = true;
    const errors: unknown[] = [];
    const session = new NoteDocSession(
      note.id,
      {
        load: real.load,
        save: (id, update) =>
          fail ? Promise.reject(new Error("disk full")) : real.save(id, update),
      },
      { onSaveError: (e) => errors.push(e) },
      0,
    );
    await session.open();
    const editor = new Editor({ extensions: noteExtensions({ document: session.doc }) });
    editor.commands.insertContent("Kept");
    await session.flush();
    expect(errors).toHaveLength(1);
    expect(session.isDirty()).toBe(true);

    fail = false;
    editor.commands.insertContent(" safe");
    await session.flush();
    expect((await mock.commands.getNote(note.id)).body_md).toBe("Kept safe");
    editor.destroy();
    session.destroy();
  });

  it("opens a note whose Markdown has an image on a line of text without losing words", async () => {
    const { editor, session, bodyNow } = await openNote("See ![chart](a.png) below");
    expect(editor.getMarkdown()).toBe("See\n\n![chart](a.png)\n\nbelow");
    typeAtEndOfFirstBlock(editor, " this");
    await session.flush();
    expect(await bodyNow()).toBe("See this\n\n![chart](a.png)\n\nbelow");
    editor.destroy();
    session.destroy();
  });
});
