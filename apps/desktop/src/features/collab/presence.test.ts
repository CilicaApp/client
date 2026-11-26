import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { colorIndexFor, validColor } from "./colors";
import { editingLine, presenceLabel } from "./copy";
import { type Collaborator, PresenceSession } from "./presence";
import type { PresenceTransport } from "./transport";

/** A room on this computer: what one transport sends, every other one hears. */
function room() {
  const members = new Map<string, Set<(author: string, update: Uint8Array) => void>>();
  const sent: { author: string; update: Uint8Array }[] = [];
  return {
    sent,
    join(author: string): PresenceTransport {
      return {
        send(update) {
          sent.push({ author, update });
          for (const [other, listeners] of members) {
            if (other === author) continue;
            for (const listener of listeners) listener(author, update);
          }
        },
        subscribe(listener) {
          const set = members.get(author) ?? new Set();
          set.add(listener);
          members.set(author, set);
          return () => set.delete(listener);
        },
      };
    },
  };
}

/** Two replicas of one note's document, as two computers have them. */
function pair() {
  const a = new Y.Doc();
  const b = new Y.Doc();
  a.on(
    "update",
    (u: Uint8Array, origin: unknown) => origin !== "peer" && Y.applyUpdate(b, u, "peer"),
  );
  b.on(
    "update",
    (u: Uint8Array, origin: unknown) => origin !== "peer" && Y.applyUpdate(a, u, "peer"),
  );
  return { a, b };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
});

/** Let throttled sends go out. */
const tick = (ms = 200) => vi.advanceTimersByTime(ms);

afterEach(() => {
  vi.useRealTimers();
});

const names = (people: Collaborator[]) => people.map((p) => p.name);

