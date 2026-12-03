/**
 * The assistant's data: the added models and their readiness, threads, the live thread (history
 * plus the event stream through `threadReducer`), sending and stopping turns, prompt chips and
 * follow-ups, keeping an answer, and dictation.
 */
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useBackendEvent } from "@/app/backendEvents";
import { qk } from "@/app/queryKeys";
import { useRouter } from "@/app/router";
import { useNoteViewState } from "@/features/note/viewState";
import { useNote } from "@/features/notes/hooks";
import { useRecordingState } from "@/features/recorder/hooks";
import { useSettings } from "@/features/settings/hooks";
import { useSharedTabs } from "@/features/tabs/useTabView";
import { api, errorMessage } from "@/ipc/client";
import type { AiModelStatus, MessagePart, Thread, TurnOptions, ViewContext } from "@/ipc/types";
import { toast } from "@/lib/toast";
import { buildViewContext } from "./context";
import { useAssistantStore } from "./store";
import { forgetThread, rememberThread, resumeThread, threadReducer } from "./thread";

/**
 * Every model added in Settings › AI, in that order, with whether each can answer now. Asked
 * again whenever the list changes.
 */
export function useAiModels() {
  const { data: settings } = useSettings();
  return useQuery({
    queryKey: [...qk.aiModels, JSON.stringify(settings?.ai.models ?? [])],
    queryFn: () => api.getAiModels(),
    enabled: Boolean(settings),
    staleTime: 60_000,
    // Adding or removing one keeps the others on screen while the new list loads.
    placeholderData: keepPreviousData,
  });
}

function useChosenModel(role: "model_id" | "small_model_id"): AiModelStatus | undefined {
  const { data: settings } = useSettings();
  const { data: models } = useAiModels();
  return models?.find((m) => m.id === settings?.ai[role]);
}

/** The model the assistant and meeting notes use. */
export function useStandardModel(): AiModelStatus | undefined {
  return useChosenModel("model_id");
}

/** The model titles, suggestions and note summaries use. */
export function useSmallModel(): AiModelStatus | undefined {
  return useChosenModel("small_model_id");
}

/** A Markdown image (`![alt](src)`) anywhere in a note body. */
const IMAGE_IN_MARKDOWN = /!\[[^\]\n]*\]\([^)\s]+/;

export function hasImages(body: string | null | undefined): boolean {
  return !!body && IMAGE_IN_MARKDOWN.test(body);
}

/** Whether the standard model can see images. */
export function useImageSupport() {
  const { data: settings } = useSettings();
  const ai = settings?.ai;
  const standard = ai?.models.find((m) => m.id === ai.model_id);
  return useQuery({
    queryKey: [...qk.aiModels, "images", JSON.stringify(standard ?? null)],
    queryFn: () => api.assistantImageSupport(),
    enabled: Boolean(settings),
    staleTime: 5 * 60_000,
  });
}

/**
 * When the open note has images Cilica can't see with the chosen model, the name of that model
 * (for the composer's "Images not included" mark). Null otherwise.
 */
export function useUnseenImages(noteId: string | null): string | null {
  const { data: note } = useNote(noteId);
  const { data: support } = useImageSupport();
  if (!noteId || !support || support.sees_images || !hasImages(note?.body_md)) return null;
  return support.model_name;
}

/** The current ViewContext, rebuilt whenever what you are looking at changes. */
export function useViewContext(): ViewContext {
  const view = useRouter((s) => s.view);
  const noteId = view.name === "note" ? view.noteId : null;
  const { data: note } = useNote(noteId);
  const panelState = useNoteViewState();
  const recording = useRecordingState();
  const onThisNote = panelState.noteId === noteId;
  const openTabs = useSharedTabs();
  return useMemo(
    () =>
      buildViewContext({
        view,
        note: note ?? null,
        panel: onThisNote ? panelState.panel : "notes",
        selectedText: onThisNote ? panelState.selectedText : "",
        searchQuery: null,
        recording,
        openTabs,
      }),
    [view, note, onThisNote, panelState.panel, panelState.selectedText, recording, openTabs],
  );
}

export function useThreads() {
  return useQuery({ queryKey: qk.threads, queryFn: () => api.listThreads() });
}

/**
 * Delete a conversation with Undo: it leaves the list at once and is deleted for good when the
 * toast closes without Undo.
 */
