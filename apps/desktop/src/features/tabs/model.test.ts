import { describe, expect, it } from "vitest";
import type { OpenHow } from "@/app/router";
import * as M from "./model";

let n = 0;
const opts = (over: Partial<M.OpenOptions> = {}): M.OpenOptions => ({
  now: 1000,
  newId: `t${n++}`,
  preview: true,
  meeting: null,
  ...over,
});

/** Open notes one after another, returning the model. */
function openAll(
  steps: [string, OpenHow][],
  start = M.emptyModel(),
  over: Partial<M.OpenOptions> = {},
) {
  return steps.reduce(
    (model, [note, how]) => M.open(model, { noteId: note }, how, opts(over)).model,
    start,
  );
}

const notes = (model: M.TabsModel) => M.deskOf(model).tabs.map(M.noteOf);
const selectedNote = (model: M.TabsModel) => {
  const tab = M.selectedTab(model);
  return tab ? M.noteOf(tab) : null;
};
const tabOf = (model: M.TabsModel, note: string) => M.tabWithNote(M.deskOf(model), note) as M.Tab;

describe("opening", () => {
  it("lends the one preview tab to each note you look at", () => {
    const model = openAll([
      ["a", "look"],
      ["b", "look"],
      ["c", "look"],
    ]);
    expect(notes(model)).toEqual(["c"]);
    expect(tabOf(model, "c").kind).toBe("preview");
    expect(selectedNote(model)).toBe("c");
  });

  it("lets Back return through the preview tab's trail", () => {
    const model = openAll([
      ["a", "look"],
      ["b", "look"],
    ]);
    const back = M.step(model, tabOf(model, "b").id, -1);
    expect(selectedNote(back)).toBe("a");
  });

  it("opens a new preview beside a kept tab, closing the old preview", () => {
    let model = openAll([["a", "work"]]);
    model = openAll([["b", "look"]], model);
    model = M.select(model, tabOf(model, "a").id, 2000);
    model = openAll([["c", "look"]], model);
    expect(notes(model)).toEqual(["a", "c"]);
  });

  it("gives every note its own tab with the preview tab turned off", () => {
    const model = openAll(
      [
        ["a", "look"],
        ["b", "look"],
      ],
      M.emptyModel(),
      { preview: false },
    );
    expect(notes(model)).toEqual(["a", "b"]);
    expect(tabOf(model, "a").kind).toBe("kept");
  });

  it("moves the tab you are in when you follow a link", () => {
    let model = openAll([["a", "work"]]);
    model = openAll([["b", "link"]], model);
    expect(notes(model)).toEqual(["b"]);
    const tab = M.selectedTab(model) as M.Tab;
    expect(tab.trail.map((p) => p.noteId)).toEqual(["a", "b"]);
    expect(tab.kind).toBe("kept");
  });

  it("opens background tabs right of the current one without moving", () => {
    let model = openAll([
      ["a", "work"],
      ["z", "work"],
    ]);
    model = M.select(model, tabOf(model, "a").id, 1);
    model = openAll([["b", "background"]], model);
    expect(notes(model)).toEqual(["a", "b", "z"]);
    expect(selectedNote(model)).toBe("a");
    expect(tabOf(model, "b").kind).toBe("kept");
  });

  it("goes to a focus tab", () => {
    const model = openAll([
      ["a", "work"],
      ["b", "focus"],
    ]);
    expect(selectedNote(model)).toBe("b");
  });

  it("never opens a note twice: its tab is selected", () => {
    let model = openAll([
      ["a", "work"],
      ["b", "work"],
    ]);
    model = openAll([["a", "look"]], model);
    expect(notes(model)).toEqual(["a", "b"]);
    expect(selectedNote(model)).toBe("a");
  });

  it("keeps a preview tab when the same note is opened on purpose", () => {
    let model = openAll([["a", "look"]]);
    model = openAll([["a", "background"]], model);
    expect(tabOf(model, "a").kind).toBe("kept");
  });

  it("shows a note beside the current one", () => {
    const model = openAll([
      ["a", "work"],
      ["b", "beside"],
    ]);
    const desk = M.deskOf(model);
    expect(desk.beside).toEqual({ left: tabOf(model, "a").id, right: tabOf(model, "b").id });
    expect(selectedNote(model)).toBe("b");
  });

  it("fills a New tab with the next note", () => {
    let model = M.newTab(openAll([["a", "work"]]), "new", 5);
    model = openAll([["b", "look"]], model);
    expect(notes(model)).toEqual(["a", "b"]);
    expect(M.selectedTab(model)?.id).toBe("new");
  });

  it("ties tabs opened during a recording to it", () => {
    const model = openAll([["x", "look"]], M.emptyModel(), { meeting: "m" });
    expect(tabOf(model, "x").meeting).toBe("m");
    expect(M.meetingTrail(M.deskOf(model), "m").map(M.noteOf)).toEqual(["x"]);
  });

  it("never puts a new tab among the pinned ones", () => {
    let model = openAll([["a", "work"]]);
    model = M.togglePin(model, tabOf(model, "a").id);
    model = openAll([["b", "work"]], model);
    model = M.select(model, tabOf(model, "a").id, 1);
    model = openAll([["c", "background"]], model);
    expect(notes(model)).toEqual(["a", "c", "b"]);
  });
});

