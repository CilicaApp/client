/** The mock's in-memory state and the event fan-out every module shares. */
import type {
  AiAction,
  BackendEvent,
  Category,
  Message,
  Note,
  NoteVersion,
  Permissions,
  Person,
  Proposal,
  RecordingState,
  Settings,
  SpeakerModel,
  SttModel,
  Task,
  TaskRun,
  Thread,
  Transcript,
} from "@/ipc/types";

export interface MockState {
  /** Every note, including the ones in Trash (`deleted_at` set). */
  notes: Map<string, Note>;
  categories: Map<string, Category>;
  versions: NoteVersion[];
  /** By note id. Notes without an entry have no transcript. */
  transcripts: Map<string, Transcript>;
  people: Person[];
  settings: Settings;
  threads: Thread[];
  messages: Message[];
  proposals: Proposal[];
  aiActions: AiAction[];
  /** For undone note edits: the body before and after Cilica's change (the real store keeps
   *  this in `ai_actions.undo_json`, which the UI type does not carry). */
  undoBodies: Map<string, { note_id: string; before_md: string; after_md: string }>;
  /** Recordings older than the seed's notes, so Home's overtime has a usual length to beat. */
  pastMeetings: { id: string; title: string; held_at: string; duration_ms: number }[];
  /** Swears typed into notes (the real store's `swear_coins`), word kept as its root. */
  swearCoins: { id: string; note_id: string | null; word: string; at: string }[];
  /** When the swear jar was last emptied by hand. */
  swearEmptied: string | null;
  /** Stored without `last_run` / `pending_count`; those are derived on read. */
  tasks: Task[];
  taskRuns: TaskRun[];
  sttModels: SttModel[];
  speakerModels: SpeakerModel[];
  permissions: Permissions;
  /** Keychain accounts with a key (see `keyAccount`). The key itself is never kept. */
  providerKeys: string[];
  /** The last 4 characters of each saved key, by account, as the app shows them. */
  keyHints: Record<string, string>;
  recording: RecordingState;
}

/** What every mock module receives: the state, a way to emit events, and a timer registry. */
export interface MockContext {
  state: MockState;
  emit(event: BackendEvent): void;
}

export function defaultSttModels(): SttModel[] {
  return [
    {
      id: "base",
      name: "Base",
      description: "Small and quick. Good for older or slower computers.",
      size_mb: 148,
      multilingual: true,
      recommended: false,
      downloaded: false,
    },
    {
      id: "small",
      name: "Small",
      description: "Better accuracy than Base at a moderate size.",
      size_mb: 488,
      multilingual: true,
      recommended: false,
      downloaded: true,
    },
    {
      id: "large-v3-turbo-q5_0",
      name: "Large v3 Turbo",
      description: "Most accurate, in many languages. Needs Apple silicon or a recent PC.",
      size_mb: 574,
      multilingual: true,
      recommended: true,
      downloaded: false,
    },
  ];
}

/** Voice models for telling speakers apart, as `crates/stt` lists them. */
export function defaultSpeakerModels(): SpeakerModel[] {
  return [
    {
      id: "campplus",
      name: "CAM++",
      description: "Light and quick. Tells most voices apart on any computer.",
      size_mb: 29,
      recommended: true,
      downloaded: true,
      removable: false,
    },
  ];
}

export function idleRecording(): RecordingState {
  return {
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
}
