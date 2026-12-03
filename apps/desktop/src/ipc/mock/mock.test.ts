import { makeExcerpt } from "@/ipc/local/notes";
import type { AppError, BackendEvent, BackendEventOf } from "@/ipc/types";
import { createMockBackend, type MockBackend } from "./index";

let backend: MockBackend;
let events: BackendEvent[];

beforeEach(() => {
  backend = createMockBackend({ latencyMs: 0 });
  events = [];
  backend.subscribe((e) => events.push(e));
});

afterEach(() => {
  backend.dispose();
  vi.useRealTimers();
});

const api = () => backend.commands;
const ofType = <T extends BackendEvent["type"]>(type: T) =>
  events.filter((e): e is BackendEventOf<T> => e.type === type);

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    return error as AppError;
  }
  throw new Error("expected the command to reject");
}

describe("seed", () => {
  it("loads demo data", async () => {
    const notes = await api().listNotes();
    expect(notes.length).toBeGreaterThanOrEqual(12);
    expect(notes.filter((n) => n.kind === "meeting")).toHaveLength(2);
    expect(await api().listCategories()).toHaveLength(4);
    expect(await api().listTrash()).toHaveLength(2);
    const transcript = await api().getTranscript("note_q3");
    expect(transcript.segments.length).toBeGreaterThan(5);
  });

  it("starts empty for a fresh install", async () => {
    const fresh = createMockBackend({ seed: "empty" });
    expect(await fresh.commands.listNotes()).toEqual([]);
    expect(await fresh.commands.listCategories()).toEqual([]);
    expect((await fresh.commands.getSettings()).onboarding_done).toBe(false);
  });

  it("returns copies, not live state", async () => {
    const note = await api().getNote("note_q3");
    note.title = "Changed";
    expect((await api().getNote("note_q3")).title).toBe("Q3 planning sync");
  });
});

