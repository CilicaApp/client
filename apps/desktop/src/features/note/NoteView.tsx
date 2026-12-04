/**
 * The note view: editable title, Notes ⇄ Transcript (⌘E), the Markdown editor, find (⌘F),
 * history, and the overflow menu (insert image, export, copy, history, move, Trash). Share opens
 * the share panel; in a shared note the title band shows who else is here, and a viewer reads
 * without editing.
 */

import {
  AudioLines,
  Calendar,
  Clock,
  Copy,
  Download,
  Ellipsis,
  Eye,
  Folder,
  FolderInput,
  History,
  ImagePlus,
  Inbox,
  NotebookPen,
  Table,
  Trash2,
  X,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useBackendEvent } from "@/app/backendEvents";
import { runAction, useAction, useShortcut } from "@/app/keybinds";
import { reducedTransition, springs, tweens } from "@/app/motion";
import { can } from "@/app/platform";
import { useRouter, type View } from "@/app/router";
import { type Collaborator, editingLine, firstName, presenceLabel } from "@/features/collab";
import { ipcPresenceTransport } from "@/features/collab/ipcTransport";
import { Connections } from "@/features/links/Connections";
import { LinkSuggestions } from "@/features/links/LinkSuggestions";
import { AboutNote } from "@/features/note/about/AboutNote";
import { useNoteLeft } from "@/features/notes/gists";
import {
  useCategories,
  useDiscardEmptyNote,
  useMoveNote,
  useNote,
  useRenameNote,
  useTrashNote,
} from "@/features/notes/hooks";
import { useHasSelection } from "@/features/notes/selection";
import { isLive, useRecordingState } from "@/features/recorder/hooks";
import { RecordingChip } from "@/features/recorder/RecordingChip";
import { useNoteSharing } from "@/features/sharing/hooks";
import { canEdit } from "@/features/sharing/model";
import { ShareButton } from "@/features/sharing/ShareButton";
import { CanvasBand } from "@/features/shell/CanvasBand";
import { useHoldIntro } from "@/features/shell/intro";
import { usePanels } from "@/features/shell/panels";
import { rememberPanel } from "@/features/tabs/store";
import { useTranscript } from "@/features/transcript/hooks";
import { TranscriptPanel } from "@/features/transcript/TranscriptPanel";
import type { AppError, Note, NotePanel } from "@/ipc/types";
import { dayAndTime, displayTitle, duration } from "@/lib/format";
import { bodyOf } from "@/lib/properties";
import {
  AvatarStack,
  Button,
  Chip,
  ChipButton,
  Crumb,
  EmptyState,
  Icon,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuSub,
  MenuTrigger,
  PageColumn,
  PresenceBar,
  ScrollArea,
  SegmentedControl,
  Shimmer,
  Skeleton,
  SkeletonText,
  TitleInput,
  Tooltip,
  ViewLayer,
} from "@/ui";
import { useBandSlot } from "./bandSlot";
import { FindBar } from "./FindBar";
import { HistoryView } from "./HistoryView";
import { NoteEditor, type NoteEditorHandle } from "./NoteEditor";
import { ActivePane } from "./pane";
import { useNoteActions } from "./useNoteActions";
import { useNoteViewState } from "./viewState";

const PANELS = [
  { value: "notes", label: "Notes", icon: NotebookPen },
  { value: "transcript", label: "Transcript", icon: AudioLines },
] as const;

/**
 * One note. Two can show side by side (tabs open beside each other): only the `active` one
 * answers shortcuts, holds the band's player slot and tells Cilica what you are looking at.
 */
export function NoteView({
  noteId,
  active = true,
  panel,
}: {
  noteId: string;
  active?: boolean;
  /** The panel to open on when the router doesn't say (a note beside another). */
  panel?: NotePanel;
}) {
  const { data: note, isLoading, isError, error } = useNote(noteId);
  const navigate = useRouter((s) => s.navigate);
  const missing = isError && (error as unknown as AppError | null)?.code === "not_found";
  // A remembered note that no longer exists (deleted, fresh install): go home quietly.
  useEffect(() => {
    if (missing && active) navigate({ name: "home" });
  }, [missing, active, navigate]);
  if (isLoading || missing) return <NoteSkeleton />;
  if (isError || !note) {
    return (
      <ViewLayer>
        <CanvasBand />
        <ScrollArea>
          <EmptyState art="search" title="This note is not here any more">
            It may have been moved to Trash or deleted. Pick another note in the sidebar.
          </EmptyState>
        </ScrollArea>
      </ViewLayer>
    );
  }
  return (
    <ActivePane.Provider value={active}>
      <LoadedNote note={note} active={active} initialPanel={panel} />
    </ActivePane.Provider>
  );
}