describe("closing", () => {
  it("goes back to the tab that opened the closed one", () => {
    let model = openAll([
      ["a", "work"],
      ["b", "work"],
    ]);
    model = M.select(model, tabOf(model, "a").id, 1);
    model = openAll([["c", "focus"]], model);
    // a, c, b: c was opened from a.
    const { next } = M.close(model, tabOf(model, "c").id);
    expect(next).toBe(tabOf(model, "a").id);
  });

  it("falls back to the right, then the left, then Home", () => {
    let model = openAll([
      ["a", "work"],
      ["b", "work"],
    ]);
    model = {
      ...model,
      desks: model.desks.map((d) => ({
        ...d,
        tabs: d.tabs.map((t) => ({ ...t, openedBy: null })),
      })),
    };
    model = M.select(model, tabOf(model, "a").id, 1);
    let closing = M.close(model, tabOf(model, "a").id);
    expect(closing.next).toBe(tabOf(model, "b").id);
    closing = M.close(M.select(closing.model, tabOf(model, "b").id, 1), tabOf(model, "b").id);
    expect(closing.next).toBeNull();
  });

  it("reopens the last closed tab in its old place with its trail", () => {
    let model = openAll([
      ["a", "work"],
      ["b", "work"],
      ["c", "link"],
      ["d", "work"],
    ]);
    const closed = M.close(model, tabOf(model, "c").id).model;
    expect(notes(closed)).toEqual(["a", "d"]);
    model = M.reopen(closed, 9).model;
    expect(notes(model)).toEqual(["a", "c", "d"]);
    expect(tabOf(model, "c").trail.map((p) => p.noteId)).toEqual(["b", "c"]);
  });

  it("closes the others and to the right but leaves pinned tabs", () => {
    let model = openAll([
      ["a", "work"],
      ["b", "work"],
      ["c", "work"],
    ]);
    model = M.togglePin(model, tabOf(model, "a").id);
    const desk = M.deskOf(model);
    expect(M.othersThan(desk, tabOf(model, "b").id).length).toBe(1);
    expect(M.rightOf(desk, tabOf(model, "a").id).length).toBe(2);
  });

  it("keeps the next tab when several close after the one on screen", () => {
    let model = openAll([
      ["a", "work"],
      ["b", "work"],
      ["c", "work"],
      ["d", "work"],
    ]);
    model = M.select(model, tabOf(model, "b").id, 1);
    const { next } = M.closeMany(model, [tabOf(model, "b").id, tabOf(model, "c").id]);
    // b was opened from a, which stays.
    expect(next).toBe(tabOf(model, "a").id);
  });

  it("skips tabs closing alongside when choosing the next one", () => {
    let model = openAll([
      ["a", "work"],
      ["b", "work"],
      ["c", "work"],
    ]);
    model = M.select(model, tabOf(model, "b").id, 1);
    const ids = [tabOf(model, "a").id, tabOf(model, "b").id];
    expect(M.closeMany(model, ids).next).toBe(tabOf(model, "c").id);
  });

  it("reopens a particular closed tab", () => {
    let model = openAll([
      ["a", "work"],
      ["b", "work"],
      ["c", "work"],
    ]);
    const b = tabOf(model, "b").id;
    model = M.close(model, b).model;
    model = M.close(model, tabOf(model, "c").id).model;
    model = M.reopen(model, 9, b).model;
    expect(notes(model)).toEqual(["a", "b"]);
    expect(model.closed.map((c) => M.noteOf(c.tab))).toEqual(["c"]);
  });

  it("does not keep an empty New tab in Recently closed", () => {
    const model = M.newTab(M.emptyModel(), "new", 1);
    expect(M.close(model, "new").model.closed).toEqual([]);
  });
});

