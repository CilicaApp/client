/**
 * The TipTap editor for a note's Markdown body. Saves are debounced through `useAutosave`;
 * refetches only touch the editor when the body really changed elsewhere (no cursor jumps);
 * `note_body_stream` events stream a meeting summary in while the editor is read-only.
 */
import { useQueryClient } from "@tanstack/react-query";
import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import { type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";
import { useBackendEvent } from "@/app/backendEvents";
import { useAction } from "@/app/keybinds";
import { qk } from "@/app/queryKeys";
import { openGraph } from "@/app/router";
import { useLinkResolverSync, useOpenLink } from "@/features/links/hooks";
import { resolveLink, useLinkResolver } from "@/features/links/resolver";
import { useSwearTyping } from "@/features/swearjar/hooks";
import type { Note } from "@/ipc/types";
import { bodyOf } from "@/lib/properties";
import { rangesOf, useAiGlow } from "./aiGlow";
import { CilicaAtWork } from "./CilicaAtWork";
import { noteExtensions } from "./editor/extensions";
import type { InlineLinkHandlers } from "./editor/inlineLinkHint";
import { normalizeMarkdown } from "./editor/markdown";
import type { MathHandlers } from "./editor/math";
import type { PillHandlers } from "./editor/pills";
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
import { useOpenEditor } from "./openEditor";
import { type OpenMoment, Pills } from "./Pills";
import { useActivePane } from "./pane";
import { SelectionToolbar } from "./SelectionToolbar";
import { TableColumnMenu } from "./TableColumnMenu";
import { useAutosave } from "./useAutosave";
import { useNoteViewState } from "./viewState";

export interface NoteEditorHandle {
  editor: Editor | null;
  flush: () => Promise<void>;
  /** The body as the editor has it now. */
  markdown: () => string;
  /** Replace the body (version restore); records it as saved. */
  replace: (markdown: string) => void;
  focusStart: () => void;
  /** Scroll to the node at `pos` and select it (coming back from the transcript to a pill). */
  reveal: (pos: number) => void;
}

/** Replace the whole document without moving the caret more than needed. */
function setBody(editor: Editor, markdown: string) {
  const { from, to } = editor.state.selection;
  editor.commands.setContent(markdown, { contentType: "markdown", emitUpdate: false });
  const size = editor.state.doc.content.size;
  const clamp = (n: number) => Math.max(1, Math.min(n, size - 1));
  try {
    editor.commands.setTextSelection({ from: clamp(from), to: clamp(to) });
  } catch {
    // Selection outside the new document: leave ProseMirror's default.
  }
}

export function NoteEditor({
  note,
  onStreamingChange,
  onTextChange,
  onOpenMoment,
  ref,
}: {
  note: Note;
  onStreamingChange?: (streaming: boolean) => void;
  /** Plain text of the body, on mount and after every edit (for the word count). */
  onTextChange?: (text: string) => void;
  /** A moment pill was clicked: show the transcript there. */
  onOpenMoment?: OpenMoment;
  ref?: Ref<NoteEditorHandle>;
}) {
  const queryClient = useQueryClient();
  // The editor shows and saves the text only; the store keeps the note's hidden properties.
  const text = bodyOf(note.body_md);
  const autosave = useAutosave(note.id, text);
  const [streaming, setStreamingState] = useState(false);
  const streamingRef = useRef(false);
  const setStreaming = (value: boolean) => {
    streamingRef.current = value;
    setStreamingState(value);
    onStreamingChange?.(value);
  };

  const onWordEnd = useSwearTyping(note.id);
  useLinkResolverSync();
  const openLink = useOpenLink(note.category_id);
  const openLinkRef = useRef(openLink);
  openLinkRef.current = openLink;
  const suggest = useRef<SuggestHandlers | null>(null);
  const linkHint = useRef<InlineLinkHandlers | null>(null);
  const math = useRef<MathHandlers | null>(null);
  const pills = useRef<PillHandlers | null>(null);
  const matchTitle = useInlineLinkMatcher(note);
  const [columnMenu, setColumnMenu] = useState<ColumnMenuTarget | null>(null);
  const editor = useEditor({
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
      pills: () => pills.current,
      onOpenTag: (tag) => openGraph(`t:${tag.toLowerCase()}`),
      images: { saver: () => imageSaver, view: ImageNodeView },
      tableMenu: () => setColumnMenu,
    }),
    content: text,
    contentType: "markdown",
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editorProps: {
      // No `spellcheck` here: it inherits Check spelling from <html> (ThemeController).
      attributes: { "aria-label": "Note body", class: "nt-selectable" },
    },
    onCreate: ({ editor: e }) => onTextChange?.(e.getText()),
    onUpdate: ({ editor: e }) => {
      autosave.schedule(e.getMarkdown());
      onTextChange?.(e.getText());
    },
    // The assistant can see what is selected ("Viewing: … · 12 words selected").
    onSelectionUpdate: ({ editor: e }) => {
      const { from, to } = e.state.selection;
      useNoteViewState.getState().setSelection(note.id, e.state.doc.textBetween(from, to, "\n"));
    },
    onBlur: () => void autosave.flush(),
  });

  // A refetch landed: apply it only if it differs from what we know and we have no edits pending.
  useEffect(() => {
    if (!editor || streaming) return;
    const incoming = normalizeMarkdown(text);
    if (incoming === autosave.known()) return;
    if (autosave.isDirty()) return; // our pending save wins; it snapshots a version first
    if (incoming === normalizeMarkdown(editor.getMarkdown())) {
      autosave.setKnown(text);
      return;
    }
    autosave.setKnown(text);
    setBody(editor, text);
    // An accepted AI edit: wash the changed sentences, then let the wash fade.
    const phrases = useAiGlow.getState().take(note.id);
    if (phrases) {
      editor.commands.markRanges(rangesOf(editor.state.doc, phrases), "nt-ai-settle");
      const t = setTimeout(() => editor.isDestroyed || editor.commands.clearStreamed(), 2200);
      return () => clearTimeout(t);
    }
  }, [editor, note.id, text, streaming, autosave]);

  useBackendEvent("note_body_stream", (event) => {
    if (!editor || event.note_id !== note.id) return;
    if (!streamingRef.current) {
      setStreaming(true);
      editor.setEditable(false);
    }
    const before = editor.state.doc.content.size;
    const streamed = bodyOf(event.body_md);
    editor.commands.setContent(streamed, { contentType: "markdown", emitUpdate: false });
    const after = editor.state.doc.content.size;
    autosave.setKnown(streamed);
    if (event.done) {
      editor.commands.markStreamed(1, after, "nt-ai-settle");
      editor.setEditable(true);
      setStreaming(false);
      void queryClient.invalidateQueries({ queryKey: qk.note(note.id) });
      void queryClient.invalidateQueries({ queryKey: qk.notes });
      setTimeout(() => editor.isDestroyed || editor.commands.clearStreamed(), 2200);
    } else if (after > before) {
      editor.commands.markStreamed(Math.max(1, before - 2), after, "nt-stream-new");
      // Follow the newest words, like a live transcript.
      const dom = editor.view.dom.lastElementChild;
      dom?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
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
      flush: () => {
        if (editor && !streaming) autosave.schedule(editor.getMarkdown());
        return autosave.flush();
      },
      markdown: () => editor?.getMarkdown() ?? text,
      replace: (markdown: string) => {
        if (!editor) return;
        autosave.setKnown(bodyOf(markdown));
        setBody(editor, bodyOf(markdown));
      },
      focusStart: () => {
        if (!editor) return;
        // Synchronous focus (TipTap's focus command waits a frame).
        editor.commands.setTextSelection(1);
        editor.view.focus();
      },
      reveal: (pos: number) => {
        if (!editor || pos >= editor.state.doc.content.size) return;
        editor.commands.setNodeSelection(pos);
        editor.view.focus();
        const dom = editor.view.nodeDOM(pos);
        if (dom instanceof HTMLElement) dom.scrollIntoView({ block: "center" });
      },
    }),
    [editor, autosave, text, streaming],
  );

  return (
    <>
      <CilicaAtWork editor={editor} noteId={note.id}>
        <EditorContent editor={editor} className="nt-editor" />
      </CilicaAtWork>
      <LinkSuggest editor={editor} handlers={suggest} excludeNoteId={note.id} />
      <InlineLinkHint editor={editor} handlers={linkHint} />
      <SelectionToolbar editor={editor} />
      <MathEdit editor={editor} handlers={math} />
      <Pills editor={editor} noteId={note.id} handlers={pills} onOpenMoment={onOpenMoment} />
      <ImageToolbar editor={editor} />
      <TableColumnMenu editor={editor} target={columnMenu} onClose={() => setColumnMenu(null)} />
      <ImageViewerHost />
    </>
  );
}
