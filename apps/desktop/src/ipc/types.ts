/**
 * Tidy names for the generated IPC types.
 *
 * tauri-specta splits structs with optional fields into `X_Serialize` (what Rust sends, every
 * field present) and `X_Deserialize` (what Rust accepts, optional fields may be omitted).
 * Features import the names below: data coming from the backend uses the Serialize shape,
 * arguments going to it use the Deserialize shape.
 */
import type {
  AboutSilence,
  AboutSpeaker,
  AboutTurn,
  AccountDetails_Serialize,
  AccountPasskey_Serialize,
  AccountStatus_Serialize,
  AccountUsage,
  Achievement_Serialize,
  AddedPerson_Serialize,
  AiAction_Serialize,
  AiModel_Serialize,
  AiModelStatus_Serialize,
  AiSettings_Serialize,
  AppEvent_Serialize,
  AppearanceSettings_Serialize,
  AssistantEvent_Serialize,
  Backlinks,
  BiggestDay,
  BrowserSignIn_Serialize,
  Category_Serialize,
  CategoryColor,
  ChangedOwnerKeys,
  ChatMention_Serialize,
  ClaudeCodeStatus_Serialize,
  CloudSttSettings_Serialize,
  commands,
  EncryptionStatus_Serialize,
  Entitlements_Serialize,
  GatewayModel_Serialize,
  GistStatus_Serialize,
  GraphNode_Serialize,
  GrowthChange,
  GrowthPoint,
  HomeFace_Serialize,
  HomeGlance_Serialize,
  ImageTextStatus,
  ImportDetection_Serialize,
  ImportInput_Deserialize,
  ImportKeyStatus_Serialize,
  ImportPreview_Serialize,
  ImportProgress_Serialize,
  ImportRun_Serialize,
  LinkGraph_Serialize,
  MeetingAbout_Serialize,
  MeetingDetected_Serialize,
  Message_Serialize,
  MessagePart_Serialize,
  ModelDownloadProgress_Serialize,
  MovedLine_Serialize,
  NearWord_Serialize,
  NoAccount,
  Note_Serialize,
  NoteAbout_Serialize,
  NoteBodySaved_Serialize,
  NoteQuery_Deserialize,
  NoteSharing_Serialize,
  NoteSummary_Serialize,
  NoteVersion_Serialize,
  OllamaStatus_Serialize,
  OperatorLinks_Serialize,
  Overheard_Serialize,
  Pace_Serialize,
  PasskeyAdding_Serialize,
  PasswordSignIn_Serialize,
  Person_Serialize,
  PersonMeeting_Serialize,
  PersonSuggestion,
  PersonVoice_Serialize,
  PlanQuotas_Serialize,
  Proposal_Serialize,
  ProposalKind_Serialize,
  RecordingSettings_Serialize,
  RecordingState_Serialize,
  RemoteTaskInfo_Serialize,
  RemoteTasksInfo_Serialize,
  RewrittenLine,
  SavedImage,
  SearchHit_Serialize,
  Segment_Serialize,
  ServerInfo_Serialize,
  Settings_Deserialize,
  Settings_Serialize,
  SharedNote_Serialize,
  ShareInvite,
  SharePerson_Serialize,
  SharingOffer_Serialize,
  Silence_Serialize,
  SoundSettings_Serialize,
  Speaker_Serialize,
  StartRecordingOptions_Deserialize,
  SttProviderStatus_Serialize,
  SwearJar_Serialize,
  SwearJarSettings_Serialize,
  SwearPerson_Serialize,
  SyncOverview_Serialize,
  SyncProblem,
  SyncStatus_Serialize,
  TabSettings_Serialize,
  TalkShare_Serialize,
  TalkSlice_Serialize,
  Task_Serialize,
  TaskRun_Serialize,
  TaskRunDetail_Serialize,
  TaskRunner_Serialize,
  ToastAction_Serialize,
  ToastRequest_Serialize,
  Transcript_Serialize,
  TranscriptionSettings_Serialize,
  TranscriptionTest_Serialize,
  TurnOptions_Deserialize,
  UpdateInfo_Serialize,
  UpdateSettings_Serialize,
  ViewContext_Deserialize,
  WordPoint,
  WordsMoved_Serialize,
  WordsTarget,
  WrittenAbout_Serialize,
} from "./bindings";

