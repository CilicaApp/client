/**
 * Note search over notes held in memory, shared by the browser preview's mock backend and the web
 * editor's backend. Same rules as crates/store/src/search.rs: every part of a `NoteQuery` has to
 * match, words rank title first, details-only searches list the newest first by the date the query
 * is about.
 */
import type {
  DateField,
  Note,
  NoteQuery,
  NoteVersion,
  SearchFacets,
  SearchHit,
  SearchSource,
  Transcript,
} from "@/ipc/types";
import { linkKey, parseRefs } from "@/lib/links";
import { escapeHtml, makeExcerpt, stripMarkdown, summaryOf } from "./notes";

/** What search reads: the notes (Trash included) and, where a backend has them, transcripts and versions. */
export interface NoteIndex {
  notes: Map<string, Note>;
  transcripts: Map<string, Transcript>;
  versions: NoteVersion[];
}

const MAX_RESULTS = 200;
const SOURCE_RANK: Record<SearchSource, number> = {
  title: 0,
  body: 1,
  transcript: 2,
  image: 3,
  details: 4,
};

// ───────── Notes ─────────

function words(text: string): string[] {
  return text.toLowerCase().split(/\s+/).filter(Boolean);
}

function hasDetails(q: NoteQuery): boolean {
  return Boolean(
    q.after ||
      q.before ||
      q.time_of_day ||
      q.kind ||
      q.category_ids?.length ||
      q.uncategorized ||
      q.person_ids?.length ||
      q.tags?.length ||
      q.links_to?.length ||
      q.meeting_app ||
      q.min_duration_ms != null ||
      q.max_duration_ms != null ||
      q.has_recording != null ||
      q.has_quotes != null ||
      q.import_provider ||
      q.trash === "only" ||
      q.exclude?.length ||
      q.date_field === "deleted",
  );
}

/** The dates of a note a field looks at, in order of preference. */
function dates(note: Note, field: DateField): (string | null)[] {
  switch (field) {
    case "created":
      return [note.created_at];
    case "edited":
      return [note.updated_at];
    case "met":
      return [note.started_at];
    case "deleted":
      return [note.deleted_at];
    default:
      return [note.started_at ?? note.created_at, note.updated_at];
  }
}

function sortDate(note: Note, field: DateField): string {
  switch (field) {
    case "created":
      return note.created_at;
    case "edited":
      return note.updated_at;
    case "deleted":
      return note.deleted_at ?? note.updated_at;
    default:
      return note.started_at ?? note.updated_at;
  }
}

function inRange(q: NoteQuery, ts: string | null): boolean {
  if (!ts) return false;
  const t = Date.parse(ts);
  if (q.after && t < Date.parse(q.after)) return false;
  if (q.before && t >= Date.parse(q.before)) return false;
  const window = q.time_of_day;
  if (window) {
    const minute = (((Math.floor(t / 60_000) + (q.utc_offset_minutes ?? 0)) % 1440) + 1440) % 1440;
    const inside =
      window.start <= window.end
        ? minute >= window.start && minute < window.end
        : minute >= window.start || minute < window.end;
    if (!inside) return false;
  }
  return true;
}

/** The first of the field's dates in range, or null when none is (the note does not match). */
function matchedAt(index: NoteIndex, q: NoteQuery, note: Note): string | null {
  const field = q.date_field ?? "any";
  const hit = dates(note, field).find((d) => inRange(q, d));
  if (hit) return hit;
  if (field === "edited") {
    const versions = index.versions
      .filter((v) => v.note_id === note.id && inRange(q, v.created_at))
      .map((v) => v.created_at)
      .sort();
    return versions.at(-1) ?? null;
  }
  return null;
}

function tagsOf(note: Note): Set<string> {
  return new Set(
    parseRefs(note.body_md)
      .filter((r) => r.kind === "tag")
      .map((r) => r.key),
  );
}

function linksOf(note: Note): Set<string> {
  return new Set(
    parseRefs(note.body_md)
      .filter((r) => r.kind !== "tag")
      .map((r) => r.key),
  );
}

