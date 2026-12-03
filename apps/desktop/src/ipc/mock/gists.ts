/**
 * Note gists in the mock: the one-line summary in a note's hover preview. Mirrors
 * `crates/store/src/gists.rs` and `crates/agent/src/gists.rs`: a `description` property is the gist
 * for free, the "small model" writes one when you leave a note you changed (or when you ask for
 * existing notes in Settings › AI), and a gist goes stale once the note has changed a lot.
 *
 * Gists live beside the notes, keyed by note id, so every `summaryOf` can read them.
 */
import type { GistStatus } from "@/ipc/types";
import { listProperty, splitProperties } from "@/lib/properties";
import type { MockContext } from "./state";
import { Timers } from "./timers";
import { stripMarkdown } from "./util";

/** Notes shorter than this get no written gist. */
export const GIST_MIN_WORDS = 40;
const STALE_MIN_WORDS = 12;
const STALE_SHARE = 0.15;
const STALE_MAX_WORDS = 150;
/** How long the "small model" takes for one note, ms. */
const WRITE_MS = 700;
/** Wait after leaving a note before reading it (the editor's last save lands). */
const SETTLE_MS = 1_500;

interface Gist {
  text: string;
  /** Plain text it was written from. */
  source: string;
  stale: boolean;
  /** Written by the "small model", rather than copied from a description. */
  byCilica: boolean;
}

const gists = new Map<string, Gist>();

/** Forget every gist (a new mock backend starts clean). */
export function resetGists(): void {
  gists.clear();
}

/** The gist a list shows for a note: `null` when it has none or it went stale. */
export function gistOf(noteId: string): { gist: string | null; gist_by_cilica: boolean } {
  const gist = gists.get(noteId);
  const fresh = gist && !gist.stale ? gist : null;
  return { gist: fresh?.text ?? null, gist_by_cilica: fresh?.byCilica ?? false };
}

