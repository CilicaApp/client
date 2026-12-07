/**
 * What the note's pills do (editor/pills.ts draws them):
 *
 * - A moment links to its line in the transcript while the recording reaches it. Resting on it
 *   for a moment raises a peek with who said what there; clicking it opens the transcript there.
 * - A due date opens "Change due date": where it was said, Today, Tomorrow, Next Monday, In a
 *   week, Pick a date… (a calendar in its place, with Back to return) and Remove due date.
 */
import type { Editor } from "@tiptap/core";
import {
  BriefcaseBusiness,
  CalendarDays,
  CalendarRange,
  CalendarX2,
  Captions,
  type LucideIcon,
  Sun,
  Sunrise,
} from "lucide-react";
import { AnimatePresence } from "motion/react";
import { type RefObject, useEffect, useImperativeHandle, useRef, useState } from "react";
import { usePeople } from "@/features/people/hooks";
import { useTranscript } from "@/features/transcript/hooks";
import { bySegmentTime, segmentAt, speakerLook } from "@/features/transcript/model";
import type { Segment, Transcript } from "@/ipc/types";
import { clock } from "@/lib/format";
import { dayOf, dueLook, isoDay, type QuickDue, quickDues, shortDay } from "@/lib/pills";
import {
  Calendar,
  type IconMotion,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuNote,
  MenuSeparator,
  MenuTrigger,
  PEEK_DELAY,
  type PeekAnchor,
  PeekCard,
  PeekMeta,
  PeekText,
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@/ui";
import type { DueRequest, MomentState, PillHandlers } from "./editor/pills";

/** Opens the transcript at `ms`; `pos` is the pill, to come back to. */
export type OpenMoment = (ms: number, pos: number) => void;

export function Pills({
  editor,
  noteId,
  handlers,
  onOpenMoment,
}: {
  editor: Editor | null;
  noteId: string;
  handlers: RefObject<PillHandlers | null>;
  onOpenMoment?: OpenMoment;
}) {
  // Any note can hold a recording (recording into a written note keeps its kind), so read it
  // the way the Transcript panel does.
  const { data: transcript } = useTranscript(noteId);
  const length = recordingLength(transcript);
  const [peek, setPeek] = useState<{ ms: number; anchor: PeekAnchor } | null>(null);
  const peekTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [due, setDue] = useState<{ request: DueRequest; picking: boolean } | null>(null);

  // Whether a peek is up, so moving from one moment to the next swaps it at once.
  const peekShown = useRef(false);
  useEffect(() => () => clearTimeout(peekTimer.current), []);

  useImperativeHandle(handlers, (): PillHandlers => {
    const showPeek = (next: { ms: number; anchor: PeekAnchor } | null) => {
      clearTimeout(peekTimer.current);
      peekShown.current = next !== null;
      setPeek(next);
    };
    return {
      moment: (ms): MomentState =>
        length === null || !onOpenMoment ? "none" : ms <= length ? "link" : "past",
      openMoment: (ms, pos) => {
        showPeek(null);
        onOpenMoment?.(ms, pos);
      },
      hoverMoment: (ms, dom) => {
        if (!dom) {
          // Left: a moment later the peek goes, unless the pointer reached the next moment.
          clearTimeout(peekTimer.current);
          peekTimer.current = setTimeout(() => showPeek(null), 80);
          return;
        }
        const show = () => showPeek({ ms, anchor: dom.getBoundingClientRect() });
        clearTimeout(peekTimer.current);
        if (peekShown.current) show();
        else peekTimer.current = setTimeout(show, PEEK_DELAY);
      },
      openDue: (request) => {
        showPeek(null);
        setDue({ request, picking: false });
      },
    };
  }, [length, onOpenMoment]);

  // The transcript arrived or changed length: moments may now link, or stop linking.
  // biome-ignore lint/correctness/useExhaustiveDependencies: redraw when what the pills read changes
  useEffect(() => {
    if (editor && !editor.isDestroyed) editor.commands.refreshPills();
  }, [editor, length, onOpenMoment]);

  return (
    <>
      <AnimatePresence>
        {peek && transcript && (
          <MomentPeek key="moment" transcript={transcript} ms={peek.ms} anchor={peek.anchor} />
        )}
      </AnimatePresence>
      {editor && due && (
        <DueMenu
          key={due.request.pos}
          editor={editor}
          request={due.request}
          picking={due.picking}
          onPick={() => setDue({ ...due, picking: true })}
          onBack={() => setDue({ ...due, picking: false })}
          onClose={() => setDue(null)}
          onOpenMoment={onOpenMoment}
        />
      )}
    </>
  );
}

/** How long the recording runs, or null when the note has none to link into. */
function recordingLength(transcript: Transcript | undefined): number | null {
  if (!transcript?.segments.length) return null;
  const lastEnd = Math.max(...transcript.segments.map((s) => s.end_ms));
  return Math.max(transcript.duration_ms ?? 0, lastEnd);
}

// ───────── Moment peek ─────────

function MomentPeek({
  transcript,
  ms,
  anchor,
}: {
  transcript: Transcript;
  ms: number;
  anchor: PeekAnchor;
}) {
  const { data: people = [] } = usePeople();
  const segments = [...transcript.segments].sort(bySegmentTime);
  const line: Segment | undefined =
    segmentAt(segments, ms) ?? segments.find((s) => s.start_ms >= ms);
  if (!line) return null;
  const look = speakerLook(
    transcript.speakers.find((s) => s.id === line.speaker_id),
    people,
  );
  return (
    <PeekCard anchor={anchor}>
      <PeekMeta>
        {look.name ? `${look.name} · ${clock(line.start_ms)}` : clock(line.start_ms)}
      </PeekMeta>
      <PeekText>{line.text}</PeekText>
    </PeekCard>
  );
}

// ───────── Due date menu ─────────

const QUICK: Record<QuickDue, { icon: LucideIcon; motion: IconMotion }> = {
  today: { icon: Sun, motion: "sun" },
  tomorrow: { icon: Sunrise, motion: "up" },
  monday: { icon: BriefcaseBusiness, motion: "tip" },
  week: { icon: CalendarRange, motion: "tip" },
};

function DueMenu({
  editor,
  request,
  picking,
  onPick,
  onBack,
  onClose,
  onOpenMoment,
}: {
  editor: Editor;
  request: DueRequest;
  picking: boolean;
  onPick: () => void;
  onBack: () => void;
  onClose: () => void;
  onOpenMoment?: OpenMoment;
}) {
  const { dom, pos, date, saidAt } = request;
  const anchor = dom.getBoundingClientRect();
  const current = dayOf(date);
  const look = dueLook(date, false);
  const quick = quickDues();
  const custom = !quick.some((q) => isoDay(q.date) === date);
  // Choosing in the menu also closes it; this keeps the next step from being undone.
  const next = useRef<"pick" | null>(null);

  // The pill shows its menu is open (the chevron turns).
  useEffect(() => {
    dom.dataset.open = "";
    return () => {
      delete dom.dataset.open;
    };
  }, [dom]);

  const setDate = (day: Date) => editor.commands.setDue(pos, isoDay(day));
  const backToNote = () => setTimeout(() => editor.isDestroyed || editor.view.focus());
  const close = (open: boolean) => {
    if (open) return;
    if (next.current === "pick") {
      next.current = null;
      onPick();
      return;
    }
    onClose();
    backToNote();
  };

  const trigger = (
    <span
      aria-hidden="true"
      style={{
        position: "fixed",
        left: anchor.left,
        top: anchor.top,
        width: anchor.width,
        height: anchor.height,
        pointerEvents: "none",
      }}
    />
  );

  if (picking) {
    return (
      <Popover open onOpenChange={close}>
        <PopoverAnchor asChild>{trigger}</PopoverAnchor>
        <PopoverContent label="Pick a due date" onOpenAutoFocus={(event) => event.preventDefault()}>
          <Calendar
            value={current}
            onBack={onBack}
            onPick={(day) => {
              setDate(day);
              close(false);
            }}
          />
        </PopoverContent>
      </Popover>
    );
  }

  return (
    <Menu open onOpenChange={close}>
      <MenuTrigger asChild>{trigger}</MenuTrigger>
      <MenuContent align="start" onCloseAutoFocus={(event) => event.preventDefault()}>
        <MenuLabel>Change due date</MenuLabel>
        <MenuNote>
          {look.state === "overdue" ? `Was due ${look.label}` : `Now due ${look.label}`}
        </MenuNote>
        {saidAt !== null && onOpenMoment && (
          <MenuItem
            icon={Captions}
            iconMotion="tip"
            hint={clock(saidAt)}
            onSelect={() => onOpenMoment(saidAt, pos)}
          >
            Where it was said
          </MenuItem>
        )}
        <MenuSeparator />
        {quick.map((q) => (
          <MenuItem
            key={q.key}
            icon={QUICK[q.key].icon}
            iconMotion={QUICK[q.key].motion}
            hint={shortDay(q.date)}
            checked={isoDay(q.date) === date}
            onSelect={() => setDate(q.date)}
          >
            {q.label}
          </MenuItem>
        ))}
        <MenuItem
          icon={CalendarDays}
          iconMotion="tip"
          hint={custom && current ? shortDay(current) : undefined}
          checked={custom}
          onSelect={() => {
            next.current = "pick";
          }}
        >
          Pick a date…
        </MenuItem>
        <MenuSeparator />
        <MenuItem
          icon={CalendarX2}
          iconMotion="shake"
          danger
          onSelect={() => editor.commands.removeDue(pos)}
        >
          Remove due date
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
