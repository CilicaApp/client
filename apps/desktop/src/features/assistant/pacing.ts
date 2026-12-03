/**
 * Paced fade: an answer's words arrive at a steady reading pace, however unevenly the model sends
 * them. The text on screen trails the text received by a few words; when the model runs far
 * ahead the pace picks up so the page never falls more than a couple of seconds behind.
 */
import { useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";

/** One word every this many milliseconds. */
export const WORD_MS = 34;
/** With more words than this waiting, several are let through per beat. */
const CATCH_UP_WORDS = 48;

/** The end of the `count`-th word after `from` (trailing spaces included), or the text's end. */
export function advance(text: string, from: number, count: number): number {
  let at = from;
  for (let i = 0; i < count && at < text.length; i++) {
    const rest = text.slice(at);
    const match = /^\s*\S+\s*/.exec(rest);
    at += match ? match[0].length : rest.length;
  }
  return at;
}

/** How many words to let through on one beat, given how much text is waiting. */
export function wordsPerBeat(waitingChars: number): number {
  const waitingWords = waitingChars / 6;
  return Math.max(1, Math.ceil(waitingWords / CATCH_UP_WORDS));
}

/**
 * `source` as it should be shown now. While `streaming`, and until the shown text has caught up
 * afterwards, `arriving` is true and the caller renders each word so new ones can fade in.
 * Text that was already complete when it mounted (history) is shown whole.
 */
export function usePacedText(source: string, streaming: boolean) {
  const reduced = useReducedMotion() ?? false;
  const [shown, setShown] = useState(() => (streaming ? 0 : source.length));
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const behind = shown < source.length;

  useEffect(() => {
    if (reduced || !behind) return;
    const timer = setInterval(() => {
      setShown((at) => {
        const text = sourceRef.current;
        const from = Math.min(at, text.length);
        return advance(text, from, wordsPerBeat(text.length - from));
      });
    }, WORD_MS);
    return () => clearInterval(timer);
  }, [reduced, behind]);

  if (reduced) return { text: source, arriving: false };
  // A shorter source (a retry replaced the text) is shown as it is.
  const at = Math.min(shown, source.length);
  return { text: source.slice(0, at), arriving: streaming || at < source.length };
}
