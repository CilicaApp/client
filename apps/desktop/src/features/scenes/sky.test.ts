import { describe, expect, it } from "vitest";
import { buildSky, linkedGroups, MAX_CONSTELLATIONS, MAX_STARS, unit } from "./sky";

const note = (id: string, day = 1) => ({
  id,
  created_at: new Date(2026, 10, day, 9).toISOString(),
});
const now = new Date(2026, 10, 20, 15);

describe("the sky of notes", () => {
  it("gives every note one star, in the same place each time", () => {
    const notes = ["a", "b", "c", "d"].map((id) => note(id));
    const first = buildSky(notes, [], now);
    const again = buildSky([...notes].reverse(), [], now);
    expect(first.stars).toHaveLength(4);
    expect(first.lines).toEqual([]);
    expect(again.stars).toEqual(first.stars);
    for (const star of first.stars) {
      expect(star.x).toBeGreaterThanOrEqual(0);
      expect(star.x).toBeLessThan(1);
      expect(star.y).toBeGreaterThanOrEqual(0);
      expect(star.y).toBeLessThan(1);
    }
  });

  it("keeps a note's star where it was when another note is written", () => {
    const before = buildSky([note("a"), note("b")], [], now);
    const after = buildSky([note("a"), note("b"), note("c", 2)], [], now);
    expect(after.stars.slice(0, 2)).toEqual(before.stars);
  });

  it("makes today's notes the bright ones", () => {
    const sky = buildSky([note("old", 3), note("new", 20)], [], now);
    expect(sky.stars.map((star) => star.bright)).toEqual([false, true]);
  });

  it("gathers linked notes into a constellation joined along their links", () => {
    const notes = ["a", "b", "c", "d", "e"].map((id, i) => note(id, i + 1));
    const sky = buildSky(
      notes,
      [
        ["a", "b"],
        ["b", "c"],
        ["c", "a"],
      ],
      now,
    );
    // Three stars, two lines: each star is reached once, so the triangle is not closed.
    expect(sky.lines).toHaveLength(2);
    const [a, b, c] = sky.stars;
    const spread = Math.max(
      Math.abs((a?.x ?? 0) - (b?.x ?? 0)),
      Math.abs((b?.x ?? 0) - (c?.x ?? 0)),
    );
    expect(spread).toBeLessThan(0.17);
  });

  it("leaves a pair of linked notes as two plain stars", () => {
    const sky = buildSky([note("a"), note("b")], [["a", "b"]], now);
    expect(sky.lines).toEqual([]);
  });

  it("draws the newest notes when there are more than the sky holds", () => {
    const many = Array.from({ length: MAX_STARS + 10 }, (_, i) => ({
      id: `n${i}`,
      created_at: new Date(2020, 0, 1, 0, i).toISOString(),
    }));
    expect(buildSky(many, [], now).stars).toHaveLength(MAX_STARS);
  });

  it("draws only the largest groups as constellations", () => {
    const ids: string[] = [];
    const links: [string, string][] = [];
    for (let g = 0; g < MAX_CONSTELLATIONS + 3; g++) {
      const group = [0, 1, 2].map((i) => `g${g}-${i}`);
      ids.push(...group);
      links.push(
        [group[0] as string, group[1] as string],
        [group[1] as string, group[2] as string],
      );
    }
    const sky = buildSky(
      ids.map((id) => note(id)),
      links,
      now,
    );
    expect(sky.lines).toHaveLength(MAX_CONSTELLATIONS * 2);
  });

  it("finds groups through chains of links and ignores links to notes it does not have", () => {
    const groups = linkedGroups(
      ["a", "b", "c", "d"],
      [
        ["a", "b"],
        ["b", "c"],
        ["d", "gone"],
      ],
    );
    expect(groups).toEqual([["a", "b", "c"]]);
  });

  it("spreads ids that differ by one character", () => {
    expect(Math.abs(unit("note-1", 1) - unit("note-2", 1))).toBeGreaterThan(0.001);
    expect(unit("note-1", 1)).not.toBe(unit("note-1", 2));
  });
});
