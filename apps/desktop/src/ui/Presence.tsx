/**
 * Who else is in a shared note: their avatars in the note's title band with a quiet "Sam is
 * editing" beside them, and their carets and selections in the editor, each in their speaker
 * colour. The caret and selection builders return plain DOM for the editor's cursor plugin.
 */
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { reducedTransition, springs, tweens } from "@/app/motion";
import { Avatar } from "./Avatar";
import { Tooltip } from "./Tooltip";

export interface PresencePerson {
  key: string;
  name: string;
  /** 1..8: the `speaker-N` colour. */
  color: number;
  /** What the avatar's tooltip says: "Sam is editing". */
  label: string;
}

/** Up to `max` avatars; the rest are counted. They arrive on a spring and slide to make room. */
export function PresenceBar({
  people,
  line,
  max = 4,
}: {
  people: readonly PresencePerson[];
  /** "Sam is editing", or `null` while nobody types. */
  line: string | null;
  max?: number;
}) {
  const reduced = useReducedMotion();
  const shown = people.slice(0, max);
  const more = people.length - shown.length;
  const enter = reduced ? reducedTransition : springs.snappy;
  return (
    <div className="nt-presence">
      <AnimatePresence initial={false}>
        {line && (
          <motion.span
            key="line"
            className="nt-presence-line"
            aria-live="polite"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, transition: reduced ? reducedTransition : tweens.base }}
            exit={{ opacity: 0, transition: tweens.exit }}
          >
            {line}
          </motion.span>
        )}
      </AnimatePresence>
      <span className="nt-presence-stack">
        <AnimatePresence initial={false}>
          {shown.map((p, i) => (
            <motion.span
              key={p.key}
              layout={!reduced}
              className="nt-presence-face"
              initial={{ opacity: 0, scale: reduced ? 1 : 0.8 }}
              animate={{ opacity: 1, scale: 1, transition: enter }}
              exit={{ opacity: 0, scale: reduced ? 1 : 0.8, transition: tweens.exit }}
              transition={enter}
            >
              <Tooltip label={p.label}>
                <span className="nt-presence-hit">
                  <Avatar name={p.name} color={p.color} size="sm" index={i} />
                </span>
              </Tooltip>
            </motion.span>
          ))}
        </AnimatePresence>
        {more > 0 && <span className="nt-presence-more">+{more}</span>}
      </span>
    </div>
  );
}

/** Someone's caret: a 2px bar in their colour with their name above it for a moment. */
export function collabCaret(user: { name: string; colorIndex: number }): HTMLElement {
  const caret = document.createElement("span");
  caret.className = "nt-collab-caret";
  caret.setAttribute("style", speakerVars(user.colorIndex));
  caret.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.className = "nt-collab-caret-label";
  label.textContent = user.name;
  // Word joiners keep the caret on the line it marks
  caret.append(document.createTextNode("⁠"), label, document.createTextNode("⁠"));
  return caret;
}

/** Someone's selection: their colour's soft ground behind the text. */
export function collabSelection(user: { colorIndex: number }): { class: string; style: string } {
  return { class: "nt-collab-selection", style: speakerVars(user.colorIndex) };
}

function speakerVars(colorIndex: number): string {
  const n = Math.min(8, Math.max(1, Math.round(colorIndex) || 1));
  return `--c: var(--speaker-${n}); --s: var(--speaker-${n}-soft)`;
}
