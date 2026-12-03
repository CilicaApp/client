/**
 * Peek: the preview card that rises when the pointer rests on something for a moment (a tab, a
 * note in the graph). Strong glass like the menus, never interactive, and gone the moment the
 * pointer moves on.
 *
 * - Placement: above the anchor, centred on it and kept inside the window. With no room above it
 *   opens below.
 * - Motion: rises 6px on `springs.snappy`, leaves on `tweens.exit`. Reduce motion fades only.
 * - The parent owns timing ([`PEEK_DELAY`]) and wraps the card in `AnimatePresence`.
 */
import { Sparkles } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { reducedTransition, springs, tweens } from "@/app/motion";
import { cn } from "./cn";
import { Icon } from "./Icon";

/** How long the pointer rests before a peek opens. Moving to a neighbour while one is open swaps it at once. */
export const PEEK_DELAY = 550;

const WIDTH = 300;
const GAP = 10;
const MARGIN = 8;
/** Room a card needs above its anchor before it opens below instead. */
const ROOM_ABOVE = 140;

/** What a peek points at, in window coordinates. */
export interface PeekAnchor {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function PeekCard({ anchor, children }: { anchor: PeekAnchor; children: ReactNode }) {
  const reduced = useReducedMotion() ?? false;
  const left = Math.max(
    MARGIN,
    Math.min(window.innerWidth - WIDTH - MARGIN, anchor.left + anchor.width / 2 - WIDTH / 2),
  );
  const below = anchor.top < ROOM_ABOVE;
  const rise = reduced ? 0 : below ? -6 : 6;
  const place = below
    ? { top: anchor.top + anchor.height + GAP }
    : { bottom: window.innerHeight - anchor.top + GAP };
  return createPortal(
    <motion.div
      className="nt-peek nt-glass-strong"
      role="tooltip"
      style={{ left, width: WIDTH, ...place }}
      initial={{ opacity: 0, y: rise }}
      animate={{ opacity: 1, y: 0, transition: reduced ? reducedTransition : springs.snappy }}
      exit={{ opacity: 0, transition: tweens.exit }}
    >
      {children}
    </motion.div>,
    document.body,
  );
}

export function PeekTitle({ children }: { children: ReactNode }) {
  return <p className="nt-peek-title">{children}</p>;
}

/** Where it lives and when it changed. */
export function PeekMeta({ children }: { children: ReactNode }) {
  return <p className="nt-peek-meta">{children}</p>;
}

/**
 * What it says: up to four lines. `byCilica` leads with Cilica's sparkle, so a summary Cilica
 * wrote never reads as the start of the thing itself.
 */
export function PeekText({
  children,
  byCilica = false,
}: {
  children: ReactNode;
  byCilica?: boolean;
}) {
  return (
    <p className="nt-peek-text">
      {byCilica && (
        <span className="nt-peek-by-cilica">
          <Icon icon={Sparkles} size="sm" />
          <span className="nt-sr-only">Summary by Cilica: </span>
        </span>
      )}
      {children}
    </p>
  );
}

/** A state worth knowing (recording, Cilica at work), in Cilica's colour or the record colour. */
export function PeekNote({
  children,
  tone = "cilica",
}: {
  children: ReactNode;
  tone?: "cilica" | "rec";
}) {
  return <p className={cn("nt-peek-note", tone === "rec" && "nt-peek-rec")}>{children}</p>;
}
