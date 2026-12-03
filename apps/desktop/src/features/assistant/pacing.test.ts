import { describe, expect, it } from "vitest";
import { advance, wordsPerBeat } from "./pacing";

describe("advance", () => {
  const text = "Sam owns  staging.\nHe said Wednesday";

  it("moves one word at a time, taking the space after it", () => {
    expect(text.slice(0, advance(text, 0, 1))).toBe("Sam ");
    expect(text.slice(0, advance(text, 4, 1))).toBe("Sam owns  ");
    expect(text.slice(0, advance(text, 0, 3))).toBe("Sam owns  staging.\n");
  });

  it("stops at the end of the text", () => {
    expect(advance(text, 0, 99)).toBe(text.length);
    expect(advance(text, text.length, 1)).toBe(text.length);
    expect(advance("", 0, 1)).toBe(0);
  });
});

describe("wordsPerBeat", () => {
  it("keeps a reading pace until the model runs far ahead, then catches up", () => {
    expect(wordsPerBeat(0)).toBe(1);
    expect(wordsPerBeat(200)).toBe(1);
    expect(wordsPerBeat(600)).toBeGreaterThan(1);
    expect(wordsPerBeat(6000)).toBeGreaterThan(wordsPerBeat(600));
  });
});
