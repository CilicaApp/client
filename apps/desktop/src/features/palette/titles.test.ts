import { describe, expect, it } from "vitest";
import type { NoteSummary } from "@/ipc/types";
import { createOffer, titleMatches } from "./titles";

const note = (title: string, aliases: string[] = []) =>
  ({ id: title, title, aliases }) as unknown as NoteSummary;

describe("titles", () => {
  const notes = [note("Pricing interview, Marco"), note("Weekly sync", ["Standup"])];

  it("finds notes by every word of the title or an alias", () => {
    expect(titleMatches(notes, "marco pricing").map((n) => n.id)).toEqual([
      "Pricing interview, Marco",
    ]);
    expect(titleMatches(notes, "stand").map((n) => n.id)).toEqual(["Weekly sync"]);
  });

  it("offers to make a note only when no note has that title", () => {
    expect(createOffer(notes, "  Launch   plan ")).toBe("Launch plan");
    expect(createOffer(notes, "weekly SYNC")).toBeNull();
    expect(createOffer(notes, "standup")).toBeNull();
    expect(createOffer(notes, "   ")).toBeNull();
  });
});
