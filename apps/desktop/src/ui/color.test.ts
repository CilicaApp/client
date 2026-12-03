import { describe, expect, it } from "vitest";
import { hexToHsv, hsvToHex, normalizeHex, readColor } from "./color";

describe("colour maths", () => {
  it("round-trips hex through HSV", () => {
    for (const hex of ["#3b82f6", "#000000", "#ffffff", "#d97a4a", "#808080", "#ff00ff"]) {
      expect(hsvToHex(hexToHsv(hex))).toBe(hex);
    }
    expect(hexToHsv("#ff0000")).toEqual({ h: 0, s: 1, v: 1 });
    expect(hexToHsv("#808080").s).toBe(0);
  });

  it("normalises hex as the store does", () => {
    expect(normalizeHex("#3B82F6")).toBe("#3b82f6");
    expect(normalizeHex(" 3b82f6 ")).toBe("#3b82f6");
    expect(normalizeHex("#38f")).toBe("#3388ff");
    expect(normalizeHex("#3b82f")).toBeNull();
    expect(normalizeHex("blue")).toBeNull();
  });

  it("reads typed or pasted colours, rgb() included", () => {
    expect(readColor("3B82F6")).toBe("#3b82f6");
    expect(readColor("# 3b8 2f6")).toBe("#3b82f6");
    expect(readColor("rgb(59, 130, 246)")).toBe("#3b82f6");
    expect(readColor("rgba(59,130,246,0.5)")).toBe("#3b82f6");
    expect(readColor("rgb(300, 0, 0)")).toBeNull();
    expect(readColor("zz")).toBeNull();
  });
});
