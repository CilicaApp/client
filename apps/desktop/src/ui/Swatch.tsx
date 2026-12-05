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

/**
 * The sixteen colours a category picks from, in the order the menu shows them (by hue). 1–8 are
 * the speaker colours, so stored categories keep theirs; 9–16 are the `category-N` tokens.
 */
export const CATEGORY_COLORS = [
  { index: 9, name: "Red" },
  { index: 5, name: "Rust" },
  { index: 10, name: "Orange" },
  { index: 4, name: "Ochre" },
  { index: 11, name: "Olive" },
  { index: 3, name: "Green" },
  { index: 2, name: "Teal" },
  { index: 12, name: "Cyan" },
  { index: 1, name: "Blue" },
  { index: 13, name: "Indigo" },
  { index: 7, name: "Violet" },
  { index: 14, name: "Magenta" },
  { index: 6, name: "Rose" },
  { index: 15, name: "Brown" },
  { index: 8, name: "Slate" },
  { index: 16, name: "Graphite" },
] as const;

/** The token for a palette index: `--speaker-N` for 1–8, `--category-N` for 9–16. */
export const swatchToken = (index: number) =>
  index > SWATCH_COLORS.length ? `--category-${index}` : `--speaker-${index}`;

/** The CSS colour for a palette index (1–16). */
export const swatchColor = (index: number) => `var(${swatchToken(index)})`;

/** "Rose" for 6, "Indigo" for 13; null when there is no colour. */
export function swatchName(index: number | null | undefined): string | null {
  return CATEGORY_COLORS.find((c) => c.index === index)?.name ?? null;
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
