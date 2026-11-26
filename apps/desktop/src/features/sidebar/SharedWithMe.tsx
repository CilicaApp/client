/**
 * Shared with me: notes other people shared with this person, newest first, under a heading
 * that folds like a category. A note opens like any other; one still waiting for its owner's
 * computer to share the key says so and can't be opened yet. Hidden while there are none.
 * Refreshes on `sharing_changed`.
 */
import { KeyRound } from "lucide-react";
import { type KeyboardEvent, useState } from "react";
import { openNote, useRouter } from "@/app/router";
import { useSharedWithMe } from "@/features/sharing/hooks";
import { canOpen, orderedShared, sharedLabel, waitingForKeyLine } from "@/features/sharing/model";
import type { SharedNote } from "@/ipc/types";
import { Chevron, Collapse, Icon, Row, Tooltip } from "@/ui";
import { focusSibling, SIDEBAR_PILL } from "./rows";

const PANEL_ID = "shared-with-me";

export function SharedWithMe() {
  const { data = [] } = useSharedWithMe();
  const [open, setOpen] = useState(true);
  const currentNoteId = useRouter((s) => (s.view.name === "note" ? s.view.noteId : null));
  if (data.length === 0) return null;
  const notes = orderedShared(data);

  const onHeadingKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setOpen((o) => !o);
    } else if ((event.key === "ArrowRight" && !open) || (event.key === "ArrowLeft" && open)) {
      event.preventDefault();
      setOpen((o) => !o);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      focusSibling(event.currentTarget, event.key === "ArrowUp" ? -1 : 1);
    }
  };

  return (
    <div className="nt-sidebar-section">
      <Row
        data-nav-row
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-controls={PANEL_ID}
        className="nt-row-heading"
        label={
          <span className="nt-heading-label">
            <span>Shared with me</span>
            <Chevron />
          </span>
        }
        onClick={() => setOpen((o) => !o)}
        onKeyDown={onHeadingKey}
      />
      <Collapse open={open} id={PANEL_ID}>
        <div className="nt-sidebar-section">
          {notes.map((note) => (
            <SharedRow
              key={note.space_id}
              note={note}
              current={note.note_id !== null && note.note_id === currentNoteId}
            />
          ))}
        </div>
      </Collapse>
    </div>
  );
}

function SharedRow({ note, current }: { note: SharedNote; current: boolean }) {
  const label = sharedLabel(note);
  if (!canOpen(note)) {
    const waiting = `${waitingForKeyLine(note.owner_name)}. It opens here once it does.`;
    return (
      <Tooltip label={waiting} side="right">
        <Row
          data-nav-row
          tabIndex={0}
          aria-disabled
          aria-label={`${label}. ${waiting}`}
          className="nt-row-waiting"
          label={label}
          trailing={<Icon icon={KeyRound} size="sm" className="nt-faint" />}
          onKeyDown={(event) => {
            if (event.key === "ArrowUp" || event.key === "ArrowDown") {
              event.preventDefault();
              focusSibling(event.currentTarget, event.key === "ArrowUp" ? -1 : 1);
            }
          }}
        />
      </Tooltip>
    );
  }
  const open = () => openNote(note.note_id);
  return (
    <Tooltip label={`From ${note.owner_name}`} side="right" delay={900}>
      <Row
        data-nav-row
        role="button"
        tabIndex={0}
        current={current}
        pillId={SIDEBAR_PILL}
        label={label}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            open();
          } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            focusSibling(event.currentTarget, event.key === "ArrowUp" ? -1 : 1);
          }
        }}
      />
    </Tooltip>
  );
}
