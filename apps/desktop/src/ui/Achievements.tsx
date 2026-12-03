/**
 * Achievements (Settings › Achievements): the summary at the top of the page, a shelf's rows,
 * and the count of audio kept on this computer for Settings › Transcription. Pictures are
 * `PixelArt`; one not earned yet is drawn grey with no sun.
 */
import { Check } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { cn } from "./cn";
import { PixelArt, type PixelArtName } from "./PixelArt";
import { Progress } from "./Progress";
import { RollingNumber } from "./RollingNumber";
import { SkeletonText } from "./Skeleton";

/** What the summary says about one achievement: the latest earned, or the next one up. */
export interface AchievementNote {
  /** "Latest" or "Next". */
  label: string;
  art: PixelArtName;
  name: string;
  /** Its date, or how far along it is. */
  detail: string;
  locked?: boolean;
}

/**
 * The top of the page: how many are earned, as a number over a bar, with the latest one earned
 * and the one closest to done beside it.
 */
export function AchievementSummary({
  earned,
  total,
  notes,
}: {
  earned: number;
  total: number;
  notes: readonly AchievementNote[];
}) {
  return (
    <div className="nt-card nt-ach-summary">
      <div className="nt-ach-summary-count">
        <div className="nt-ach-count">
          <RollingNumber value={earned} />
          <small>of {total} earned</small>
        </div>
        <Progress value={total > 0 ? earned / total : 0} label={`${earned} of ${total} earned`} />
      </div>
      {notes.map((note) => (
        <div key={note.label} className="nt-ach-note">
          <PixelArt name={note.art} size="md" locked={note.locked} />
          <div className="nt-ach-note-text">
            <span className="nt-ach-note-label">{note.label}</span>
            <span className="nt-ach-note-name">{note.name}</span>
            <span className="nt-ach-note-detail">{note.detail}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

/** The summary's place while the achievements are being counted. */
export function AchievementSummarySkeleton() {
  return (
    <div className="nt-card nt-ach-summary">
      <SkeletonText lines={2} />
    </div>
  );
}

/** The rows of one shelf, in a card. */
export function AchievementList({ children }: { children: ReactNode }) {
  return <ul className="nt-card nt-ach-list">{children}</ul>;
}

/** How far up a ladder a row is: its steps, as marks under what earns it. */
export interface AchievementSteps {
  earned: number;
  total: number;
}

/**
 * One achievement, or one ladder at the highest step reached: its picture, name and what earns
 * it, then the date it was earned with a tick, or how far along the next step is over a thin
 * bar. A ladder shows its steps as marks under the words.
 */
export function AchievementRow({
  art,
  name,
  how,
  locked,
  earned,
  progress,
  fraction,
  steps,
}: {
  art: PixelArtName;
  name: string;
  how: string;
  /** Nothing earned yet: the picture is grey with no sun. */
  locked: boolean;
  /** The date it was earned, in words; absent while something is still ahead. */
  earned?: string;
  /** How far along it is, in words. */
  progress: string;
  /** How far along it is, 0 to 1. */
  fraction: number;
  steps?: AchievementSteps;
}) {
  return (
    <li className={cn("nt-ach-row", locked && "nt-ach-row-ahead")}>
      <PixelArt name={art} size="md" locked={locked} className="nt-ach-art" />
      <div className="nt-ach-text">
        <span className="nt-ach-name">{name}</span>
        <span className="nt-ach-how">{how}</span>
        {steps && (
          <span className="nt-ach-steps">
            <span className="nt-sr-only">
              Step {steps.earned} of {steps.total}
            </span>
            {Array.from({ length: steps.total }, (_, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the marks are positions, nothing more
              <span key={i} aria-hidden data-on={i < steps.earned || undefined} />
            ))}
          </span>
        )}
      </div>
      {earned ? (
        <div className="nt-ach-state">
          <Check className="nt-ico nt-ach-tick" strokeWidth={1.75} aria-hidden />
          <span className="nt-sr-only">Earned </span>
          <span className="nt-ach-date">{earned}</span>
        </div>
      ) : (
        <div className="nt-ach-state nt-ach-state-ahead">
          <span className="nt-ach-progress">{progress}</span>
          <Progress value={fraction} label={`${name}: ${progress}`} />
        </div>
      )}
    </li>
  );
}

/**
 * Settings › Transcription: how much audio this computer has turned into text. The hours and
 * minutes roll up from zero when the page opens (the caller counts them up). The second line
 * is only passed when it is true.
 */
export function KeptHere({
  hours,
  minutes,
  caption,
  nothingSent,
}: {
  hours: number;
  minutes: number;
  /** "of audio transcribed on this Mac". */
  caption: string;
  /** "sent anywhere", shown under a rolled "0 bytes" when no audio ever left the computer. */
  nothingSent?: string;
}) {
  return (
    <div
      className="nt-card nt-kept"
      style={{ "--kept-cols": nothingSent ? 2 : 1 } as CSSProperties}
    >
      <div className="nt-kept-fact">
        <span className="nt-kept-number">
          {hours > 0 && (
            <>
              <RollingNumber value={hours} />
              <small>h</small>
            </>
          )}
          <RollingNumber value={minutes} />
          <small>min</small>
        </span>
        <span className="nt-kept-caption">{caption}</span>
      </div>
      {nothingSent && (
        <div className="nt-kept-fact">
          <span className="nt-kept-number">
            0<small>bytes</small>
          </span>
          <span className="nt-kept-caption">{nothingSent}</span>
        </div>
      )}
    </div>
  );
}
