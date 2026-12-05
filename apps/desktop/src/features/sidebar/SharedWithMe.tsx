/**
 * Shared with me: notes other people shared with this person, newest first, under a heading
 * that folds like a category. A note opens like any other; one still waiting for its owner's
 * computer to share the key says so and can't be opened yet; one held back because its owner's
 * keys changed opens a panel with their safety code to compare and confirm. Hidden while there
 * are none. Refreshes on `sharing_changed`.
 */
import { KeyRound, ShieldAlert } from "lucide-react";
import { type KeyboardEvent, useState } from "react";
import { openNote, useRouter } from "@/app/router";
import { OwnerKeysPanel } from "@/features/sharing/ConfirmKeys";
import { useSharedWithMe } from "@/features/sharing/hooks";
import {
  canOpen,
  orderedShared,
  ownerKeysLine,
  ownerKeysToConfirm,
  sharedLabel,
  waitingForKeyLine,
} from "@/features/sharing/model";
import type { ChangedOwnerKeys, SharedNote } from "@/ipc/types";
import { Chevron, Collapse, Icon, Popover, PopoverTrigger, Row, Tooltip } from "@/ui";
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
  const owner = ownerKeysToConfirm(note);
  if (owner) return <OwnerKeysRow note={note} owner={owner} label={label} />;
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

/** A note held back until its owner's new keys are confirmed: opens the panel to compare them. */
function OwnerKeysRow({
  note,
  owner,
  label,
}: {
  note: SharedNote;
  owner: ChangedOwnerKeys;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const line = ownerKeysLine(owner);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip label={line} side="right">
        <PopoverTrigger asChild>
          <Row
            data-nav-row
            role="button"
            tabIndex={0}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={`${label}. ${line}`}
            className="nt-row-waiting"
            label={label}
            trailing={<Icon icon={ShieldAlert} size="sm" className="nt-row-keys-changed" />}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                setOpen(true);
              } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                event.preventDefault();
                focusSibling(event.currentTarget, event.key === "ArrowUp" ? -1 : 1);
              }
            }}
          />
        </PopoverTrigger>
      </Tooltip>
      <OwnerKeysPanel spaceId={note.space_id} owner={owner} onClose={() => setOpen(false)} />
    </Popover>
  );
}