export type {
  AccountDevice,
  AchievementGroup,
  AchievementId,
  AchievementLadder,
  AiActionStatus,
  AiChoice,
  AppError,
  AppInfo,
  AssistantImageSupport,
  AudioChannel,
  AudioDevice,
  AudioLevels,
  Author,
  ChatMentionKind,
  ColorScheme,
  DataScope,
  DateField,
  DetectedLocation,
  DetectMode,
  EntitlementState,
  ErrorCode,
  GatewayProtocol,
  GraphEdge,
  GraphEdgeKind,
  GraphNodeKind,
  Hands,
  HapticKind,
  HardwareProfile,
  ImportCategoryMode,
  ImportFidelity,
  ImportOptions,
  ImportPhase,
  ImportRunStatus,
  ImportSample,
  LinkAccess,
  LinkReason,
  LinkSuggestion,
  LocalLlmModel,
  Mention,
  ModelUse,
  NoteFont,
  NoteKind,
  NoteLine,
  NotePanel,
  NoteRef,
  PermissionKind,
  PermissionStatus,
  Permissions,
  PlanRef,
  PromptChip,
  ProposalSource,
  ProposalStatus,
  ProviderKind,
  Quote,
  ReadySound,
  RecordingPhase,
  RecordingTrigger,
  RecoveryKey,
  RelayTransport,
  Role,
  SearchFacets,
  SearchSource,
  ServerAccount,
  ServerConnection,
  ServerFeature,
  ShareRole,
  SignInMethods,
  SignUpPolicy,
  SpeakerCount,
  SpeakerDetection,
  SpeakerModel,
  SpeakerSource,
  SpeakerSuggestion,
  SttEngine,
  SttModel,
  SwearCount,
  SwearWeek,
  SwearWord,
  SynonymGroup,
  Synonyms,
  TaskDraft,
  TaskRunStatus,
  TaskSchedule,
  TaskScope,
  ThemeMode,
  Thread,
  ThreadHit,
  TimeOfDay,
  ToastKind,
  ToolTier,
  TranscriptionService,
  TranscriptionTotals,
  TrashScope,
  TurnEnd,
  TurnFile,
  TurnImage,
  UnsupportedItem,
  WritingHours,
} from "./bindings";

/** The full command surface. The mock implements exactly this shape. */
export type Commands = typeof commands;

export type Note = Note_Serialize;
export type NoteBodySaved = NoteBodySaved_Serialize;
export type LinkGraph = LinkGraph_Serialize;
export type GraphNode = GraphNode_Serialize;
export type Category = Category_Serialize;
export type { Backlinks, CategoryColor, ImageTextStatus, SavedImage };
export type NoteSummary = NoteSummary_Serialize;
export type NoteVersion = NoteVersion_Serialize;
/** About this note: what a note's history says about it. */
export type NoteAbout = NoteAbout_Serialize;
export type WrittenAbout = WrittenAbout_Serialize;
export type MeetingAbout = MeetingAbout_Serialize;
export type {
  AboutSilence,
  AboutSpeaker,
  AboutTurn,
  BiggestDay,
  GrowthChange,
  GrowthPoint,
  RewrittenLine,
};
export type SearchHit = SearchHit_Serialize;
/** A structured search, as `findNotes` accepts it. */
export type NoteQuery = NoteQuery_Deserialize;

export type Settings = Settings_Serialize;
/** What `updateSettings` accepts: every section optional. */
export type SettingsInput = Settings_Deserialize;
export type AppearanceSettings = AppearanceSettings_Serialize;
export type RecordingSettings = RecordingSettings_Serialize;
export type TranscriptionSettings = TranscriptionSettings_Serialize;
export type CloudSttSettings = CloudSttSettings_Serialize;
export type SttProviderStatus = SttProviderStatus_Serialize;
export type TranscriptionTest = TranscriptionTest_Serialize;
export type AiSettings = AiSettings_Serialize;
export type SoundSettings = SoundSettings_Serialize;
export type SwearJarSettings = SwearJarSettings_Serialize;
export type TabSettings = TabSettings_Serialize;
export type UpdateSettings = UpdateSettings_Serialize;
export type UpdateInfo = UpdateInfo_Serialize;

