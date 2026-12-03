import { peekLine } from "@/features/notes/NotePeek";
import { description } from "@/ipc/local/notes";
import type { BackendEvent } from "@/ipc/types";
import { gistChanged, wantsWrittenGist } from "./gists";
import { createMockBackend, type MockBackend } from "./index";

const prose = (words: number, seed: string) =>
  Array.from({ length: words }, (_, i) => `${seed}${i}`).join(" ");

describe("gist rules", () => {
  it("keeps a gist through small edits and drops it after a rewrite", () => {
    const base = prose(200, "w");
    expect(gistChanged(base, base)).toBe(false);
    expect(gistChanged(base, base.replace("w1 ", "x1 "))).toBe(false);
    expect(gistChanged(base, `${base} ${prose(40, "new")}`)).toBe(true);
    expect(gistChanged("one two three", "one two four five")).toBe(false);
    expect(gistChanged("Alpha beta gamma", "gamma ALPHA beta")).toBe(false);
  });

  it("reads descriptions and skips short notes", () => {
    expect(description("---\ndescription: Plans for  Q3\n---\nBody")).toBe("Plans for Q3");
    expect(description("No properties")).toBeNull();
    expect(wantsWrittenGist(prose(40, "w"))).toBe(true);
    expect(wantsWrittenGist(prose(39, "w"))).toBe(false);
    expect(wantsWrittenGist(`---\ndescription: Set\n---\n${prose(80, "w")}`)).toBe(false);
  });

  it("shows the summary in a peek, else the snippet, and says who wrote it", () => {
    const line = (gist: string | null, byCilica: boolean) =>
      peekLine({ gist, gist_by_cilica: byCilica, snippet: "First line" });
    expect(line("Plans the beta.", true)).toEqual({ text: "Plans the beta.", byCilica: true });
    // A description is the note's own words.
    expect(line("Plans the beta.", false)).toEqual({ text: "Plans the beta.", byCilica: false });
    // The snippet is the note's start, never marked.
    expect(line(null, true)).toEqual({ text: "First line", byCilica: false });
    expect(line("  ", true)).toEqual({ text: "First line", byCilica: false });
  });
});

describe("gists in the mock backend", () => {
  let backend: MockBackend;
  let events: BackendEvent[];

  beforeEach(() => {
    vi.useFakeTimers();
    backend = createMockBackend({ latencyMs: 0, seed: "empty" });
    events = [];
    backend.subscribe((e) => events.push(e));
  });

  afterEach(() => {
    backend.dispose();
    vi.useRealTimers();
  });

  const api = () => backend.commands;
  const listed = async (id: string) => (await api().listNotes()).find((n) => n.id === id);
  const gistOfNote = async (id: string) => (await listed(id))?.gist ?? null;

  async function opened(body: string) {
    const note = await api().createNote(null);
    const saved = body ? await api().updateNoteBody(note.id, body) : note;
    return { id: note.id, openedAt: saved.updated_at };
  }

  it("writes a summary only after leaving a note you changed", async () => {
    const { id, openedAt } = await opened("");
    await vi.advanceTimersByTimeAsync(5);
    await api().updateNoteBody(id, prose(80, "w"));
    await api().noteLeft(id, openedAt);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await gistOfNote(id)).toBeTruthy();
    expect((await listed(id))?.gist_by_cilica).toBe(true);
    expect(events.some((e) => e.type === "data_changed" && e.scopes.includes("gists"))).toBe(true);

    // A note you only read is left alone.
    const read = await opened(prose(80, "r"));
    await api().noteLeft(read.id, read.openedAt);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await gistOfNote(read.id)).toBeNull();

    // A rewrite hides the summary until a new one is written.
    await api().updateNoteBody(id, prose(80, "other"));
    expect(await gistOfNote(id)).toBeNull();
  });

  it("writes nothing on leave with the switch off", async () => {
    const settings = await api().getSettings();
    await api().updateSettings({ ...settings, ai: { ...settings.ai, note_summaries: false } });
    const { id, openedAt } = await opened("");
    await vi.advanceTimersByTimeAsync(5);
    await api().updateNoteBody(id, prose(80, "w"));
    await api().noteLeft(id, openedAt);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await gistOfNote(id)).toBeNull();
  });

  it("summarises existing notes on request, with progress", async () => {
    for (const seed of ["a", "b", "c"]) await opened(prose(60, seed));
    await opened("Too short");
    expect((await api().getGistStatus()).waiting).toBe(3);

    const started = await api().startGistBackfill();
    expect(started).toMatchObject({ running: true, total: 3 });
    await vi.advanceTimersByTimeAsync(5_000);
    const done = await api().getGistStatus();
    expect(done).toMatchObject({ running: false, waiting: 0 });
    const progress = events.filter((e) => e.type === "gist_progress");
    expect(progress.length).toBeGreaterThanOrEqual(4);
  });

  it("stops when asked and keeps what it wrote", async () => {
    for (const seed of ["a", "b", "c", "d"]) await opened(prose(60, seed));
    await api().startGistBackfill();
    await vi.advanceTimersByTimeAsync(800);
    await api().cancelGistBackfill();
    await vi.advanceTimersByTimeAsync(5_000);
    const status = await api().getGistStatus();
    expect(status.running).toBe(false);
    expect(status.waiting).toBe(3);
  });
});
