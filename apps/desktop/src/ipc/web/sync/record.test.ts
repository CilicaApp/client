/**
 * Records merge in the browser exactly as `crates/sync/src/engine/record.rs` merges them: field by
 * field, newer clock wins, ties go to the greater value, a delete anywhere wins.
 */
import { describe, expect, it } from "vitest";
import {
  Clock,
  canonicalJson,
  editRecord,
  mergeRecord,
  parsePayload,
  type RecordState,
  recordValues,
  toPayload,
} from "./record";

const empty = (): RecordState => ({ fields: {}, deleted: null });

describe("Clock", () => {
  it("only goes forward, and past readings it sees", () => {
    let now = 1_000;
    const clock = new Clock("abcdef01-0000-7000-8000-000000000000", "", () => now);
    const a = clock.tick();
    const b = clock.tick();
    expect(b > a).toBe(true);
    expect(a.endsWith("abcdef01")).toBe(true);
    expect(a).toHaveLength(24);

    // A device whose clock runs ahead pulls this one along
    clock.observe(`${(5_000).toString(16).padStart(12, "0")}000311111111`);
    now = 2_000;
    expect(clock.tick() > `${(5_000).toString(16).padStart(12, "0")}0003`).toBe(true);

    // Kept and restored
    const restored = new Clock("abcdef01-0000-7000-8000-000000000000", clock.latest(), () => 0);
    expect(restored.tick() > clock.latest()).toBe(true);
  });
});

describe("records", () => {
  it("keep both devices' edits to different fields, and the later edit of the same field", () => {
    // B edits a moment after A
    const a = new Clock("aaaaaaaa-0000-7000-8000-000000000000", "", () => 1_000);
    const b = new Clock("bbbbbbbb-0000-7000-8000-000000000000", "", () => 2_000);
    const onA = empty();
    editRecord(onA, { title: "Plan", category_id: null }, a);
    const onB: RecordState = structuredClone(onA);
    editRecord(onA, { title: "Roadmap" }, a);
    editRecord(onB, { category_id: "c1" }, b);
    const fromA = toPayload(onA, "note", "n");
    const fromB = toPayload(onB, "note", "n");
    expect(mergeRecord(onA, fromB, a)).toBe(true);
    expect(mergeRecord(onB, fromA, b)).toBe(true);
    expect(onA.fields).toEqual(onB.fields);
    expect(recordValues(onA)).toEqual({ title: "Roadmap", category_id: "c1" });

    // Merging the same version again changes nothing
    expect(mergeRecord(onA, toPayload(onB, "note", "n"), a)).toBe(false);
  });

  it("break ties the same way on every device", () => {
    const at = "000000000001000000000000";
    const mine: RecordState = { fields: { title: ["A", at] }, deleted: null };
    const theirs: RecordState = { fields: { title: ["B", at] }, deleted: null };
    const clock = new Clock("cccccccc-0000-7000-8000-000000000000");
    mergeRecord(mine, toPayload(theirs, "note", "n"), clock);
    mergeRecord(
      theirs,
      toPayload({ fields: { title: ["A", at] }, deleted: null }, "note", "n"),
      clock,
    );
    expect(mine.fields.title?.[0]).toBe("B");
    expect(theirs.fields.title?.[0]).toBe("B");
  });

  it("stay deleted once deleted anywhere", () => {
    const clock = new Clock("dddddddd-0000-7000-8000-000000000000");
    const state = empty();
    editRecord(state, { title: "Plan" }, clock);
    const deleted = { ...structuredClone(state), deleted: clock.tick() };
    mergeRecord(state, toPayload(deleted, "note", "n"), clock);
    expect(recordValues(state)).toBeNull();
    expect(editRecord(state, { title: "Back" }, clock)).toBe(false);
  });

  it("read only payloads this version knows", () => {
    const good = {
      v: 1,
      collection: "note",
      id: "n",
      fields: { title: ["x", "0".repeat(24)] },
      deleted: null,
    };
    expect(parsePayload(JSON.stringify(good))).toEqual(good);
    expect(parsePayload(JSON.stringify({ ...good, v: 2 }))).toBeNull();
    expect(parsePayload(JSON.stringify({ ...good, fields: { title: "x" } }))).toBeNull();
    expect(parsePayload("{not json")).toBeNull();
  });

  it("write JSON as serde_json does: no spaces, keys in order", () => {
    expect(canonicalJson({ b: 1, a: [true, null, "x"] })).toBe('{"a":[true,null,"x"],"b":1}');
  });
});