describe("PresenceSession", () => {
  it("shows each person to the other as soon as both are there", () => {
    const { a, b } = pair();
    const r = room();
    const neo = new PresenceSession(a, { id: "user_1", name: "Neo" }, r.join("neo"));
    expect(neo.collaborators()).toEqual([]);
    const sam = new PresenceSession(b, { id: "user_sam", name: "Sam Lee" }, r.join("sam"));
    // Sam's arrival made Neo answer without waiting for the next renewal
    tick();
    expect(names(neo.collaborators())).toEqual(["Sam Lee"]);
    expect(names(sam.collaborators())).toEqual(["Neo"]);
    expect(neo.collaborators()[0]?.colorIndex).toBe(colorIndexFor("user_sam"));
    neo.destroy();
    sam.destroy();
  });

  it("says when someone leaves", () => {
    const { a, b } = pair();
    const r = room();
    const neo = new PresenceSession(a, { id: "user_1", name: "Neo" }, r.join("neo"));
    const sam = new PresenceSession(b, { id: "user_sam", name: "Sam" }, r.join("sam"));
    tick();
    const seen: string[][] = [];
    neo.onChange((people) => seen.push(names(people)));
    sam.destroy();
    expect(neo.collaborators()).toEqual([]);
    expect(seen.at(-1)).toEqual([]);
    neo.destroy();
  });

  it("marks someone as editing while they type, then lets it go", () => {
    const { a, b } = pair();
    const r = room();
    const neo = new PresenceSession(a, { id: "user_1", name: "Neo" }, r.join("neo"), {
      editingMs: 4000,
    });
    const sam = new PresenceSession(b, { id: "user_sam", name: "Sam Lee" }, r.join("sam"));
    tick();
    expect(neo.collaborators()[0]?.editing).toBe(false);

    b.getText("t").insert(0, "hello");
    tick();
    expect(neo.collaborators()[0]?.editing).toBe(true);
    expect(editingLine(neo.collaborators())).toBe("Sam is editing");

    tick(4100);
    expect(neo.collaborators()[0]?.editing).toBe(false);
    expect(editingLine(neo.collaborators())).toBeNull();
    neo.destroy();
    sam.destroy();
  });

  it("doesn't count changes that came from elsewhere as typing", () => {
    const { a, b } = pair();
    const r = room();
    const neo = new PresenceSession(a, { id: "user_1", name: "Neo" }, r.join("neo"));
    const sam = new PresenceSession(b, { id: "user_sam", name: "Sam" }, r.join("sam"));
    tick();
    // Neo types: Sam's replica receives it as a remote change and must not bump Sam's count
    a.getText("t").insert(0, "x");
    tick();
    expect(sam.collaborators()[0]?.editing).toBe(true);
    expect(neo.collaborators()[0]?.editing).toBe(false);
    neo.destroy();
    sam.destroy();
  });

  it("throttles sends, keeping the last state", () => {
    const doc = new Y.Doc();
    const r = room();
    const session = new PresenceSession(doc, { id: "user_1", name: "Neo" }, r.join("neo"), {
      throttleMs: 100,
    });
    const before = r.sent.length;
    for (let i = 0; i < 10; i++) {
      session.awareness.setLocalStateField("cursor", { at: i });
      tick(5);
    }
    // The first went straight out; the rest wait for one trailing send
    expect(r.sent.length - before).toBeLessThanOrEqual(1);
    tick(100);
    expect(r.sent.length - before).toBeLessThanOrEqual(2);
    const listener = new PresenceSession(new Y.Doc(), { id: "user_2", name: "Sam" }, r.join("sam"));
    tick();
    const last = r.sent.filter((s) => s.author === "neo").at(-1);
    expect(last).toBeDefined();
    const state = [...listener.awareness.getStates().values()].find(
      (s) => (s.user as { id: string }).id === "user_1",
    );
    expect(state?.cursor).toEqual({ at: 9 });
    session.destroy();
    listener.destroy();
  });

  it("shows one person once when they're here on two computers", () => {
    const r = room();
    const neo = new PresenceSession(new Y.Doc(), { id: "user_1", name: "Neo" }, r.join("neo"));
    const laptop = new PresenceSession(new Y.Doc(), { id: "user_sam", name: "Sam" }, r.join("s1"));
    const desktop = new PresenceSession(new Y.Doc(), { id: "user_sam", name: "Sam" }, r.join("s2"));
    tick();
    expect(names(neo.collaborators())).toEqual(["Sam"]);
    for (const s of [neo, laptop, desktop]) s.destroy();
  });

  it("ignores states without a name and colours it can't use", () => {
    const r = room();
    const neo = new PresenceSession(new Y.Doc(), { id: "user_1", name: "Neo" }, r.join("neo"));
    const odd = new PresenceSession(new Y.Doc(), { id: "user_x", name: "X" }, r.join("x"));
    odd.awareness.setLocalState({ user: { id: "user_x", name: "  " } });
    tick();
    expect(neo.collaborators()).toEqual([]);
    odd.awareness.setLocalState({ user: { id: "user_x", name: "Xan", colorIndex: 42 } });
    tick();
    expect(neo.collaborators()[0]?.colorIndex).toBe(colorIndexFor("user_x"));
    neo.destroy();
    odd.destroy();
  });
});

describe("colours and words", () => {
  it("picks the same speaker colour for an id every time", () => {
    const c = colorIndexFor("user_sam");
    expect(c).toBeGreaterThanOrEqual(1);
    expect(c).toBeLessThanOrEqual(8);
    expect(colorIndexFor("user_sam")).toBe(c);
    expect(validColor(3, "x")).toBe(3);
    expect(validColor(0, "user_sam")).toBe(c);
  });

  it("says who is editing", () => {
    const p = (name: string, editing: boolean) => ({ name, editing });
    expect(editingLine([p("Sam Lee", false)])).toBeNull();
    expect(editingLine([p("Sam Lee", true), p("Priya Shah", true)])).toBe(
      "Sam and Priya are editing",
    );
    expect(editingLine([p("A", true), p("B", true), p("C", true)])).toBe("3 people are editing");
    expect(presenceLabel(p("Sam Lee", false))).toBe("Sam Lee is here");
  });
});