describe("side by side", () => {
  it("never puts a New tab beside a note", () => {
    let model = openAll([["a", "work"]]);
    model = M.newTab(model, "new", 1);
    expect(M.deskOf(M.setBeside(model, tabOf(model, "a").id)).beside).toBeNull();
    model = openAll([["b", "beside"]], model);
    expect(M.deskOf(model).beside).toBeNull();
  });
});

describe("pinning and moving", () => {
  it("pins to the left edge and keeps tabs inside their group", () => {
    let model = openAll([
      ["a", "work"],
      ["b", "work"],
      ["c", "work"],
    ]);
    model = M.togglePin(model, tabOf(model, "c").id);
    expect(notes(model)).toEqual(["c", "a", "b"]);
    model = M.moveTab(model, tabOf(model, "b").id, 0);
    expect(notes(model)).toEqual(["c", "b", "a"]);
  });

  it("wraps round with next and previous, and ⌘9 is always the last", () => {
    const model = openAll([
      ["a", "work"],
      ["b", "work"],
      ["c", "work"],
    ]);
    expect(M.neighbour(model, 1)).toBe(tabOf(model, "a").id);
    expect(M.nth(model, 9)).toBe(tabOf(model, "c").id);
    expect(M.nth(model, 2)).toBe(tabOf(model, "b").id);
  });
});

describe("Earlier", () => {
  const hour = 3_600_000;
  it("moves tabs you only looked at, not ones you worked in", () => {
    let model = openAll([["a", "work"]], M.emptyModel(), { now: 0 });
    model = openAll([["b", "look"]], model, { now: 0 });
    model = openAll([["c", "work"]], model, { now: 0 });
    model = M.tidy(model, { now: 4 * hour, afterMs: 3 * hour, forgetMs: 0, busy: new Set() });
    expect(notes(model)).toEqual(["a", "c"]);
    expect(M.deskOf(model).earlier.map((s) => M.noteOf(s.tab))).toEqual(["b"]);
  });

  it("keeps busy and recent tabs, and lets old Earlier tabs go", () => {
    let model = openAll([["a", "work"]], M.emptyModel(), { now: 0 });
    model = openAll([["b", "look"]], model, { now: 0 });
    model = M.select(model, tabOf(model, "a").id, 0);
    const busy = M.tidy(model, {
      now: 4 * hour,
      afterMs: 3 * hour,
      forgetMs: 0,
      busy: new Set(["b"]),
    });
    expect(notes(busy)).toEqual(["a", "b"]);
    const shelved = M.tidy(model, {
      now: 4 * hour,
      afterMs: 3 * hour,
      forgetMs: hour,
      busy: new Set(),
    });
    const gone = M.tidy(shelved, {
      now: 6 * hour,
      afterMs: 3 * hour,
      forgetMs: hour,
      busy: new Set(),
    });
    expect(M.deskOf(gone).earlier).toEqual([]);
  });

  it("takes a note out of Earlier when it opens again", () => {
    let model = openAll([["a", "work"]]);
    model = openAll([["b", "look"]], model);
    model = M.select(model, tabOf(model, "a").id, 0);
    model = M.tidyNow(model, 5000, new Set());
    model = openAll([["b", "look"]], model);
    expect(M.deskOf(model).earlier).toEqual([]);
    expect(notes(model)).toEqual(["a", "b"]);
  });

  it("brings a tab back from Earlier, selected", () => {
    let model = openAll([["a", "work"]]);
    model = openAll([["b", "look"]], model);
    model = M.select(model, tabOf(model, "a").id, 0);
    model = M.tidyNow(model, 5000, new Set());
    expect(notes(model)).toEqual(["a"]);
    const id = M.deskOf(model).earlier[0]?.tab.id as string;
    model = M.restore(model, id, 20);
    expect(notes(model)).toEqual(["a", "b"]);
    expect(selectedNote(model)).toBe("b");
  });
});

