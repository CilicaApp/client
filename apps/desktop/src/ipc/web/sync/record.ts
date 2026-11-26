/**
 * Records and their clocks, as `crates/sync/src/engine/{record,clock}.rs` define them, so the
 * browser merges exactly like the desktop app (docs/proposals/server-plan.md §8, Records).
 *
 * A record's payload is `{ v: 1, collection, id, fields: { name: [value, clock] }, deleted }`.
 * Each field carries the hybrid logical clock it was written at; merging keeps the newer clock
 * field by field (ties go to the greater value), and a delete anywhere wins.
 */

/** The payload format version. */
const VERSION = 1;

/** A field's value, as JSON. */
export type FieldValue =
  | string
  | number
  | boolean
  | null
  | FieldValue[]
  | { [key: string]: FieldValue };

/** A record as it travels, inside the encrypted envelope. */
export interface Payload {
  v: number;
  collection: string;
  id: string;
  fields: Record<string, [FieldValue, string]>;
  deleted: string | null;
}

/** A record's merged content. */
export interface RecordState {
  fields: Record<string, [FieldValue, string]>;
  deleted: string | null;
}

// ---------- Clock ---------- //

/** One reading: 12 hex digits of Unix milliseconds, 4 of counter, 8 of device id. */
function reading(ms: number, counter: number, node: string): string {
  const wall = Math.min(ms, 0xffff_ffff_ffff).toString(16).padStart(12, "0");
  return `${wall}${Math.min(counter, 0xffff).toString(16).padStart(4, "0")}${node}`;
}

/** The milliseconds and counter of a reading, or zeros for text that isn't one. */
function parts(text: string): [number, number] {
  if (!/^[0-9a-f]{24}$/.test(text)) return [0, 0];
  return [Number.parseInt(text.slice(0, 12), 16), Number.parseInt(text.slice(12, 16), 16)];
}

/** Issues readings for this browser, never going backwards, and moves past readings it sees. */
export class Clock {
  private last: [number, number];
  private readonly node: string;

  constructor(
    /** This browser's device id. */
    deviceId: string,
    /** The newest reading kept from before. */
    last = "",
    private readonly now: () => number = Date.now,
  ) {
    this.node = deviceId.replace(/-/g, "").slice(0, 8).toLowerCase();
    this.last = parts(last);
  }

  /** A new reading, later than every reading issued or seen so far. */
  tick(): string {
    const wall = this.now();
    this.last = wall > this.last[0] ? [wall, 0] : [this.last[0], this.last[1] + 1];
    return reading(this.last[0], this.last[1], this.node);
  }

  /** Moves past a reading from elsewhere. */
  observe(seen: string): void {
    const [ms, counter] = parts(seen);
    if (ms > this.last[0] || (ms === this.last[0] && counter > this.last[1]))
      this.last = [ms, counter];
  }

  /** The newest reading issued or seen, to keep. */
  latest(): string {
    return reading(this.last[0], this.last[1], this.node);
  }
}

// ---------- Records ---------- //

/** How two values written at the same clock are ordered, the same way on every device. */
function tiebreak(value: FieldValue): string {
  return canonicalJson(value);
}

/** JSON as serde_json writes it: no spaces, object keys in sorted order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Merges another version into `state`: per field the newer clock wins. Returns whether it changed. */
export function mergeRecord(state: RecordState, other: Payload, clock: Clock): boolean {
  let changed = false;
  for (const [name, [value, at]] of Object.entries(other.fields)) {
    clock.observe(at);
    const mine = state.fields[name];
    const newer = !mine || at > mine[1] || (at === mine[1] && tiebreak(value) > tiebreak(mine[0]));
    if (newer && (!mine || mine[1] !== at || canonicalJson(mine[0]) !== canonicalJson(value))) {
      state.fields[name] = [value, at];
      changed = true;
    }
  }
  if (other.deleted) {
    clock.observe(other.deleted);
    if (!state.deleted || other.deleted > state.deleted) {
      state.deleted = other.deleted;
      changed = true;
    }
  }
  return changed;
}

/** Writes local edits to `state` at a new clock reading. Returns whether anything changed. */
export function editRecord(
  state: RecordState,
  values: Record<string, FieldValue>,
  clock: Clock,
): boolean {
  if (state.deleted) return false;
  let changed = false;
  for (const [name, value] of Object.entries(values)) {
    const mine = state.fields[name];
    if (mine && canonicalJson(mine[0]) === canonicalJson(value)) continue;
    state.fields[name] = [value, clock.tick()];
    changed = true;
  }
  return changed;
}

/** The merged values without their clocks, or `null` once deleted. */
export function recordValues(state: RecordState): Record<string, FieldValue> | null {
  if (state.deleted) return null;
  return Object.fromEntries(Object.entries(state.fields).map(([name, [value]]) => [name, value]));
}

/** The payload to send. */
export function toPayload(state: RecordState, collection: string, id: string): Payload {
  return { v: VERSION, collection, id, fields: state.fields, deleted: state.deleted };
}

/** A payload read from an opened envelope, or `null` when it isn't one this version knows. */
export function parsePayload(text: string): Payload | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const payload = value as Partial<Payload>;
  if (
    payload.v !== VERSION ||
    typeof payload.collection !== "string" ||
    typeof payload.id !== "string"
  )
    return null;
  const fields: Payload["fields"] = {};
  for (const [name, entry] of Object.entries(payload.fields ?? {})) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[1] !== "string") return null;
    fields[name] = [entry[0] as FieldValue, entry[1]];
  }
  const deleted = typeof payload.deleted === "string" ? payload.deleted : null;
  return { v: VERSION, collection: payload.collection, id: payload.id, fields, deleted };
}