describe("notes", () => {
  it("creates a note at the top of its bucket", async () => {
    const note = await api().createNote(null);
    expect(note.title).toBe("");
    const first = (await api().listNotes())[0];
    expect(first?.id).toBe(note.id);
  });

  it("discards a note only while nothing is in it", async () => {
    const blank = await api().createNote(null);
    const titled = await api().createNote(null);
    await api().renameNote(titled.id, "Plan");
    expect(await api().discardEmptyNote(titled.id)).toBe(false);
    expect(await api().discardEmptyNote(blank.id)).toBe(true);
    expect(await api().discardEmptyNote(blank.id)).toBe(false);
    const ids = (await api().listNotes()).map((n) => n.id);
    expect(ids).toContain(titled.id);
    expect(ids).not.toContain(blank.id);
  });

  it("renames and updates the body, snippet and versions", async () => {
    const note = await api().createNote("cat_product");
    await api().renameNote(note.id, "  Launch plan  ");
    const first = await api().updateNoteBody(note.id, "# Launch plan\n\nShip **on Tuesday**.\n");
    expect(first.title).toBe("Launch plan");
    expect(first.snippet).toBe("Ship on Tuesday.");
    // The first body has nothing before it to snapshot.
    expect(await api().listNoteVersions(note.id)).toHaveLength(0);
    await api().updateNoteBody(note.id, "# Launch plan\n\nShip on Wednesday.\n");
    const versions = await api().listNoteVersions(note.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]?.body_md).toContain("Tuesday");
    expect(versions[0]?.author).toBe("user");
    // Within a minute of the last snapshot, no new version.
    await api().updateNoteBody(note.id, "# Launch plan\n\nShip on Thursday.\n");
    expect(await api().listNoteVersions(note.id)).toHaveLength(1);
  });

  it("moves several notes as one block, in the order given", async () => {
    const inHiring = async () =>
      (await api().listNotes()).filter((n) => n.category_id === "cat_hiring").map((n) => n.id);
    const before = await inHiring();
    const moved = await api().moveNotes(
      ["note_inbox", "missing", "note_inbox"],
      "cat_hiring",
      null,
    );
    expect(moved.map((n) => n.id)).toEqual(["note_inbox"]);
    expect(await inHiring()).toEqual(["note_inbox", ...before]);
    await api().moveNotes([before[0] as string, "note_inbox"], null, null);
    const top = (await api().listNotes()).slice(0, 2).map((n) => n.id);
    expect(top).toEqual([before[0], "note_inbox"]);
  });

  it("trashes, restores and deletes several notes", async () => {
    const [a, b] = (await api().listNotes()).map((n) => n.id) as [string, string];
    expect(await api().trashNotes([a, b, "missing"])).toBe(2);
    expect(await api().trashNotes([a])).toBe(0);
    const seeded = (await api().listTrash()).length - 2;
    expect((await api().listTrash()).map((n) => n.id)).toEqual(expect.arrayContaining([a, b]));
    const restored = await api().restoreNotes([b, a]);
    expect(restored.map((n) => n.id)).toEqual([b, a]);
    expect((await api().listNotes()).slice(0, 2).map((n) => n.id)).toEqual([b, a]);
    await api().trashNotes([a]);
    expect(await api().deleteNotesForever([a, b])).toBe(1);
    expect(await api().listTrash()).toHaveLength(seeded);
  });

  it("moves notes between categories with fractional positions", async () => {
    await api().moveNote("note_inbox", "cat_hiring", 1.5);
    const hiring = (await api().listNotes()).filter((n) => n.category_id === "cat_hiring");
    expect(hiring.map((n) => n.id)).toEqual(["note_design_lead", "note_inbox", "note_loop"]);
    await api().moveNote("note_loop", "cat_hiring", null);
    const top = (await api().listNotes()).filter((n) => n.category_id === "cat_hiring")[0];
    expect(top?.id).toBe("note_loop");
    await api().moveNote("note_loop", null, null);
    expect((await api().listNotes())[0]?.id).toBe("note_loop");
  });

  it("sorts by category position, uncategorised first", async () => {
    const notes = await api().listNotes();
    expect(notes[0]?.category_id).toBeNull();
    await api().reorderCategory("cat_personal", 0.5);
    const after = (await api().listNotes()).filter((n) => n.category_id !== null);
    expect(after[0]?.category_id).toBe("cat_personal");
  });

  it("trashes, restores and empties Trash", async () => {
    await api().trashNote("note_inbox");
    expect((await api().listNotes()).some((n) => n.id === "note_inbox")).toBe(false);
    const trash = await api().listTrash();
    expect(trash[0]?.id).toBe("note_inbox");
    await api().restoreNote("note_inbox");
    expect((await api().listNotes()).some((n) => n.id === "note_inbox")).toBe(true);
    expect(await api().emptyTrash()).toBe(2);
    expect(await api().listTrash()).toEqual([]);
    await api().trashNote("note_reading");
    await api().deleteNoteForever("note_reading");
    expect((await rejection(api().getNote("note_reading"))).code).toBe("not_found");
  });

  it("moves a deleted category's notes to uncategorised", async () => {
    await api().deleteCategory("cat_hiring");
    const notes = await api().listNotes();
    expect(notes.find((n) => n.id === "note_design_lead")?.category_id).toBeNull();
    expect((await api().listCategories()).some((c) => c.id === "cat_hiring")).toBe(false);
  });

  it("validates categories", async () => {
    const error = await rejection(api().createCategory("   "));
    expect(error).toEqual({ code: "invalid", message: "Give the category a name." });
    expect((await rejection(api().renameCategory("nope", "x"))).code).toBe("not_found");
    const created = await api().createCategory("Research");
    const all = await api().listCategories();
    expect(all[all.length - 1]?.id).toBe(created.id);
  });

  it("rejects unknown notes with not_found", async () => {
    const error = await rejection(api().getNote("missing"));
    expect(error.code).toBe("not_found");
    expect(error.message).toMatch(/no longer exists/);
  });

  it("restores a version after snapshotting the current body", async () => {
    const before = (await api().listNoteVersions("note_onboarding")).length;
    const target = (await api().listNoteVersions("note_onboarding")).at(-1);
    if (!target) throw new Error("seed has versions");
    const current = (await api().getNote("note_onboarding")).body_md;
    const restored = await api().restoreNoteVersion(target.id);
    expect(restored.body_md).toBe(target.body_md);
    const versions = await api().listNoteVersions("note_onboarding");
    expect(versions).toHaveLength(before + 1);
    expect(versions[0]?.body_md).toBe(current);
  });
});

