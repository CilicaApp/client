/**
 * Cilica's side panel (spec › Right sidebar, AssistantThread / Composer docs).
 *
 * The title is a button: it opens the conversations menu. At rest the panel is quiet: Cilica's
 * mark, one question and one suggested prompt that changes. A conversation is a column of turns
 * (ThreadView). The dock at the bottom holds the composer and what goes with the next message.
 *
 * Leaving a conversation never stops it: the turn keeps going in the background, the title's dot
 * and the menu show it working, and a toast says when it is done or needs your OK (feed.ts).
 * A message typed while Cilica works waits in a queue and is sent when the turn ends.
 */
import { ChevronDown, KeyRound, PanelRight, SquarePen } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAction, useShortcut } from "@/app/keybinds";
import { reducedTransition, springs, tweens } from "@/app/motion";
import { isMac } from "@/app/platform";
import { openSettings } from "@/app/router";
import { useNotes } from "@/features/notes/hooks";
import { toolName } from "@/features/proposals/tools";
import { useSettings } from "@/features/settings/hooks";
import { usePanels } from "@/features/shell/panels";
import type { TurnOptions } from "@/ipc/types";
import { displayTitle } from "@/lib/format";
import {
  Button,
  Icon,
  IconButton,
  Popover,
  PopoverAnchor,
  PopoverTrigger,
  TitleBand,
  WindowControls,
  WorkingIcon,
} from "@/ui";
import { useWindowControls } from "../shell/useWindowControls";
import { type Run, useCilicaActivity } from "./activity";
import { ComposerDock } from "./ComposerDock";
import { ConversationsMenu } from "./ConversationsMenu";
import { HomeView } from "./HomeView";
import { homePrompts } from "./home";
import {
  useAiModels,
  useDeleteThread,
  useLiveThread,
  usePromptChips,
  useStandardModel,
  useTurnActions,
  useViewContext,
  useVisibleThreads,
} from "./hooks";
import { workingLine } from "./status";
import { useAssistantStore } from "./store";
import { ThreadView } from "./ThreadView";
import { formatSeconds, workKind } from "./turns";

/** The pause before a queued message is sent, so the answer before it can be seen to finish. */
const QUEUE_PAUSE_MS = 420;

