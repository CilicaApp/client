import { beforeEach, describe, expect, it } from "vitest";
import {
  CHANCE,
  comesNow,
  FIRST_AFTER_MS,
  pickSighting,
  SIGHTINGS,
  useSightings,
} from "./sightings";

describe("sightings", () => {
  beforeEach(() => useSightings.setState({ seen: {}, log: [], current: null }));

  it("only sends what comes at that hour", () => {
    for (let roll = 0; roll < 1; roll += 0.01) {
      const day = SIGHTINGS.find((s) => s.kind === pickSighting(true, roll));
      const night = SIGHTINGS.find((s) => s.kind === pickSighting(false, roll));
      expect(day?.when).not.toBe("night");
      expect(night?.when).not.toBe("day");
    }
  });

  it("can send every kind", () => {
    const sent = new Set<string>();
    for (let roll = 0; roll < 1; roll += 0.005) {
      sent.add(pickSighting(true, roll));
      sent.add(pickSighting(false, roll));
    }
    expect(sent.size).toBe(SIGHTINGS.length);
  });

  it("makes the first one certain after a while, and the rest rare", () => {
    expect(comesNow(0.99, false, FIRST_AFTER_MS - 1)).toBe(false);
    expect(comesNow(0.99, false, FIRST_AFTER_MS)).toBe(true);
    expect(comesNow(CHANCE, true, FIRST_AFTER_MS * 10)).toBe(false);
    expect(comesNow(CHANCE / 2, true, 0)).toBe(true);
  });

  it("logs a sighting once it has passed and remembers when each kind was first seen", () => {
    const { appear, passed } = useSightings.getState();
    appear("whale");
    // One at a time: a second does not replace the one passing.
    appear("gulls");
    expect(useSightings.getState().current?.kind).toBe("whale");
    passed();
    const first = useSightings.getState().seen.whale;
    expect(first).toBeTruthy();
    expect(useSightings.getState().log.map((entry) => entry.kind)).toEqual(["whale"]);
    expect(useSightings.getState().current).toBeNull();

    appear("whale");
    passed();
    expect(useSightings.getState().seen.whale).toBe(first);
    expect(useSightings.getState().log).toHaveLength(2);
  });
});