describe("search", () => {
  it("requires every term", async () => {
    const hits = await api().searchNotes("email verification", 20);
    expect(hits.length).toBeGreaterThan(0);
    for (const hit of hits) {
      const text = hit.excerpt.toLowerCase();
      expect(text.includes("email") || text.includes("verification")).toBe(true);
    }
    expect(await api().searchNotes("verification lisbon", 20)).toEqual([]);
    expect(await api().searchNotes("   ", 20)).toEqual([]);
  });

  it("ranks title hits first and marks matches", async () => {
    const hits = await api().searchNotes("pricing", 20);
    expect(hits[0]?.source).toBe("title");
    expect(hits[0]?.note.id).toBe("note_pricing");
    expect(hits.some((h) => h.source === "body")).toBe(true);
    expect(hits[0]?.excerpt).toMatch(/<mark>pricing<\/mark>/i);
  });

  it("finds transcript text with a timecode", async () => {
    const hits = await api().searchNotes("waitlist", 20);
    const transcript = hits.find((h) => h.source === "transcript");
    expect(transcript?.note.id).toBe("note_q3");
    expect(transcript?.at_ms).toBe(889_000);
  });

  it("excludes trashed notes and honours the limit", async () => {
    expect(await api().searchNotes("superseded", 20)).toEqual([]);
    expect(await api().searchNotes("the", 2)).toHaveLength(2);
  });

  it("escapes HTML and adds ellipses", () => {
    const text = `${"word ".repeat(20)}<b>pricing</b> & more ${"tail ".repeat(20)}`;
    const excerpt = makeExcerpt(text, ["pricing"]);
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
    expect(excerpt).toContain("&lt;b&gt;<mark>pricing</mark>&lt;/b&gt; &amp; more");
  });
});

describe("settings", () => {
  it("deep-merges sections and emits settings_changed", async () => {
    const next = await api().updateSettings({
      appearance: { theme: "mesa" },
      keybinds: { "note.new": "Mod+Alt+N" },
    });
    expect(next.appearance).toEqual({
      theme: "mesa",
      scheme: "auto",
      transparency: true,
      note_font: "sans",
      scene_headings: true,
      home_face: "random",
    });
    expect(next.recording.auto_detect).toBe(true);
    expect(next.keybinds).toEqual({ "note.new": "Mod+Alt+N" });
    const changed = ofType("settings_changed");
    expect(changed).toHaveLength(1);
    expect(changed[0]?.settings.appearance.theme).toBe("mesa");
    // Replacing keybinds clears overrides.
    expect((await api().updateSettings({ keybinds: {} })).keybinds).toEqual({});
  });

  it("does not emit data_changed for UI writes", async () => {
    await api().createNote(null);
    await api().createCategory("Ideas");
    expect(ofType("data_changed")).toEqual([]);
  });
});

