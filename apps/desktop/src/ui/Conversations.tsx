/**
 * Rows of the conversations menu (the dropdown behind the panel's title): uppercase caption
 * sections and rows with a title, when it was last active, its last reply and a quiet line under
 * that (how many messages, when it clears). Delete shows on hover or focus.
 */
import { Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "./cn";
import { Icon } from "./Icon";

export function ConversationSection({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="nt-conv-section" aria-label={label}>
      <h2 className="nt-conv-caption">{label}</h2>
      {children}
    </section>
  );
}

export interface ConversationRowProps {
  /** Leading glyph: a Lucide icon, or a working icon while Cilica is in this conversation. */
  icon: ReactNode;
  title: string;
  /** Right of the title: "Yesterday", "Now", or a shortcut. */
  when?: ReactNode;
  /** The last reply, or the step running now. */
  line?: string;
  /** Under the line: "6 messages · clears in 4 days". */
  sub?: string;
  /** The sub line is a warning (clears tomorrow). */
  soon?: boolean;
  /** Cilica is working here: the line shimmers. */
  live?: boolean;
  onOpen: () => void;
  onDelete?: () => void;
}

export function ConversationRow({
  icon,
  title,
  when,
  line,
  sub,
  soon,
  live,
  onOpen,
  onDelete,
}: ConversationRowProps) {
  return (
    <div className="nt-conv-row nt-anim-host" data-live={live || undefined}>
      <button type="button" className="nt-conv-open" onClick={onOpen}>
        <span className="nt-conv-icon">{icon}</span>
        <span className="nt-conv-title">{title}</span>
        {when && <span className="nt-conv-when">{when}</span>}
        {line && <span className="nt-conv-line">{line}</span>}
        {sub && <span className={cn("nt-conv-sub", soon && "nt-conv-sub-soon")}>{sub}</span>}
      </button>
      {onDelete && (
        <button
          type="button"
          className="nt-conv-delete"
          aria-label={`Delete “${title}”`}
          title="Delete"
          onClick={onDelete}
        >
          <Icon icon={Trash2} size="sm" motion="trash" />
        </button>
      )}
    </div>
  );
}

/** Nothing matched the search. */
export function ConversationEmpty({ children }: { children: ReactNode }) {
  return <p className="nt-conv-empty">{children}</p>;
}
