/**
 * The TipTap editor for a note's body, bound to the note's Yjs document (`useNoteDoc`): typing
 * is saved to Rust as Yjs updates, debounced; changes made elsewhere (an accepted assistant edit,
 * a restore) are pulled in as updates, so they merge with what is being typed and never move the
 * caret more than the edit itself. Undo only undoes this editor's own changes. While a meeting
 * summary streams in (`note_body_stream`), a read-only preview stands in for the editor.
 *
 * In a shared note, `presence` shows who else is here (their carets and selections, through
 * `features/collab`), and a viewer's editor is read-only.
 */
import { useQueryClient } from "@tanstack/react-query";
import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import { type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";
import { useBackendEvent } from "@/app/backendEvents";
import { useAction } from "@/app/keybinds";
import { qk } from "@/app/queryKeys";
import { openGraph } from "@/app/router";
import {
  type Collaborator,
  type PresenceTransport,
  type PresenceUser,
  usePresence,
} from "@/features/collab";
import { useLinkResolverSync, useOpenLink } from "@/features/links/hooks";
import { resolveLink, useLinkResolver } from "@/features/links/resolver";
import { useSwearTyping } from "@/features/swearjar/hooks";
import type { Note } from "@/ipc/types";
import { bodyOf } from "@/lib/properties";
import { rangesOf, useAiGlow } from "./aiGlow";
import { CilicaAtWork } from "./CilicaAtWork";
import { noteExtensions } from "./editor/extensions";
import type { InlineLinkHandlers } from "./editor/inlineLinkHint";
import type { MathHandlers } from "./editor/math";
import type { ColumnMenuTarget } from "./editor/tableTools";
import type { SuggestHandlers } from "./editor/wikiSuggest";
import { InlineLinkHint, useInlineLinkMatcher } from "./InlineLinkHint";
import { ImageNodeView } from "./images/ImageNodeView";
import { ImageToolbar } from "./images/ImageToolbar";
import { ImageViewerHost } from "./images/ImageViewerHost";
import { insertImagesFromPicker } from "./images/insert";
import { imageSaver } from "./images/saver";
import { useImageFileDrop } from "./images/useImageFileDrop";
import { useRevealImage } from "./images/useRevealImage";
import { LinkSuggest } from "./LinkSuggest";
import { MathEdit } from "./MathEdit";
import type { NoteDocSession } from "./noteDoc";
import { useOpenEditor } from "./openEditor";
import { useActivePane } from "./pane";
import { SelectionToolbar } from "./SelectionToolbar";
import { TableColumnMenu } from "./TableColumnMenu";
import { useNoteDoc } from "./useNoteDoc";
import { useNoteViewState } from "./viewState";

/** How long the wash over Cilica's words stays before it fades. */
const SETTLE_MS = 2200;

export interface NoteEditorHandle {
  editor: Editor | null;
  /** Save what is typed now. */
  flush: () => Promise<void>;
  /** The body as the editor has it now. */
  markdown: () => string;
  /** Catch up with a body written elsewhere (a version restore). */
  pull: () => Promise<void>;
  focusStart: () => void;
}

interface NoteEditorProps {
  note: Note;
  onStreamingChange?: (streaming: boolean) => void;
  /** Plain text of the body, on mount and after every edit (for the word count). */
  onTextChange?: (text: string) => void;
  /** A viewer of a shared note: the body can't be changed. */
  readOnly?: boolean;
  /** A shared note: who this person is to the others, and how presence travels. */
  presence?: { me: PresenceUser; transport: PresenceTransport } | null;
  /** Who else is in the note, whenever that changes. */
  onCollaborators?: (people: Collaborator[]) => void;
  ref?: Ref<NoteEditorHandle>;
}

export function NoteEditor(props: NoteEditorProps) {
  const { note } = props;
  const editorRef = useRef<Editor | null>(null);

  // An accepted AI edit: wash the changed sentences once it lands, then let the wash fade.
  const onRemoteChange = () => {
    const editor = editorRef.current;
    const phrases = useAiGlow.getState().take(note.id);
    if (!editor || editor.isDestroyed || !phrases) return;
    editor.commands.markRanges(rangesOf(editor.state.doc, phrases), "nt-ai-settle");
    setTimeout(() => editor.isDestroyed || editor.commands.clearStreamed(), SETTLE_MS);
  };
  const session = useNoteDoc(note.id, note.body_md, onRemoteChange);

  // Opening is one quick IPC call; until then the note shows nothing rather than a flash.
  if (!session) return <div className="nt-editor" aria-busy="true" />;
  return <BoundEditor key={session.noteId} {...props} session={session} editorRef={editorRef} />;
}

function BoundEditor({
  note,
  session,
  editorRef,
  onStreamingChange,
  onTextChange,
  readOnly = false,
  presence,
  onCollaborators,
  ref,
}: NoteEditorProps & {
  session: NoteDocSession;
  editorRef: { current: Editor | null };
}) {
  const queryClient = useQueryClient();
  // While a summary streams in: the Markdown so far, shown read-only in place of the editor.
  const [streamed, setStreamed] = useState<string | null>(null);

  const onWordEnd = useSwearTyping(note.id);
  useLinkResolverSync();
  const openLink = useOpenLink(note.category_id);
  const openLinkRef = useRef(openLink);
  openLinkRef.current = openLink;
  const suggest = useRef<SuggestHandlers | null>(null);
  const linkHint = useRef<InlineLinkHandlers | null>(null);
  const math = useRef<MathHandlers | null>(null);
  const matchTitle = useInlineLinkMatcher(note);
  const readOnlyNow = useRef(readOnly);
  readOnlyNow.current = readOnly;
  const [columnMenu, setColumnMenu] = useState<ColumnMenuTarget | null>(null);
  const editor = useEditor({
    // ProseMirror's base styles are in ui/prosemirror.css, so no <style> is injected
    injectCSS: false,
    editable: !readOnly,
    extensions: noteExtensions({
      placeholder: "Start writing",
      onWordEnd,
      links: {
        resolve: (target) => {
          const resolved = resolveLink(target);
          return {
            state: resolved.kind,
            preview: resolved.kind === "note" ? resolved.snippet : undefined,
          };
        },
        subscribe: (listener) => useLinkResolver.subscribe(listener),
        onOpen: (attrs, event) => openLinkRef.current(attrs.target, event),
      },
      suggest: () => suggest.current,
      linkHint: { match: matchTitle, handlers: () => linkHint.current },
      math: () => math.current,
      onOpenTag: (tag) => openGraph(`t:${tag.toLowerCase()}`),
      images: { saver: () => imageSaver, view: ImageNodeView },
      document: session.doc,
      tableMenu: () => setColumnMenu,
    }),
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editorProps: {
      // No `spellcheck` here: it inherits Check spelling from <html> (ThemeController).
      attributes: { "aria-label": "Note body", class: "nt-selectable" },
    },
    onCreate: ({ editor: e }) => onTextChange?.(e.getText()),
    onUpdate: ({ editor: e }) => onTextChange?.(e.getText()),
    // The assistant can see what is selected ("Viewing: … · 12 words selected").
    onSelectionUpdate: ({ editor: e }) => {
      const { from, to } = e.state.selection;
      useNoteViewState.getState().setSelection(note.id, e.state.doc.textBetween(from, to, "\n"));
    },
    onBlur: () => void session.flush(),
  });
  editorRef.current = editor;

  // A viewer reads; their role can change while the note is open
  useEffect(() => {
    if (editor && !editor.isDestroyed && streamed === null) editor.setEditable(!readOnly);
  }, [editor, readOnly, streamed]);

  // Who else is here, in a shared note
  const collaborators = usePresence({
    doc: session.doc,
    editor,
    me: presence?.me ?? null,
    transport: presence?.transport ?? null,
  });
  const reportCollaborators = useRef(onCollaborators);
  reportCollaborators.current = onCollaborators;
  useEffect(() => reportCollaborators.current?.(collaborators), [collaborators]);
  useEffect(() => () => reportCollaborators.current?.([]), []);

  // A summary streams in: preview it, then show the saved note with the new words washed
  useBackendEvent("note_body_stream", (event) => {
    if (!editor || event.note_id !== note.id) return;
    if (!event.done) {
      if (streamed === null) {
        editor.setEditable(false);
        onStreamingChange?.(true);
      }
      setStreamed(bodyOf(event.body_md));
      return;
    }
    const finish = () => {
      setStreamed(null);
      if (editor.isDestroyed) return;
      editor.setEditable(!readOnlyNow.current);
      onStreamingChange?.(false);
      editor.commands.markStreamed(1, editor.state.doc.content.size, "nt-ai-settle");
      setTimeout(() => editor.isDestroyed || editor.commands.clearStreamed(), SETTLE_MS);
    };
    // The summary is saved before `done`: catch up with it before the preview goes
    void session.pull().finally(finish);
    void queryClient.invalidateQueries({ queryKey: qk.note(note.id) });
    void queryClient.invalidateQueries({ queryKey: qk.notes });
  });

  useImageFileDrop(editor);
  useRevealImage(editor);
  const active = useActivePane();
  useAction(
    "note.insertImage",
    () => {
      if (editor?.isEditable) void insertImagesFromPicker(editor);
    },
    active,
  );
  useAction(
    "note.insertTable",
    () => {
      if (editor?.isEditable) editor.chain().focus().insertNoteTable().run();
    },
    active,
  );

  // The active pane's editor is the one "Add to note" writes to.
  useEffect(() => {
    if (!editor || !active) return;
    useOpenEditor.getState().open(note.id, editor);
    return () => useOpenEditor.getState().close(editor);
  }, [editor, active, note.id]);

  useImperativeHandle(
    ref,
    () => ({
      editor,
      flush: () => session.flush(),
      markdown: () => editor?.getMarkdown() ?? bodyOf(note.body_md),
      pull: () => session.pull(),
      focusStart: () => {
        if (!editor) return;
        // Synchronous focus (TipTap's focus command waits a frame).
        editor.commands.setTextSelection(1);
        editor.view.focus();
      },
    }),
    [editor, session, note.body_md],
  );

  return (
    <>
      <CilicaAtWork editor={editor} noteId={note.id}>
        {streamed !== null && <StreamPreview markdown={streamed} />}
        <EditorContent editor={editor} className="nt-editor" hidden={streamed !== null} />
      </CilicaAtWork>
      <LinkSuggest editor={editor} handlers={suggest} excludeNoteId={note.id} />
      <InlineLinkHint editor={editor} handlers={linkHint} />
      <SelectionToolbar editor={editor} />
      <MathEdit editor={editor} handlers={math} />
      <ImageToolbar editor={editor} />
      <TableColumnMenu editor={editor} target={columnMenu} onClose={() => setColumnMenu(null)} />
      <ImageViewerHost />
    </>
  );
}

/**
 * A summary as it streams in, read-only. It is not the note's document: the summary is saved
 * to the document once, when it is done, so the stream's drafts never become edits.
 */
function StreamPreview({ markdown }: { markdown: string }) {
  const editor = useEditor({
    injectCSS: false,
    extensions: noteExtensions(),
    content: markdown,
    contentType: "markdown",
    editable: false,
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editorProps: { attributes: { "aria-label": "Note body, being written" } },
  });

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const before = editor.state.doc.content.size;
    editor.commands.setContent(markdown, { contentType: "markdown", emitUpdate: false });
    const after = editor.state.doc.content.size;
    if (after > before) {
      editor.commands.markStreamed(Math.max(1, before - 2), after, "nt-stream-new");
      // Follow the newest words, like a live transcript.
      const dom = editor.view.dom.lastElementChild;
      dom?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [editor, markdown]);

  return <EditorContent editor={editor} className="nt-editor" />;
}
