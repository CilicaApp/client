/**
 * The panel at rest (no conversation open): Cilica's mark, one question, and one suggested prompt
 * that changes every few seconds. The prompts are Cilica's suggestions for what you are looking
 * at; before they arrive, or with suggestions turned off, a few that always make sense stand in.
 */
import type { PromptChip, ViewContext } from "@/ipc/types";

/** How long each prompt stays before the next one takes its place. */
export const PROMPT_BEAT_MS = 3000;
/** Prompts in the cycle. More than this and you never see the first one again. */
export const MAX_PROMPTS = 5;

export interface HomePrompt {
  /** The words on the pill. */
  label: string;
  /** What is sent when you press it. */
  prompt: string;
}

const same = (label: string): HomePrompt => ({ label, prompt: label });

const FOR_TRANSCRIPT = [
  "Who owns what after this call?",
  "Draft a follow-up email",
  "What did we decide?",
].map(same);
const FOR_NOTE = ["Summarise this note", "Find related notes", "Pull out the action items"].map(
  same,
);
const FOR_ALL = [
  "What did I work on this week?",
  "What is still open across my notes?",
  "Find notes that cover the same thing",
].map(same);

/** The prompts to cycle through: Cilica's suggestions when there are any, else the built-in ones. */
export function homePrompts(chips: readonly PromptChip[], context: ViewContext): HomePrompt[] {
  if (chips.length > 0)
    return chips.slice(0, MAX_PROMPTS).map((c) => ({ label: c.label, prompt: c.prompt }));
  if (!context.note_id) return FOR_ALL;
  return context.panel === "transcript" ? FOR_TRANSCRIPT : FOR_NOTE;
}
