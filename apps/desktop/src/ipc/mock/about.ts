/**
 * About this note for the mock: a rough copy of `crates/store/src/about.rs`. A meeting is counted
 * from the seed's transcript. The seed keeps almost no versions, so a written note's history is
 * made up from its own text, the same every time for the same note.
 */
import type {
  AboutSpeaker,
  GrowthPoint,
  MeetingAbout,
  Note,
  NoteAbout,
  Transcript,
  WrittenAbout,
} from "@/ipc/types";
import { linkKey, parseRefs, plainLine } from "@/lib/links";
import { bodyOf } from "@/lib/properties";
import { requireNote } from "./notes";
import type { MockContext, MockState } from "./state";
import { iso } from "./util";

const BINS = 48;
/** The seed's segments run until the next one starts, so speech time is estimated from words. */
const MS_PER_WORD = 450;
const HOUR = 3600_000;
const DAY = 24 * HOUR;

const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

function plainLines(body: string): string[] {
  return bodyOf(body)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => !line.startsWith("```"))
    .map(plainLine)
    .filter(Boolean);
}

/** A small repeatable generator, seeded from the note's id. */
function seeded(seed: string): () => number {
  let a = [...seed].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) || 7;
  return () => {
    a = (a * 16807) % 2147483647;
    return a / 2147483647;
  };
}

function written(note: Note, total: number, lines: string[]): WrittenAbout {
  const created = Date.parse(note.created_at);
  const updated = Math.max(created, Date.parse(note.updated_at));
  const span = updated - created;
  const hours = Array.from({ length: 24 }, () => 0);
  const at = (ms: number) => new Date(ms).getHours();
  const one: WrittenAbout = {
    days: 1,
    sittings: 1,
    sitting_starts: [iso(created)],
    hours,
    growth: [],
    your_words: total,
    cilica_words: 0,
    biggest_jump: null,
    biggest_cut: null,
    biggest_day: null,
    rewritten: [],
    history_trimmed: false,
  };
  // A short note, or one written in a single go, has no history worth drawing.
  if (total < 40 || span < HOUR) {
    hours[at(created)] = (hours[at(created)] ?? 0) + 1;
    if (span > 0) hours[at(updated)] = (hours[at(updated)] ?? 0) + 1;
    return one;
  }

  const random = seeded(note.id);
  const sittings = 3 + Math.floor(random() * 4);
  const cilicaShare = random() < 0.5 ? 0.08 + random() * 0.14 : 0;
  // Sittings spread over the note's life, each late in the evening
  const starts = Array.from({ length: sittings }, (_, i) => {
    const day = created + (span * i) / (sittings - 1 || 1);
    const evening = new Date(day);
    if (i > 0 && i < sittings - 1) evening.setHours(21 + Math.floor(random() * 3), random() * 60);
    return Math.min(updated, Math.max(created, evening.getTime()));
  }).sort((a, b) => a - b);

  const growth: GrowthPoint[] = [];
  let yours = Math.round(total * 0.18);
  let cilica = 0;
  const cutAt = sittings > 3 ? sittings - 2 : -1;
  let jump = { at: starts[0] ?? created, words: 0 };
  const cuts: { at: number; words: number }[] = [];
  const byDay = new Map<string, number>();
  growth.push({ at: iso(created), yours, cilica });
  starts.forEach((start, i) => {
    hours[at(start)] = (hours[at(start)] ?? 0) + 1 + Math.floor(random() * 2);
    const last = i === starts.length - 1;
    const want = last
      ? total
      : Math.round(total * Math.min(1.12, 0.3 + (0.85 * (i + 1)) / sittings));
    const now = yours + cilica;
    if (i === cutAt) {
      const lost = Math.round(now * 0.2);
      yours -= lost;
      cuts.push({ at: start, words: lost });
    } else if (want > now) {
      const gained = want - now;
      const fromCilica = i === 1 ? Math.round(total * cilicaShare) : 0;
      cilica += Math.min(gained, fromCilica);
      yours += gained - Math.min(gained, fromCilica);
      if (gained > jump.words) jump = { at: start, words: gained };
      const day = new Date(start).toLocaleDateString("en-CA");
      byDay.set(day, (byDay.get(day) ?? 0) + gained);
    }
    if (last) {
      // End on the note as it is
      const scale = total / Math.max(1, yours + cilica);
      cilica = Math.round(cilica * scale);
      yours = total - cilica;
    }
    growth.push({ at: iso(last ? updated : start), yours, cilica });
  });
  growth.sort((a, b) => a.at.localeCompare(b.at));

  const biggest = [...byDay.entries()].sort((a, b) => b[1] - a[1])[0];
  const final = cuts[0];
  const long = lines.filter((line) => words(line) >= 4);
  return {
    ...one,
    days: Math.max(1, Math.round(span / DAY) + 1),
    sittings: starts.length,
    sitting_starts: starts.map((ms) => iso(ms)),
    growth,
    your_words: yours,
    cilica_words: cilica,
    biggest_jump: jump.words >= 10 ? { at: iso(jump.at), words: jump.words } : null,
    biggest_cut: final && final.words >= 10 ? { at: iso(final.at), words: final.words } : null,
    biggest_day: byDay.size > 1 && biggest ? { day: biggest[0], words: biggest[1] } : null,
    rewritten: long.slice(0, 2).map((text, i) => ({
      text: text.length > 90 ? `${text.slice(0, 90).trimEnd()}…` : text,
      versions: 3 + Math.floor(random() * (i === 0 ? 10 : 4)),
    })),
  };
}