export function useDeleteThread() {
  const queryClient = useQueryClient();
  return useCallback(
    (thread: Thread) => {
      const store = useAssistantStore.getState();
      store.hide(thread.id);
      if (store.threadId === thread.id) store.setThreadId(null);
      let undone = false;
      toast.undo(`Deleted “${thread.title || "New conversation"}”`, {
        onUndo: () => {
          undone = true;
          useAssistantStore.getState().unhide(thread.id);
        },
        onDismiss: () => {
          if (undone) return;
          api
            .deleteThread(thread.id)
            .then(() => {
              forgetThread(thread.id);
              queryClient.setQueryData<Thread[]>(qk.threads, (list) =>
                list?.filter((t) => t.id !== thread.id),
              );
            })
            .catch((error: unknown) => {
              toast.error("The conversation was not deleted", { description: errorMessage(error) });
            })
            .finally(() => useAssistantStore.getState().unhide(thread.id));
        },
      });
    },
    [queryClient],
  );
}

/** Conversations to list, newest first, without the ones waiting on an Undo toast. */
export function useVisibleThreads() {
  const { data: threads = [], isLoading } = useThreads();
  const hidden = useAssistantStore((s) => s.hidden);
  const visible = useMemo(() => threads.filter((t) => !hidden.includes(t.id)), [threads, hidden]);
  return { threads: visible, isLoading };
}

/** The open thread: history, then live events folded in. */
export function useLiveThread(threadId: string | null) {
  const queryClient = useQueryClient();
  const [state, dispatch] = useReducer(threadReducer, threadId, resumeThread);
  useEffect(() => rememberThread(state), [state]);
  const { data: history, isLoading } = useQuery({
    queryKey: qk.threadMessages(threadId ?? ""),
    queryFn: () => api.getThreadMessages(threadId as string),
    enabled: Boolean(threadId),
    staleTime: Number.POSITIVE_INFINITY,
  });
  useEffect(() => {
    if (!threadId) dispatch({ type: "load", threadId: null, messages: [] });
    else if (history)
      dispatch({ type: "load", threadId, messages: history, resume: resumeThread(threadId) });
  }, [threadId, history]);
  useBackendEvent("assistant", (event) => {
    dispatch({ type: "event", event: event.event });
    // The cached history stops at the last load; once a reply is stored, fetch it again so a
    // view that opens later (the other placement, or this one reopened) starts complete.
    if (event.event.type === "turn_finished") {
      void queryClient.invalidateQueries({ queryKey: qk.threadMessages(event.event.thread_id) });
      // The conversations menu shows each thread's message count and last reply.
      void queryClient.invalidateQueries({ queryKey: qk.threads });
    }
  });
  return { state, dispatch, loading: Boolean(threadId) && isLoading };
}

/**
 * A message as its bubble shows it the moment you send: what it points at (the selection,
 * mentions, attachment names), then your words. The stored message replaces it when the turn
 * starts.
 */
export function sentParts(text: string, view: ViewContext, options: TurnOptions): MessagePart[] {
  const quote = view.selected_text?.replace(/\s+/g, " ").trim() || null;
  const mentions = (options.mentions ?? []).map((m) => ({ ...m, id: m.id ?? null }));
  const files = (options.files ?? []).map((f) => f.name);
  const images = (options.images ?? []).map((i) => i.name);
  const words: MessagePart = { type: "text", text };
  if (!quote && mentions.length + files.length + images.length === 0) return [words];
  return [{ type: "refs", quote, mentions, files, images }, words];
}

/** Send a message (creating the thread on first send) and stop the running turn. */
export function useTurnActions(
  dispatch: ReturnType<typeof useLiveThread>["dispatch"],
  activeTurn: string | null,
) {
  const queryClient = useQueryClient();
  const turnRef = useRef(activeTurn);
  turnRef.current = activeTurn;

  const send = useCallback(
    async (text: string, view: ViewContext, options: TurnOptions = {}) => {
      const store = useAssistantStore.getState();
      let threadId = store.threadId;
      try {
        if (!threadId) {
          const thread = await api.createThread();
          queryClient.setQueryData<Thread[]>(qk.threads, (list) => [thread, ...(list ?? [])]);
          // The new thread has no history; seed an empty one so the reducer accepts its events.
          queryClient.setQueryData(qk.threadMessages(thread.id), []);
          threadId = thread.id;
          store.startThread(threadId);
        }
        dispatch({
          type: "send",
          threadId,
          parts: sentParts(text, view, options),
          now: new Date().toISOString(),
        });
        const turnId = await api.sendMessage(threadId, text, view, options);
        dispatch({ type: "turn_id", turnId });
        void queryClient.invalidateQueries({ queryKey: qk.threads });
      } catch (error) {
        dispatch({ type: "send_failed", message: errorMessage(error) });
      }
    },
    [queryClient, dispatch],
  );

  const stop = useCallback(async () => {
    const turnId = turnRef.current;
    if (!turnId) return;
    try {
      await api.cancelTurn(turnId);
    } catch {
      // The turn already finished; its turn_finished event settles the UI.
    }
  }, []);

  return { send, stop };
}

