import { describe, expect, it } from "vitest";
import tokens from "../../../../../docs/design-system/tokens.json";
import { readScene, WORN } from "./sceneContrast";
import { THEMES } from "./themes";

const name = (w: (typeof WORN)[number]) =>
  `${w.look} over ${w.scene}${w.options?.season ? ` in ${w.options.season}` : ""}${
    w.options?.sky ? " with a sky of notes" : ""
  }${w.options?.sun === undefined ? "" : `, sun at ${w.options.sun}`}`;

describe("every look over every scene it is worn with", () => {
  it.each(WORN.map((w) => [name(w), w] as const))("%s", (_, w) => {
    const dark = tokens.color.looks.find((l) => l.id === w.look)?.base === "dark";
    const read = readScene(w.look, w.scene, w.options);
    // Secondary and tertiary text stay readable over the art (design system, Themes).
    expect(read.ink2).toBeGreaterThanOrEqual(4.5);
    expect(read.ink3).toBeGreaterThanOrEqual(3);
    // And the art itself can be seen: it stands clear of the page where it shows most.
    expect(read.stands).toBeGreaterThanOrEqual(dark ? 1.15 : 1.5);
  });

  it("covers both looks of every still theme", () => {
    const worn = new Set(WORN.map((w) => `${w.look}/${w.scene}`));
    for (const theme of THEMES) {
      if (!theme.looks || !theme.scene) continue;
      expect(worn.has(`${theme.looks.light}/${theme.scene}`), theme.value).toBe(true);
      expect(worn.has(`${theme.looks.dark}/${theme.scene}`), theme.value).toBe(true);
    }
  });
});
