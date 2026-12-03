/**
 * A conversation: one section per turn. Your message is a bubble; under it, one work line says
 * what Cilica is doing and folds into a receipt, then its words arrive at a steady pace, then any
 * card that needs your answer, what changed, and what you can do with the answer.
 *
 * Sending anchors the new turn to the top of the view (the bubble flies up from the composer and
 * the earlier turns slide away), so an answer grows downwards into empty space instead of pushing
 * the page. "Latest" appears when it grows past the fold; the rail jumps between questions.
 */
import {
  AudioLines,
  Bookmark,
  CircleAlert,
  CircleCheck,
  Copy,
  CornerDownRight,
  Eye,
  FileInput,
  FileText,
  Image as ImageIcon,
  Paperclip,
  RotateCcw,
  Settings2,
  Square,
  Undo2,
  Users,
} from "lucide-react";
import { AnimatePresence, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { forgetAiUndo } from "@/app/aiUndo";
import { runToastAction } from "@/app/backendEvents";
import { useShortcut } from "@/app/keybinds";
import { openNote, openSettings } from "@/app/router";
import { appendToOpenNote, useOpenEditor } from "@/features/note/openEditor";
import { useNotes } from "@/features/notes/hooks";
import { ProposalCard } from "@/features/proposals/ProposalCard";
import { toolIcon, toolName } from "@/features/proposals/tools";
import { isTauri } from "@/ipc/client";
import type { Message, MessagePart } from "@/ipc/types";
import { displayTitle } from "@/lib/format";
import { toast } from "@/lib/toast";
import {
  AiText,
  AnswerDivider,
  AnswerFooter,
  Bubble,
  BubbleQuote,
  Button,
  ChangeCard,
  type ChangeRow,
  Chip,
  ChipButton,
  cn,
  GhostChip,
  Icon,
  IconButton,
  JumpChip,
  Markdown,
  SkeletonText,
  ThreadItem,
  ThreadNotice,
  TurnRail,
  WorkLine,
  type WorkStep,
} from "@/ui";
import { useCilicaActivity } from "./activity";
import { flyBubble, settleFrom } from "./flight";
import { useFollowUps, useKeepAnswer } from "./hooks";
import { MENTION_ICONS } from "./mentions";
import { usePacedText } from "./pacing";
import { Receipt } from "./Receipt";
import { workingLine } from "./status";
import { useAssistantStore } from "./store";
import { isPending, streamingPart, type ThreadState } from "./thread";
import {
  answerOf,
  changesOf,
  formatArgs,
  formatSeconds,
  groupTurns,
  noteIdOf,
  questionOf,
  sourcesOf,
  stepsOf,
  type Turn,
  workKind,
  workSummary,
} from "./turns";

/** Space kept above an anchored turn, and the slack before "Latest" shows. */
const TOP_GAP = 6;

export function ThreadView({
  state,
  loading,
  notReady,
  onAsk,
  onKept,
}: {
  state: ThreadState;
  loading: boolean;
  notReady: string | null;
  /** Send `text` as the next message (a follow-up, a retry, a reshape). */
  onAsk: (text: string) => void;
  onKept: (messageId: string, kept: boolean) => void;
}) {
  const turns = useMemo(() => groupTurns(state.messages), [state.messages]);
  const reduced = useReducedMotion() ?? false;
  const scroller = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const turnEls = useRef(new Map<string, HTMLElement>());
  /** The turn pinned to the top of the view, tall enough that its answer has room to grow. */
  const [anchor, setAnchor] = useState<{ key: string; height: number } | null>(null);
  /** The conversation the pinned turn belongs to: its history loading must not unpin it. */
  const anchoredIn = useRef<string | null>(null);
  const [behind, setBehind] = useState(false);
  const [current, setCurrent] = useState(0);
  const working = state.sending || state.activeTurn !== null;
  const last = turns[turns.length - 1];

  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const view = el.getBoundingClientRect();
    const lastTurn = last ? turnEls.current.get(last.key) : undefined;
    const tail = lastTurn?.querySelector(".nt-turn-answer")?.lastElementChild ?? lastTurn;
    setBehind(Boolean(tail && tail.getBoundingClientRect().bottom > view.bottom + TOP_GAP));
    let now = 0;
    turns.forEach((turn, i) => {
      const node = turnEls.current.get(turn.key);
      if (node && node.offsetTop <= el.scrollTop + 60) now = i;
    });
    setCurrent(now);
  }, [turns, last]);

  // A message you just sent: pin its turn to the top and play the send.
  const pendingKey = last?.user && isPending(last.user) ? last.key : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per sent message
  useLayoutEffect(() => {
    const el = scroller.current;
    const node = pendingKey ? turnEls.current.get(pendingKey) : undefined;
    if (!el || !node || !pendingKey) return;
    // Where the earlier turn sat on screen, to slide the thread up from there. The turn pinned
    // before this one gives its room back first, or the distance would include that empty space.
    const earlier = node.previousElementSibling as HTMLElement | null;
    const before = earlier?.getBoundingClientRect().top;
    if (earlier) earlier.style.minHeight = "";
    const height = el.clientHeight - 26;
    node.style.minHeight = `${height}px`;
    setAnchor({ key: pendingKey, height });
    anchoredIn.current = state.threadId;
    el.scrollTop = node.offsetTop - TOP_GAP;
    const flight = useAssistantStore.getState().flight;
    useAssistantStore.getState().setFlight(null);
    if (reduced) return;
    // The bubble first: it lands where the bubble rests, measured before the thread starts sliding.
    const bubble = node.querySelector<HTMLElement>(".nt-bubble");
    if (flight && bubble) flyBubble(bubble, flight);
    if (inner.current && earlier && before !== undefined)
      settleFrom(inner.current, before - earlier.getBoundingClientRect().top);
  }, [pendingKey]);

  // Another conversation, or its history arriving: start at its newest words.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on open and on load only
  useLayoutEffect(() => {
    if (pendingKey || (anchoredIn.current !== null && anchoredIn.current === state.threadId))
      return;
    anchoredIn.current = null;
    setAnchor(null);
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.threadId, loading]);

  // Keep the pinned turn as tall as the view, and "Latest" and the rail current, as things resize.
  useEffect(() => {
    const el = scroller.current;
    const content = inner.current;
    if (!el || !content) return;
    const observer = new ResizeObserver(() => {
      setAnchor((a) => (a ? { ...a, height: el.clientHeight - 26 } : a));
      measure();
    });
    observer.observe(el);
    observer.observe(content);
    return () => observer.disconnect();
  }, [measure]);

  const jumpTo = (top: number) =>
    scroller.current?.scrollTo({ top, behavior: reduced ? "auto" : "smooth" });

  // No model yet: the notice above the composer says so; the conversation area stays empty.
  if (notReady && state.messages.length === 0) return <div className="nt-assistant-body" />;
  if (loading) {
    return (
      <div className="nt-assistant-body nt-assistant-scroll">
        <SkeletonText lines={4} />
      </div>
    );
  }
  return (
    <>
      <div className="nt-assistant-body nt-assistant-scroll" ref={scroller} onScroll={measure}>
        <div className="nt-thread" ref={inner}>
          {turns.map((turn, i) => (
            <section
              key={turn.key}
              className="nt-turn"
              ref={(node) => {
                if (node) turnEls.current.set(turn.key, node);
                else turnEls.current.delete(turn.key);
              }}
              style={anchor?.key === turn.key ? { minHeight: anchor.height } : undefined}
            >
              <TurnView
                turn={turn}
                state={state}
                isLast={i === turns.length - 1}
                working={working}
                onAsk={onAsk}
                onKept={onKept}
              />
            </section>
          ))}
        </div>
      </div>
      <div className="nt-jump-dock">
        <AnimatePresence>
          {behind && (
            <JumpChip onClick={() => jumpTo(scroller.current?.scrollHeight ?? 0)}>Latest</JumpChip>
          )}
        </AnimatePresence>
      </div>
      <TurnRail
        turns={turns.map((turn) => ({ key: turn.key, label: questionOf(turn) || "Message" }))}
        current={current}
        onJump={(i) => {
          const node = turns[i] ? turnEls.current.get(turns[i].key) : undefined;
          if (node) jumpTo(node.offsetTop - TOP_GAP);
        }}
      />
    </>
  );
}

