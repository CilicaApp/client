import { describe, expect, it } from "vitest";
import { growthShape, ridgePath, smoothed } from "./aboutChart";

describe("growthShape", () => {
  const samples = [
    { at: 0, lower: 0, upper: 0 },
    { at: 50, lower: 50, upper: 0 },
    { at: 100, lower: 60, upper: 40 },
  ];

  it("stacks the upper layer on the lower one, against the clock", () => {
    const shape = growthShape(samples, 200, 100, 0);
    expect(shape.lowerArea).toBe("M0 100 L0 100 L100 50 L200 40 L200 100Z");
    expect(shape.upperArea).toBe("M0 100 L100 50 L200 0 L200 40 L100 50 L0 100Z");
    expect(shape.outline).toBe("M0 100 L100 50 L200 0");
  });

  it("places a moment on the top edge", () => {
    const shape = growthShape(samples, 200, 100, 0);
    expect(shape.place(50)).toEqual({ x: 100, y: 50 });
    expect(shape.place(75)).toEqual({ x: 150, y: 25 });
    // Outside the chart's span lands on its ends
    expect(shape.place(-10).x).toBe(0);
    expect(shape.place(500)).toEqual({ x: 200, y: 0 });
  });

  it("has no upper layer when it never holds anything, and nothing at all without samples", () => {
    const plain = growthShape(
      samples.map((s) => ({ ...s, upper: 0 })),
      200,
      100,
    );
    expect(plain.upperArea).toBe("");
    expect(growthShape([], 200, 100).outline).toBe("");
  });
});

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
