/**
 * TanStack Query keys, one family per data scope. `data_changed` events from the backend map
 * a `DataScope` to the keys to invalidate (`keysForScope`).
 */
import type { QueryKey } from "@tanstack/react-query";
import type { DataScope } from "@/ipc/types";

export const qk = {
  notes: ["notes"] as const,
  note: (id: string) => ["note", id] as const,
  notePrefix: ["note"] as const,
  categories: ["categories"] as const,
  trash: ["trash"] as const,
  versions: (noteId: string) => ["versions", noteId] as const,
  versionsPrefix: ["versions"] as const,
  noteAbout: (noteId: string) => ["note_about", noteId] as const,
  noteAboutPrefix: ["note_about"] as const,
  search: (query: string) => ["search", query] as const,
  searchPrefix: ["search"] as const,
  nearWords: (query: string) => ["search", "near", query] as const,
  findNotes: (key: string) => ["search", "find", key] as const,
  searchFacets: ["search", "facets"] as const,
  searchThreads: (query: string) => ["search", "threads", query] as const,
  settings: ["settings"] as const,
  appInfo: ["appInfo"] as const,
  account: ["account"] as const,
  encryption: ["account", "encryption"] as const,
  devices: ["account", "devices"] as const,
  passkeys: ["account", "passkeys"] as const,
  deviceApprovals: ["account", "device_approvals"] as const,
  sync: ["account", "sync"] as const,
  syncOverview: ["account", "sync", "overview"] as const,
  imageText: ["image_text"] as const,
  recording: ["recording"] as const,
  transcript: (noteId: string) => ["transcript", noteId] as const,
  transcriptPrefix: ["transcript"] as const,
  people: ["people"] as const,
  /** Under `people`, so whatever refreshes people refreshes their voices too. */
  personVoice: (personId: string) => ["people", "voice", personId] as const,
  personMeetings: (personId: string) => ["people", "meetings", personId] as const,
  tasks: ["tasks"] as const,
  proposals: ["proposals"] as const,
  aiActions: ["ai_actions"] as const,
  threads: ["threads"] as const,
  threadMessages: (threadId: string) => ["thread_messages", threadId] as const,
  threadMessagesPrefix: ["thread_messages"] as const,
  proposal: (id: string) => ["proposals", id] as const,
  promptChips: (key: string) => ["prompt_chips", key] as const,
  followUps: (threadId: string, turnId: string) => ["follow-ups", threadId, turnId] as const,
  promptChipsPrefix: ["prompt_chips"] as const,
  aiModels: ["ai_models"] as const,
  gistStatus: ["gist_status"] as const,
  claudeCode: ["claude_code"] as const,
  taskRuns: (taskId: string) => ["tasks", "runs", taskId] as const,
  taskRun: (runId: string) => ["tasks", "run", runId] as const,
  /** How the server stands on tasks it runs; under `tasks` so task changes refresh it. */
  remoteTasks: ["tasks", "remote"] as const,
  speakerSuggestions: (noteId: string) => ["speaker_suggestions", noteId] as const,
  speakerSuggestionsPrefix: ["speaker_suggestions"] as const,
  audioPath: (noteId: string) => ["audio_path", noteId] as const,
  audioPathPrefix: ["audio_path"] as const,
  sttModels: ["stt_models"] as const,
  speakerModels: ["speaker_models"] as const,
  hardwareProfile: ["hardware_profile"] as const,
  sttProviderStatus: (engine: string) => ["stt_provider_status", engine] as const,
  sttProviderStatusPrefix: ["stt_provider_status"] as const,
  localModels: ["local_models"] as const,
  ollamaStatus: ["ollama_status"] as const,
  permissions: ["permissions"] as const,
  inputDevices: ["input_devices"] as const,
  homeGlance: ["home_glance"] as const,
  swearJar: ["swear_jar"] as const,
  swearWords: ["swear_words"] as const,
  achievements: ["achievements"] as const,
  transcriptionTotals: ["transcription_totals"] as const,
  links: ["links"] as const,
  linkGraph: (focus: string | null, depth: number) =>
    ["links", "graph", focus ?? "all", depth] as const,
  backlinks: (noteId: string) => ["links", "backlinks", noteId] as const,
  linkSuggestions: (noteId: string) => ["links", "suggestions", noteId] as const,
  /** Everything about sharing: one note's share dialog, and Shared with me. */
  sharingPrefix: ["sharing"] as const,
  sharing: (noteId: string) => ["sharing", "note", noteId] as const,
  sharedWithMe: ["sharing", "shared_with_me"] as const,
  /** People in your organisations matching what's typed in the share panel. */
  peopleSearch: (query: string) => ["sharing", "people", query] as const,
  imports: ["imports"] as const,
  importDetect: (provider: string) => ["imports", "detect", provider] as const,
  importDetectAll: ["imports", "detect_all"] as const,
};

/** The query keys a `data_changed` scope invalidates; `noteId` narrows per-note keys. */
export function keysForScope(scope: DataScope, noteId?: string | null): QueryKey[] {
  switch (scope) {
    case "notes":
      return [
        qk.notes,
        noteId ? qk.note(noteId) : qk.notePrefix,
        qk.searchPrefix,
        qk.homeGlance,
        qk.links,
        noteId ? qk.noteAbout(noteId) : qk.noteAboutPrefix,
      ];
    case "gists":
      return [qk.notes, qk.gistStatus];
    case "categories":
      return [qk.categories, qk.notes];
    case "trash":
      return [qk.trash, qk.links];
    case "versions":
      return [
        noteId ? qk.versions(noteId) : qk.versionsPrefix,
        noteId ? qk.noteAbout(noteId) : qk.noteAboutPrefix,
      ];
    case "transcript":
      // The audio file appears after Stop and goes once retention removes it.
      return [
        noteId ? qk.transcript(noteId) : qk.transcriptPrefix,
        noteId ? qk.speakerSuggestions(noteId) : qk.speakerSuggestionsPrefix,
        noteId ? qk.audioPath(noteId) : qk.audioPathPrefix,
        qk.searchPrefix,
        qk.homeGlance,
        // People heard in a meeting join it in the graph.
        qk.links,
        noteId ? qk.noteAbout(noteId) : qk.noteAboutPrefix,
      ];
    case "people":
      // A person's name or colour shows on every transcript speaker linked to them.
      return [qk.people, qk.transcriptPrefix, qk.speakerSuggestionsPrefix, qk.homeGlance, qk.links];
    case "tasks":
      // Task runs and reports live under the same prefix.
      return [qk.tasks];
    case "proposals":
      return [qk.proposals, qk.tasks];
    case "ai_actions":
      return [qk.aiActions];
    case "threads":
      return [qk.threads];
    case "swear_jar":
      return [qk.swearJar, qk.homeGlance];
    case "imports":
      return [qk.imports];
  }
}