function useNoteTitles() {
  const { data: notes = [] } = useNotes();
  return useMemo(() => {
    const byId = new Map(notes.map((n) => [n.id, displayTitle(n.title)]));
    return (noteId: string) => byId.get(noteId);
  }, [notes]);
}

function TurnView({
  turn,
  state,
  isLast,
  working,
  onAsk,
  onKept,
}: {
  turn: Turn;
  state: ThreadState;
  isLast: boolean;
  working: boolean;
  onAsk: (text: string) => void;
  onKept: (messageId: string, kept: boolean) => void;
}) {
  const titleOf = useNoteTitles();
  const took = useCilicaActivity((s) => s.took[turn.turnId]);
  const active =
    (turn.turnId !== "" && state.activeTurn === turn.turnId) || (isLast && state.sending);
  const end = state.ends[turn.turnId];
  const steps = stepsOf(turn);
  const streaming = streamingPart(state);
  const writing = active && turn.replies.some((m) => m.id === streaming?.messageId);
  const running = active ? [...steps].reverse().find((s) => s.status === "running") : undefined;

  let liveLabel = "Thinking…";
  if (running) {
    const line = workingLine(running, titleOf) || running.summary || toolName(running.tool);
    liveLabel = line.endsWith("…") ? line : `${line}…`;
  } else if (steps.length > 0) liveLabel = "Writing…";

  const workSteps: WorkStep[] = steps.map((a) => ({
    key: a.id,
    icon: toolIcon(a.tool),
    label: a.summary || toolName(a.tool),
    failed: a.status === "failed",
    details: formatArgs(a.args_json, a.error),
  }));
  const stopped = end?.type === "cancelled";
  const answer = answerOf(turn);
  const done = !active && !isPendingTurn(turn);

  return (
    <>
      {turn.user && <UserMessage message={turn.user} />}
      <div className="nt-turn-answer">
        <WorkLine
          live={active && !writing}
          kind={running ? workKind(running.tool) : steps.length > 0 ? "write" : "think"}
          label={active && !writing ? liveLabel : workSummary(steps) || (stopped ? "Stopped" : "")}
          steps={workSteps}
          meta={took ? formatSeconds(took) : undefined}
          stopped={stopped}
        />
        {turn.replies.map((message) =>
          message.parts.map((part, i) => (
            <PartView
              // biome-ignore lint/suspicious/noArrayIndexKey: parts only append within a message
              key={`${message.id}:${i}`}
              part={part}
              state={state}
              streaming={streaming?.messageId === message.id && streaming.index === i}
            />
          )),
        )}
        {stopped && (
          <ThreadItem>
            <ThreadNotice icon={Square}>Stopped. Ask again to carry on.</ThreadNotice>
          </ThreadItem>
        )}
        {done && <TurnChanges turn={turn} canUndo={isLast} />}
        {done && answer && (
          <AnswerActions
            turn={turn}
            answer={answer}
            isLast={isLast}
            busy={working}
            threadId={state.threadId}
            onAsk={onAsk}
            onKept={onKept}
          />
        )}
      </div>
    </>
  );
}