describe("recording", () => {
  it("records, transcribes and streams the summary", async () => {
    vi.useFakeTimers();
    const started = await api().startRecording({
      note_id: null,
      meeting_app: "Zoom",
      trigger: "manual",
    });
    expect(started.phase).toBe("starting");
    const noteId = started.note_id;
    if (!noteId) throw new Error("expected a note");
    expect((await api().getNote(noteId)).title).toMatch(/^Zoom meeting · \d{1,2}:\d{2}$/);
    expect(
      (
        await rejection(
          api().startRecording({ note_id: null, meeting_app: null, trigger: "hotkey" }),
        )
      ).code,
    ).toBe("conflict");

    await vi.advanceTimersByTimeAsync(8000);
    expect(ofType("recording_state_changed").map((e) => e.state.phase)).toEqual([
      "starting",
      "recording",
    ]);
    expect(ofType("audio_levels").length).toBeGreaterThan(100);
    const segments = ofType("transcript_segment");
    expect(segments.some((e) => !e.segment.is_final)).toBe(true);
    expect(segments.some((e) => e.segment.is_final && e.segment.channel === "mic")).toBe(true);
    expect((await api().getTranscript(noteId)).segments.length).toBeGreaterThan(0);
    // A recording the UI started gets no "Recording" toast (hotkey, tray and detection do).
    expect(ofType("toast").some((e) => e.toast.action?.type === "stop_recording")).toBe(false);

    await api().updateNoteBody(noteId, "- remember the launch email\n");
    await api().stopRecording();
    await vi.advanceTimersByTimeAsync(20_000);

    expect(ofType("recording_state_changed").map((e) => e.state.phase)).toEqual([
      "starting",
      "recording",
      "stopping",
      "summarizing",
      "idle",
    ]);
    const stream = ofType("note_body_stream");
    expect(stream.length).toBeGreaterThan(10);
    const last = stream.at(-1);
    expect(last?.done).toBe(true);
    expect(stream.filter((e) => e.done)).toHaveLength(1);
    expect(last?.body_md).toContain("## Summary");
    expect(last?.body_md).toContain("remember the launch email");
    const note = await api().getNote(noteId);
    expect(note.body_md).toBe(last?.body_md);
    expect((await api().listNoteVersions(noteId)).some((v) => v.author === "ai")).toBe(true);
    expect(
      ofType("data_changed").some((e) => e.scopes.includes("transcript") && e.note_id === noteId),
    ).toBe(true);
    const ready = ofType("toast").at(-1);
    expect(ready?.toast.title).toBe("Notes ready");
    expect(ready?.toast.action).toEqual({ type: "open_note", note_id: noteId });
    expect((await api().getRecordingState()).phase).toBe("idle");
    const transcript = await api().getTranscript(noteId);
    expect(transcript.segments.every((s) => s.is_final)).toBe(true);
    expect(transcript.speakers.some((s) => s.label === "Person 1")).toBe(true);
  });

  it("refuses to stop when idle", async () => {
    expect((await rejection(api().stopRecording())).code).toBe("invalid");
  });
});

describe("assistant", () => {
  it("streams a turn with a tool row, text and an edit proposal", async () => {
    vi.useFakeTimers();
    const thread = await api().createThread();
    const turnId = await api().sendMessage(
      thread.id,
      "Make the action items clearer",
      {
        note_id: "note_q3",
        note_title: "Q3 planning sync",
        is_recording: false,
      },
      {},
    );
    await vi.advanceTimersByTimeAsync(10_000);
    const assistant = ofType("assistant").map((e) => e.event);
    expect(assistant[0]?.type).toBe("turn_started");
    expect(assistant.filter((e) => e.type === "tool")).toHaveLength(4);
    const text = assistant.flatMap((e) => (e.type === "text_delta" ? [e.delta] : [])).join("");
    expect(text).toContain("Q3 planning sync");
    const proposalEvent = assistant.find((e) => e.type === "proposal");
    expect(assistant.at(-1)).toMatchObject({
      type: "turn_finished",
      turn_id: turnId,
      end: { type: "completed" },
    });
    const messages = await api().getThreadMessages(thread.id);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);

    if (proposalEvent?.type !== "proposal") throw new Error("expected a proposal");
    const applied = await api().applyProposal(proposalEvent.proposal.id, null);
    expect(applied.status).toBe("applied");
    expect((await api().getNote("note_q3")).body_md).toContain("## Next steps");
  });
});

describe("tasks", () => {
  it("runs a task and reports back", async () => {
    vi.useFakeTimers();
    const run = await api().runTaskNow("task_notes_review");
    expect(run.status).toBe("running");
    await vi.advanceTimersByTimeAsync(2500);
    expect(ofType("task_run_finished")[0]?.run.status).toBe("succeeded");
    expect(ofType("toast")[0]?.toast.action).toEqual({
      type: "open_task_run",
      task_run_id: run.id,
    });
    const detail = await api().getTaskRun(run.id);
    expect(detail.proposals.map((p) => p.kind.type).sort()).toEqual([
      "create_note",
      "edit_note",
      "merge_notes",
      "trash_notes",
    ]);
    const review = (await api().listTasks()).find((t) => t.id === "task_notes_review");
    expect(review?.pending_count).toBe(8);
    expect((await rejection(api().deleteTask("task_notes_review"))).code).toBe("invalid");
  });

  it("runs every task here while signed out, and offers no other computer", async () => {
    const tasks = await api().listTasks();
    expect(tasks.every((t) => t.runner.here)).toBe(true);
    const digest = tasks.find((t) => t.id === "task_weekly_digest");
    expect(digest?.next_run_at).not.toBeNull();
    expect((await rejection(api().setTaskRunner("task_weekly_digest", "device_studio"))).code).toBe(
      "not_found",
    );
  });
});