export function AssistantPanel() {
  const open = usePanels((s) => s.assistantOpen);
  const toggleKeys = useShortcut("assistant.toggle");
  const controls = useWindowControls();
  const context = useViewContext();
  const { isLoading: statusLoading, refetch: refetchStatus } = useAiModels();
  const status = useStandardModel();
  const threadId = useAssistantStore((s) => s.threadId);
  const setThreadId = useAssistantStore((s) => s.setThreadId);
  const focusTick = useAssistantStore((s) => s.focusTick);
  const dropped = useAssistantStore((s) => s.droppedSelection);
  const { state, dispatch, loading } = useLiveThread(threadId);
  const { send, stop } = useTurnActions(dispatch, state.activeTurn);
  const deleteThread = useDeleteThread();
  const { threads } = useVisibleThreads();
  const runs = useCilicaActivity((s) => s.runs);
  const { data: settings } = useSettings();
  const retentionDays = settings?.ai.conversation_retention_days ?? 7;
  const suggestionsOn = settings?.ai.suggestions ?? true;
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const reduced = useReducedMotion() ?? false;
  const [menuOpen, setMenuOpen] = useState(false);
  const [fired, setFired] = useState(0);
  const runLine = useRunLine();

  const ready = status?.ready ?? false;
  const working = state.sending || state.activeTurn !== null;
  const empty = state.messages.length === 0;
  const thread = threads.find((t) => t.id === threadId);
  const atHome = threadId === null && empty && !working;
  const chips = usePromptChips(context, open && atHome && ready && suggestionsOn);
  const notReady =
    !statusLoading && !ready ? (status?.problem ?? "Choose a model for Cilica in Settings.") : null;
  const run = threadId ? runs[threadId] : undefined;
  const elsewhere = Object.values(runs).find((r) => r.threadId !== threadId);

  // The selection counts until you take it off the message; a new selection counts again.
  const selected = context.selected_text?.trim() ?? "";
  const quote = selected && selected !== dropped ? selected : null;

  // A remembered thread that no longer exists: start fresh.
  useEffect(() => {
    if (threadId && threads.length > 0 && !threads.some((t) => t.id === threadId))
      setThreadId(null);
  }, [threadId, threads, setThreadId]);

  // Opening the panel (⌘J, Ask Cilica) puts the caret in the composer and asks for fresh chips.
  // A "not ready" answer is asked again: a key saved in another window (onboarding) only
  // refreshed that window's cache, and this panel stays mounted while closed.
  const { refetch: refetchChips } = chips;
  // biome-ignore lint/correctness/useExhaustiveDependencies: on open and on request only
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => composerRef.current?.focus(), 60);
    if (!ready && !statusLoading) void refetchStatus();
    if (empty && ready && suggestionsOn) void refetchChips();
    return () => clearTimeout(t);
  }, [open, focusTick]);

  /**
   * Send `text` now, with whatever the composer points at. `typed` words fly up from the field;
   * anything else (a suggestion, a queued message) rises from the composer's height.
   */
  const dispatchSend = useCallback(
    (text: string, typed: boolean) => {
      const store = useAssistantStore.getState();
      const field = composerRef.current?.getBoundingClientRect();
      if (field) store.setFlight({ left: typed ? field.left - 12 : null, top: field.top - 8 });
      const options: TurnOptions = {
        hands: store.hands,
        mentions: store.mentions,
        files: store.attachments.flatMap((a) =>
          a.kind === "file" ? [{ name: a.name, text: a.text }] : [],
        ),
        images: store.attachments.flatMap((a) =>
          a.kind === "image" ? [{ name: a.name, path: a.path }] : [],
        ),
      };
      const view = { ...context, selected_text: quote };
      store.clearPointers();
      setFired((n) => n + 1);
      void send(text, view, options);
    },
    [context, quote, send],
  );

  const submit = (text: string, typed: boolean) => {
    const trimmed = text.trim();
    if (!trimmed || (!ready && !statusLoading)) return;
    if (typed) useAssistantStore.getState().setDraft("");
    setMenuOpen(false);
    // While Cilica works, the message waits its turn.
    if (working) {
      if (threadId) useAssistantStore.getState().enqueue(threadId, trimmed);
      return;
    }
    dispatchSend(trimmed, typed);
  };

  // A turn ended with messages waiting: send the next one.
  const queued = useAssistantStore((s) => (threadId ? (s.queues[threadId]?.length ?? 0) : 0));
  useEffect(() => {
    if (working || !threadId || queued === 0) return;
    const t = setTimeout(() => {
      const next = useAssistantStore.getState().dequeue(threadId);
      if (next) dispatchSend(next, false);
    }, QUEUE_PAUSE_MS);
    return () => clearTimeout(t);
  }, [working, threadId, queued, dispatchSend]);

  /** Back to rest. A turn still running carries on in the background. */
  const goHome = () => {
    setThreadId(null);
    composerRef.current?.focus();
  };
  useAction("assistant.newThread", () => {
    usePanels.getState().setAssistantOpen(true);
    goHome();
  });

  // At rest, a conversation still working sits under the prompt as one row.
  const live = useMemo(() => {
    if (!atHome || !elsewhere) return null;
    return {
      id: elsewhere.threadId,
      title: threads.find((t) => t.id === elsewhere.threadId)?.title || "New conversation",
      line: runLine(elsewhere),
      kind: workKind(elsewhere.step?.tool),
    };
  }, [atHome, elsewhere, threads, runLine]);

  const title = atHome ? "Cilica" : thread?.title || "New conversation";
  return (
    <div className="nt-assistant" data-working={working || undefined}>
      <span className="nt-cilica-glow" aria-hidden />
      <Popover open={menuOpen} onOpenChange={setMenuOpen}>
        <PopoverAnchor asChild>
          <TitleBand className="nt-assistant-head">
            <PopoverTrigger asChild>
              <button
                type="button"
                className="nt-conv-button"
                aria-label={`${title}. Conversations`}
              >
                <WorkingIcon kind="think" live={working} />
                <AnimatePresence mode="popLayout" initial={false}>
                  <motion.span
                    key={title}
                    className="nt-conv-button-title"
                    initial={{ opacity: 0, y: reduced ? 0 : 5 }}
                    animate={{
                      opacity: 1,
                      y: 0,
                      transition: reduced ? reducedTransition : springs.snappy,
                    }}
                    exit={{ opacity: 0, transition: tweens.exit }}
                  >
                    {title}
                  </motion.span>
                </AnimatePresence>
                <Icon icon={ChevronDown} size="sm" className="nt-chevron" />
                {elsewhere && (
                  <span
                    className="nt-live-dot"
                    role="img"
                    aria-label="Cilica is working in another conversation"
                  />
                )}
              </button>
            </PopoverTrigger>
            {!atHome && working && <WorkingClock run={run} />}
            <IconButton icon={SquarePen} label="New conversation" onClick={goHome} />
            <IconButton
              icon={PanelRight}
              label="Hide Cilica"
              shortcut={toggleKeys}
              onClick={() => usePanels.getState().setAssistantOpen(false)}
            />
            {!isMac && <WindowControls {...controls} />}
          </TitleBand>
        </PopoverAnchor>
        {menuOpen && (
          <ConversationsMenu
            threads={threads}
            runs={runs}
            currentId={threadId}
            retentionDays={retentionDays}
            runLine={runLine}
            onNew={goHome}
            onOpen={setThreadId}
            onDelete={deleteThread}
            onClose={() => setMenuOpen(false)}
          />
        )}
      </Popover>
      <div className="nt-assistant-stage">
        <AnimatePresence mode="popLayout" initial={false} custom={atHome ? -1 : 1}>
          <motion.div
            key={atHome ? "home" : "thread"}
            className="nt-assistant-view"
            custom={atHome ? -1 : 1}
            variants={viewVariants(reduced)}
            initial="enter"
            animate="center"
            exit="exit"
          >
            {atHome ? (
              <HomeView
                prompts={
                  notReady ? [] : homePrompts(suggestionsOn ? (chips.data ?? []) : [], context)
                }
                onPrompt={(prompt) => submit(prompt, false)}
                live={live}
                onOpen={setThreadId}
              />
            ) : (
              <ThreadView
                state={state}
                loading={loading}
                notReady={notReady}
                onAsk={(text) => submit(text, false)}
                onKept={(messageId, kept) => dispatch({ type: "kept", messageId, kept })}
              />
            )}
          </motion.div>
        </AnimatePresence>
      </div>
      {notReady !== null && (
        <div className="nt-cilica-notice" role="status">
          <Icon icon={KeyRound} size="sm" />
          <span>{notReady}</span>
          <Button size="sm" variant="secondary" onClick={() => openSettings("cilica")}>
            Set up
          </Button>
        </div>
      )}
      <ComposerDock
        composerRef={composerRef}
        context={context}
        quote={quote}
        ready={ready}
        checking={statusLoading}
        working={!atHome && working}
        threadId={threadId}
        fired={fired}
        onSend={submit}
        onStop={() => void stop()}
      />
    </div>
  );
}