function NoteSkeleton() {
  // At launch, the band and controls wait for the note rather than come in over its skeleton
  useHoldIntro(true);
  return (
    <ViewLayer>
      <CanvasBand />
      <ScrollArea>
        <PageColumn>
          <div className="nt-note">
            <Skeleton size="title" />
            <div className="nt-note-meta nt-skel-gap" />
            <SkeletonText lines={5} />
          </div>
        </PageColumn>
      </ScrollArea>
    </ViewLayer>
  );
}

function LoadedNote({
  note,
  active,
  initialPanel,
}: {
  note: Note;
  active: boolean;
  initialPanel?: NotePanel;
}) {
  const setBandSlot = useBandSlot((s) => s.setEl);
  const reduced = useReducedMotion();
  // Leaving a note you changed lets Cilica write its preview summary (Settings › AI).
  useNoteLeft(note.id, note.updated_at);
  const here = (view: View) => view.name === "note" && view.noteId === note.id;
  const routePanel = useRouter((s) =>
    here(s.view) && s.view.name === "note" ? s.view.panel : undefined,
  );
  const atMs = useRouter((s) => (here(s.view) && s.view.name === "note" ? s.view.atMs : undefined));
  const recording = useRecordingState();
  const isRecordingHere = isLive(recording) && recording.note_id === note.id;
  const [panel, setPanel] = useState<NotePanel>(
    // Transcripts don't open in the web editor: always the notes there
    (can.record && (routePanel ?? initialPanel)) || (isRecordingHere ? "transcript" : "notes"),
  );
  const [mode, setMode] = useState<"view" | "history">("view");
  const [find, setFind] = useState<{ open: boolean; tick: number }>({ open: false, tick: 0 });
  const [streaming, setStreaming] = useState(false);
  const [words, setWords] = useState(0);
  const [title, setTitle] = useState(note.title);
  const editorRef = useRef<NoteEditorHandle>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const { data: categories = [] } = useCategories();
  const rename = useRenameNote();
  const move = useMoveNote();
  const trash = useTrashNote();
  const { data: transcript } = useTranscript(note.id, note.kind === "meeting" && can.record);
  const category = categories.find((c) => c.id === note.category_id);

  // Sharing: who else is here, and whether this person may edit
  const { data: sharing } = useNoteSharing(note.id);
  const shared = sharing?.shared ?? false;
  const readOnly = !canEdit(sharing?.role);
  const you = sharing?.people.find((p) => p.is_you);
  const youId = you?.user_id;
  const youName = you?.name;
  const me = useMemo(
    () => (youId && youName ? { id: youId, name: youName } : null),
    [youId, youName],
  );
  const transport = useMemo(
    () => (shared ? ipcPresenceTransport(note.id) : null),
    [shared, note.id],
  );
  const presence = useMemo(() => (me && transport ? { me, transport } : null), [me, transport]);
  const [collaborators, setCollaborators] = useState<Collaborator[]>([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another note starts with nobody
  useEffect(() => setCollaborators([]), [note.id]);
  // With Cilica's panel shut, Connections moves beside the note when the canvas is wide enough
  // (see .nt-note-shell in links.css).
  const asideConnections = !usePanels((s) => s.assistantOpen);
  const keys = {
    panel: useShortcut("note.togglePanel"),
    trash: useShortcut("note.trash"),
    find: useShortcut("note.find"),
    history: useShortcut("note.history"),
    insertImage: useShortcut("note.insertImage"),
    insertTable: useShortcut("note.insertTable"),
  };

  // Keep the title in sync with renames from elsewhere (sidebar, Cilica), unless editing it.
  useEffect(() => {
    if (document.activeElement !== titleRef.current) setTitle(note.title);
  }, [note.title]);

  // A brand-new note starts in its title.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only on first mount of this note
  useEffect(() => {
    if (!note.title && !note.body_md) titleRef.current?.focus();
  }, []);

  // A note opened empty and left empty is not kept. Layout cleanup runs while the editor is
  // still attached, so what was typed but not yet saved counts; without the editor, keep it.
  const discardEmpty = useDiscardEmptyNote();
  const blankAtOpen = useRef(note.kind === "manual" && !note.title.trim() && !note.body_md.trim());
  const titleNow = useRef(title);
  titleNow.current = title;
  useLayoutEffect(() => {
    const id = note.id;
    return () => {
      const view = useRouter.getState().view;
      if (view.name === "note" && view.noteId === id) return; // still here (dev double-mount)
      const body = editorRef.current?.markdown();
      if (!blankAtOpen.current || body === undefined) return;
      if (titleNow.current.trim() || body.trim()) return;
      discardEmpty(id);
    };
  }, [note.id, discardEmpty]);

  const flush = useCallback(() => editorRef.current?.flush() ?? Promise.resolve(), []);
  const markdown = useCallback(
    () => editorRef.current?.markdown() ?? bodyOf(note.body_md),
    [note.body_md],
  );
  const { exportMarkdown, copyMarkdown } = useNoteActions(note.id, note.title, markdown, flush);

  const commitTitle = (value: string) => {
    const next = value.trim();
    if (next !== note.title.trim()) rename.mutate({ noteId: note.id, title: next });
  };

  const switchPanel = (next: NotePanel) => {
    if (next === panel) return;
    if (panel === "notes") void flush();
    setFind((f) => ({ ...f, open: false }));
    setPanel(next);
  };

  // The assistant sees which panel is showing; the note's tab remembers it.
  useEffect(() => {
    if (active) useNoteViewState.getState().setPanel(note.id, panel);
    rememberPanel(note.id, panel);
  }, [note.id, panel, active]);
  useEffect(() => () => useNoteViewState.getState().clear(note.id), [note.id]);

  // When Cilica starts writing the meeting summary, the view slides to Notes to show it.
  useBackendEvent("note_body_stream", (event) => {
    if (event.note_id === note.id && !event.done && panel !== "notes") {
      setMode("view");
      setPanel("notes");
    }
  });

  useAction(
    "note.togglePanel",
    () => switchPanel(panel === "notes" ? "transcript" : "notes"),
    active,
  );
  // With notes selected in the sidebar, ⌘⌫ trashes those instead (see NoteTree).
  const hasSelection = useHasSelection();
  useAction("note.trash", () => trash.mutate(note.id), active && !hasSelection);
  // On the Transcript side, the transcript's own find takes ⌘F.
  useAction(
    "note.find",
    () => {
      if (mode !== "view") setMode("view");
      setFind((f) => ({ open: true, tick: f.tick + 1 }));
    },
    active && (panel === "notes" || mode === "history"),
  );
  useAction(
    "note.history",
    () => {
      void flush();
      setMode((m) => (m === "history" ? "view" : "history"));
    },
    active,
  );

  const direction = panel === "transcript" ? 1 : -1;
  const slide = {
    initial: { opacity: 0, x: reduced ? 0 : 8 * direction },
    animate: { opacity: 1, x: 0, transition: reduced ? reducedTransition : springs.gentle },
    exit: { opacity: 0, x: reduced ? 0 : -8 * direction, transition: tweens.exit },
  };

  const people = (transcript?.speakers ?? []).map((s) => ({ name: s.label, color: s.color_index }));

  return (
    <ViewLayer>
      <CanvasBand
        start={
          <Crumb
            parts={[
              <span key="cat" className="nt-crumb-cat">
                <Icon icon={category ? Folder : Inbox} size="sm" />
                {category?.name ?? "Notes"}
              </span>,
              displayTitle(title),
            ]}
          />
        }
        center={
          mode === "history" ? (
            <span className="nt-band-title">History</span>
          ) : !can.record ? undefined : (
            <SegmentedControl
              label="Note panel"
              options={PANELS}
              value={panel}
              onChange={switchPanel}
              segmentWidth="wide"
            />
          )
        }
        trail={
          mode === "history" ? undefined : (
            <>
              {can.record && <RecordingChip noteId={note.id} />}
              <span ref={active ? setBandSlot : undefined} className="nt-band-slot" />
            </>
          )
        }
        end={
          mode === "history" ? (
            <Button
              variant="secondary"
              size="sm"
              icon={X}
              iconMotion="x"
              onClick={() => setMode("view")}
            >
              Close history
            </Button>
          ) : (
            <>
              {collaborators.length > 0 && (
                <PresenceBar
                  people={collaborators.map((c) => ({
                    key: c.id,
                    name: c.name,
                    color: c.colorIndex,
                    label: presenceLabel(c),
                  }))}
                  line={editingLine(collaborators)}
                />
              )}
              <ShareButton noteId={note.id} title={title} shared={shared} />
              <Menu>
                <MenuTrigger asChild>
                  <IconButton icon={Ellipsis} label="More" />
                </MenuTrigger>
                <MenuContent>
                  {panel === "notes" && !readOnly && (
                    <>
                      {can.files && (
                        <MenuItem
                          icon={ImagePlus}
                          shortcut={keys.insertImage}
                          onSelect={() => runAction("note.insertImage")}
                        >
                          Insert image…
                        </MenuItem>
                      )}
                      <MenuItem
                        icon={Table}
                        shortcut={keys.insertTable}
                        onSelect={() => runAction("note.insertTable")}
                      >
                        Insert table
                      </MenuItem>
                      <MenuSeparator />
                    </>
                  )}
                  <MenuItem icon={Download} iconMotion="up" onSelect={() => void exportMarkdown()}>
                    Export as Markdown…
                  </MenuItem>
                  <MenuItem icon={Copy} iconMotion="copy" onSelect={() => void copyMarkdown()}>
                    Copy as Markdown
                  </MenuItem>
                  {can.history && (
                    <MenuItem
                      icon={History}
                      iconMotion="clock"
                      shortcut={keys.history}
                      onSelect={() => {
                        void flush();
                        setMode("history");
                      }}
                    >
                      Show history
                    </MenuItem>
                  )}
                  <MenuSub label="Move to" icon={FolderInput} iconMotion="arrow">
                    <MenuItem
                      icon={Inbox}
                      disabled={!note.category_id}
                      onSelect={() =>
                        move.mutate({
                          noteId: note.id,
                          categoryId: null,
                          position: null,
                          announce: "Notes",
                        })
                      }
                    >
                      Notes
                    </MenuItem>
                    {categories.map((c) => (
                      <MenuItem
                        key={c.id}
                        icon={Folder}
                        iconMotion="folder"
                        disabled={note.category_id === c.id}
                        onSelect={() =>
                          move.mutate({
                            noteId: note.id,
                            categoryId: c.id,
                            position: null,
                            announce: c.name,
                          })
                        }
                      >
                        {c.name}
                      </MenuItem>
                    ))}
                  </MenuSub>
                  <MenuSeparator />
                  <MenuItem
                    icon={Trash2}
                    iconMotion="trash"
                    danger
                    shortcut={keys.trash}
                    onSelect={() => trash.mutate(note.id)}
                  >
                    Move to Trash
                  </MenuItem>
                </MenuContent>
              </Menu>
            </>
          )
        }
      />
      <div className="nt-note-body">
        <AnimatePresence>
          {find.open && mode === "view" && panel === "notes" && (
            <FindBar
              editor={editorRef.current?.editor ?? null}
              focusTick={find.tick}
              onClose={() => setFind((f) => ({ ...f, open: false }))}
            />
          )}
        </AnimatePresence>
        {mode === "history" ? (
          <motion.div className="nt-view" {...slide}>
            <HistoryView
              note={note}
              currentBody={markdown()}
              onRestored={() => void editorRef.current?.pull()}
              onClose={() => setMode("view")}
            />
          </motion.div>
        ) : null}
        <AnimatePresence initial={false} mode="popLayout">
          <motion.div
            key={panel}
            className="nt-view"
            {...slide}
            style={{ visibility: mode === "history" ? "hidden" : undefined }}
            aria-hidden={mode === "history"}
          >
            {panel === "notes" ? (
              <ScrollArea>
                <div className="nt-note-shell" data-aside={asideConnections || undefined}>
                  <PageColumn>
                    <article className="nt-note" data-streaming={streaming || undefined}>
                      <TitleInput
                        ref={titleRef}
                        readOnly={readOnly}
                        value={title}
                        onChange={setTitle}
                        onCommit={commitTitle}
                        onExit={() => editorRef.current?.focusStart()}
                      />
                      <div className="nt-note-meta">
                        {readOnly && sharing && (
                          <Tooltip
                            label={`${firstName(sharing.owner_name)} shared this note for you to read. Ask them if you need to edit it.`}
                          >
                            <Chip icon={Eye} tabIndex={0}>
                              View only
                            </Chip>
                          </Tooltip>
                        )}
                        <Chip icon={Calendar}>
                          {dayAndTime(note.started_at ?? note.created_at)}
                        </Chip>
                        {note.started_at && note.ended_at && (
                          <Chip icon={Clock}>
                            {duration(
                              new Date(note.ended_at).getTime() -
                                new Date(note.started_at).getTime(),
                            )}
                          </Chip>
                        )}
                        {people.length > 0 && (
                          <Chip leading={<AvatarStack people={people} popIn />}>
                            {people.length === 1 ? "1 person" : `${people.length} people`}
                          </Chip>
                        )}
                        <Menu>
                          <MenuTrigger asChild>
                            <ChipButton
                              tone={category ? "accent" : "neutral"}
                              icon={category ? Folder : FolderInput}
                            >
                              {category?.name ?? "Add to category"}
                            </ChipButton>
                          </MenuTrigger>
                          <MenuContent align="start">
                            <MenuItem
                              icon={Inbox}
                              disabled={!note.category_id}
                              onSelect={() =>
                                move.mutate({
                                  noteId: note.id,
                                  categoryId: null,
                                  position: null,
                                  announce: "Notes",
                                })
                              }
                            >
                              Notes
                            </MenuItem>
                            {categories.map((c) => (
                              <MenuItem
                                key={c.id}
                                icon={Folder}
                                iconMotion="folder"
                                disabled={note.category_id === c.id}
                                onSelect={() =>
                                  move.mutate({
                                    noteId: note.id,
                                    categoryId: c.id,
                                    position: null,
                                    announce: c.name,
                                  })
                                }
                              >
                                {c.name}
                              </MenuItem>
                            ))}
                          </MenuContent>
                        </Menu>
                        <LinkSuggestions
                          noteId={note.id}
                          enabled={
                            !streaming && !isRecordingHere && !readOnly && !!note.title.trim()
                          }
                        />
                      </div>
                      {streaming && (
                        <div className="nt-streaming-line">
                          <Shimmer>Writing notes from the meeting…</Shimmer>
                        </div>
                      )}
                      <NoteEditor
                        ref={editorRef}
                        note={note}
                        onStreamingChange={setStreaming}
                        onTextChange={(text) => setWords(countWords(text))}
                        readOnly={readOnly}
                        presence={presence}
                        onCollaborators={setCollaborators}
                      />
                    </article>
                    {!streaming && (note.title.trim() || note.body_md.trim()) && (
                      <Connections
                        noteId={note.id}
                        categoryId={note.category_id}
                        bodyMd={note.body_md}
                      />
                    )}
                    {can.about && !streaming && (note.title.trim() || note.body_md.trim()) && (
                      <AboutNote noteId={note.id} kind={note.kind} updatedAt={note.updated_at} />
                    )}
                  </PageColumn>
                </div>
              </ScrollArea>
            ) : (
              <TranscriptPanel noteId={note.id} isMeeting={note.kind === "meeting"} atMs={atMs} />
            )}
          </motion.div>
        </AnimatePresence>
        {panel === "notes" && mode === "view" && (
          <p className="nt-note-wordcount" aria-live="off">
            {words === 1 ? "1 word" : `${words.toLocaleString()} words`}
          </p>
        )}
      </div>
    </ViewLayer>
  );
}

function countWords(text: string): number {
  const m = text.trim().match(/\S+/g);
  return m ? m.length : 0;
}