function meeting(state: MockState, note: Note, transcript: Transcript): MeetingAbout | null {
  const spoken = transcript.segments
    .filter((s) => s.is_final && s.text.trim() && s.end_ms > s.start_ms)
    .sort((a, b) => a.start_ms - b.start_ms);
  if (spoken.length === 0) return null;
  const end = Math.max(transcript.duration_ms ?? 0, ...spoken.map((s) => s.end_ms), 1);
  const slice = end / BINS;
  const people: AboutSpeaker[] = [];
  let wordsSpoken = 0;
  let questions = 0;
  const silences: NonNullable<MeetingAbout["longest_silence"]>[] = [];
  const turns: NonNullable<MeetingAbout["longest_turn"]>[] = [];
  let reached = 0;
  spoken.forEach((s, i) => {
    const speaker = transcript.speakers.find((sp) => sp.id === s.speaker_id);
    const person = state.people.find((p) => p.id === speaker?.person_id);
    const isSelf = speaker ? speaker.is_self : s.channel === "mic";
    const name = person?.name ?? speaker?.label ?? (isSelf ? "You" : "Others");
    const color = person?.color_index ?? speaker?.color_index ?? (isSelf ? 1 : 2);
    const ms = Math.min(s.end_ms - s.start_ms, words(s.text) * MS_PER_WORD + 600);
    const stop = s.start_ms + ms;
    wordsSpoken += words(s.text);
    questions += (s.text.match(/[?？]+/g) ?? []).length;

    let who = people.find((p) => p.name === name && p.is_self === isSelf);
    if (!who) {
      who = { name, color_index: color, is_self: isSelf, ms: 0, bins: Array(BINS).fill(0) };
      people.push(who);
    }
    who.ms += ms;
    const lastBin = Math.min(BINS - 1, Math.floor((stop - 1) / slice));
    for (let bin = Math.floor(s.start_ms / slice); bin <= lastBin; bin++) {
      const from = Math.max(bin * slice, s.start_ms);
      const to = Math.min((bin + 1) * slice, stop);
      who.bins[bin] = (who.bins[bin] ?? 0) + Math.max(0, Math.round(to - from));
    }

    const gap = s.start_ms - reached;
    if (i > 0 && gap >= 3000 && gap <= 60_000) silences.push({ gap_ms: gap, at_ms: reached });
    reached = Math.max(reached, stop);

    const turn = turns[turns.length - 1];
    if (
      turn &&
      turn.name === name &&
      turn.is_self === isSelf &&
      s.start_ms <= turn.at_ms + turn.ms + 2000
    ) {
      turn.ms = Math.max(turn.ms, stop - turn.at_ms);
    } else {
      turns.push({ name, color_index: color, is_self: isSelf, ms, at_ms: s.start_ms });
    }
  });
  people.sort((a, b) => b.ms - a.ms);
  const longest = people.length > 1 ? [...turns].sort((a, b) => b.ms - a.ms)[0] : undefined;
  return {
    started_at: note.started_at,
    duration_ms: transcript.duration_ms ?? end,
    people: people.length,
    words_spoken: wordsSpoken,
    questions,
    speakers: people,
    longest_silence: silences.sort((a, b) => b.gap_ms - a.gap_ms)[0] ?? null,
    longest_turn: longest ?? null,
  };
}

export function aboutCommands({ state }: MockContext) {
  return {
    noteAbout(noteId: string): NoteAbout {
      const note = requireNote(state, noteId);
      const lines = plainLines(note.body_md);
      const total = lines.reduce((sum, line) => sum + words(line), 0);
      const key = linkKey(note.title);
      const linksOut = new Set(
        parseRefs(note.body_md)
          .filter((ref) => ref.kind !== "tag")
          .map((ref) => ref.key),
      ).size;
      const linksIn = key
        ? [...state.notes.values()].filter(
            (other) =>
              other.id !== note.id &&
              !other.deleted_at &&
              parseRefs(other.body_md).some((ref) => ref.kind !== "tag" && ref.key === key),
          ).length
        : 0;
      const transcript = state.transcripts.get(note.id);
      return {
        note_id: note.id,
        kind: note.kind,
        created_at: note.created_at,
        updated_at: note.updated_at,
        words: total,
        links_out: linksOut,
        links_in: linksIn,
        written: note.kind === "manual" ? written(note, total, lines) : null,
        meeting: note.kind === "meeting" && transcript ? meeting(state, note, transcript) : null,
      };
    },
  };
}