function isPendingTurn(turn: Turn): boolean {
  return Boolean(turn.user && isPending(turn.user)) && turn.replies.length === 0;
}

/** Your message: what it pointed at as quiet lines, then your words. */
function UserMessage({ message }: { message: Message }) {
  const text = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
  const refs = message.parts.find((p) => p.type === "refs");
  return (
    <div className={cn("nt-msg-user", isPending(message) && "nt-msg-pending")}>
      <Bubble
        quotes={
          refs?.type === "refs" && (
            <>
              {refs.quote && <BubbleQuote>{refs.quote}</BubbleQuote>}
              {refs.mentions.map((m) => (
                <BubbleQuote key={`${m.kind}:${m.id ?? m.label}`}>
                  <Icon icon={MENTION_ICONS[m.kind]} size="sm" /> {m.label}
                </BubbleQuote>
              ))}
              {refs.images.map((name) => (
                <BubbleQuote key={`i:${name}`}>
                  <Icon icon={ImageIcon} size="sm" /> {name}
                </BubbleQuote>
              ))}
              {refs.files.map((name) => (
                <BubbleQuote key={`f:${name}`}>
                  <Icon icon={Paperclip} size="sm" /> {name}
                </BubbleQuote>
              ))}
            </>
          )
        }
      >
        {text}
      </Bubble>
    </div>
  );
}

