/**
 * The conversations menu (the dropdown behind the panel's title): which section each conversation
 * goes in, its quiet line ("6 messages · clears in 4 days") and the line under the list
 * (Settings › AI › Delete conversations after).
 */
import type { Thread } from "@/ipc/types";
import { plural } from "@/lib/format";

const DAY = 24 * 60 * 60 * 1000;

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Calendar days from `now` to `at`: 0 today, 1 tomorrow. */
function dayOffset(at: number, now: Date): number {
  return Math.round((startOfDay(new Date(at)) - startOfDay(now)) / DAY);
}

export interface ConversationSections {
  /** Cilica is working in these now. */
  working: Thread[];
  recent: Thread[];
  /** Conversations with a kept answer: they are never cleared. */
  kept: Thread[];
}

/** Threads (newest first) that match `query`, sorted into the menu's sections. */
export function sectionConversations(
  threads: readonly Thread[],
  running: ReadonlySet<string>,
  query = "",
): ConversationSections {
  const q = query.trim().toLowerCase();
  const hit = (t: Thread) => !q || `${t.title} ${t.last_reply}`.toLowerCase().includes(q);
  const sections: ConversationSections = { working: [], recent: [], kept: [] };
  for (const thread of threads) {
    if (!hit(thread)) continue;
    if (running.has(thread.id)) sections.working.push(thread);
    else if (thread.kept) sections.kept.push(thread);
    else sections.recent.push(thread);
  }
  return sections;
}

/**
 * When the retention setting clears a conversation: "clears in 4 days", "clears tomorrow". `soon`
 * marks the last day. Null when conversations are kept for ever or this one has a kept answer.
 */
export function clearsLine(
  thread: Pick<Thread, "updated_at" | "kept">,
  retentionDays: number,
  now: Date = new Date(),
): { text: string; soon: boolean } | null {
  if (retentionDays <= 0 || thread.kept) return null;
  const expires = new Date(thread.updated_at).getTime() + retentionDays * DAY;
  const offset = dayOffset(expires, now);
  if (offset <= 0) return { text: "clears today", soon: true };
  if (offset === 1) return { text: "clears tomorrow", soon: true };
  return { text: `clears in ${offset} days`, soon: false };
}

/** The quiet line under a conversation's last reply. */
export function conversationSub(
  thread: Pick<Thread, "updated_at" | "kept" | "message_count">,
  retentionDays: number,
  now: Date = new Date(),
): { text: string; soon: boolean } {
  const count = plural(thread.message_count, "message");
  if (thread.kept) return { text: `${count} · stays until you remove it`, soon: false };
  const clears = clearsLine(thread, retentionDays, now);
  return clears
    ? { text: `${count} · ${clears.text}`, soon: clears.soon }
    : { text: count, soon: false };
}

/** The line under the list. */
export function retentionLine(retentionDays: number): string {
  if (retentionDays <= 0) return "Conversations stay until you delete them.";
  return `Conversations clear after ${plural(retentionDays, "day")}. Kept answers stay.`;
}
