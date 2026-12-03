/** Reading and writing a category's colour: a palette index (1–8) or a custom hex. */
import type { Category, CategoryColor } from "@/ipc/types";
import { swatchColor, swatchName } from "@/ui";

type Colored = Pick<Category, "color_index" | "color_hex">;

/** The CSS colour it is drawn in, or null when it has none. */
export function categoryColorCss(c: Colored): string | null {
  if (c.color_hex) return c.color_hex;
  return c.color_index ? swatchColor(c.color_index) : null;
}

/** "Rose", "#3B82F6", or null. */
export function categoryColorName(c: Colored): string | null {
  if (c.color_hex) return c.color_hex.toUpperCase();
  return swatchName(c.color_index);
}

/** What the menu's colour row shows as picked: the index, the hex, or null. */
export function categorySwatchValue(c: Colored): number | string | null {
  return c.color_hex ?? c.color_index ?? null;
}

/** A palette index as a `CategoryColor`; null for none. */
export const paletteColor = (index: number | null): CategoryColor | null =>
  index ? { kind: "palette", index } : null;

/** The colour row's pick (a palette index, a custom `#rrggbb` in use, or null) as a `CategoryColor`. */
export const swatchPick = (value: number | string | null): CategoryColor | null =>
  typeof value === "string" ? { kind: "custom", hex: value } : paletteColor(value);

/** The category with this colour set and the other kind cleared, as the store does. */
export function withColor<T extends Colored>(c: T, color: CategoryColor | null): T {
  return {
    ...c,
    color_index: color?.kind === "palette" ? color.index : null,
    color_hex: color?.kind === "custom" ? color.hex : null,
  };
}

/** Its colour as a `CategoryColor`, to put back after a preview. */
export function colorOf(c: Colored): CategoryColor | null {
  if (c.color_hex) return { kind: "custom", hex: c.color_hex };
  return paletteColor(c.color_index);
}

/** Custom colours on the other categories, each once, in sidebar order. */
export function customColorsInUse(categories: readonly Category[], except: string): string[] {
  return [
    ...new Set(categories.flatMap((c) => (c.id !== except && c.color_hex ? [c.color_hex] : []))),
  ];
}
