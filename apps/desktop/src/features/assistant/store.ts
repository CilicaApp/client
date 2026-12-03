/**
 * Assistant UI state shared with the rest of the app: the open thread, the draft and what the
 * next message points at (mentions, attachments), how much Cilica may do in this conversation,
 * and the messages waiting their turn. The palette's "Ask Cilica" row (⌘↩) hands its query over
 * through `askCilica`; it lands in the composer.
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ChatMention, Hands } from "@/ipc/types";
import { usePanels } from "../shell/panels";

/** Something from outside Cilica brought into the next message. */
export type Attachment =
  | { kind: "image"; key: string; name: string; path: string }
  | { kind: "file"; key: string; name: string; text: string };

/** Where a just-sent message's words were on screen, so its bubble can fly up from there. */
export interface Flight {
  /** `null` when the words were not typed (a suggestion): the bubble only rises. */
  left: number | null;
  top: number;
}

interface AssistantState {
  /** Text waiting in the composer. */
  draft: string;
  /** Bumped to move focus into the composer (⌘J, Ask Cilica). */
  focusTick: number;
  /** The conversation on screen; `null` is the home view, and the first send starts a new one. */
  threadId: string | null;
  /** Conversations deleted while their Undo toast is up: hidden now, deleted when it closes. */
  hidden: string[];
  /** Messages typed while Cilica was working, by conversation, sent in order as turns end. */
  queues: Record<string, string[]>;
  /** How much Cilica may do in the open conversation; `null` follows Settings › AI. */
  hands: Hands | null;
  /** Things already in Cilica the next message points at (`@`). */
  mentions: ChatMention[];
  /** Things from outside brought into the next message (`+`). */
  attachments: Attachment[];
  /** A selection you took off the next message. It counts again once you select something else. */
  droppedSelection: string;
  flight: Flight | null;
  setDraft: (draft: string) => void;
  focusComposer: () => void;
  setThreadId: (threadId: string | null) => void;
  /** The first message of a new conversation made its thread: what was chosen at rest stays. */
  startThread: (threadId: string) => void;
  hide: (threadId: string) => void;
  unhide: (threadId: string) => void;
  enqueue: (threadId: string, text: string) => void;
  /** Take the next waiting message of a conversation off its queue. */
  dequeue: (threadId: string) => string | undefined;
  unqueue: (threadId: string, index: number) => void;
  setHands: (hands: Hands | null) => void;
  addMention: (mention: ChatMention) => void;
  removeMention: (index: number) => void;
  addAttachment: (attachment: Attachment) => void;
  removeAttachment: (key: string) => void;
  dropSelection: (text: string) => void;
  /** After a send: nothing is pointed at any more. */
  clearPointers: () => void;
  setFlight: (flight: Flight | null) => void;
}

const sameMention = (a: ChatMention, b: ChatMention) =>
  a.kind === b.kind && a.id === b.id && a.label === b.label;

export const useAssistantStore = create<AssistantState>()(
  persist(
    (set, get) => ({
      draft: "",
      focusTick: 0,
      threadId: null,
      hidden: [],
      queues: {},
      hands: null,
      mentions: [],
      attachments: [],
      droppedSelection: "",
      flight: null,
      setDraft: (draft) => set({ draft }),
      focusComposer: () => set((s) => ({ focusTick: s.focusTick + 1 })),
      // "In this conversation": another conversation starts from the setting again.
      setThreadId: (threadId) =>
        set((s) => (s.threadId === threadId ? s : { threadId, hands: null })),
      startThread: (threadId) => set({ threadId }),
      hide: (threadId) => set((s) => ({ hidden: [...s.hidden, threadId] })),
      unhide: (threadId) => set((s) => ({ hidden: s.hidden.filter((id) => id !== threadId) })),
      enqueue: (threadId, text) =>
        set((s) => ({
          queues: { ...s.queues, [threadId]: [...(s.queues[threadId] ?? []), text] },
        })),
      dequeue: (threadId) => {
        const [next, ...rest] = get().queues[threadId] ?? [];
        if (next !== undefined) set((s) => ({ queues: { ...s.queues, [threadId]: rest } }));
        return next;
      },
      unqueue: (threadId, index) =>
        set((s) => ({
          queues: {
            ...s.queues,
            [threadId]: (s.queues[threadId] ?? []).filter((_, i) => i !== index),
          },
        })),
      setHands: (hands) => set({ hands }),
      addMention: (mention) =>
        set((s) =>
          s.mentions.some((m) => sameMention(m, mention))
            ? s
            : { mentions: [...s.mentions, mention] },
        ),
      removeMention: (index) =>
        set((s) => ({ mentions: s.mentions.filter((_, i) => i !== index) })),
      addAttachment: (attachment) => set((s) => ({ attachments: [...s.attachments, attachment] })),
      removeAttachment: (key) =>
        set((s) => ({ attachments: s.attachments.filter((a) => a.key !== key) })),
      dropSelection: (droppedSelection) => set({ droppedSelection }),
      clearPointers: () => set({ mentions: [], attachments: [], droppedSelection: "" }),
      setFlight: (flight) => set({ flight }),
    }),
    { name: "cilica.assistant", version: 1, partialize: ({ threadId }) => ({ threadId }) },
  ),
);

/** Open the assistant with a question ready to send. */
export function askCilica(question: string) {
  useAssistantStore.getState().setDraft(question);
  usePanels.getState().setAssistantOpen(true);
  useAssistantStore.getState().focusComposer();
}
