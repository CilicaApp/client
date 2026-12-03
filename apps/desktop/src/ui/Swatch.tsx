import type { CSSProperties } from "react";
import { cn } from "./cn";

/** The eight `speaker-N` colours people and categories pick from, by index, with their names. */
export const SWATCH_COLORS = [
  { index: 1, name: "Blue" },
  { index: 2, name: "Teal" },
  { index: 3, name: "Green" },
  { index: 4, name: "Ochre" },
  { index: 5, name: "Rust" },
  { index: 6, name: "Rose" },
  { index: 7, name: "Violet" },
  { index: 8, name: "Slate" },
] as const;

/** The CSS colour for a `speaker-N` index. */
export const swatchColor = (index: number) => `var(--speaker-${index})`;

/** "Rose" for 6; null when there is no colour. */
export function swatchName(index: number | null | undefined): string | null {
  return SWATCH_COLORS.find((c) => c.index === index)?.name ?? null;
}

/** A round colour swatch (speaker colours). The selected one gets the focus-style ring. */
export function Swatch({
  color,
  label,
  selected,
  onSelect,
  index,
}: {
  /** A CSS colour, such as `var(--speaker-*)`. */
  color: string;
  label: string;
  selected: boolean;
  onSelect: () => void;
  /** Its place in the row: when given, it pops in just after the swatch before it. */
  index?: number;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a styled button keeps the design-system look and focus ring
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={label}
      title={label}
      className={cn("nt-swatch", index !== undefined && "nt-dot-pop")}
      style={{ background: color, "--i": index } as CSSProperties}
      onClick={onSelect}
    />
  );
}
