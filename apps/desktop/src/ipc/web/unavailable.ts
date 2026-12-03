/**
 * What a browser can't do: recording and transcription, local models, Cilica's assistant (it
 * runs on a computer, with its tools on local notes), imports from other apps, files, the tray
 * and updates. The UI hides these (`app/platform.ts`); in case something still asks, reads answer
 * with nothing to show, and every other command says plainly that it isn't available here.
 */
import type { Commands, RecordingState } from "@/ipc/types";

/** The message for anything the browser can't do. */
export const UNAVAILABLE_HERE =
  "That isn't available in the browser. Open Cilica on your computer to use it.";

/** Each command as a function returning its value. */
type Impl = {
  [K in keyof Commands]: (...args: Parameters<Commands[K]>) => Awaited<ReturnType<Commands[K]>>;
};

/** A recording that isn't happening. */
const IDLE: RecordingState = {
  phase: "idle",
  note_id: null,
  meeting_app: null,
  started_at: null,
  auto_stop_at: null,
  live_speakers: false,
  paused_at: null,
  paused_ms: 0,
  meeting_live: null,
};

/** Reads that answer "nothing here" in the browser, so shared hooks keep working quietly. */
export function unavailableCommands(): Partial<Impl> {
  return {
    getRecordingState: () => IDLE,
    listInputDevices: () => [],
    listSttModels: () => [],
    listSpeakerModels: () => [],
    listLocalModels: () => [],
    listPeople: () => [],
    listThreads: () => [],
    searchThreads: () => [],
    getPromptChips: () => [],
    getWeekLine: () => null,
    listProposals: () => [],
    listAiActions: () => [],
    listTasks: () => [],
    listTaskRuns: () => [],
    listSwearWords: () => [],
    nearWords: () => [],
    checkForUpdate: () => null,
    getAiModels: () => [],
    listAchievements: () => [],
    // Note summaries are written on a computer: leaving a note here asks for none
    noteLeft: () => null,
    getSynonyms: () => ({ word: "", groups: [] }),
    imageTextStatus: () => ({
      supported: false,
      enabled: false,
      done: 0,
      total: 0,
      running: false,
      paused: false,
    }),
  };
}