export function description(markdown: string): string | null {
  const { yaml } = splitProperties(markdown);
  const text = yaml ? (listProperty(yaml, "description")[0] ?? "").trim() : "";
  return text ? text.replace(/\s+/g, " ") : null;
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function plain(markdown: string): string {
  return stripMarkdown(splitProperties(markdown).body);
}

export function wantsWrittenGist(markdown: string): boolean {
  return description(markdown) === null && words(plain(markdown)).length >= GIST_MIN_WORDS;
}

/** Whether `next` drifted far enough from `prev` (plain text) that a gist of `prev` no longer fits. */
export function gistChanged(prev: string, next: string): boolean {
  const counts = new Map<string, number>();
  const a = words(prev);
  const b = words(next);
  for (const w of a) counts.set(w, (counts.get(w) ?? 0) + 1);
  for (const w of b) counts.set(w, (counts.get(w) ?? 0) - 1);
  let changed = 0;
  for (const c of counts.values()) changed += Math.abs(c);
  const total = Math.max(a.length, b.length, 1);
  return (
    changed >= STALE_MIN_WORDS && (changed >= total * STALE_SHARE || changed >= STALE_MAX_WORDS)
  );
}

/** Every body write: copy a description in, or mark a gist stale once the body drifted. */
export function syncGist(noteId: string, prevBody: string, nextBody: string): void {
  const desc = description(nextBody);
  if (desc) {
    gists.set(noteId, { text: desc, source: plain(nextBody), stale: false, byCilica: false });
    return;
  }
  const gist = gists.get(noteId);
  if (!gist || gist.stale) return;
  if (description(prevBody) === gist.text || gistChanged(gist.source, plain(nextBody))) {
    gist.stale = true;
  }
}

/** Store a gist Cilica wrote from `fromBody`; stale at once if the note has changed a lot since. */
export function setGist(noteId: string, text: string, fromBody: string, currentBody: string) {
  const stale = fromBody !== currentBody && gistChanged(plain(fromBody), plain(currentBody));
  gists.set(noteId, { text, source: plain(fromBody), stale, byCilica: true });
}

/**
 * What the "small model" says about a note: the first sentence of its first paragraph, or its
 * first few list items when it is a list. Headings are skipped, as they mostly repeat the title.
 */
export function fakeGist(title: string, markdown: string): string {
  const lines = splitProperties(markdown)
    .body.split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^#{1,6}\s/.test(l) && !/^```/.test(l) && !/^\|/.test(l));
  const isItem = (l: string) => /^([-*+]|\d+\.)\s/.test(l);
  const first = lines[0] ?? "";
  let line: string;
  if (isItem(first)) {
    const items = lines.filter(isItem).map((l) => stripMarkdown(l).replace(/[.;:]$/, ""));
    const more = items.length > 1 ? `, and ${items.length - 1} more` : "";
    line = `${items[0]}${more}`;
  } else {
    const text = stripMarkdown(first);
    line = (text.split(/(?<=[.!?])\s/)[0] ?? text).split(" ").slice(0, 16).join(" ");
  }
  line = line.replace(/[,;:]$/, "").trim() || title;
  return /[.!?]$/.test(line) ? line : `${line}.`;
}

/** Give the demo's long notes gists, leaving a few for Summarise existing notes to do. */
export function seedGists(ctx: MockContext): void {
  let skipped = 0;
  for (const note of ctx.state.notes.values()) {
    const desc = description(note.body_md);
    if (desc) {
      gists.set(note.id, {
        text: desc,
        source: plain(note.body_md),
        stale: false,
        byCilica: false,
      });
    } else if (wantsWrittenGist(note.body_md)) {
      if (skipped++ % 3 === 0) continue;
      setGist(note.id, fakeGist(note.title, note.body_md), note.body_md, note.body_md);
    }
  }
}

export function gistCommands(ctx: MockContext) {
  const { state } = ctx;
  const timers = new Timers();
  let run: { done: number; total: number; queue: string[] } | null = null;
  let lastError: string | null = null;

  const waitingIds = () =>
    [...state.notes.values()]
      .filter((n) => !n.deleted_at && gistOf(n.id).gist === null && wantsWrittenGist(n.body_md))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .map((n) => n.id);

  const status = (): GistStatus => ({
    waiting: waitingIds().length,
    running: run !== null,
    done: run?.done ?? 0,
    total: run?.total ?? 0,
    error: run ? null : lastError,
  });

  const write = (noteId: string) => {
    const note = state.notes.get(noteId);
    if (!note || note.deleted_at || !wantsWrittenGist(note.body_md) || gistOf(noteId).gist)
      return false;
    setGist(noteId, fakeGist(note.title, note.body_md), note.body_md, note.body_md);
    return true;
  };

  const step = () => {
    if (!run) return;
    const id = run.queue.shift();
    if (id === undefined) {
      run = null;
      ctx.emit({ type: "data_changed", scopes: ["gists"], note_id: null });
      ctx.emit({ type: "gist_progress", status: status() });
      return;
    }
    write(id);
    run.done += 1;
    if (run.done % 10 === 0) ctx.emit({ type: "data_changed", scopes: ["gists"], note_id: null });
    ctx.emit({ type: "gist_progress", status: status() });
    timers.later(WRITE_MS, step);
  };

  return {
    noteLeft(noteId: string, openedAt: string): null {
      timers.later(SETTLE_MS + WRITE_MS, () => {
        const ai = state.settings.ai;
        const note = state.notes.get(noteId);
        if (!ai.note_summaries || !note || note.updated_at <= openedAt) return;
        if (write(noteId)) ctx.emit({ type: "data_changed", scopes: ["gists"], note_id: null });
      });
      return null;
    },

    getGistStatus(): GistStatus {
      return status();
    },

    startGistBackfill(): GistStatus {
      if (!run) {
        const queue = waitingIds();
        lastError = null;
        run = { done: 0, total: queue.length, queue };
        timers.later(WRITE_MS, step);
      }
      const now = status();
      ctx.emit({ type: "gist_progress", status: now });
      return now;
    },

    cancelGistBackfill(): null {
      if (run) {
        run = null;
        timers.clear();
        ctx.emit({ type: "data_changed", scopes: ["gists"], note_id: null });
        ctx.emit({ type: "gist_progress", status: status() });
      }
      return null;
    },

    dispose() {
      timers.clear();
    },
  };
}
