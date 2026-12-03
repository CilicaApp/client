import { describe, expect, it } from "vitest";
import type { AiAction, Message, MessagePart } from "@/ipc/types";
import {
  answerOf,
  changesOf,
  formatArgs,
  formatSeconds,
  groupTurns,
  questionOf,
  sourcesOf,
  stepsOf,
  workKind,
  workSummary,
} from "./turns";

let seq = 0;
const step = (tool: string, args: object = {}, patch: Partial<AiAction> = {}): AiAction => ({
  id: `act_${seq++}`,
  thread_id: "t",
  turn_id: "turn_1",
  tool,
  tier: "read",
  args_json: JSON.stringify(args),
  summary: "",
  status: "applied",
  error: null,
  can_undo: false,
  proposal_id: null,
  created_at: "2026-11-17T10:00:00Z",
  ...patch,
});

const message = (id: string, role: Message["role"], parts: MessagePart[], turn = "turn_1") =>
  ({
    id,
    thread_id: "t",
    turn_id: turn,
    role,
    parts,
    kept: false,
    created_at: "2026-11-17T10:00:00Z",
  }) satisfies Message;

const text = (value: string): MessagePart => ({ type: "text", text: value });
const tool = (action: AiAction): MessagePart => ({ type: "tool", action });

describe("groupTurns", () => {
  it("splits a conversation at each of your messages and keeps keys stable", () => {
    const turns = groupTurns([
      message("u1", "user", [text("Who owns staging?")]),
      message("a1", "assistant", [tool(step("search_notes")), text("Sam.")]),
      message("a2", "assistant", [text("He said Wednesday.")]),
      message("u2", "user", [text("Thanks")], "turn_2"),
    ]);
    expect(turns.map((t) => [t.key, t.turnId, t.replies.length])).toEqual([
      ["turn-0", "turn_1", 2],
      ["turn-1", "turn_2", 0],
    ]);
    const first = turns[0];
    if (!first) throw new Error("no turn");
    expect(questionOf(first)).toBe("Who owns staging?");
    expect(answerOf(first)).toBe("Sam.\n\nHe said Wednesday.");
    expect(stepsOf(first)).toHaveLength(1);
  });

  it("gives a reply with no question (a failed send) its own turn", () => {
    const turns = groupTurns([message("e", "assistant", [{ type: "error", message: "No key" }])]);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.user).toBeNull();
  });

  it("reads a message's words past what it pointed at", () => {
    const [turn] = groupTurns([
      message("u", "user", [
        { type: "refs", quote: "ship by Friday", mentions: [], files: [], images: [] },
        text("Tighten this"),
      ]),
    ]);
    expect(turn && questionOf(turn)).toBe("Tighten this");
  });
});

describe("workSummary", () => {
  it("says what the steps amount to", () => {
    expect(
      workSummary([
        step("search_notes"),
        step("get_note", { note_id: "n1" }),
        step("get_note", { note_id: "n1" }),
        step("get_note", { note_id: "n2" }),
        step("get_transcript", { note_id: "n1" }),
        step("edit_note", { note_id: "n1" }, { tier: "edit", status: "proposed" }),
      ]),
    ).toBe("Searched your notes, read 2 notes, 1 transcript, suggested 1 change");
    expect(workSummary([step("get_transcript", { note_id: "n1" })])).toBe("Read 1 transcript");
    expect(workSummary([step("list_people")])).toBe("Checked your notes");
    expect(
      workSummary([
        step("create_note", {}, { tier: "additive" }),
        step("get_note", {}, { status: "failed" }),
      ]),
    ).toBe("Made 1 change, 1 step failed");
    expect(workSummary([])).toBe("");
  });
});

describe("workKind", () => {
  it("picks the working icon for a tool", () => {
    expect(workKind("get_note")).toBe("read");
    expect(workKind("get_transcript")).toBe("listen");
    expect(workKind("search_notes")).toBe("search");
    expect(workKind("edit_note")).toBe("write");
    expect(workKind("list_people")).toBe("people");
    expect(workKind("move_note")).toBe("sort");
    expect(workKind("something_new")).toBe("think");
    expect(workKind(undefined)).toBe("think");
  });
});

describe("sourcesOf and changesOf", () => {
  const steps = [
    step("get_note", { note_id: "n1" }),
    step("get_note", { note_id: "n1" }),
    step("get_transcript", { note_id: "n1" }),
    step("list_people"),
    step("get_note", { note_id: "n9" }, { status: "failed" }),
    step("move_note", { note_id: "n2" }, { tier: "additive" }),
  ];

  it("lists each place an answer came from once", () => {
    expect(sourcesOf(steps).map((s) => s.key)).toEqual(["n:n1", "t:n1", "people"]);
  });

  it("gathers a turn's writes and how many notes it read", () => {
    const [turn] = groupTurns([
      message("u", "user", [text("Sort it")]),
      message("a", "assistant", steps.map(tool)),
    ]);
    if (!turn) throw new Error("no turn");
    const changes = changesOf(turn);
    expect(changes?.writes.map((w) => w.tool)).toEqual(["move_note"]);
    expect(changes?.readNotes).toBe(1);
    const [quiet] = groupTurns([message("a", "assistant", [tool(step("get_note"))])]);
    expect(quiet && changesOf(quiet)).toBeNull();
  });
});

describe("formatting", () => {
  it("shows tool arguments as lines and durations in plain units", () => {
    expect(formatArgs('{"note_id":"n1","limit":3}', "Not found")).toBe(
      "note id: n1\nlimit: 3\nError: Not found",
    );
    expect(formatArgs("{}", null)).toBeUndefined();
    expect(formatSeconds(8)).toBe("8 s");
    expect(formatSeconds(75)).toBe("1 min 15 s");
  });
});
