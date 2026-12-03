/**
 * A recovery key on screen: its fourteen groups in a calm monospace grid, what it is for, and the
 * actions or check under it. Presentational only; the account feature owns the flow.
 */
import type { ReactNode } from "react";

export function RecoveryKeyPanel({
  groups,
  hint,
  children,
}: {
  /** The key in groups of four. */
  groups: string[];
  /** "Save this somewhere safe…" */
  hint: ReactNode;
  /** Actions, or the field that checks the person saved it. */
  children: ReactNode;
}) {
  return (
    <section className="nt-signin nt-recovery" aria-label="Recovery key">
      <output className="nt-recovery-code" aria-label={`Recovery key ${groups.join(", ")}`}>
        {groups.map((group, index) => (
          // Groups can repeat; their place in the key is their identity
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed order, never reordered
          <span key={index}>{group}</span>
        ))}
      </output>
      <p className="nt-signin-hint">{hint}</p>
      {children}
    </section>
  );
}
