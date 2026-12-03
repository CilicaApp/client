/**
 * A conversation as turns: your message, then everything Cilica did and said in answer. The
 * thread shows one work line per turn, so the steps of a turn are gathered here along with what
 * they amount to ("Read 2 notes, suggested 1 edit"), where the answer came from, and what the
 * turn changed.
 */
import type { AiAction, Message, MessagePart } from "@/ipc/types";
import { plural } from "@/lib/format";
import type { WorkKind } from "@/ui";

export interface Turn {
  /** Stable while the turn's messages arrive (the optimistic bubble becomes the stored one). */
  key: string;
  turnId: string;
  user: Message | null;
  replies: Message[];
}

/** Messages in order, split at each of your messages. */
export function groupTurns(messages: Message[]): Turn[] {
  const turns: Turn[] = [];
  for (const message of messages) {
    if (message.role === "user" || turns.length === 0) {
      turns.push({
        key: `turn-${turns.length}`,
        turnId: message.turn_id,
        user: message.role === "user" ? message : null,
        replies: message.role === "user" ? [] : [message],
      });
      continue;
    }
    const turn = turns[turns.length - 1] as Turn;
    turn.replies.push(message);
    if (!turn.turnId) turn.turnId = message.turn_id;
  }
  return turns;
}

export function replyParts(turn: Turn): MessagePart[] {
  return turn.replies.flatMap((m) => m.parts);
}

/** What you typed in a turn. */
export function questionOf(turn: Turn): string {
  return (turn.user?.parts ?? [])
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("")
    .trim();
}

/** Cilica's words in a turn, as Markdown. */
export function answerOf(turn: Turn): string {
  return replyParts(turn)
    .flatMap((p) => (p.type === "text" && p.text.trim() ? [p.text.trim()] : []))
    .join("\n\n");
}

export function stepsOf(turn: Turn): AiAction[] {
  return replyParts(turn).flatMap((p) => (p.type === "tool" ? [p.action] : []));
}

function argsOf(action: Pick<AiAction, "args_json">): Record<string, unknown> {
  try {
    const args = JSON.parse(action.args_json) as unknown;
    return args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function noteIdOf(action: Pick<AiAction, "args_json">): string | null {
  const id = argsOf(action).note_id;
  return typeof id === "string" && id ? id : null;
}

const KINDS: Record<string, WorkKind> = {
  get_note: "read",
  get_note_history: "read",
  view_images: "read",
  get_transcript: "listen",
  search_notes: "search",
  edit_note: "write",
  create_note: "write",
  rename_note: "write",
  create_task: "write",
  list_people: "people",
  label_speaker: "people",
  delete_person: "people",
  list_categories: "sort",
  list_tasks: "sort",
  create_category: "sort",
  rename_category: "sort",
  delete_category: "sort",
  move_note: "sort",
  merge_notes: "sort",
  trash_note: "sort",
};

/** The working icon for a tool: what kind of thing Cilica is doing. */
export function workKind(tool: string | undefined): WorkKind {
  return (tool && KINDS[tool]) || "think";
}

/**
 * A finished turn's steps in a few words: "Read 2 notes and a transcript, suggested 1 edit".
 * Empty when it took no steps.
 */
export function workSummary(steps: AiAction[]): string {
  const done = steps.filter((s) => s.status !== "failed" && s.status !== "running");
  const notesRead = new Set(
    done.filter((s) => s.tool === "get_note").map((s) => noteIdOf(s) ?? s.id),
  ).size;
  const transcripts = done.filter((s) => s.tool === "get_transcript").length;
  const searched = done.some((s) => s.tool === "search_notes");
  const checked = done.some((s) => s.tool.startsWith("list_") || s.tool === "get_note_history");
  const suggested = done.filter((s) => s.status === "proposed").length;
  const changed = done.filter((s) => s.tier !== "read" && s.status === "applied").length;

  const parts: string[] = [];
  if (searched) parts.push("searched your notes");
  if (notesRead > 0) parts.push(`read ${plural(notesRead, "note")}`);
  if (transcripts > 0)
    parts.push(
      notesRead > 0
        ? plural(transcripts, "transcript")
        : `read ${plural(transcripts, "transcript")}`,
    );
  if (checked && parts.length === 0) parts.push("checked your notes");
  if (suggested > 0) parts.push(`suggested ${plural(suggested, "change")}`);
  if (changed > 0) parts.push(`made ${plural(changed, "change")}`);
  const failed = steps.filter((s) => s.status === "failed").length;
  if (failed > 0) parts.push(`${plural(failed, "step")} failed`);
  if (parts.length === 0) return steps.length > 0 ? plural(steps.length, "step") : "";
  const line = parts.join(", ");
  return line[0]?.toUpperCase() + line.slice(1);
}

export interface Source {
  key: string;
  kind: "note" | "transcript" | "people";
  noteId: string | null;
}

/** Where an answer came from: the notes and transcripts the turn read, and Saved people. */
export function sourcesOf(steps: AiAction[]): Source[] {
  const sources: Source[] = [];
  const add = (source: Source) => {
    if (!sources.some((s) => s.key === source.key)) sources.push(source);
  };
  for (const step of steps) {
    if (step.status !== "applied") continue;
    const noteId = noteIdOf(step);
    if (step.tool === "get_note" && noteId) add({ key: `n:${noteId}`, kind: "note", noteId });
    if (step.tool === "get_transcript" && noteId)
      add({ key: `t:${noteId}`, kind: "transcript", noteId });
    if (step.tool === "list_people") add({ key: "people", kind: "people", noteId: null });
  }
  return sources;
}

/** A finished turn's writes that are in effect, and how many notes it read. */
export function changesOf(turn: Turn): { writes: AiAction[]; readNotes: number } | null {
  const steps = stepsOf(turn);
  const writes = steps.filter((a) => a.tier !== "read" && a.status === "applied");
  if (writes.length === 0) return null;
  const read = new Set(
    steps
      .filter((a) => a.tier === "read" && a.status === "applied")
      .map(noteIdOf)
      .filter((id): id is string => Boolean(id)),
  );
  return { writes, readNotes: read.size };
}

/** Tool arguments as readable lines ("query: onboarding"), plus any error. */
export function formatArgs(argsJson: string, error: string | null): string | undefined {
  let lines: string[] = [];
  try {
    const args = JSON.parse(argsJson) as Record<string, unknown>;
    lines = Object.entries(args).map(
      ([k, v]) => `${k.replace(/_/g, " ")}: ${typeof v === "string" ? v : JSON.stringify(v)}`,
    );
  } catch {
    if (argsJson.trim() && argsJson !== "{}") lines = [argsJson];
  }
  if (error) lines.push(`Error: ${error}`);
  return lines.length ? lines.join("\n") : undefined;
}

export function formatSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const m = Math.floor(seconds / 60);
  return `${m} min ${seconds % 60} s`;
}