describe("desks", () => {
  it("keeps separate tabs per desk and merges them when desks go away", () => {
    let model = openAll([["a", "work"]]);
    model = M.addDesk(model, "d2", "Research");
    model = openAll([["b", "work"]], model);
    expect(notes(model)).toEqual(["b"]);
    model = M.switchDesk(model, M.MAIN_DESK);
    expect(notes(model)).toEqual(["a"]);
    model = M.mergeDesks(model);
    expect(model.desks.length).toBe(1);
    expect(notes(model)).toEqual(["a", "b"]);
  });

  it("saves a meeting's tabs as a desk of their own", () => {
    let model = openAll([["a", "work"]]);
    model = openAll([["b", "work"]], model, { meeting: "a" });
    model = M.deskFrom(model, [tabOf(model, "b").id], "d", "Standup");
    expect(notes(model)).toEqual(["a"]);
    expect(M.deskOf(model, "d").tabs.map(M.noteOf)).toEqual(["b"]);
  });

  it("puts a removed desk's tabs in Recently closed", () => {
    let model = M.addDesk(M.emptyModel(), "d2", "Two");
    model = openAll([["x", "work"]], model);
    model = M.removeDesk(model, "d2");
    expect(model.desks.length).toBe(1);
    expect(model.closed.map((c) => M.noteOf(c.tab))).toEqual(["x"]);
  });
});

describe("housekeeping", () => {
  it("closes tabs whose note is gone, and drops gone notes from trails", () => {
    let model = openAll([
      ["a", "work"],
      ["b", "link"],
      ["c", "work"],
      ["d", "work"],
    ]);
    model = M.close(model, tabOf(model, "d").id).model;
    // Tabs: [a → b] and c. Recently closed: d.
    model = M.prune(model, (id) => id !== "b" && id !== "d");
    expect(notes(model)).toEqual(["c"]);
    expect(model.closed).toEqual([]);
  });

  it("trims a gone note from a closed tab's trail", () => {
    let model = openAll([
      ["x", "work"],
      ["y", "link"],
    ]);
    model = M.close(model, tabOf(model, "y").id).model;
    model = M.prune(model, (id) => id !== "x");
    expect(model.closed[0]?.tab.trail.map((p) => p.noteId)).toEqual(["y"]);
    expect(model.closed[0]?.tab.at).toBe(0);
  });

  it("shows the next tab by the closing rules when the one on screen goes", () => {
    let model = openAll([
      ["a", "work"],
      ["b", "work"],
      ["c", "work"],
    ]);
    model = M.select(model, tabOf(model, "b").id, 1);
    const right = tabOf(model, "c").id;
    model = {
      ...model,
      desks: model.desks.map((d) => ({
        ...d,
        tabs: d.tabs.map((t) => ({ ...t, openedBy: null })),
      })),
    };
    model = M.prune(model, (id) => id !== "b");
    expect(M.deskOf(model).selected).toBe(right);
  });

  it("returns the same model when nothing is gone", () => {
    const model = openAll([["a", "work"]]);
    expect(M.prune(model, () => true)).toBe(model);
  });

  it("shows a search hit's moment once", () => {
    let model = M.open(
      M.emptyModel(),
      { noteId: "a", panel: "transcript", atMs: 5000 },
      "work",
      opts(),
    ).model;
    model = M.forgetMoment(model, tabOf(model, "a").id);
    expect(M.placeOf(tabOf(model, "a"))).toEqual({ noteId: "a", panel: "transcript" });
  });

  it("remembers the panel each tab shows", () => {
    let model = openAll([["a", "work"]]);
    model = M.rememberPanel(model, "a", "transcript");
    expect(M.placeOf(tabOf(model, "a"))?.panel).toBe("transcript");
  });

  it("keeps a note's tabs once you work in it", () => {
    let model = openAll([["a", "look"]]);
    model = M.touch(model, "a");
    expect(tabOf(model, "a")).toMatchObject({ kind: "kept", touched: true });
  });

  it("lists the switcher's tabs most recent first", () => {
    let model = openAll([
      ["a", "work"],
      ["b", "work"],
      ["c", "work"],
    ]);
    model = M.select(model, tabOf(model, "a").id, 5);
    expect(M.recentOrder(M.deskOf(model)).map(M.noteOf)).toEqual(["a", "c", "b"]);
  });
});