function PartView({
  part,
  state,
  streaming,
}: {
  part: MessagePart;
  state: ThreadState;
  streaming: boolean;
}) {
  switch (part.type) {
    case "text":
      return part.text.trim() ? <AnswerText text={part.text} streaming={streaming} /> : null;
    case "proposal":
      return (
        <ThreadItem>
          <ProposalCard proposalId={part.proposal_id} initial={state.proposals[part.proposal_id]} />
        </ThreadItem>
      );
    case "error":
      return (
        <ThreadItem>
          <ThreadNotice
            icon={CircleAlert}
            tone="danger"
            action={
              /key|setting|model|provider/i.test(part.message) && (
                <button type="button" className="nt-cite" onClick={() => openSettings("cilica")}>
                  <Icon icon={Settings2} size="sm" /> Open Settings › AI
                </button>
              )
            }
          >
            {part.message}
          </ThreadNotice>
        </ThreadItem>
      );
    // Steps are gathered into the turn's work line; refs belong to your own messages.
    case "tool":
    case "refs":
      return null;
  }
}

/** Cilica's words, arriving at a steady pace while they stream. */
function AnswerText({ text, streaming }: { text: string; streaming: boolean }) {
  const { data: notes = [] } = useNotes();
  const paced = usePacedText(text, streaming);
  return (
    <AiText>
      <Markdown
        source={paced.text}
        streaming={paced.arriving}
        onLink={(href) => {
          if (!isTauri) window.open(href, "_blank", "noopener");
          else void import("@tauri-apps/plugin-opener").then((m) => m.openUrl(href));
        }}
        renderCitation={(title, time, key) => {
          const note = notes.find(
            (n) => n.title.trim().toLowerCase() === title.trim().toLowerCase(),
          );
          if (!note)
            return (
              <span key={key} className="nt-faint">
                (“{title}”{time ? `, ${time}` : ""})
              </span>
            );
          return <Receipt key={key} noteId={note.id} title={title} time={time} />;
        }}
      />
    </AiText>
  );
}

/** "What changed": every write of a finished turn. The newest turn can undo all of them. */
function TurnChanges({ turn, canUndo }: { turn: Turn; canUndo: boolean }) {
  const changes = changesOf(turn);
  const undoKeys = useShortcut("edit.undo");
  const [undone, setUndone] = useState(false);
  if (!changes) return null;
  const rows: ChangeRow[] = changes.writes.map((a) => {
    const noteId = noteIdOf(a);
    return {
      key: a.id,
      icon: toolIcon(a.tool),
      label: a.summary || toolName(a.tool),
      onOpen: noteId ? () => openNote(noteId) : undefined,
    };
  });
  if (changes.readNotes > 0)
    rows.push({
      key: "read",
      icon: Eye,
      label: changes.readNotes === 1 ? "Read 1 note" : `Read ${changes.readNotes} notes`,
      quiet: true,
    });
  return (
    <ThreadItem>
      <ChangeCard
        title={undone ? "Changes undone" : "What changed"}
        icon={undone ? Undo2 : CircleCheck}
        rows={rows}
        footer={
          canUndo &&
          !undone && (
            <Button
              size="sm"
              variant="secondary"
              shortcut={undoKeys}
              onClick={() => {
                forgetAiUndo();
                setUndone(true);
                void runToastAction({ type: "undo_turn", turn_id: turn.turnId });
              }}
            >
              Undo all
            </Button>
          )
        }
      />
    </ThreadItem>
  );
}

