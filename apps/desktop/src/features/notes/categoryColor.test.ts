import { describe, expect, it } from "vitest";
import type { Category } from "@/ipc/types";
import {
  categoryColorCss,
  categoryColorName,
  categorySwatchValue,
  colorOf,
  customColorsInUse,
  withColor,
} from "./categoryColor";

const cat = (id: string, color_index: number | null, color_hex: string | null): Category => ({
  id,
  name: id,
  position: 0,
  collapsed: false,
  color_index,
  color_hex,
});

describe("category colours", () => {
  it("reads a palette colour, a custom one, or none", () => {
    expect(categoryColorCss(cat("a", 6, null))).toBe("var(--speaker-6)");
    expect(categoryColorCss(cat("a", null, "#3b82f6"))).toBe("#3b82f6");
    expect(categoryColorCss(cat("a", null, null))).toBeNull();
    expect(categoryColorName(cat("a", 6, null))).toBe("Rose");
    expect(categoryColorName(cat("a", null, "#3b82f6"))).toBe("#3B82F6");
    expect(categorySwatchValue(cat("a", null, "#3b82f6"))).toBe("#3b82f6");
    expect(categorySwatchValue(cat("a", 2, null))).toBe(2);
  });

  it("sets one kind and clears the other, as the store does", () => {
    const custom = withColor(cat("a", 6, null), { kind: "custom", hex: "#112233" });
    expect([custom.color_index, custom.color_hex]).toEqual([null, "#112233"]);
    const palette = withColor(custom, { kind: "palette", index: 3 });
    expect([palette.color_index, palette.color_hex]).toEqual([3, null]);
    const none = withColor(palette, null);
    expect([none.color_index, none.color_hex]).toEqual([null, null]);
    expect(colorOf(custom)).toEqual({ kind: "custom", hex: "#112233" });
    expect(colorOf(palette)).toEqual({ kind: "palette", index: 3 });
    expect(colorOf(none)).toBeNull();
  });

  it("offers other categories' custom colours once each", () => {
    const list = [
      cat("a", null, "#112233"),
      cat("b", 4, null),
      cat("c", null, "#112233"),
      cat("d", null, "#445566"),
    ];
    expect(customColorsInUse(list, "d")).toEqual(["#112233"]);
    expect(customColorsInUse(list, "x")).toEqual(["#112233", "#445566"]);
  });
});
