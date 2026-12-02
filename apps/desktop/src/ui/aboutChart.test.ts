import { describe, expect, it } from "vitest";
import { ridgePath, smoothed } from "./aboutChart";

describe("ridgePath", () => {
  it("smooths each slice with its neighbours", () => {
    expect(smoothed([0, 4, 0])).toEqual([1, 2, 1]);
  });

  it("draws a closed ridge across the width", () => {
    const path = ridgePath([0, 4, 0], 2, 300, 104);
    expect(path).toBe("M0 104 L0 54 L50 54 L150 4 L250 54 L300 54 L300 104Z");
    expect(ridgePath([], 1, 300, 100)).toBe("");
  });
});
