import { describe, expect, it } from "vitest";
import type { ViewContext } from "@/ipc/types";
import { homePrompts, MAX_PROMPTS } from "./home";

const view = (patch: Partial<ViewContext>): ViewContext => ({
  note_id: null,
  note_title: null,
  panel: null,
  selected_text: null,
  category_id: null,
  search_query: null,
  is_recording: false,
  ...patch,
});

describe("homePrompts", () => {
  it("uses Cilica's suggestions when there are any, up to the limit", () => {
    const chips = Array.from({ length: 7 }, (_, i) => ({ label: `L${i}`, prompt: `P${i}` }));
    const prompts = homePrompts(chips, view({ note_id: "n" }));
    expect(prompts).toHaveLength(MAX_PROMPTS);
    expect(prompts[0]).toEqual({ label: "L0", prompt: "P0" });
  });

  it("falls back to prompts that fit what is open", () => {
    expect(homePrompts([], view({}))[0]?.label).toBe("What did I work on this week?");
    expect(homePrompts([], view({ note_id: "n", panel: "notes" }))[0]?.label).toBe(
      "Summarise this note",
    );
    expect(homePrompts([], view({ note_id: "n", panel: "transcript" }))[0]?.label).toBe(
      "Who owns what after this call?",
    );
  });
});