const SOURCE_ICONS = { note: FileText, transcript: AudioLines, people: Users } as const;

/** Under an answer: where it came from, Copy / Add to note / Keep / Try again, ways to reshape. */
function AnswerActions({
  turn,
  answer,
  isLast,
  busy,
  threadId,
  onAsk,
  onKept,
}: {
  turn: Turn;
  answer: string;
  isLast: boolean;
  busy: boolean;
  threadId: string | null;
  onAsk: (text: string) => void;
  onKept: (messageId: string, kept: boolean) => void;
}) {
  const titleOf = useNoteTitles();
  const openNoteId = useOpenEditor((s) => s.noteId);
  const reply = [...turn.replies].reverse().find((m) => m.parts.some((p) => p.type === "text"));
  const keep = useKeepAnswer(onKept);
  const followUps = useFollowUps(threadId, turn.turnId, isLast && !busy);
  const sources = sourcesOf(stepsOf(turn));
  const question = questionOf(turn);
  const isList = /^\s*[-*] /m.test(answer);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(answer);
      toast.success("Copied the answer");
    } catch {
      toast.error("The answer was not copied", {
        description: "Select the text and copy it yourself.",
      });
    }
  };
  const addToNote = () => {
    const undo = appendToOpenNote(answer);
    if (!undo) return;
    const title = openNoteId ? titleOf(openNoteId) : undefined;
    toast.undo(title ? `Added to “${title}”` : "Added to the note", { onUndo: undo });
  };

  return (
    <ThreadItem>
      <AnswerFooter
        sources={
          sources.length > 0 &&
          sources.map((s) =>
            s.noteId ? (
              <ChipButton
                key={s.key}
                icon={SOURCE_ICONS[s.kind]}
                onClick={() => s.noteId && openNote(s.noteId)}
              >
                {s.kind === "transcript"
                  ? `Transcript · ${titleOf(s.noteId) ?? "a note"}`
                  : (titleOf(s.noteId) ?? "A note")}
              </ChipButton>
            ) : (
              <Chip key={s.key} icon={SOURCE_ICONS[s.kind]}>
                Saved people
              </Chip>
            ),
          )
        }
        actions={
          <>
            <IconButton
              icon={Copy}
              iconMotion="copy"
              label="Copy"
              tooltipSide="top"
              onClick={copy}
            />
            {openNoteId && (
              <IconButton
                icon={FileInput}
                label="Add to this note"
                tooltipSide="top"
                onClick={addToNote}
              />
            )}
            {reply && !isPending(reply) && (
              <IconButton
                icon={Bookmark}
                label={reply.kept ? "Stop keeping this answer" : "Keep this answer"}
                tooltipSide="top"
                pressed={reply.kept}
                onClick={() => keep(reply.id, !reply.kept)}
              />
            )}
            {isLast && question && (
              <IconButton
                icon={RotateCcw}
                label="Try again"
                tooltipSide="top"
                disabled={busy}
                onClick={() => onAsk(question)}
              />
            )}
            {isLast && (
              <>
                <AnswerDivider />
                <GhostChip disabled={busy} onClick={() => onAsk("Make that shorter.")}>
                  Shorter
                </GhostChip>
                {!isList && (
                  <GhostChip disabled={busy} onClick={() => onAsk("Rewrite that as a checklist.")}>
                    As a checklist
                  </GhostChip>
                )}
              </>
            )}
          </>
        }
        followUps={
          followUps.length > 0 &&
          followUps.map((text) => (
            <GhostChip key={text} icon={CornerDownRight} onClick={() => onAsk(text)}>
              {text}
            </GhostChip>
          ))
        }
      />
    </ThreadItem>
  );
}
