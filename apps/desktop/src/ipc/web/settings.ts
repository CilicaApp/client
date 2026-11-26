/**
 * Settings in the browser. The settings that follow the person sync as one record of JSON pointers
 * (collection `setting`, id `settings`; see `PERSONAL_SETTINGS` in crates/store/src/sync/collections.rs).
 * The browser reads them over the defaults, writes back only pointers that record already carries,
 * and keeps everything else (which belongs to a computer anyway) to itself.
 */
import { defaultSettings, mergeSettings } from "@/ipc/local/settings";
import type { Settings, SettingsInput } from "@/ipc/types";
import { canonicalJson, type FieldValue, recordValues } from "./sync/record";
import type { SyncStore } from "./sync/store";

const COLLECTION = "setting";
const LOCAL_ID = "settings";

/** The browser's settings: the synced record's values over defaults, plus local choices. */
export class WebSettings {
  constructor(
    private readonly store: SyncStore,
    private readonly recordId: () => string,
    /** Settings changed here that don't sync, kept by the backend. */
    private local: SettingsInput,
  ) {}

  /** The settings as they stand. */
  current(): Settings {
    // Onboarding belongs to the desktop: the browser never shows it
    const settings = mergeSettings(defaultSettings(true), this.local);
    for (const [pointer, value] of Object.entries(this.synced()))
      setPointer(settings, pointer, value);
    return settings;
  }

  /** Applies a change. Returns the settings now, and the local part to keep. */
  update(input: SettingsInput): { settings: Settings; local: SettingsInput } {
    const before = this.current();
    const after = mergeSettings(before, input);

    // Synced pointers that moved go into the record; the rest stays here
    const synced = this.synced();
    const edits: Record<string, FieldValue> = {};
    for (const pointer of Object.keys(synced)) {
      const value = getPointer(after, pointer);
      if (value !== undefined && canonicalJson(value) !== canonicalJson(synced[pointer]))
        edits[pointer] = value as FieldValue;
    }
    if (Object.keys(edits).length) this.store.edit(COLLECTION, LOCAL_ID, this.recordId, edits);
    this.local = mergeSettings(mergeSettings(defaultSettings(true), this.local), input);
    return { settings: this.current(), local: this.local };
  }

  /** Whether the synced record has changes not sent yet. */
  dirty(): boolean {
    return this.store.recordFor(COLLECTION, LOCAL_ID)?.dirty ?? false;
  }

  /** The synced pointers and their values. */
  private synced(): Record<string, FieldValue> {
    const record = this.store.recordFor(COLLECTION, LOCAL_ID);
    return (record && recordValues(record.state)) ?? {};
  }
}

/** The value at a JSON pointer, or `undefined`. */
function getPointer(target: unknown, pointer: string): unknown {
  let node = target;
  for (const part of pointer.replace(/^\//, "").split("/")) {
    if (!node || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

/** Sets the value at a JSON pointer when its parent exists and the value has the same kind. */
function setPointer(target: object, pointer: string, value: FieldValue): void {
  const parts = pointer.replace(/^\//, "").split("/");
  const last = parts.pop();
  let node: unknown = target;
  for (const part of parts) {
    if (!node || typeof node !== "object") return;
    node = (node as Record<string, unknown>)[part];
  }
  if (!last || !node || typeof node !== "object") return;
  const current = (node as Record<string, unknown>)[last];
  // A value of the wrong kind (from a newer version) leaves the setting as it is
  if (
    current !== undefined &&
    current !== null &&
    value !== null &&
    typeof current !== typeof value
  )
    return;
  (node as Record<string, unknown>)[last] = value;
}
