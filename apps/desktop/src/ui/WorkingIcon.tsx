/**
 * Cilica's working icons: small drawings that move while it works and sit still when it is done.
 * `think` is the ridgeline, Cilica's own mark; the others say what kind of step is running
 * (reading a note, searching, writing, listening back to a transcript, people, sorting).
 * Still, they take `currentColor`; live, they turn `cilica-glow` and loop (assistant.css).
 */
import type { ReactNode } from "react";
import { cn } from "./cn";

export type WorkKind = "think" | "read" | "search" | "write" | "listen" | "sort" | "people";

const DRAWINGS: Record<WorkKind, ReactNode> = {
  think: (
    <>
      <circle cx="17" cy="6" r="2" />
      <path d="M2 13l5-4 4 3 4-4 7 6" />
      <path d="M2 17l6-3 5 3 4-2 5 3" />
      <path d="M2 21l7-2 6 2 7-2" />
    </>
  ),
  read: (
    <>
      <rect x="5" y="3" width="14" height="18" rx="2.5" />
      <path pathLength={1} d="M9 8h6" />
      <path pathLength={1} d="M9 12h6" />
      <path pathLength={1} d="M9 16h4" />
    </>
  ),
  search: (
    <>
      <path className="nt-wk-dim" d="M3 7h8M3 12h5M3 17h9" />
      <g>
        <circle cx="13" cy="11" r="5.5" />
        <path d="M21 19l-4-4" />
      </g>
    </>
  ),
  write: (
    <>
      <path className="nt-wk-line" pathLength={1} d="M3 20.5h18" />
      <g>
        <path d="M15.5 3.5l4 4L10 17l-5 1 1-5z" />
      </g>
    </>
  ),
  listen: (
    <>
      <path d="M4 10v4" />
      <path d="M8 6v12" />
      <path d="M12 3v18" />
      <path d="M16 8v8" />
      <path d="M20 10v4" />
    </>
  ),
  sort: (
    <>
      <rect x="4" y="4" width="16" height="4" rx="2" />
      <rect x="4" y="10" width="16" height="4" rx="2" />
      <rect x="4" y="16" width="16" height="4" rx="2" />
    </>
  ),
  people: (
    <>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" />
      <g>
        <circle cx="17.5" cy="9" r="2.4" />
        <path d="M17.5 14.5c2.3.5 4 2.6 4 5.5" />
      </g>
    </>
  ),
};

export function WorkingIcon({
  kind,
  live = false,
  className,
}: {
  kind: WorkKind;
  /** Cilica is doing this now: the drawing moves and takes the glow colour. */
  live?: boolean;
  className?: string;
}) {
  return (
    <svg
      className={cn("nt-wk", `nt-wk-${kind}`, className)}
      data-live={live || undefined}
      viewBox="0 0 24 24"
      aria-hidden
    >
      {DRAWINGS[kind]}
    </svg>
  );
}