function passesDetails(index: NoteIndex, q: NoteQuery, note: Note): boolean {
  if (q.kind && note.kind !== q.kind) return false;
  const categories = q.category_ids ?? [];
  if (categories.length || q.uncategorized) {
    const inCategory = note.category_id !== null && categories.includes(note.category_id);
    if (!inCategory && !(q.uncategorized && note.category_id === null)) return false;
  }
  const transcript = index.transcripts.get(note.id);
  for (const person of q.person_ids ?? []) {
    if (!transcript?.speakers.some((s) => s.person_id === person)) return false;
  }
  if (q.tags?.length) {
    const tags = tagsOf(note);
    if (!q.tags.every((t) => tags.has(linkKey(t.replace(/^#/, ""))))) return false;
  }
  if (q.links_to?.length) {
    const links = linksOf(note);
    if (!q.links_to.every((t) => links.has(linkKey(t)))) return false;
  }
  if (q.meeting_app?.trim()) {
    const app = note.meeting_app?.toLowerCase() ?? "";
    if (!app.includes(q.meeting_app.trim().toLowerCase())) return false;
  }
  if (q.min_duration_ms != null || q.max_duration_ms != null) {
    const duration =
      transcript?.duration_ms ??
      (note.started_at && note.ended_at
        ? Date.parse(note.ended_at) - Date.parse(note.started_at)
        : null);
    if (duration == null) return false;
    if (q.min_duration_ms != null && duration < q.min_duration_ms) return false;
    if (q.max_duration_ms != null && duration > q.max_duration_ms) return false;
  }
  if (q.has_recording != null && Boolean(transcript?.has_audio) !== q.has_recording) return false;
  if (q.has_quotes != null && (transcript?.quotes.length ?? 0) > 0 !== q.has_quotes) return false;
  // The mock keeps no import source on notes: nothing matches one.
  if (q.import_provider) return false;
  return true;
}

function textOf(index: NoteIndex, note: Note) {
  const body = stripMarkdown(note.body_md).replace(/\n/g, " ");
  const segments = index.transcripts.get(note.id)?.segments ?? [];
  const transcript = segments.map((s) => s.text).join(" ");
  return { body, segments, transcript, all: `${note.title}\n${body}\n${transcript}`.toLowerCase() };
}

/** Structured search (`find_notes`): every part of the query has to match. */
export function findNotes(index: NoteIndex, q: NoteQuery, limit: number): SearchHit[] {
  const terms = [
    ...(q.phrases ?? []).map((p) => p.toLowerCase().trim()),
    ...words(q.text ?? ""),
  ].filter(Boolean);
  if ((!terms.length && !hasDetails(q)) || limit <= 0) return [];
  const dated = Boolean(q.after || q.before || q.time_of_day);
  const field = q.date_field ?? "any";
  const trash = q.trash ?? "exclude";

  const hits: (SearchHit & { rank: number; sort: string })[] = [];
  for (const note of index.notes.values()) {
    // Trash
    if (trash === "only" && !note.deleted_at) continue;
    if (trash === "exclude" && field !== "deleted" && note.deleted_at) continue;
    if (!passesDetails(index, q, note)) continue;
    const at = dated ? matchedAt(index, q, note) : null;
    if (dated && !at) continue;

    // Words
    const text = textOf(index, note);
    if ((q.exclude ?? []).some((w) => w.trim() && text.all.includes(w.toLowerCase().trim())))
      continue;
    if (!terms.every((t) => text.all.includes(t))) continue;
    const first = terms[0];
    let source: SearchSource = "details";
    let excerpt = escapeHtml(note.snippet);
    let atMs: number | null = null;
    if (first) {
      if (note.title.toLowerCase().includes(first)) {
        source = "title";
        excerpt = makeExcerpt(text.body || note.title, terms);
      } else if (text.body.toLowerCase().includes(first)) {
        source = "body";
        excerpt = makeExcerpt(text.body, terms);
      } else {
        source = "transcript";
        const segment = text.segments.find((s) => s.text.toLowerCase().includes(first));
        excerpt = makeExcerpt(segment?.text ?? text.transcript, terms);
        atMs = segment?.start_ms ?? null;
      }
    }
    hits.push({
      note: summaryOf(note),
      source,
      excerpt,
      at_ms: atMs,
      matched_at: at,
      image: null,
      rank: SOURCE_RANK[source],
      sort: at ?? sortDate(note, field),
    });
  }
  hits.sort((a, b) =>
    terms.length
      ? a.rank - b.rank || b.note.updated_at.localeCompare(a.note.updated_at)
      : b.sort.localeCompare(a.sort),
  );
  return hits
    .slice(0, Math.min(limit, MAX_RESULTS))
    .map(({ rank: _rank, sort: _sort, ...hit }) => hit);
}

// ───────── Facets ─────────

function byCount(values: string[]): string[] {
  const counts = new Map<string, { value: string; count: number }>();
  for (const value of values) {
    const key = value.toLowerCase();
    const had = counts.get(key);
    counts.set(key, { value: had?.value ?? value, count: (had?.count ?? 0) + 1 });
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
    .map((c) => c.value);
}

/** Tags, meeting apps and import sources across live notes, most used first. */
export function searchFacets(index: NoteIndex): SearchFacets {
  const live = [...index.notes.values()].filter((n) => !n.deleted_at);
  const tags = live.flatMap((n) =>
    parseRefs(n.body_md)
      .filter((r) => r.kind === "tag")
      .map((r) => r.target),
  );
  const apps = live.flatMap((n) => (n.meeting_app ? [n.meeting_app] : []));
  return { tags: byCount(tags), meeting_apps: byCount(apps), import_providers: [] };
}

// ───────── Quick search ─────────

/** The sidebar's quick search: every word in the title, body or transcript, title hits first. */
export function searchNotes(index: NoteIndex, query: string, limit: number): SearchHit[] {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const first = terms[0];
  if (!first || limit <= 0) return [];

  const hits: (SearchHit & { rank: number })[] = [];
  for (const note of index.notes.values()) {
    if (note.deleted_at) continue;
    const title = note.title;
    const body = stripMarkdown(note.body_md).replace(/\n/g, " ");
    const segments = index.transcripts.get(note.id)?.segments ?? [];
    const transcriptText = segments.map((s) => s.text).join(" ");
    const haystack = `${title}\n${body}\n${transcriptText}`.toLowerCase();
    if (!terms.every((t) => haystack.includes(t))) continue;

    let source: SearchSource;
    let excerptSource: string;
    let atMs: number | null = null;
    if (title.toLowerCase().includes(first)) {
      source = "title";
      excerptSource = body || title;
    } else if (body.toLowerCase().includes(first)) {
      source = "body";
      excerptSource = body;
    } else {
      source = "transcript";
      const segment = segments.find((s) => s.text.toLowerCase().includes(first));
      excerptSource = segment?.text ?? transcriptText;
      atMs = segment?.start_ms ?? null;
    }
    hits.push({
      note: summaryOf(note),
      source,
      excerpt: makeExcerpt(excerptSource, terms),
      at_ms: atMs,
      matched_at: null,
      image: null,
      rank: SOURCE_RANK[source],
    });
  }
  hits.sort((a, b) => a.rank - b.rank || b.note.updated_at.localeCompare(a.note.updated_at));
  return hits.slice(0, limit).map(({ rank: _rank, ...hit }) => hit);
}

/** About 90 characters around the first match, matches wrapped in <mark>, the rest escaped. */
