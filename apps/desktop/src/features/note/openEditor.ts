/**
 * The editor of the note that answers the keyboard, for things outside the note that add to it
 * (Cilica's "Add to note"). The note editor registers itself while it is the active pane.
 */
import type { Editor } from "@tiptap/react";
import { create } from "zustand";

interface OpenEditorState {
  noteId: string | null;
  editor: Editor | null;
  open: (noteId: string, editor: Editor) => void;
  close: (editor: Editor) => void;
}

export const useOpenEditor = create<OpenEditorState>()((set, get) => ({
  noteId: null,
  editor: null,
  open: (noteId, editor) => set({ noteId, editor }),
  close: (editor) => {
    if (get().editor === editor) set({ noteId: null, editor: null });
  },
}));

/**
 * Add Markdown to the end of the open note as one edit (it autosaves and ⌘Z takes it back).
 * Returns a function that undoes it, or null when no note is open for editing.
 */
export function appendToOpenNote(markdown: string): (() => void) | null {
  const { editor } = useOpenEditor.getState();
  if (!editor || editor.isDestroyed || !editor.isEditable) return null;
  const end = editor.state.doc.content.size;
  const added = editor.commands.insertContentAt(end, markdown, { contentType: "markdown" });
  if (!added) return null;
  editor.commands.scrollIntoView();
  return () => {
    if (!editor.isDestroyed) editor.commands.undo();
  };
}
