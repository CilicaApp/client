import { describe, expect, it } from "vitest";
import { mentionAt, mentionOptions } from "./mentions";

describe("mentionAt", () => {
  it("finds the @ being typed at the caret", () => {
    expect(mentionAt("ask @Acme", 9)).toEqual({ query: "Acme", start: 4 });
    expect(mentionAt("@", 1)).toEqual({ query: "", start: 0 });
    expect(mentionAt("ask @Q3 plan", 12)).toEqual({ query: "Q3 plan", start: 4 });
  });

  it("ignores an @ inside a word and one the caret has left", () => {
    expect(mentionAt("sam@acme.com", 12)).toBeNull();
    expect(mentionAt("ask @Acme\nnow", 13)).toBeNull();
    expect(mentionAt("no mention", 5)).toBeNull();
  });
});

describe("mentionOptions", () => {
  const notes = [
    { id: "n1", title: "Acme kickoff", aliases: ["Kickoff"], category_id: "c1" },
    { id: "n2", title: "Vendor shortlist", aliases: [], category_id: "c1" },
    { id: "n3", title: "", aliases: [], category_id: null },
  ];
  const people = [{ id: "p1", name: "Priya", color_index: 1 }];
  const categories = [{ id: "c1", name: "Work" }];
  const base = { notes, people, categories, openNote: null };

  it("offers notes, people and categories, and counts a category's notes", () => {
    const all = mentionOptions({ ...base, query: "" });
    expect(all.map((o) => o.group)).toEqual(["Notes", "Notes", "Notes", "People", "Categories"]);
    expect(all[2]?.mention.label).toBe("Untitled");
    expect(all.find((o) => o.group === "Categories")?.hint).toBe("2 notes");
  });

  it("matches titles, aliases and names", () => {
    expect(mentionOptions({ ...base, query: "kick" }).map((o) => o.mention.id)).toEqual(["n1"]);
    expect(mentionOptions({ ...base, query: "pri" }).map((o) => o.mention.kind)).toEqual([
      "person",
    ]);
    expect(mentionOptions({ ...base, query: "zzz" })).toEqual([]);
  });

  it("offers the transcript of an open meeting only", () => {
    const meeting = { id: "n1", title: "Acme kickoff", kind: "meeting" as const };
    const options = mentionOptions({ ...base, query: "transcript", openNote: meeting });
    expect(options).toHaveLength(1);
    expect(options[0]?.mention).toEqual({
      kind: "transcript",
      id: "n1",
      label: "Transcript of Acme kickoff",
    });
    const plain = { ...meeting, kind: "manual" as const };
    expect(mentionOptions({ ...base, query: "transcript", openNote: plain })).toEqual([]);
  });
});
