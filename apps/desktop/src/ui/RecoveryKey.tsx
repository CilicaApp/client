/**
 * A recovery key on screen: its fourteen groups in a calm monospace grid on a sunken well, what
 * it is for, and the actions or check under it. Given `art` (setting up sync, where it stands on
 * its own) it becomes a card, the illustration beside the key and the well inset from the card's
 * edge with concentric corners. Presentational only; the account feature owns the flow.
 */
import type { ReactNode } from "react";
import { cn } from "./cn";
import { PixelArt, type PixelArtName } from "./PixelArt";

export function RecoveryKeyPanel({
  groups,
  hint,
  art,
  children,
}: {
  /** The key in groups of four. */
  groups: string[];
  /** "Save this somewhere safe…" */
  hint: ReactNode;
  /** An illustration beside the key, in a card of its own (setting up sync). */
  art?: PixelArtName;
  /** Actions, or the field that checks the person saved it. */
  children: ReactNode;
}) {
  return (
    <section
      className={cn("nt-recovery", art && "nt-card nt-recovery-card")}
      aria-label="Recovery key"
    >
      <div className="nt-recovery-well">
        {art && <PixelArt name={art} size="card" />}
        <output className="nt-recovery-code" aria-label={`Recovery key ${groups.join(", ")}`}>
          {groups.map((group, index) => (
            // Groups can repeat; their place in the key is their identity
            // biome-ignore lint/suspicious/noArrayIndexKey: fixed order, never reordered
            <span key={index}>{group}</span>
          ))}
        </output>
      </div>
      <div className="nt-recovery-body">
        <p className="nt-signin-hint">{hint}</p>
        {children}
      </div>
    </section>
  );
}
