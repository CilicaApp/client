/**
 * The in-memory backend used outside Tauri (`bun run dev:web`, vitest).
 *
 * It implements every command in bindings.ts against stateful seed data and emits the same
 * backend events the Rust side does. See README-style notes at the top of each module:
 * notes.ts (notes, categories, versions, Trash, search, settings), recording.ts, assistant.ts, tasks.ts,
 * sharing.ts (the share dialog, Shared with me, a pretend collaborator in shared notes).
 */
import { setGistSource } from "@/ipc/local/notes";
import type { BackendEvent, Commands } from "@/ipc/types";
import { aboutCommands } from "./about";
import { accountCommands } from "./account";
import { achievementCommands } from "./achievements";
import { assistantCommands } from "./assistant";
import { attachmentsCommands } from "./attachments";
import { encryptionCommands } from "./encryption";
import { gistCommands, gistOf, resetGists, seedGists } from "./gists";
import { homeCommands } from "./home";
import { importsCommands } from "./imports";
import { linksCommands } from "./links";
import { nearCommands } from "./near";
import { noteDocCommands } from "./notedocs";
import { notesCommands, settingsCommands } from "./notes";
import { recordingCommands } from "./recording";
import { searchCommands } from "./search";
import { createState, type SeedKind } from "./seed";
import { servicesCommands } from "./services";
import { sharingCommands } from "./sharing";
import type { MockContext } from "./state";
import { swearCommands } from "./swears";
import { syncCommands } from "./sync";
import { tasksCommands } from "./tasks";
import { mockSynonyms } from "./thesaurus";
import { updatesCommands } from "./updates";
import { clone } from "./util";
import { windowCommands } from "./window";

export interface MockBackend {
  commands: Commands;
  subscribe(handler: (event: BackendEvent) => void): () => void;
  /** Fan an event out to every subscriber (dev and test helper). */
  emit(event: BackendEvent): void;
  /** Stop every pending timer (recording, streaming turns, task runs, downloads). */
  dispose(): void;
  /** Dev helpers: `__cilicaMock.simulate.meetingDetected("Zoom")`, `.meetingEnded()`. */
  simulate: { meetingDetected(appName?: string): void; meetingEnded(): void };
}

export interface MockOptions {
  /** "demo" (default) loads the sample notes; "empty" is a fresh install. */
  seed?: SeedKind;
  /** Simulated IPC latency per call, in ms. 0 resolves on the next microtask. */
  latencyMs?: number;
}

/** Each command as a function returning the resolved value, or a promise of it when the
 * command takes a while (the transcription test). */
type Impl = {
  [K in keyof Commands]: (
    ...args: Parameters<Commands[K]>
  ) => Awaited<ReturnType<Commands[K]>> | Promise<Awaited<ReturnType<Commands[K]>>>;
};

export function createMockBackend(options: MockOptions = {}): MockBackend {
  const latency = Math.max(0, options.latencyMs ?? 0);
  const subscribers = new Set<(event: BackendEvent) => void>();

  const emit = (event: BackendEvent) => {
    for (const handler of [...subscribers]) handler(clone(event));
  };
  const ctx: MockContext = { state: createState(options.seed ?? "demo"), emit };
  resetGists();
  seedGists(ctx);
  setGistSource((note) => gistOf(note.id));

  const { dispose: disposeRecording, simulate, ...recording } = recordingCommands(ctx);
  const {
    cilica,
    follow: followServices,
    ...services
  } = servicesCommands(
    ctx,
    () => account.accountStatus(),
    () => encryption.encryptionStatus(),
  );
  const { dispose: disposeAssistant, ...assistant } = assistantCommands(ctx, cilica);
  const { dispose: disposeTasks, ...tasks } = tasksCommands(
    ctx,
    () => encryption.devicesList(),
    () => {
      // The signed-in server runs tasks when it offers them, the plan includes them, and this
      // computer holds the account's keys
      const status = account.accountStatus();
      if (status.type !== "signed_in" || encryption.encryptionStatus().type !== "ready")
        return null;
      const details = status.details;
      const offered =
        details?.server.features.includes("remote_tasks") &&
        details.entitlements.features.includes("remote_tasks");
      return offered ? status.connection.server_name : null;
    },
  );
  const { dispose: disposeImports, ...imports } = importsCommands(ctx);
  const { dispose: disposeAccount, ...account } = accountCommands(ctx, (status, withPassword) => {
    follow(status, withPassword);
    followServices(status);
  });
  const {
    dispose: disposeEncryption,
    follow,
    ...encryption
  } = encryptionCommands(ctx, account.accountStatus());
  const { dispose: disposeSync, ...sync } = syncCommands(ctx, () => encryption.encryptionStatus());
  const notes = notesCommands(ctx);
  const { docs: noteDocs, ...noteDocCmds } = noteDocCommands(ctx, notes.updateNoteBody);
  const { dispose: disposeSharing, ...sharing } = sharingCommands(
    ctx,
    options.seed ?? "demo",
    noteDocs,
  );
  const { dispose: disposeGists, ...gists } = gistCommands(ctx);
  const impl: Impl = {
    ...notes,
    ...noteDocCmds,
    ...attachmentsCommands(ctx),
    ...linksCommands(ctx),
    ...homeCommands(ctx),
    ...aboutCommands(ctx),
    ...nearCommands(ctx),
    ...searchCommands(ctx),
    ...settingsCommands(ctx),
    ...swearCommands(ctx),
    ...achievementCommands(ctx),
    ...recording,
    ...assistant,
    ...tasks,
    ...imports,
    ...account,
    ...encryption,
    ...services,
    ...sync,
    ...sharing,
    ...gists,
    ...windowCommands(),
    ...updatesCommands(ctx),
    getSynonyms: (text: string) => mockSynonyms(text),
  };

  const wrap =
    (fn: (...args: unknown[]) => unknown) =>
    (...args: unknown[]): Promise<unknown> => {
      // Commands that take a while (the transcription test) return a promise.
      const run = async () => clone(await fn(...args));
      if (latency === 0) return Promise.resolve().then(run);
      return new Promise((resolve, reject) => {
        setTimeout(() => run().then(resolve, reject), latency);
      });
    };

  const commands = Object.fromEntries(
    Object.entries(impl).map(([name, fn]) => [name, wrap(fn as (...args: unknown[]) => unknown)]),
  ) as unknown as Commands;

  return {
    commands,
    subscribe(handler) {
      subscribers.add(handler);
      return () => {
        subscribers.delete(handler);
      };
    },
    emit,
    simulate,
    dispose() {
      disposeRecording();
      disposeAssistant();
      disposeTasks();
      disposeImports();
      disposeAccount();
      disposeEncryption();
      disposeSync();
      disposeSharing();
      disposeGists();
    },
  };
}

export type { SeedKind };
