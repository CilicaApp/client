/**
 * Recording, transcripts, speakers, Saved people, permissions, input devices and speech models.
 *
 * A fake recording plays a canned conversation: segments arrive as growing partials then finals,
 * audio levels tick at 20 Hz, and Stop streams a summary into the note word by word. As the
 * backend, speakers come from Cilica by default: a line has no speaker ("Pending") until a moment
 * after it is final, then the call alternates between Person 1 and Person 2.
 *
 * A recording started for a detected meeting plays the script once; then the meeting app
 * "releases the mic" and `auto_stop_at` counts down 10 s before it stops on its own (Keep recording
 * cancels it). `simulate` drives detection by hand from the console (`__cilicaMock.simulate`).
 * Permissions: the microphone and system audio are granted on request; Accessibility needs a trip
 * to System Settings, which "grants" it a moment after Open Settings.
 */
import type {
  AiAction,
  AudioChannel,
  AudioDevice,
  HardwareProfile,
  MovedLine,
  Note,
  PermissionKind,
  PermissionStatus,
  Person,
  PersonMeeting,
  PersonVoice,
  RecordingState,
  Segment,
  Speaker,
  SpeakerModel,
  SpeakerSource,
  SpeakerSuggestion,
  StartRecordingOptions,
  SttEngine,
  SttModel,
  SttProviderStatus,
  Transcript,
  TranscriptionSettings,
  TranscriptionTest,
  WordPoint,
  WordsMoved,
  WordsTarget,
} from "@/ipc/types";
import { requireLiveNote, requireNote, writeBody } from "./notes";
import type { MockContext } from "./state";
import { idleRecording } from "./state";
import { Timers } from "./timers";
import { appError, clock, dueIn, iso, newId, notFound, wordChunks } from "./util";
import { type MockMeeting, mockPersonMeetings, mockPersonVoice } from "./voice";

/** How long after a final line Cilica's speaker detection names who said it. */
const PENDING_MS = 1_800;

/** Who actually labels speakers live (crates/domain: `speaker_labels`). */
export function speakerLabels(t: TranscriptionSettings): SpeakerSource {
  const serviceCan = ["soniox", "deepgram", "assembly_ai"].includes(t.engine);
  return t.speaker_source === "service" && !serviceCan ? "local" : t.speaker_source;
}

/** The canned conversation a fake recording plays, in order. */
const SCRIPT: { channel: AudioChannel; text: string }[] = [
  {
    channel: "mic",
    text: "Okay, let's get going. The goal today is to agree on the beta launch date.",
  },
  {
    channel: "system",
    text: "I think the twenty-fourth still works if we freeze features this Friday.",
  },
  { channel: "mic", text: "What's left on the list before we can freeze?" },
  { channel: "system", text: "Honestly? The empty states are still a bloody mess." },
  { channel: "mic", text: "Oh, for fuck's sake. Again?" },
  // You again: a line that joins the turn above once Cilica places it.
  { channel: "mic", text: "Fine, we fix them before Friday." },
  {
    channel: "system",
    text: "Two things: the export to Markdown and the empty states in the sidebar.",
  },
  { channel: "system", text: "Export is nearly done. I can have it in review by Thursday." },
  {
    channel: "mic",
    text: "Great. I'll take the empty states then, and I'll write the launch email.",
  },
  { channel: "system", text: "Should we invite the waitlist all at once or in batches?" },
  { channel: "mic", text: "Batches of two hundred a day. That keeps support manageable." },
  {
    channel: "system",
    text: "Agreed. I'll set up the invite script and a dashboard for sign-ups.",
  },
  {
    channel: "mic",
    text: "Last question: who's on support the first week? Let's decide that tomorrow.",
  },
];

const STEP_MS = 350;
const PAUSE_MS = 1200;
const PHASE_MS = 600;
const STREAM_MS = 40;

/** What the transcription test's sample clip says (crates/stt/src/sample.rs). */
const SAMPLE_TEXT =
  "And so, my fellow Americans, ask not what your country can do for you, ask what you can do for your country.";
const TEST_FIRST_WORDS_MS = 600;