/**
 * Prompt chips for the empty state. Chips the backend has cached come back at once and fresh
 * ones a little later, so ask again after a few seconds and whenever the panel reopens.
 */
export function usePromptChips(view: ViewContext, enabled: boolean) {
  const key = `${view.note_id ?? ""}:${view.panel ?? ""}:${view.category_id ?? ""}:${view.search_query ?? ""}`;
  const query = useQuery({
    queryKey: qk.promptChips(key),
    queryFn: () => api.getPromptChips(view),
    enabled,
    staleTime: 0,
  });
  const { refetch } = query;
  useEffect(() => {
    if (!enabled) return;
    const t = setTimeout(() => void refetch(), 4000);
    return () => clearTimeout(t);
  }, [enabled, refetch]);
  return query;
}

/**
 * Two things you might ask after the newest answer, from the small model. Asked once per turn,
 * and only with "Suggest things to do" on.
 */
export function useFollowUps(threadId: string | null, turnId: string, enabled: boolean): string[] {
  const { data: settings } = useSettings();
  const on = enabled && Boolean(threadId) && Boolean(turnId) && (settings?.ai.suggestions ?? false);
  const { data } = useQuery({
    queryKey: qk.followUps(threadId ?? "", turnId),
    queryFn: () => api.getFollowUps(threadId as string),
    enabled: on,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  return on ? (data ?? []) : [];
}

/**
 * Keep an answer, or stop keeping it. `onKept` updates the thread on screen at once; a failure
 * puts it back and says so.
 */
export function useKeepAnswer(onKept: (messageId: string, kept: boolean) => void) {
  const queryClient = useQueryClient();
  return useCallback(
    (messageId: string, kept: boolean) => {
      onKept(messageId, kept);
      api
        .setMessageKept(messageId, kept)
        .then(() => {
          void queryClient.invalidateQueries({ queryKey: qk.threads });
          if (kept) toast.success("Kept. Find it under the title, in Kept.");
        })
        .catch((error: unknown) => {
          onKept(messageId, !kept);
          toast.error(kept ? "The answer was not kept" : "The answer is still kept", {
            description: errorMessage(error),
          });
        });
    },
    [queryClient, onKept],
  );
}

export type DictationState = "idle" | "listening" | "transcribing";

/**
 * Dictation into the composer: `toggle` starts listening, and again stops and hands what was
 * said to `onText`. It runs on the transcription model chosen in Settings › Transcription.
 */
export function useDictation(onText: (text: string) => void) {
  const [state, setState] = useState<DictationState>("idle");
  const stateRef = useRef(state);
  stateRef.current = state;
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const toggle = useCallback(async () => {
    if (stateRef.current === "transcribing") return;
    if (stateRef.current === "idle") {
      setState("listening");
      try {
        await api.startDictation();
      } catch (error) {
        setState("idle");
        toast.error("Cilica could not start listening", { description: errorMessage(error) });
      }
      return;
    }
    setState("transcribing");
    try {
      const text = (await api.stopDictation()).trim();
      if (text) onTextRef.current(text);
      else toast.info("Cilica did not hear anything");
    } catch (error) {
      toast.error("That was not transcribed", { description: errorMessage(error) });
    } finally {
      setState("idle");
    }
  }, []);

  const cancel = useCallback(() => {
    if (stateRef.current !== "listening") return;
    setState("idle");
    void api.cancelDictation().catch(() => undefined);
  }, []);

  // Leaving the panel mid-take throws the audio away.
  useEffect(() => () => void api.cancelDictation().catch(() => undefined), []);

  return { state, toggle, cancel };
}