export type RecordingState = RecordingState_Serialize;
export type StartRecordingOptions = StartRecordingOptions_Deserialize;
export type Transcript = Transcript_Serialize;
export type HomeGlance = HomeGlance_Serialize;
/** A kept face as Rust sends it; an old "word" is read as "tics" on the way in. */
export type HomeFace = HomeFace_Serialize;
export type Overheard = Overheard_Serialize;
export type NearWord = NearWord_Serialize;
export type TalkShare = TalkShare_Serialize;
export type TalkSlice = TalkSlice_Serialize;
export type Pace = Pace_Serialize;
export type Silence = Silence_Serialize;
export type SwearJar = SwearJar_Serialize;
export type Achievement = Achievement_Serialize;
export type SwearPerson = SwearPerson_Serialize;
export type Segment = Segment_Serialize;
export type Speaker = Speaker_Serialize;
export type MovedLine = MovedLine_Serialize;
export type WordsMoved = WordsMoved_Serialize;
export type { WordPoint, WordsTarget };
export type Person = Person_Serialize;
export type PersonMeeting = PersonMeeting_Serialize;
export type PersonVoice = PersonVoice_Serialize;
export type VoiceShape = NonNullable<PersonVoice["shape"]>;
export type VoiceSampleShape = VoiceShape["samples"][number];
export type MeetingDetected = MeetingDetected_Serialize;
export type ModelDownloadProgress = ModelDownloadProgress_Serialize;

export type Message = Message_Serialize;
export type MessagePart = MessagePart_Serialize;
export type AiAction = AiAction_Serialize;
export type Proposal = Proposal_Serialize;
export type ProposalKind = ProposalKind_Serialize;
export type AiModel = AiModel_Serialize;
export type AiModelStatus = AiModelStatus_Serialize;
export type GistStatus = GistStatus_Serialize;
export type ClaudeCodeStatus = ClaudeCodeStatus_Serialize;
export type OllamaStatus = OllamaStatus_Serialize;
export type AssistantEvent = AssistantEvent_Serialize;
export type ViewContext = ViewContext_Deserialize;
export type TurnOptions = TurnOptions_Deserialize;
/** Something already in Cilica that a message points at (`@`). */
export type ChatMention = ChatMention_Serialize;

export type Task = Task_Serialize;
export type TaskRun = TaskRun_Serialize;
export type TaskRunner = TaskRunner_Serialize;
export type TaskRunDetail = TaskRunDetail_Serialize;
export type RemoteTasksInfo = RemoteTasksInfo_Serialize;
export type RemoteTaskInfo = RemoteTaskInfo_Serialize;

export type ImportDetection = ImportDetection_Serialize;
export type ImportInput = ImportInput_Deserialize;
export type ImportKeyStatus = ImportKeyStatus_Serialize;
export type ImportPreview = ImportPreview_Serialize;
export type ImportProgress = ImportProgress_Serialize;
export type ImportRun = ImportRun_Serialize;

export type AccountStatus = AccountStatus_Serialize;
export type AccountDetails = AccountDetails_Serialize;
export type ServerInfo = ServerInfo_Serialize;
export type OperatorLinks = OperatorLinks_Serialize;
export type Entitlements = Entitlements_Serialize;
export type PlanQuotas = PlanQuotas_Serialize;
export type BrowserSignIn = BrowserSignIn_Serialize;
export type EncryptionStatus = EncryptionStatus_Serialize;
export type PasswordSignIn = PasswordSignIn_Serialize;
export type AccountPasskey = AccountPasskey_Serialize;
export type PasskeyAdding = PasskeyAdding_Serialize;
export type SyncStatus = SyncStatus_Serialize;
export type SyncOverview = SyncOverview_Serialize;
export type { SyncProblem };
export type GatewayModel = GatewayModel_Serialize;
export type { AccountUsage };

export type NoteSharing = NoteSharing_Serialize;
export type SharePerson = SharePerson_Serialize;
export type SharingOffer = SharingOffer_Serialize;
export type SharedNote = SharedNote_Serialize;
export type { ChangedOwnerKeys, NoAccount, PersonSuggestion, ShareInvite };
export type AddedPerson = AddedPerson_Serialize;

export type ToastRequest = ToastRequest_Serialize;
export type ToastAction = ToastAction_Serialize;

/** The single backend → UI event, as the UI receives it. */
export type BackendEvent = AppEvent_Serialize;
export type BackendEventType = BackendEvent["type"];
/** Narrow a backend event by its `type`. */
export type BackendEventOf<T extends BackendEventType> = Extract<BackendEvent, { type: T }>;