describe("speech engines", () => {
  it("labels speakers on this computer by default: pending first, then a person", async () => {
    vi.useFakeTimers();
    const live = await api().startRecording({
      note_id: null,
      meeting_app: null,
      trigger: "manual",
    });
    expect(live.live_speakers).toBe(true);
    const noteId = live.note_id as string;
    await vi.advanceTimersByTimeAsync(12_000);
    const finals = ofType("transcript_segment").filter((e) => e.segment.is_final);
    const first = finals[0]?.segment;
    expect(first?.speaker_id).toBeNull();
    // The same line again, a moment later, with its speaker.
    const placed = finals.find((e) => e.segment.id === first?.id && e.segment.speaker_id);
    expect(placed).toBeDefined();
    await api().stopRecording();
    await vi.advanceTimersByTimeAsync(30_000);
    const transcript = await api().getTranscript(noteId);
    // Every voice is a Person, the mic's too: nobody is assumed to be You.
    expect(transcript.speakers.length).toBeGreaterThan(0);
    expect(transcript.speakers.every((s) => !s.is_self && /^Person \d+$/.test(s.label))).toBe(true);
    expect(transcript.speaker_detection).toBeNull();
  });

  it("uses the service's labels only where it has them, and none when off", async () => {
    vi.useFakeTimers();
    await api().updateSettings({ transcription: { engine: "soniox", speaker_source: "service" } });
    const service = await api().startRecording({
      note_id: null,
      meeting_app: null,
      trigger: "manual",
    });
    expect(service.live_speakers).toBe(true);
    await vi.advanceTimersByTimeAsync(6_000);
    const finals = ofType("transcript_segment").filter((e) => e.segment.is_final);
    expect(finals.length).toBeGreaterThan(0);
    expect(finals.every((e) => e.segment.speaker_id !== null)).toBe(true);
    await api().stopRecording();
    await api().updateSettings({ transcription: { speaker_source: "off" } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await api().getRecordingState()).phase).toBe("idle");
    const off = await api().startRecording({
      note_id: null,
      meeting_app: null,
      trigger: "manual",
    });
    expect(off.live_speakers).toBe(false);
    await vi.advanceTimersByTimeAsync(6_000);
    const offTranscript = await api().getTranscript(off.note_id as string);
    expect(offTranscript.speaker_detection).toBe("off");
    expect(offTranscript.segments.every((s) => s.speaker_id === null)).toBe(true);
  });

  it("tests a cloud service with the sample clip, word by word", async () => {
    vi.useFakeTimers();
    await api().updateSettings({ transcription: { engine: "soniox" } });
    const missing = await rejection(api().testTranscription());
    expect(missing.code).toBe("unavailable");
    await api().setSttProviderKey("soniox", "sk-good");
    const running = api().testTranscription();
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await running;
    expect(result.engine).toBe("soniox");
    expect(result.text).toBe(result.expected);
    expect(result.first_words_ms).toBeGreaterThan(0);
    const progress = ofType("transcription_test_progress").map((e) => e.text);
    expect(progress[0]).toBe("And");
    expect(progress.at(-1)).toBe(result.text);
  });

  it("downloads a model, then switches to it", async () => {
    vi.useFakeTimers();
    const before = await api().getSettings();
    expect(before.transcription.model_id).not.toBe("large-v3-turbo-q5_0");
    await api().downloadAndUseSttModel("large-v3-turbo-q5_0");
    // Still the old model while it downloads.
    expect((await api().getSettings()).transcription.model_id).toBe(before.transcription.model_id);
    await vi.advanceTimersByTimeAsync(5_000);
    const after = await api().getSettings();
    expect(after.transcription).toMatchObject({
      engine: "whisper_local",
      model_id: "large-v3-turbo-q5_0",
    });
    expect(ofType("model_download").at(-1)?.progress.done).toBe(true);
    expect(ofType("settings_changed").at(-1)?.settings.transcription.model_id).toBe(
      "large-v3-turbo-q5_0",
    );
  });

  it("a cancelled download does not switch", async () => {
    vi.useFakeTimers();
    const before = (await api().getSettings()).transcription.model_id;
    await api().downloadAndUseSttModel("large-v3-turbo-q5_0");
    await api().cancelSttModelDownload("large-v3-turbo-q5_0");
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await api().getSettings()).transcription.model_id).toBe(before);
  });

  it("keeps cloud keys out of replies and rejects a bad one", async () => {
    expect(await api().getSttProviderStatus("soniox")).toEqual({
      engine: "soniox",
      has_key: false,
      problem: null,
    });
    const error = await rejection(api().setSttProviderKey("soniox", "bad-key"));
    expect(error.code).toBe("permission_denied");
    const status = await api().setSttProviderKey("soniox", "sk-good");
    expect(status).toEqual({ engine: "soniox", has_key: true, problem: null });
    expect(JSON.stringify(status)).not.toContain("sk-good");
    expect((await api().clearSttProviderKey("soniox")).has_key).toBe(false);
  });

  it("merges cloud settings without dropping the other field", async () => {
    await api().updateSettings({
      transcription: {
        cloud: { base_url: "https://api.groq.com/openai/v1", model: "whisper-large-v3-turbo" },
      },
    });
    const next = await api().updateSettings({
      transcription: { cloud: { model: "whisper-large-v3" } },
    });
    expect(next.transcription.cloud).toEqual({
      base_url: "https://api.groq.com/openai/v1",
      model: "whisper-large-v3",
      relay: null,
    });
    expect(next.transcription.refine_after_meeting).toBe(true);
  });
});

