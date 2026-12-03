/**
 * The section of a note Cilica is editing: a soft `cilica-glow-soft` wash over it and a label in
 * its top right corner ("Cilica is editing", then "Waiting for your answer"). It fades in where
 * the edit is and stays there; if the section's size changes as text arrives, the wash follows on
 * a spring. Reduce motion: it crossfades in place.
 */
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { reducedTransition, springs, tweens } from "@/app/motion";

export interface MarkerBox {
  top: number;
  left: number;
  width: number;
  height: number;
}

export function CilicaMarker({
  box,
  label,
  place,
}: {
  box: MarkerBox | null;
  label: string;
  /** Names the section marked. A different one fades in where it is; the wash never travels. */
  place: string;
}) {
  const reduced = useReducedMotion() ?? false;
  const travel = reduced ? reducedTransition : springs.snappy;
  return (
    <AnimatePresence>
      {box && (
        <motion.div
          key={place}
          className="nt-cilica-mark-layer"
          aria-hidden
          initial={{ opacity: 0 }}
          animate={{ opacity: 1, transition: tweens.base }}
          exit={{ opacity: 0, transition: tweens.exit }}
        >
          {/* Text arriving in the section changes its size: the wash follows. */}
          <motion.div
            layout={!reduced}
            className="nt-cilica-mark"
            style={{ top: box.top, left: box.left, width: box.width, height: box.height }}
            transition={travel}
          />
          <motion.span
            layout={reduced ? false : "position"}
            className="nt-cilica-mark-label"
            style={{ top: box.top, left: box.left + box.width }}
            transition={travel}
          >
            {label}
          </motion.span>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
