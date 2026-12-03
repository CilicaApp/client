/**
 * The shared note's body in the same TipTap editor the app uses, bound to its Yjs document
 * (`NoteDocSession`, through the link's backend): read-only for a view link; for someone editing,
 * typing goes up as the link's guest, and others' carets show where they are.
 */
import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { type Collaborator, usePresence } from "@/features/collab";
import { noteExtensions } from "@/features/note/editor/extensions";
import { NoteDocSession } from "@/features/note/noteDoc";
import type { SharedLink, SharedLinkNote } from "@/ipc/web/link/link";

export function SharedNoteEditor({
  link,
  note,
  onPeople,
}: {
  link: SharedLink;
  note: SharedLinkNote & { noteId: string };
  /** Who else is here, for the band. */
  onPeople: (people: Collaborator[]) => void;
}) {
  const [session, setSession] = useState<NoteDocSession | null>(null);

  // Open the body; send what's typed and close it when leaving
  useEffect(() => {
    const next = new NoteDocSession(note.noteId, link.docBackend());
    let live = true;
    void next.open().then(() => live && setSession(next));
    const save = () => void next.flush().then(() => link.push());
    window.addEventListener("pagehide", save);
    return () => {
      live = false;
      window.removeEventListener("pagehide", save);
      setSession(null);
      void next.flush().finally(() => next.destroy());
    };
  }, [link, note.noteId]);

  // The note changed elsewhere: catch up
  useEffect(() => {
    if (note.revision > 0) void session?.pull();
  }, [session, note.revision]);

  if (!session) return <div className="nt-editor" aria-busy="true" />;
  return (
    <BoundEditor
      key={session.noteId}
      link={link}
      note={note}
      session={session}
      onPeople={onPeople}
    />
  );
}

function BoundEditor({
  link,
  note,
  session,
  onPeople,
}: {
  link: SharedLink;
  note: SharedLinkNote;
  session: NoteDocSession;
  onPeople: (people: Collaborator[]) => void;
}) {
  const editorRef = useRef<Editor | null>(null);
  const editor = useEditor({
    // ProseMirror's base styles are in ui/prosemirror.css, so no <style> is injected
    injectCSS: false,
    extensions: noteExtensions({
      placeholder: note.canEdit ? "Start writing" : "",
      document: session.doc,
    }),
    editable: note.canEdit,
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editorProps: { attributes: { "aria-label": "Note body", class: "nt-selectable" } },
    onBlur: () => void session.flush(),
  });
  editorRef.current = editor;

  useEffect(() => {
    if (editor && !editor.isDestroyed) editor.setEditable(note.canEdit);
  }, [editor, note.canEdit]);

  // Presence only for someone editing: a view link shows nobody and is shown to nobody
  const meId = note.me?.id ?? null;
  const transport = useMemo(() => (meId ? link.presenceTransport() : null), [link, meId]);
  const people = usePresence({ doc: session.doc, editor, me: note.me, transport });
  useEffect(() => onPeople(people), [people, onPeople]);

  return <EditorContent editor={editor} className="nt-editor" />;
}