describe("saved voices", () => {
  it("always has You, which can be forgotten but not deleted or merged away", async () => {
    const people = await api().listPeople();
    const you = people[0];
    if (!you) throw new Error("expected people");
    expect(you).toMatchObject({ name: "You", is_self: true });
    const other = people.find((p) => !p.is_self);
    if (!other) throw new Error("expected someone else");

    expect((await rejection(api().deletePerson(you.id))).code).toBe("invalid");
    expect((await rejection(api().mergePeople(you.id, other.id))).code).toBe("invalid");
    expect((await api().forgetPersonVoice(you.id)).sample_count).toBe(0);
    expect((await api().listPeople()).some((p) => p.is_self)).toBe(true);
  });

  it("lists a person's meetings, newest first, matching what their voice learnt from", async () => {
    const priya = (await api().listPeople()).find((p) => p.name === "Priya Shah");
    if (!priya) throw new Error("expected Priya");
    const meetings = await api().listPersonMeetings(priya.id);
    expect(meetings).toHaveLength(priya.meeting_count);
    expect(meetings[0]?.note_id).toBe("note_q3");
    expect(priya.last_met).toBe(meetings[0]?.at);
    const sorted = [...meetings].sort((a, b) => b.at.localeCompare(a.at));
    expect(meetings.map((m) => m.note_id)).toEqual(sorted.map((m) => m.note_id));
    const voice = await api().getPersonVoice(priya.id);
    const learnt = new Set(meetings.filter((m) => m.named_by === "you").map((m) => m.note_id));
    expect(voice.shape?.samples.every((s) => s.note_id && learnt.has(s.note_id))).toBe(true);
  });

  it("takes one meeting out of a voice, and forgets every voice", async () => {
    const someone = (await api().listPeople()).find((p) => !p.is_self && p.sample_count > 1);
    if (!someone) throw new Error("expected someone with a voice");
    const before = await api().getPersonVoice(someone.id);
    const first = before.shape?.samples[0];
    if (!first) throw new Error("expected samples");
    const after = await api().removeVoiceSample(first.id);
    expect(after.sample_count).toBe(someone.sample_count - 1);
    const voice = await api().getPersonVoice(someone.id);
    expect(voice.shape?.samples.some((s) => s.id === first.id)).toBe(false);
    expect((await rejection(api().removeVoiceSample(first.id))).code).toBe("not_found");

    const people = await api().forgetAllVoices();
    expect(people.every((p) => p.sample_count === 0)).toBe(true);
    expect((await api().getPersonVoice(someone.id)).shape).toBeNull();
  });
});