/**
 * Home ⇄ conversation: the view-change slide (motion.md › Notes ⇄ Transcript). Going into a
 * conversation comes in from the right; going back comes in from the left.
 */
function viewVariants(reduced: boolean) {
  const shift = (direction: number) => (reduced ? 0 : 8 * direction);
  return {
    enter: (direction: number) => ({ opacity: 0, x: shift(direction) }),
    center: { opacity: 1, x: 0, transition: reduced ? reducedTransition : springs.gentle },
    exit: (direction: number) => ({
      opacity: 0,
      x: -shift(direction),
      transition: reduced ? reducedTransition : tweens.exit,
    }),
  };
}

/** "Working · 8 s", counting while the turn runs. */
function WorkingClock({ run }: { run: Run | undefined }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const seconds = run ? Math.max(0, Math.floor((now - run.startedAt) / 1000)) : 0;
  return (
    <span className="nt-assistant-clock" aria-live="off">
      {run && seconds > 0 ? `Working · ${formatSeconds(seconds)}` : "Working"}
    </span>
  );
}

/** A running conversation's newest step as one line, for the menu and the home row. */
function useRunLine(): (run: Run) => string {
  const { data: notes = [] } = useNotes();
  return useMemo(() => {
    const byId = new Map(notes.map((n) => [n.id, displayTitle(n.title)]));
    return (run: Run) => {
      const step = run.step;
      if (!step) return "Thinking…";
      if (step.status !== "running") return step.summary || "Working…";
      const line = workingLine(step, (id) => byId.get(id)) || step.summary || toolName(step.tool);
      return line.endsWith("…") ? line : `${line}…`;
    };
  }, [notes]);
}