export function recordingCommands({ state, emit }: MockContext) {
  const timers = new Timers();
  let levelTimer: ReturnType<typeof setInterval> | null = null;
  let scriptIndex = 0;
  let speaking: AudioChannel | null = null;
  let startedMs = 0;
  let levels = { mic: 0, system: 0 };
  const downloads = new Map<string, ReturnType<typeof setInterval>>();
  /** Voice samples taken out one by one, per person (the mock makes samples up from a count). */
  const removedSamples = new Map<string, Set<string>>();
  /** A person's meetings: the seeded transcripts they speak in, then a made-up history. */
  const meetingsOf = (person: Person): PersonMeeting[] => {
    const real: MockMeeting[] = [];
    for (const [noteId, transcript] of state.transcripts) {
      const note = state.notes.get(noteId);
      if (!note || note.deleted_at) continue;
      const theirs = new Set(
        transcript.speakers
          .filter((s) => s.person_id === person.id || (person.is_self && s.is_self))
          .map((s) => s.id),
      );
      if (!theirs.size) continue;
      const lines = transcript.segments.filter((g) => g.speaker_id && theirs.has(g.speaker_id));
      real.push({
        id: note.id,
        title: note.title,
        at: note.started_at ?? note.created_at,
        duration_ms: transcript.duration_ms ?? null,
        speech_ms: lines.reduce((a, g) => a + Math.max(0, g.end_ms - g.start_ms), 0),
        lines: lines.length,
      });
    }
    real.sort((a, b) => b.at.localeCompare(a.at));
    const removed = removedSamples.get(person.id)?.size ?? 0;
    return mockPersonMeetings(person, new Date(), real, person.sample_count + removed);
  };
  /** A person as listed: meeting count and last met from their meetings. */
  const withMeetings = (person: Person): Person => {
    const meetings = meetingsOf(person);
    person.meeting_count = meetings.length;
    person.last_met = meetings[0]?.at ?? null;
    return person;
  };
  /** Called when a download finishes (download-and-use). */
  const onDownloaded = new Map<string, () => void>();
  /** Cloud speech services with a key in the "keychain". */
  const sttKeys = new Set<SttEngine>();
  /** A dictation take is running (the preview has no microphone). */
  let dictating = false;
  /** Call lines heard so far in this recording, to alternate the two people on the call. */
  let callLines = 0;
  const switchToSpeakerModel = (modelId: string) => {
    state.settings = {
      ...state.settings,
      transcription: {
        ...state.settings.transcription,
        speaker_source: "local",
        speaker_model: modelId,
      },
    };
    emit({ type: "settings_changed", settings: JSON.parse(JSON.stringify(state.settings)) });
  };
  const switchToSttModel = (modelId: string) => {
    state.settings = {
      ...state.settings,
      transcription: {
        ...state.settings.transcription,
        engine: "whisper_local",
        model_id: modelId,
      },
    };
    emit({ type: "settings_changed", settings: JSON.parse(JSON.stringify(state.settings)) });
  };
  let detected = false;
  let autoStopTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleAutoStop = () => {
    if (state.recording.phase !== "recording") return;
    const at = Date.now() + 10_000;
    setRecording({ auto_stop_at: iso(at), meeting_live: null });
    const app = state.recording.meeting_app ?? "The meeting app";
    emit({ type: "meeting_ended", app_name: app });
    emit({
      type: "toast",
      toast: {
        kind: "action",
        title: `${app} meeting ended`,
        description: "Recording stops in 10 seconds.",
        action_label: "Keep recording",
        action: { type: "keep_recording" },
      },
    });
    autoStopTimer = timers.later(10_000, () => {
      autoStopTimer = null;
      if (state.recording.phase === "recording" && state.recording.auto_stop_at)
        commands.stopRecording();
    });
  };

  const setRecording = (patch: Partial<RecordingState>) => {
    state.recording = { ...state.recording, ...patch };
    emit({ type: "recording_state_changed", state: { ...state.recording } });
  };

  // ── Live transcript ──

  const liveTranscript = (noteId: string): Transcript => {
    let transcript = state.transcripts.get(noteId);
    if (!transcript) {
      transcript = {
        note_id: noteId,
        speakers: [],
        segments: [],
        duration_ms: null,
        has_audio: true,
        timed: true,
        quotes: [],
        speaker_detection: null,
      };
      state.transcripts.set(noteId, transcript);
    }
    // Speakers can't be told apart with labels off: lines get no speaker, and the note says why.
    transcript.speaker_detection =
      speakerLabels(state.settings.transcription) === "off" ? "off" : null;
    return transcript;
  };

  const upsertSegment = (transcript: Transcript, segment: Segment) => {
    const index = transcript.segments.findIndex((s) => s.id === segment.id);
    if (index >= 0) transcript.segments[index] = segment;
    else transcript.segments.push(segment);
    emit({ type: "transcript_segment", segment: { ...segment } });
  };

  const playUtterance = (noteId: string) => {
    if (detected && scriptIndex >= SCRIPT.length) {
      scheduleAutoStop();
      return;
    }
    const line = SCRIPT[scriptIndex % SCRIPT.length];
    // Paused: nothing is heard until Resume plays the next line.
    if (!line || state.recording.phase !== "recording" || state.recording.paused_at) return;
    scriptIndex += 1;
    const transcript = liveTranscript(noteId);
    const labels = speakerLabels(state.settings.transcription);
    // Every voice is a Person, the mic's too: nobody is assumed to be You.
    const person =
      labels === "off"
        ? undefined
        : line.channel === "mic"
          ? personSpeaker(transcript, 3)
          : personSpeaker(transcript, (callLines++ % 2) + 1);
    // Cilica's own detection decides a moment after the words; a service labels at once.
    const speaker = labels === "local" ? undefined : person;
    const words = line.text.split(" ");
    const start = Date.now() - startedMs;
    const id = newId("seg");
    const make = (count: number, final: boolean): Segment => ({
      id,
      note_id: noteId,
      speaker_id: speaker?.id ?? null,
      channel: line.channel,
      start_ms: start,
      end_ms: start + count * 280,
      text: words.slice(0, count).join(" "),
      is_final: final,
    });
    speaking = line.channel;
    const steps = [0.4, 0.75, 1].map((f) => Math.max(1, Math.round(words.length * f)));
    steps.forEach((count, i) => {
      timers.later(i * STEP_MS, () => {
        if (state.recording.phase === "recording") upsertSegment(transcript, make(count, false));
      });
    });
    timers.later(steps.length * STEP_MS, () => {
      if (state.recording.phase !== "recording") return;
      upsertSegment(transcript, make(words.length, true));
      if (labels === "local")
        timers.later(PENDING_MS, () => {
          upsertSegment(transcript, {
            ...make(words.length, true),
            speaker_id: person?.id ?? null,
          });
        });
      speaking = null;
      timers.later(PAUSE_MS, () => playUtterance(noteId));
    });
  };

  /** "Person n" on this note, added the first time they are heard. */
  const personSpeaker = (transcript: Transcript, n: number): Speaker => {
    const label = `Person ${n}`;
    let speaker = transcript.speakers.find((s) => s.label === label);
    if (!speaker) {
      speaker = {
        id: newId("spk"),
        note_id: transcript.note_id,
        label,
        person_id: null,
        color_index: n + 1,
        is_self: false,
      };
      transcript.speakers.push(speaker);
      emit({ type: "data_changed", scopes: ["transcript"], note_id: transcript.note_id });
    }
    return speaker;
  };

  const tickLevels = () => {
    const target = (channel: AudioChannel) =>
      state.recording.paused_at
        ? 0
        : speaking === channel
          ? 0.35 + Math.random() * 0.6
          : Math.random() * 0.08;
    levels = {
      mic: levels.mic * 0.55 + target("mic") * 0.45,
      system: levels.system * 0.55 + target("system") * 0.45,
    };
    emit({ type: "audio_levels", levels: { ...levels } });
  };

  const stopCapture = () => {
    timers.stop(levelTimer);
    levelTimer = null;
    speaking = null;
    timers.clear();
  };

  // ── Summary ──

  const summaryFor = (note: Note, minutes: number): string => {
    if (note.body_md.startsWith("## Summary")) return note.body_md;
    return `## Summary

The team agreed to launch the beta on the 24th with a feature freeze this Friday. Export to Markdown and the sidebar empty states are the last two items. Invites go out to the waitlist in batches of 200 a day.

## Decisions

- Beta launch on the **24th**; feature freeze on Friday.
- Invite the waitlist in batches of 200 a day.

## Action items

- [ ] Others need to finish export to Markdown and put it in review ${dueIn(3)} [0:42]
- [ ] You need to design the sidebar empty states ${dueIn(4)} [1:05]
- [ ] You need to write the launch email [1:30]
- [ ] Others need to set up the invite script and a sign-ups dashboard

## Open questions

- Who is on support during the first week?

_From ${minutes} ${minutes === 1 ? "minute" : "minutes"} of conversation._
`;
  };

  /** Stream a summary into the note, then store it. Calls `onDone` with the action-item count. */
  const streamSummary = (
    note: Note,
    minutes: number,
    jottings: string,
    onDone: (actionItems: number) => void,
  ) => {
    let body = summaryFor(note, minutes);
    if (jottings.trim() && !body.includes(jottings.trim()))
      body += `\n## Your notes\n\n${jottings.trim()}\n`;
    const chunks = wordChunks(body, 3);
    let sent = "";
    let index = 0;
    const tick = timers.every(STREAM_MS, () => {
      const chunk = chunks[index];
      index += 1;
      if (chunk !== undefined) sent += chunk;
      const done = index >= chunks.length;
      emit({ type: "note_body_stream", note_id: note.id, body_md: done ? body : sent, done });
      if (!done) return;
      timers.stop(tick);
      const action: AiAction = {
        id: newId("act"),
        thread_id: null,
        turn_id: newId("turn"),
        tool: "edit_note",
        tier: "edit",
        args_json: JSON.stringify({ note_id: note.id, section: "Summary" }),
        summary: `Wrote the summary for ${note.title || "Untitled"}`,
        status: "applied",
        error: null,
        can_undo: true,
        proposal_id: null,
        created_at: iso(),
      };
      state.aiActions.unshift(action);
      writeBody(state, note, body, action.id);
      note.snippet = "Beta launches on the 24th; invites go out in batches of 200 a day.";
      emit({
        type: "data_changed",
        scopes: ["notes", "transcript", "versions", "ai_actions"],
        note_id: note.id,
      });
      onDone((body.match(/^- \[ \]/gm) ?? []).length);
    });
  };

  // ── Speakers and people helpers ──

  const findSpeaker = (speakerId: string): Speaker => {
    for (const t of state.transcripts.values()) {
      const s = t.speakers.find((x) => x.id === speakerId);
      if (s) return s;
    }
    throw notFound("speaker");
  };
  const requirePerson = (personId: string): Person => {
    const person = state.people.find((p) => p.id === personId);
    if (!person) throw notFound("person");
    return person;
  };
  const allSpeakers = () => [...state.transcripts.values()].flatMap((t) => t.speakers);
  /** Every line of `from` moves to `into`, and `from` goes (the store's `merge_speaker_into`). */
  const foldSpeaker = (from: Speaker, into: Speaker): Speaker => {
    if (from.id === into.id) return into;
    const transcript = state.transcripts.get(into.note_id);
    if (!transcript || from.note_id !== into.note_id) {
      throw appError(
        "invalid",
        "Those speakers are in different meetings. Pick someone from this one.",
      );
    }
    transcript.segments = transcript.segments.map((g) =>
      g.speaker_id === from.id ? { ...g, speaker_id: into.id } : g,
    );
    transcript.speakers = transcript.speakers.filter((x) => x.id !== from.id);
    return into;
  };

  const commands = {
    getRecordingState(): RecordingState {
      return state.recording;
    },

    startRecording(options: StartRecordingOptions): RecordingState {
      if (state.recording.phase !== "idle") {
        throw appError(
          "conflict",
          "Cilica is already recording. Stop the current recording first.",
        );
      }
      const now = Date.now();
      const app = options.meeting_app ?? null;
      let note: Note;
      if (options.note_id) {
        note = requireLiveNote(state, options.note_id);
        if (note.kind !== "meeting") {
          note.kind = "meeting";
          note.meeting_app = app;
        }
        note.started_at = note.started_at ?? iso(now);
      } else {
        const positions = [...state.notes.values()]
          .filter((n) => !n.deleted_at && n.category_id === null)
          .map((n) => n.position ?? 0);
        note = {
          id: newId("note"),
          title: app ? `${app} meeting · ${clock(now)}` : `Meeting · ${clock(now)}`,
          body_md: "",
          snippet: "",
          category_id: null,
          kind: "meeting",
          meeting_app: app,
          started_at: iso(now),
          ended_at: null,
          position: positions.length ? Math.min(...positions) - 1 : 1,
          created_at: iso(now),
          updated_at: iso(now),
          deleted_at: null,
        };
        state.notes.set(note.id, note);
      }
      liveTranscript(note.id);
      startedMs = now;
      scriptIndex = 0;
      callLines = 0;
      detected = options.trigger === "detected";
      emit({ type: "data_changed", scopes: ["notes"], note_id: note.id });
      const t = state.settings.transcription;
      setRecording({
        phase: "starting",
        note_id: note.id,
        meeting_app: app,
        started_at: iso(now),
        auto_stop_at: null,
        live_speakers: speakerLabels(t) !== "off",
        paused_at: null,
        paused_ms: 0,
        // A meeting app named at the start is taken to be in its call until it lets go.
        meeting_live: app,
      });
      const noteId = note.id;
      const title = note.title;
      timers.later(250, () => {
        if (state.recording.phase !== "starting") return;
        setRecording({ phase: "recording" });
        // The backend raises "Recording" only when the UI did not start it (hotkey, tray, detection).
        if (options.trigger !== "manual")
          emit({
            type: "toast",
            toast: {
              kind: "action",
              title: "Recording",
              description: title,
              action_label: "Stop",
              action: { type: "stop_recording" },
            },
          });
        levelTimer = timers.every(50, tickLevels);
        timers.later(600, () => playUtterance(noteId));
      });
      return state.recording;
    },

    stopRecording(): RecordingState {
      const { phase, note_id: noteId } = state.recording;
      if ((phase !== "recording" && phase !== "starting") || !noteId) {
        throw appError("invalid", "Nothing is recording right now.");
      }
      stopCapture();
      emit({ type: "audio_levels", levels: { mic: 0, system: 0 } });
      const note = requireNote(state, noteId);
      const minutes = Math.max(1, Math.round((Date.now() - startedMs) / 60_000));
      note.ended_at = iso();
      const transcript = state.transcripts.get(noteId);
      if (transcript) {
        transcript.segments = transcript.segments.filter((s) => s.is_final);
        transcript.duration_ms = Date.now() - startedMs;
      }
      const pausedAt = state.recording.paused_at;
      setRecording({
        phase: "stopping",
        auto_stop_at: null,
        paused_at: null,
        paused_ms:
          state.recording.paused_ms +
          (pausedAt ? Math.max(0, Date.now() - Date.parse(pausedAt)) : 0),
      });
      // Lines still pending keep no speaker; speakers left with nothing said are dropped.
      if (transcript) {
        transcript.speakers = transcript.speakers.filter((p) =>
          transcript.segments.some((s) => s.speaker_id === p.id),
        );
      }
      timers.later(PHASE_MS, () => {
        setRecording({ phase: "summarizing" });
        streamSummary(note, minutes, note.body_md, (actionItems) => {
          state.recording = idleRecording();
          emit({ type: "recording_state_changed", state: { ...state.recording } });
          emit({
            type: "toast",
            toast: {
              kind: "success",
              title: "Notes ready",
              description: `Summary and ${actionItems} action ${actionItems === 1 ? "item" : "items"} from ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
              action_label: "Open",
              action: { type: "open_note", note_id: noteId },
            },
          });
        });
      });
      return state.recording;
    },

    pauseRecording(): RecordingState {
      if (state.recording.phase !== "recording" && state.recording.phase !== "starting") {
        throw appError("invalid", "There is no recording to pause.");
      }
      if (!state.recording.paused_at) {
        setRecording({ paused_at: iso() });
        speaking = null;
      }
      return state.recording;
    },

    resumeRecording(): RecordingState {
      const { phase, paused_at: pausedAt, note_id: noteId } = state.recording;
      if ((phase !== "recording" && phase !== "starting") || !noteId) {
        throw appError("invalid", "There is no recording to resume.");
      }
      if (pausedAt) {
        const pausedFor = Math.max(0, Date.now() - Date.parse(pausedAt));
        // Paused time is not on the transcript's timeline.
        startedMs += pausedFor;
        setRecording({ paused_at: null, paused_ms: state.recording.paused_ms + pausedFor });
        timers.later(PAUSE_MS, () => playUtterance(noteId));
      }
      return state.recording;
    },

    keepRecording(): RecordingState {
      if (autoStopTimer) timers.stop(autoStopTimer);
      autoStopTimer = null;
      detected = false;
      if (state.recording.auto_stop_at) setRecording({ auto_stop_at: null });
      if (state.recording.phase === "recording" && state.recording.note_id) {
        const noteId = state.recording.note_id;
        timers.later(PAUSE_MS, () => playUtterance(noteId));
      }
      return state.recording;
    },

    regenerateSummary(noteId: string): null {
      const note = requireLiveNote(state, noteId);
      if (state.recording.note_id === noteId) {
        throw appError("conflict", "This note is still recording. Stop the recording first.");
      }
      const transcript = state.transcripts.get(noteId);
      if (!transcript || transcript.segments.length === 0) {
        throw appError("unavailable", "This note has no transcript to summarise.");
      }
      const minutes = Math.max(1, Math.round((transcript.duration_ms ?? 60_000) / 60_000));
      streamSummary(note, minutes, "", () => {});
      return null;
    },

    // ── Devices and permissions ──

    listInputDevices(): AudioDevice[] {
      return [
        { id: "builtin", name: "MacBook Pro Microphone", is_default: true },
        { id: "usb-mv7", name: "Shure MV7", is_default: false },
      ];
    },

    getPermissions() {
      return state.permissions;
    },

    requestPermission(kind: PermissionKind): PermissionStatus {
      // Accessibility can only be granted in System Settings.
      const status: PermissionStatus = kind === "accessibility" ? "denied" : "granted";
      state.permissions = { ...state.permissions, [kind]: status };
      return status;
    },

    openPermissionSettings(kind: PermissionKind): null {
      timers.later(1500, () => {
        state.permissions = { ...state.permissions, [kind]: "granted" };
      });
      return null;
    },

    // ── Speech models ──

    listSttModels(): SttModel[] {
      return state.sttModels;
    },

    downloadSttModel(modelId: string): null {
      const model: SttModel | SpeakerModel | undefined =
        state.sttModels.find((m) => m.id === modelId) ??
        state.speakerModels.find((m) => m.id === modelId);
      if (!model) throw notFound("model");
      if (model.downloaded || downloads.has(modelId)) return null;
      const total = model.size_mb * 1024 * 1024;
      let step = 0;
      const steps = 12;
      const handle = setInterval(() => {
        step += 1;
        const done = step >= steps;
        emit({
          type: "model_download",
          progress: {
            model_id: modelId,
            downloaded_bytes: Math.round((total * step) / steps),
            total_bytes: total,
            done,
            error: null,
          },
        });
        if (done) {
          clearInterval(handle);
          downloads.delete(modelId);
          model.downloaded = true;
          onDownloaded.get(modelId)?.();
          onDownloaded.delete(modelId);
        }
      }, 250);
      downloads.set(modelId, handle);
      return null;
    },

    downloadAndUseSttModel(modelId: string): null {
      const model = state.sttModels.find((m) => m.id === modelId);
      if (!model) throw notFound("model");
      if (model.downloaded) {
        switchToSttModel(modelId);
        return null;
      }
      onDownloaded.set(modelId, () => switchToSttModel(modelId));
      return commands.downloadSttModel(modelId);
    },

    getHardwareProfile(): HardwareProfile {
      return {
        cores: 10,
        ram_gb: 24,
        apple_silicon: true,
        suggest_cloud: false,
        local_speakers: true,
      };
    },

    listSpeakerModels(): SpeakerModel[] {
      return state.speakerModels;
    },

    downloadAndUseSpeakerModel(modelId: string): null {
      const model = state.speakerModels.find((m) => m.id === modelId);
      if (!model) throw notFound("model");
      if (model.downloaded) {
        switchToSpeakerModel(modelId);
        return null;
      }
      onDownloaded.set(modelId, () => switchToSpeakerModel(modelId));
      return commands.downloadSttModel(modelId);
    },

    getSttProviderStatus(engine: SttEngine): SttProviderStatus {
      return { engine, has_key: sttKeys.has(engine), problem: null };
    },

    /** Keys containing "bad" are rejected, as a provider would. */
    setSttProviderKey(engine: SttEngine, key: string): SttProviderStatus {
      if (!key.trim()) throw appError("invalid", "Paste a key first.");
      if (/bad/i.test(key)) {
        throw appError(
          "permission_denied",
          "The service did not accept the API key. Paste a valid key in Settings › Transcription.",
        );
      }
      sttKeys.add(engine);
      return { engine, has_key: true, problem: null };
    },

    clearSttProviderKey(engine: SttEngine): SttProviderStatus {
      sttKeys.delete(engine);
      return { engine, has_key: false, problem: null };
    },

    /** Dictation: the preview has no microphone, so stopping returns a line as if it was said. */
    startDictation(): null {
      if (state.recording.phase !== "idle") {
        throw appError("invalid", "Cilica is recording a meeting. Finish it first, then dictate.");
      }
      const engine = state.settings.transcription.engine;
      if (engine !== "whisper_local" && !sttKeys.has(engine)) {
        throw appError(
          "unavailable",
          "There is no API key for this service. Add one in Settings › Transcription.",
        );
      }
      dictating = true;
      return null;
    },
    stopDictation(): Promise<string> {
      if (!dictating) return Promise.resolve("");
      dictating = false;
      return new Promise((resolve) =>
        setTimeout(() => resolve("Who owns what after this call"), 500),
      );
    },
    cancelDictation(): null {
      dictating = false;
      return null;
    },

    /** Plays the sample's words back over about three seconds, as a service would. */
    testTranscription(): Promise<TranscriptionTest> {
      const engine = state.settings.transcription.engine;
      if (state.recording.phase !== "idle") {
        throw appError("invalid", "Finish the recording first, then run the test.");
      }
      if (engine !== "whisper_local" && !sttKeys.has(engine)) {
        throw appError(
          "unavailable",
          "There is no API key for this service. Add one in Settings › Transcription.",
        );
      }
      const words = SAMPLE_TEXT.split(" ");
      const step = 3_000 / words.length;
      return new Promise((resolve) => {
        words.forEach((_, i) => {
          timers.later(TEST_FIRST_WORDS_MS + i * step, () =>
            emit({ type: "transcription_test_progress", text: words.slice(0, i + 1).join(" ") }),
          );
        });
        timers.later(TEST_FIRST_WORDS_MS + words.length * step, () =>
          resolve({
            engine,
            text: SAMPLE_TEXT,
            expected: SAMPLE_TEXT,
            first_words_ms: TEST_FIRST_WORDS_MS,
            took_ms: Math.round(TEST_FIRST_WORDS_MS + words.length * step),
          }),
        );
      });
    },

    cancelSttModelDownload(modelId: string): null {
      onDownloaded.delete(modelId);
      const handle = downloads.get(modelId);
      if (!handle) return null;
      clearInterval(handle);
      downloads.delete(modelId);
      emit({
        type: "model_download",
        progress: {
          model_id: modelId,
          downloaded_bytes: null,
          total_bytes: null,
          done: false,
          error: "Download cancelled.",
        },
      });
      return null;
    },

    deleteSttModel(modelId: string): null {
      const voice = state.speakerModels.find((m) => m.id === modelId);
      if (voice) {
        if (!voice.removable) throw appError("invalid", "Cilica needs this voice model.");
        if (state.settings.transcription.speaker_model === modelId) {
          throw appError(
            "invalid",
            "That model is in use. Pick another model first, then delete this one.",
          );
        }
        voice.downloaded = false;
        return null;
      }
      const model = state.sttModels.find((m) => m.id === modelId);
      if (!model) throw notFound("model");
      if (state.settings.transcription.model_id === modelId) {
        throw appError(
          "invalid",
          "That model is in use. Pick another model first, then delete this one.",
        );
      }
      model.downloaded = false;
      return null;
    },

    // ── Transcripts and speakers ──

    getTranscript(noteId: string): Transcript {
      requireNote(state, noteId);
      return (
        state.transcripts.get(noteId) ?? {
          note_id: noteId,
          speakers: [],
          segments: [],
          speaker_detection: null,
          duration_ms: null,
          has_audio: false,
          timed: true,
          quotes: [],
        }
      );
    },

    /** The preview has no audio files: a `mock:` source plays as a silent clock. */
    getAudioPath(noteId: string): string | null {
      requireNote(state, noteId);
      return state.transcripts.get(noteId)?.has_audio ? `mock:audio/${noteId}` : null;
    },

    renameSpeaker(speakerId: string, label: string): Speaker {
      const speaker = findSpeaker(speakerId);
      const trimmed = label.trim();
      if (!trimmed) throw appError("invalid", "Give the speaker a name.");
      speaker.label = trimmed;
      return speaker;
    },

    linkSpeaker(speakerId: string, personId: string | null): Speaker {
      const speaker = findSpeaker(speakerId);
      if (personId === null) {
        speaker.person_id = null;
        speaker.is_self = false;
        return speaker;
      }
      const person = requirePerson(personId);
      speaker.person_id = person.id;
      speaker.is_self = person.is_self;
      speaker.label = person.name;
      speaker.color_index = person.color_index;
      person.sample_count += 1;
      // Someone else in this meeting is already them: one speaker now.
      const same = state.transcripts
        .get(speaker.note_id)
        ?.speakers.find(
          (x) =>
            x.id !== speaker.id && (x.person_id === person.id || (person.is_self && x.is_self)),
        );
      return same ? foldSpeaker(speaker, same) : speaker;
    },

    mergeSpeakers(from: string, into: string): Speaker {
      return foldSpeaker(findSpeaker(from), findSpeaker(into));
    },

    /** The store's `move_words`: split each line at the selection and move the middle piece. */
    moveWords(noteId: string, from: WordPoint, to: WordPoint, target: WordsTarget): WordsMoved {
      requireNote(state, noteId);
      const transcript = state.transcripts.get(noteId);
      if (!transcript) throw notFound("note");
      if (state.recording.note_id === noteId && state.recording.phase !== "idle") {
        throw appError(
          "invalid",
          "Cilica is still working on this meeting. Try again once the recording is done.",
        );
      }
      const speakerFor = (person: Person): Speaker => {
        const here = transcript.speakers.find(
          (s) => s.person_id === person.id || (person.is_self && s.is_self),
        );
        if (here) return here;
        const speaker: Speaker = {
          id: newId("spk"),
          note_id: noteId,
          label: person.name,
          person_id: person.id,
          color_index: person.color_index,
          is_self: person.is_self,
        };
        transcript.speakers.push(speaker);
        return speaker;
      };
      let speaker: Speaker;
      if (target.type === "speaker") speaker = findSpeaker(target.speaker_id);
      else if (target.type === "person") speaker = speakerFor(requirePerson(target.person_id));
      else {
        const name = target.name.trim();
        if (!name) throw appError("invalid", "They need a name. Type one and try again.");
        if (target.type === "new_person") {
          const person: Person = {
            id: newId("person"),
            name,
            color_index: (state.people.length % 8) + 1,
            sample_count: 0,
            meeting_count: 1,
            created_at: iso(),
            is_self: false,
            last_met: null,
          };
          state.people.push(person);
          speaker = speakerFor(person);
        } else {
          const used = new Set(transcript.speakers.map((s) => s.color_index));
          speaker = {
            id: newId("spk"),
            note_id: noteId,
            label: name,
            person_id: null,
            color_index: [1, 2, 3, 4, 5, 6, 7, 8].find((c) => !used.has(c)) ?? 8,
            is_self: false,
          };
          transcript.speakers.push(speaker);
        }
      }
      let first = transcript.segments.findIndex((g) => g.id === from.segment_id);
      let last = transcript.segments.findIndex((g) => g.id === to.segment_id);
      if (first < 0 || last < 0) {
        throw appError(
          "invalid",
          "Those words aren't in this transcript any more. Select them again.",
        );
      }
      let [a0, b0] = [from.word, to.word];
      if (first > last) [first, last, a0, b0] = [last, first, b0, a0];
      const moved: MovedLine[] = [];
      const out: Segment[] = [];
      transcript.segments.forEach((g, i) => {
        const words = g.text.split(/\s+/).filter(Boolean);
        const a = i === first ? a0 : 0;
        const b = Math.min(i === last ? b0 : words.length - 1, words.length - 1);
        if (i < first || i > last || a > b || g.speaker_id === speaker.id) {
          out.push(g);
          return;
        }
        const parts = [
          { text: words.slice(0, a).join(" "), moved: false },
          { text: words.slice(a, b + 1).join(" "), moved: true },
          { text: words.slice(b + 1).join(" "), moved: false },
        ].filter((p) => p.text);
        const total = parts.reduce((n, p) => n + p.text.length + 1, 0);
        let chars = 0;
        parts.forEach((p, k) => {
          const at = (n: number) => g.start_ms + Math.floor(((g.end_ms - g.start_ms) * n) / total);
          const start = at(chars);
          chars += p.text.length + 1;
          const piece: Segment = {
            ...g,
            id: k === 0 ? g.id : newId("seg"),
            text: p.text,
            start_ms: start,
            end_ms: k === parts.length - 1 ? g.end_ms : at(chars),
            speaker_id: p.moved ? speaker.id : g.speaker_id,
          };
          out.push(piece);
          if (p.moved) moved.push({ segment_id: piece.id, previous_speaker_id: g.speaker_id });
        });
      });
      transcript.segments = out;
      // Learning a voice needs a confirmed person and two seconds of speech.
      const learnt =
        Boolean(speaker.person_id) &&
        moved.some((m) => {
          const g = out.find((x) => x.id === m.segment_id);
          return g ? g.end_ms - g.start_ms >= 2000 : false;
        });
      return { speaker, moved, learnt };
    },

    restoreMovedWords(
      noteId: string,
      lines: { segment_id: string; previous_speaker_id?: string | null }[],
    ): null {
      const transcript = state.transcripts.get(noteId);
      if (!transcript) throw notFound("note");
      const back = new Map(lines.map((l) => [l.segment_id, l.previous_speaker_id ?? null]));
      transcript.segments = transcript.segments.map((g) =>
        back.has(g.id) ? { ...g, speaker_id: back.get(g.id) ?? null } : g,
      );
      return null;
    },

    saveSpeakerAsPerson(speakerId: string, name: string): Person {
      const speaker = findSpeaker(speakerId);
      const trimmed = name.trim();
      if (!trimmed) throw appError("invalid", "Give the person a name.");
      const person: Person = {
        id: newId("person"),
        name: trimmed,
        color_index: speaker.color_index,
        sample_count: 1,
        meeting_count: 1,
        created_at: iso(),
        is_self: false,
        last_met: null,
      };
      state.people.push(person);
      speaker.person_id = person.id;
      speaker.label = person.name;
      return person;
    },

    listSpeakerSuggestions(noteId: string): SpeakerSuggestion[] {
      requireNote(state, noteId);
      const transcript = state.transcripts.get(noteId);
      if (!transcript) return [];
      if (state.recording.note_id === noteId && state.recording.phase !== "idle") return [];
      const linked = new Set(transcript.speakers.map((s) => s.person_id).filter(Boolean));
      const speaker = transcript.speakers.find(
        (s) => !s.is_self && !s.person_id && /^(speaker|person) \d+$/i.test(s.label),
      );
      // You are the mic speaker (linked to You), so never suggested for anyone else.
      const person = state.people.find((p) => !linked.has(p.id) && !p.is_self);
      if (!speaker || !person) return [];
      return [
        {
          speaker_id: speaker.id,
          person_id: person.id,
          person_name: person.name,
          similarity: 0.82,
        },
      ];
    },

    // ── Saved people ──

    listPeople(): Person[] {
      return state.people
        .map(withMeetings)
        .sort((a, b) => Number(b.is_self) - Number(a.is_self) || a.name.localeCompare(b.name));
    },

    renamePerson(personId: string, name: string): Person {
      const person = requirePerson(personId);
      const trimmed = name.trim();
      if (!trimmed) throw appError("invalid", "Give the person a name.");
      person.name = trimmed;
      for (const s of allSpeakers()) if (s.person_id === personId) s.label = trimmed;
      return person;
    },

    setPersonColor(personId: string, colorIndex: number): Person {
      const person = requirePerson(personId);
      if (!Number.isInteger(colorIndex) || colorIndex < 1 || colorIndex > 8) {
        throw appError("invalid", "Pick one of the eight speaker colours.");
      }
      person.color_index = colorIndex;
      for (const s of allSpeakers()) if (s.person_id === personId) s.color_index = colorIndex;
      return person;
    },

    mergePeople(sourceId: string, targetId: string): Person {
      if (sourceId === targetId) throw appError("invalid", "Pick two different people to merge.");
      const source = requirePerson(sourceId);
      if (source.is_self) {
        throw appError("invalid", "You are always kept. Merge the other person into You instead.");
      }
      const target = requirePerson(targetId);
      target.sample_count += source.sample_count;
      target.meeting_count += source.meeting_count;
      for (const s of allSpeakers()) {
        if (s.person_id === sourceId) {
          s.person_id = targetId;
          s.label = target.name;
          s.color_index = target.color_index;
        }
      }
      state.people = state.people.filter((p) => p.id !== sourceId);
      return target;
    },

    deletePerson(personId: string): null {
      if (requirePerson(personId).is_self) {
        throw appError(
          "invalid",
          "You are always kept. To start your voice afresh, choose Forget voice.",
        );
      }
      for (const s of allSpeakers()) if (s.person_id === personId) s.person_id = null;
      state.people = state.people.filter((p) => p.id !== personId);
      return null;
    },

    forgetPersonVoice(personId: string): Person {
      const person = requirePerson(personId);
      person.sample_count = 0;
      removedSamples.delete(personId);
      return person;
    },

    getPersonVoice(personId: string): PersonVoice {
      const person = withMeetings(requirePerson(personId));
      return mockPersonVoice(person, new Date(), removedSamples.get(personId), meetingsOf(person));
    },

    listPersonMeetings(personId: string): PersonMeeting[] {
      return meetingsOf(requirePerson(personId));
    },

    removeVoiceSample(sampleId: string): Person {
      const person = state.people.find((p) =>
        mockPersonVoice(p, new Date(), removedSamples.get(p.id), meetingsOf(p)).shape?.samples.some(
          (s) => s.id === sampleId,
        ),
      );
      if (!person) throw appError("not_found", "That voice sample was not found.");
      const removed = removedSamples.get(person.id) ?? new Set<string>();
      removed.add(sampleId);
      removedSamples.set(person.id, removed);
      person.sample_count = Math.max(0, person.sample_count - 1);
      return person;
    },

    forgetAllVoices(): Person[] {
      for (const p of state.people) p.sample_count = 0;
      removedSamples.clear();
      return state.people
        .map(withMeetings)
        .sort((a, b) => Number(b.is_self) - Number(a.is_self) || a.name.localeCompare(b.name));
    },

    /** Test helper: stop every timer. */
    dispose(): void {
      timers.clear();
      for (const handle of downloads.values()) clearInterval(handle);
      downloads.clear();
    },
  };

  /** Drive meeting detection by hand (dev console, tests). */
  const simulate = {
    meetingDetected(appName = "Zoom") {
      const meeting = { app_name: appName, app_id: null };
      emit({ type: "meeting_detected", meeting });
      if (state.recording.phase === "recording") {
        // As in the backend: the meeting joins this recording and calls off a pending auto-stop.
        if (autoStopTimer) timers.stop(autoStopTimer);
        autoStopTimer = null;
        setRecording({ meeting_live: appName, auto_stop_at: null });
        return;
      }
      if (
        state.settings.recording.detect_mode === "auto_start" &&
        state.recording.phase === "idle"
      ) {
        commands.startRecording({ note_id: null, meeting_app: appName, trigger: "detected" });
        return;
      }
      emit({
        type: "toast",
        toast: {
          kind: "action",
          title: `${appName} meeting detected`,
          description: "Record it to get notes when it ends.",
          action_label: "Record",
          action: { type: "start_recording", meeting_app: appName },
        },
      });
    },
    meetingEnded() {
      scheduleAutoStop();
    },
  };

  return { ...commands, simulate };
}