describe("models", () => {
  it("lists the added models with their names and whether each can answer", async () => {
    const models = await api().getAiModels();
    expect(models.map((m) => [m.name, m.provider_name, m.on_device, m.ready])).toEqual([
      ["Sonnet 5.5", "Anthropic", false, false],
      ["Haiku 5.5", "Anthropic", false, false],
      ["Qwen3 8B", "Ollama", true, true],
    ]);
    await api().setProviderKey("anthropic", null, "sk-ant-test-key");
    expect((await api().getAiModels()).every((m) => m.ready)).toBe(true);
  });

  it("keeps a key per OpenAI-compatible server and rejects a bad one", async () => {
    const settings = await api().getSettings();
    const server = (id: string, base_url: string) => ({
      id,
      provider: "openai_compat" as const,
      model: "llama",
      base_url,
    });
    await api().updateSettings({
      ...settings,
      ai: {
        ...settings.ai,
        models: [
          server("or", "https://openrouter.ai/api/v1"),
          server("groq", "https://api.groq.com/openai/v1"),
        ],
        model_id: "or",
      },
    });
    await api().setProviderKey("openai_compat", "https://openrouter.ai/api/v1", "sk-or-12345");
    let [openrouter, groq] = await api().getAiModels();
    expect([openrouter?.provider_name, openrouter?.ready]).toEqual(["OpenRouter", true]);
    expect([groq?.provider_name, groq?.has_key, groq?.ready]).toEqual(["Groq", false, false]);

    const bad = api().setProviderKey(
      "openai_compat",
      "https://api.groq.com/openai/v1",
      "nope-12345",
    );
    expect((await rejection(bad)).message).toMatch(/rejected/);
    await api().clearProviderKey("openai_compat", "https://openrouter.ai/api/v1");
    [openrouter, groq] = await api().getAiModels();
    expect(openrouter?.has_key).toBe(false);
  });

  it("keeps a key per model, shares one by key id and hints at it by its last characters", async () => {
    const settings = await api().getSettings();
    const claude = (
      id: string,
      model: string,
      key_id: string | null,
      name: string | null = null,
    ) => ({
      id,
      provider: "anthropic" as const,
      model,
      base_url: null,
      name,
      key_id,
    });
    const work = claude("work", "claude-sonnet-5-5", "k-work", "Work Sonnet");
    const fast = claude("fast", "claude-haiku-5-5", "k-work");
    const home = claude("home", "claude-opus-5-5", "k-home");
    await api().updateSettings({
      ...settings,
      ai: { ...settings.ai, models: [work, fast, home], model_id: "work", small_model_id: "fast" },
    });

    const bad = api().setModelKey(home, "nope-12345678");
    expect((await rejection(bad)).message).toMatch(/rejected/);
    expect((await api().getAiModels()).find((m) => m.id === "home")?.has_key).toBe(false);

    await api().setModelKey(work, "sk-ant-work-1234");
    await api().setModelKey(home, "sk-ant-home-9876");
    const statuses = await api().getAiModels();
    const of = (id: string) => statuses.find((m) => m.id === id);
    expect(of("work")).toMatchObject({
      name: "Work Sonnet",
      key_hint: "1234",
      shares_key_with: ["fast"],
    });
    expect(of("fast")).toMatchObject({ ready: true, key_hint: "1234", shares_key_with: ["work"] });
    expect(of("home")).toMatchObject({ ready: true, key_hint: "9876", shares_key_with: [] });

    // A key on the provider's own account doesn't reach models with a key id of their own.
    await api().setProviderKey("anthropic", null, "sk-ant-legacy-0000");
    expect((await api().getAiModels()).find((m) => m.id === "home")?.key_hint).toBe("9876");

    await api().clearModelKey(fast);
    const after = await api().getAiModels();
    expect(after.find((m) => m.id === "work")?.has_key).toBe(false);
    expect(after.find((m) => m.id === "home")?.has_key).toBe(true);
  });

  it("adds a local model once and gives it a job only when asked", async () => {
    await api().selectLocalModel("qwen3:4b", "neither");
    await api().selectLocalModel("qwen3:4b", "small");
    const { ai } = await api().getSettings();
    const added = ai.models.filter((m) => m.model === "qwen3:4b");
    expect(added).toHaveLength(1);
    expect(ai.small_model_id).toBe(added[0]?.id);
    expect(ai.model_id).toBe("standard");
    expect(ofType("settings_changed")).toHaveLength(2);
  });
});
