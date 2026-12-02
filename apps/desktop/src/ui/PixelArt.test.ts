import { describe, expect, it } from "vitest";
import { ART_H, ART_W, PIXEL_ART_NAMES, pixelSketch } from "./PixelArt";

describe("pixel art", () => {
  it("draws every illustration inside its 24×20 grid", () => {
    for (const name of PIXEL_ART_NAMES) {
      const cells = pixelSketch(name).cells;
      expect(cells).toHaveLength(ART_W * ART_H);
      // Enough pixels to read as a picture, and some of the warm sun
      expect(cells.filter(Boolean).length, name).toBeGreaterThan(60);
      expect(
        cells.some((c) => c === "w" || c === "W"),
        name,
      ).toBe(true);
    }
  });

  it("gives each illustration its own picture", () => {
    const drawn = PIXEL_ART_NAMES.map((name) => pixelSketch(name).cells.join(","));
    expect(new Set(drawn).size).toBe(PIXEL_ART_NAMES.length);
  });

  it("draws the same picture every time", () => {
    expect(pixelSketch("touch").cells).toEqual(pixelSketch("touch").cells);
  });
});
