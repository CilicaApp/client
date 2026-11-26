# Architecture

```
apps/desktop/
  src-tauri/src/
    lib.rs            builder, plugin list, the command list (specta), setup order
    core.rs           Core { db, events, data_dir }: managed state every command can reach
    events.rs         BackendEvent(AppEvent): the single typed backend → UI event
    commands/
      notes.rs        notes, categories, versions, trash, search
      settings.rs     settings, app info, window
      recording.rs    recording, permissions, speech models, transcripts, speakers, people
      assistant.rs    threads, turns, proposals, audit log, providers
      tasks.rs        scheduled tasks and reports
      import.rs       Settings › Import: detection, previews, imports, keys (keychain `import.<provider>`)
      attachments.rs  images in notes: save, read dropped files, download, Save as, the attachments folder; startup migration and clean-up; the macOS HEIC converter (`sips`)
      image_text.rs   text in images: wires ImageTextQueue to settings, recordings and saves; `image_text_status`; the macOS recognizer (Apple Vision)
      account.rs      Settings › Account and sync and the setup step: server lookup, browser sign-in, refresh, sign-out; the session token (keychain `server.session`)
      server_services.rs  Cilica's own services on the signed-in server: gives the AI gateway (`cilica_llm::cilica`) and Cilica Cloud's relay (`cilica_stt::cloud::cilica`) the server, session and device from `Keys::service_access`, follows `account_changed` (keeps `transcription.cloud.relay` current; switches back to the engine or provider used before on sign-out), usage-warning toasts, `choose_cilica_assistant`, `choose_cilica_transcription`
      encryption.rs   end-to-end encryption and devices: set up, unlock (approval, recovery key), approve others, remove devices, recovery key; keys in the keychain (`server.device-keys`, `server.account-keys`, `server.space-keys`), never over IPC
      sync.rs         sync and backup (see Sync): builds `cilica_sync::SyncEngine`, starts and stops it with `encryption_changed` and `account_changed`; `sync_status`, `sync_overview`, `sync_now`, `sync_follow_notes`, `sync_fetch_attachment`, `sync_set_back_up_recordings`
    shell/            windows, tray, taskbar, app menu, global hotkey, material, haptics, spelling
      onboarding.rs   the first-run setup window
      status.rs       recording state + clock → the labels below (pure, unit-tested)
      tray.rs         tray icon, menu bar title, tooltip and menu
      taskbar.rs      main window's Dock badge, overlay icon, progress, attention and title
      thumbbar.rs     Windows only: thumbnail toolbar buttons (ITaskbarList3)
  src/
    app/              root layout, providers, keybind registry, motion presets
    features/         sidebar, note, transcript, recorder, assistant, people, tasks, activity, trash, settings, onboarding, palette, import, installer, account
    ui/               design-system components (the only place raw styling lives)
    lib/toast/        in-house toast library
    ipc/              bindings.ts (generated) + client.ts (real, web or mock backend) + event bus; installer/ is the same for Cilica Setup
      local/          in-memory search, links and settings shared by the mock and the web backend
      web/            the web editor's backend (see Web editor)
    styles/           tokens.css (generated), theme.css (Tailwind ↔ tokens), components.css (design-system classes)
apps/setup/           Cilica Setup, the Windows installer window (see Windows installer below)
  src/plan.rs         modes, steps and their weights, folders, NSIS command lines (no I/O; tested everywhere)
  src/system/         windows.rs does it; simulated.rs plays the same steps on macOS and Linux
  src/job.rs          SetupEvent(JobEvent): progress to the window and the taskbar button
crates/
  domain/             shared types, AppError, AppEvent + EventSink, MeetingSummarizer trait
  store/              SQLite (sqlx), migrations, FTS5. One module per schema area, each `impl Db`; `docs.rs` keeps each note body as a Yjs document (see Note documents); `sync/` captures local writes for sync and applies what comes from the server (see Sync)
  notedoc/            note bodies as Yjs documents: Markdown in and out, the deterministic import, minimal-diff edits (`apply_markdown`); no app dependencies, builds for WASM (docs/sync/notedoc-spike.md)
  audio/              mic + system capture, echo cancellation, resampling, Opus/WAV writing
  detect/             meeting detection per OS
  stt/                Transcriber trait: whisper_local (+ model catalogue, download, hardware recommendation), cloud adapters (Soniox, Deepgram, AssemblyAI over WebSocket; OpenAI-compatible over HTTP); Cilica Cloud (`cloud::cilica`: a ticket before each connection, then the provider's own engine against the relay; file providers through the relay's file endpoint)
  diarize/            live speaker detection (segmentation, embeddings), voiceprints
  pipeline/           one recording session end to end: capture → VAD → STT + live speakers → store → events → summarise
  llm/                Provider trait: anthropic, openai_compat, ollama, claude_code, cilica (the server's AI gateway: routes each gateway model to the Anthropic or OpenAI client by protocol, signs with the session and device, reads the gateway's refusals and usage warning); which models see images (`Provider::sees_images`, `vision`)
  agent/              tool registry, view context, tiers, proposals, audit log, undo, summariser, prompt chips, `view_images` (ModelImages: note images loaded, fitted and cached per request)
  scheduler/          task runner, the default Notes review
  mcp/                the agent's tools over MCP (stdio) for the Claude Code bridge
  attachments/        images as files: ImageStore (type sniffing, decode checks, TIFF/HEIC conversion, shrinking, content-hash names), WebFetcher (safe downloads), Markdown helpers, NoteImages (move inline images out of notes, find references, delete unused files), ImageTextQueue (reads text in note images in the background, one at a time, through a `TextRecognizer`; pauses while recording)
  import/             notes from other apps: file formats, local databases, API-key accounts, preview, re-import, undo (docs/import.md)
  thesaurus/          synonyms for the selection toolbar, from the bundled ABC Thesaurus, cleaned (no network)
  web/                the web editor's core: crates/crypto and crates/notedoc compiled to WebAssembly behind one framed `call` (src/abi.rs, src/ops.rs); stateless, keys passed per call
  sync/               the connection to a Cilica server (docs/proposals/server-plan.md): `connection` (addresses, the HTTP client, capabilities and the protocol check), `account` (device sign-in through the browser, the account and plan, sign-out; the connection kept under the settings key `server_connection`, the token only in a `SessionVault`), `keys` (end-to-end encryption, docs/sync/crypto.md: first-device setup, approval and recovery, approving others, removing devices with a personal-space key rotation, recovery keys; secret keys only in a `KeyVault`, the account's public keys pinned on first sight under the settings key `server_account_keys`), `proto` (the sync protocol's types, generated from the vendored `proto/cilica/sync/v1/sync.proto`), `engine` (the sync engine, see Sync)
```

## The contract

Three things are shared by everyone and change only with the orchestrator's agreement:

1. **`crates/domain`**: every type that crosses a crate boundary or IPC.
2. **`crates/store/migrations/0001_init.sql`**: the schema. Additions go in a new `0002_*.sql`.
3. **The command list** in `src-tauri/src/lib.rs` and the signatures in `commands/*.rs`, which generate `src/ipc/bindings.ts`.

If you need a change to any of them, make the smallest additive change in your own area (a new field with a serde default, a new command in your own module, a new migration file), regenerate bindings, and say so in your final report. Never rename or remove something another area uses.

## Backend → UI events

Crates receive an `Events` handle (`Arc<dyn EventSink>`) and call `events.emit(AppEvent::…)`. The shell forwards each as `BackendEvent`. The UI listens once (`events.backendEvent.listen`) and fans out by `payload.type`:

- `data_changed { scopes, note_id }`: invalidate TanStack Query keys. Emit this after any write the UI did not make itself (AI, scheduler, pipeline).
- `recording_state_changed`, `audio_levels`, `transcript_segment`, `note_body_stream`, `meeting_detected`, `meeting_ended`, `model_download`, `assistant`, `task_run_finished`, `settings_changed`, `toast`, `import_progress`, `open_note` (the main window opens that note; sent when setup finishes).
- `sync_changed { status }`: where sync stands changed (`SyncStatus`: off, synced, syncing with a first-download count, offline, or a problem with what to do next); the UI replaces its `sync` query and refetches the overview.
- `account_changed { status }`: signed in, signed out (here or by the server) or the account's details refreshed; the UI replaces its `account` query. `sign_in_finished { id, error }`: a browser sign-in started with `account_start_sign_in` ended (`error` is `None` when it worked, `cancelled` when stopped).

## Startup

`lib.rs` opens the database (`Core::init`), then calls each `commands::<area>::setup(app, &core)` in order: settings, notes, recording, assistant, tasks, import, account (which checks a signed-in account in the background), encryption, sync (which follows both). Each area builds its own service there and registers it with `app.manage(...)`; commands take it as `State<'_, YourService>` alongside `State<'_, Core>`. The main window starts hidden; the UI calls `showMainWindow` after first paint.

Every window loads the same bundle; `main.tsx` picks the root from `?window=`: the main app or `onboarding` (first-run setup). There is no floating recording window: a recording shows in the note's title band, the tray and the taskbar or Dock (see Recording status below). On a first launch (`onboarding_done` false) `shell::setup` also builds the setup window (`shell/onboarding.rs`), and `showMainWindow` leaves the main window hidden while it is open. `finish_onboarding` (Open Cilica, or closing the window) marks setup done, writes the welcome note (`Db::create_welcome_note`), emits `open_note`, closes setup and shows the main window. `open_onboarding` reopens setup from Settings.

## Recording status

`shell/status.rs` turns the recording state and the clock into every label the shell shows: the tray title (“12:04”, “Paused 12:04”, “Stops in 8s”), the tooltip, the menu's status line, the Dock badge and the window title. It is pure and unit-tested. `tray.rs` applies them to the tray icon, title, tooltip and menu; `taskbar.rs` to the main window (macOS Dock badge, progress and bounce; Windows overlay icon, progress, flash and title; Linux progress through libunity where the desktop has it); `thumbbar.rs` adds the Windows thumbnail toolbar (Pause or Resume, Stop and write notes, Open note, Keep recording). Pause and Resume reach `RecordingService::pause`/`resume`, which flag the capture session (`cilica_audio::CaptureSession::set_paused`) so paused audio is read and dropped without moving the recording's timeline. A once-a-second ticker in the shell refreshes them while a recording is live. Open note shows and focuses the main window on the recording's note. Inside the app the only recording surface is the neutral recording control in the note's title band (`src/features/recorder/RecordingChip.tsx`). The capabilities are `default.json` (main window) and `onboarding.json`.

## Cross-area seams

- **Recording → summary.** `pipeline` does not depend on `agent`. It takes an `Arc<dyn MeetingSummarizer>` (trait in `domain`, implemented in `agent`), injected in `commands::recording::setup` from a service the assistant area manages.
- **Scheduler ↔ recording.** Scheduled tasks never run while recording: the scheduler checks a `fn is_recording() -> bool` closure supplied at setup.
- **Assistant ↔ note images.** `agent` and `mcp` read attachments through `cilica_attachments::ImageStore` (`read_for_model`, `note_images`); `commands::assistant::setup` hands the folder to the agent and passes `--attachments <dir>` to the MCP server. Tool results store image paths only; bytes are loaded before each request and only for models that see images. The UI asks `assistant_image_support` to show when they can't.
- **Server-backed services.** `llm` and `stt` never see `cilica-sync`: they take access loaders (`AccessLoader`, `RelayAccessLoader`) that `commands::server_services` builds from `Keys::service_access` (server URL, session token, device id; fails until this computer is set up for the account) and runs on the app's runtime. The pipeline gets Cilica Cloud through `LocalModels::relay` (`CilicaRelay`), which returns `None` when signed out. The session token goes only to the signed-in server, on clients that never follow redirects. An ignored live test in each crate (`live_gateway`, `live_relay`) runs against a real server given `CILICA_E2E='{"url","token","device"}'`.
- **AI writes** go only through the `agent` tool registry, which snapshots a version, writes the audit row and emits `data_changed`.

## Note documents

A note's body is a Yjs document (`cilica-notedoc`, the shape TipTap's Collaboration extension binds to, fragment `default`), stored in `note_docs` as a v2 update with its state vector. `notes.body_md` is derived from it on every write, with the note's properties (the YAML block, which the editor never shows and the document does not hold) put back on top; search, links, the graph, export and the assistant keep reading Markdown.

- **Every body write goes through `crates/store/src/docs.rs`.** Markdown writes (`set_note_body`, `create_note`, `restore_note_version`, `insert_imported_note`, `replace_note_body_in_place`, so the assistant, summaries, imports, the welcome note, link renames, the MCP server and the Claude Code bridge) land on the document as the smallest edit (`NoteDoc::apply_markdown`), one Yjs transaction, so they merge with typing. Nothing writes `body_md` directly.
- **The editor binds to the document.** `features/note/noteDoc.ts` keeps a replica (its own random 32-bit client ID): `get_note_doc_update(note_id, state_vector)` loads it, or only what it lacks; local changes go back merged and debounced through `apply_note_doc_update(note_id, update)` (base64 v1 updates), which returns the derived body. When the note's body in the query cache changes to something the editor did not save (after `data_changed`, a restore), the editor pulls what it lacks. Undo is the Collaboration extension's and only undoes the editor's own changes. A streaming summary shows in a read-only preview and lands in the document once, when saved.
- **Client IDs.** Rust edits use one random 32-bit ID per device (settings key `notes.doc_client_id`). That is safe because every edit reopens the stored state inside a `BEGIN IMMEDIATE` transaction, so the ID's clock carries on; the tool server process reads the same ID and is serialised the same way. The first time a computer syncs as an encryption device, it gets a fresh ID (`Db::bind_doc_client_to_device`, remembered under `notes.doc_client_device`), so a database copied to another computer never edits under the original's ID.
- **Every write is queued for sync.** `store_doc` takes what the write did (`DocWrite`): a new document queues its whole state, an edit the v2 updates it produced (`NoteDoc::track_changes` records them), and updates from the server nothing. They land in `sync_doc_outbox` in the same transaction, while sync is capturing.
- **Converting existing notes.** `Core::init` copies the database to `backups/before-note-documents.db` (once, `VACUUM INTO`) while any note has no document, and refuses to start if it cannot. `commands::notes::setup` then converts every note with the deterministic `NoteDoc::import` (two devices converting the same note make the same items), one transaction per note, so an interrupted conversion carries on next launch; a note written or opened first is converted then. Each note is checked by round trip: one whose Markdown reads differently keeps its original as its newest version, and is logged by id (content changes as warnings; spacing, blank lines and escapes count as layout).

## Sync

Sync and backup are one system (docs/proposals/server-plan.md §8): once this computer has synced, everything that follows the person is on the server, encrypted. `cilica_sync::SyncEngine` runs while the app is signed in and this computer holds the account's keys, one worker per account, and nothing in the UI waits on it.

**Capture (store, `sync/`).** Migration `0015_sync.sql` adds triggers on every synced table that append the written row's id to `sync_changes` while `sync_state.capturing` is on, and `store_doc` queues note-body updates in `sync_doc_outbox` (see Note documents). Writes from the server run inside a transaction holding a row in `sync_applying`, which the triggers skip, so nothing echoes back. Triggers were chosen over hooks in each write path because the tables are written from many places (the pipeline, the assistant, imports, the tool server process) and a trigger can't be forgotten; it runs in the writer's own transaction, so a change is never lost between the write and its capture. The first run for an account queues every row (and every note body as not yet uploaded); signing out stops capturing and empties the sync tables, and the notes stay.

**What syncs** (`sync/collections.rs`): note bodies as documents; as records, notes (title, category, order, kind, meeting times, created/updated, Trash, quotes, import source, snippet and their properties, the YAML block the document doesn't hold), categories (name, order), people with their voiceprints, voice samples, speakers (labels, links to people, embeddings, confirmations), final transcript lines, scheduled tasks (with the computer that runs each) and their runs, proposals, assistant threads and messages, image files (`attachment`, by file name) and, with Settings › Account and sync › Back up recordings (off by default, per computer), recordings (`recording`, by note). Settings that follow the person sync as one record of JSON pointers (`PERSONAL_SETTINGS`: appearance, meeting apps and detection, language, voice recognition, assistant behaviour, sounds, the swear jar's rules, writing, keybinds, safe for work, tabs). Per computer: audio devices, speech and voice models, the assistant's provider and models (their keys are in this computer's keychain), launch at login, updates, onboarding, recording paths, collapsed categories, a thread's provider session, a task's next run, live partial transcript lines, versions, the audit log, the swear jar's coins, image text and every search or link index (rebuilt from what syncs).

**Records** (`engine/record.rs`). A record is a JSON payload `{ v, collection, id, fields: { name: [value, clock] }, deleted }` sealed as a record envelope (crypto.md §7) whose id is derived from the collection and row id with the account's keys (crypto.md §14), so every device names a row the same and the server can't tell which note a record is. Fields merge one by one: the newer hybrid logical clock wins (`engine/clock.rs`: wall milliseconds, a counter, the device), ties go to the greater value, a delete anywhere wins. `sync_records` keeps each record's merged state with the server change it is based on and a copy of what the local row held when sync last wrote or read it; a field that moved away from that copy is a local edit. A row seen for the first time dates its fields from its own `updated_at` (default settings as old as possible), so a computer that just joined never overwrites what the account chose. Pushes are compare-and-set on `base_change`; a refusal brings the current version back, which is merged, written here and pushed again. A row whose note or person hasn't arrived yet waits (`pending`); one with a local change the engine hasn't recorded yet is left for the next round, so a merge never overwrites typing it hasn't seen. Each device's own "You" and default task fold into the one with the lower id on every device.

**Documents** (`engine/docs.rs`). Each note body has an append-only log on the server. The engine sends queued v2 updates (deflated when that helps, then sealed), fetches the log after what it applied (`sync_docs`) and merges it into the note through `Db::apply_remote_doc`, which derives the Markdown and tells the editor (`data_changed` with the note). A note's first upload sends the whole document, or, when the server already has a copy, only what that copy lacks: two computers that converted the same note with the deterministic import end with one copy. An edit too big for the log (1 MiB) goes up as a snapshot. A computer that has applied a note's whole log, with nothing queued, folds it into a snapshot once it is 64 updates long; a new computer starts from the snapshot and the rest of the log. Deleting a note for good tombstones its record and deletes its body on the server.

**Files** (`engine/blobs.rs`). Images (and recordings when backed up) are encrypted with a random key per file, 64 KiB at a time as they are read (crypto.md §8), uploaded to the link the server hands out, confirmed, then named in their record with the blob's id and key. Other computers download images in the background (20 a round) and as soon as the editor shows one that isn't here (`sync_fetch_attachment`). A full account (507) pauses uploads and says so; text keeps syncing.

**Rounds and the network** (`engine/worker.rs`, `engine/realtime.rs`). A round records local changes, pulls the personal space's changes after its cursor (`sync_cursors`) and writes them, then pushes records, first uploads, queued updates, files and snapshots. Rounds run when the store has changes (looked at every 1.5 s, sent 0.8 s after the last), when the socket says the space changed, and every five minutes. Failures back off exponentially with jitter; `retry-after` (429, 503) is honoured; an unreachable server shows Offline and changes wait here. A plan without sync (402 `sync_unavailable`, or `features` without `sync`) stops pushes and keeps pulling. The live WebSocket (a one-minute ticket, then `wss`) follows the personal space and the note open in the editor (`sync_follow_notes`); updates that follow on from what this computer has are applied at once, anything else wakes a pull, and every (re)connect pulls. `GoingAway` reconnects after the pause it asks for; `EntitlementsChanged` refreshes `/me`.

**Trust.** Every envelope is checked before it's opened: its kind, space and object, an author that is one of the account's devices whose certificate verifies under the pinned account key, the signature, then decryption under the key for its epoch (older epochs come from the epoch chain). Records must also match the id they arrive under. Anything that fails is left out and logged, never applied. Devices removed from the account (`removedDevices` in `GET /api/v1/keys`) stay authors once their certificate verifies, so updates, snapshots and records they wrote before still open; the server ends a removed device's session and refuses anything new from it, so trust rests on signatures alone (`revokedAt` isn't read). A removed device is never listed in Settings, never offered as a choice, and never accepted as the granter of a space key (`Keys::personal_key` looks for the granter among current devices only).

**Scheduled tasks** (`Db::claim_unassigned_tasks`, `Db::take_over_tasks`, `engine/worker.rs`). A task's record carries its runner (`runs_on`, the device id; `runs_on_name`; `moved_from`), and the scheduler runs on schedule only the tasks whose runner is this computer (`sync_state.device`, set when the engine starts), unclaimed ones, and all of them while this computer doesn't sync. Each round, once the server's changes are written, the engine claims the tasks nobody runs yet and takes over those whose runner isn't one of the account's current devices any more, noting where each moved from; both are local edits that go up in the same round. The account's devices are looked at again every ten minutes, when an author is unknown, and right after this computer removes one (`SyncEngine::devices_changed`). `set_task_runner` accepts only a current, verified device.

**Status.** One quiet mark at the end of the sidebar's Settings row (`ui/SyncMark.tsx`): synced, syncing, offline, or a problem in words with what to do; while offline or in trouble, the row opens Settings › Account and sync, which shows the status with Sync now, when this computer last synced, storage used against the plan's limit (from `/me`), and Back up recordings.

## Web editor

Every Cilica server serves the app in a browser at `/app` for plan holders (docs/proposals/server-plan.md §18, phase 7). It is this app, built with `vite build --mode web` (`bun run build:web`, into `apps/desktop/dist-web`, base `/app/`), not a fork: `main.tsx` renders `app/WebApp.tsx`, and `ipc/client.ts` hands every command to `ipc/web/backend.ts` instead of Tauri or the mock. The mock and the setup windows are left out of its bundle.

- **Signing in** is the server's: `/app` is only served to someone signed in (the server's own session cookie) with the `webEditor` entitlement; otherwise the server explains (account pages). **Unlocking** is the browser's (`features/web/WebGate.tsx`, the same `EncryptionFlow` as a new computer): `ipc/web/keys.ts` registers the browser as a device (platform `web`). On an account with no keys it is the first device: it makes the account's keys, its own, the recovery key (shown once, confirmed by its last group before the notes open) and the personal space with its epoch-0 owner grant, keeping them before publishing, as a computer does. Otherwise it gets the account's keys by another device's approval, with the pairing code, or from the recovery wrap, and it can approve computers that join after it. Account keys are pinned on first sight, certificates checked, the personal space key opened from an owner grant by a current certified device, as `crates/sync/src/keys` does.
- **The core** (`crates/web` → `ipc/web/core/`, built by `bun run web-core` with wasm-bindgen) does every cryptographic step and derives Markdown from note bodies, so the browser runs the same code as the desktop. Stateless: keys come in per call.
- **Storage** (`ipc/web/vault/`): one IndexedDB database. A random AES-256-GCM key, created non-extractable, encrypts every value (keys, the synced copy, this browser's preferences), each bound to its name. Signing out is one action, "Sign out and remove this browser": it sends what's waiting, removes this browser from the account (which ends its session), deletes the database and goes to sign-in; when the browser is the account's only device, the confirmation warns that the recovery key is the way back in. Nothing goes to localStorage, cookies or URLs.
- **Sync** (`ipc/web/sync/`): a TypeScript counterpart of `cilica_sync::SyncEngine` over the same protocol (`server/proto`, generated from `crates/sync/proto` by `bun run --cwd apps/desktop proto`) and the same record format and merge (`record.ts` mirrors `engine/record.rs` and `clock.rs`). Records and note bodies are kept merged in `SyncStore`; the browser pushes its edits (records compare-and-set, note-body updates appended), pulls the personal space's changes, follows open notes on the realtime socket, and leaves compaction to computers.
- **Notes** (`ipc/web/notes.ts`): rows shaped like the desktop's tables, written as record fields with every column a desktop insert needs; bodies are Yjs documents the editor binds to exactly as on the desktop, Markdown derived by the core, edits as Markdown applied as the smallest change. Search, links and the graph run on `ipc/local/`.
- **What a browser can't do** answers plainly (`ipc/web/unavailable.ts`) and the UI hides it through `can` in `app/platform.ts`: recording and transcripts, the assistant and scheduled tasks, Saved people, imports, version history, adding images, removing other devices (that changes the personal space's key for everyone), window chrome, updates. Images in notes open read-only: fetched from the server and decrypted to `blob:` URLs.
- **Hardening** is the server's page (`cilica-server/src/web-editor/`): a strict CSP (same-origin scripts, styles and fonts; `'wasm-unsafe-eval'`; a per-response nonce for the `<style>` elements libraries add, read from a meta tag by `get-nonce` and Motion; no framing, base or plugins), COOP/COEP isolation, `no-store` on the page and immutable hashed assets. TipTap's base styles are in `ui/prosemirror.css` so it injects none. Trusted Types are required for script sinks: `app/trustedTypes.ts` installs a `default` policy before anything renders that sanitises every HTML string with DOMPurify (so a pasted `<img onerror>` or `<script>` is inert), allows script URLs from the page's origin only and never turns a string into script; DOMPurify's own `dompurify` policy is the only other one the CSP allows. Cookie-authenticated changes must come from the server's own origin.

## Ownership (who edits what)

| Area | Files |
| --- | --- |
| UI | `apps/desktop/src/**` (except `ipc/bindings.ts`, generated), `apps/desktop/index.html`, frontend config |
| Core | `crates/attachments`, `crates/store/src/{lib,notes,settings,attachments,image_text}.rs` (`image_text`: `attachment_text`, `image_text_fts`, migration `0013_image_text.sql`), `src-tauri/src/commands/{attachments,image_text}.rs`, `src-tauri/src/{lib,core,events}.rs`, `src-tauri/src/commands/{notes,settings}.rs`, `src-tauri/{tauri.conf.json,capabilities,Info.plist,Entitlements.plist}`, tray, windows, vibrancy, global shortcuts |
| Audio | `crates/{audio,detect,stt,diarize,pipeline}`, `crates/store/src/transcripts.rs`, `src-tauri/src/commands/recording.rs` |
| AI | `crates/{llm,agent,scheduler,mcp}`, `crates/store/src/{assistant,tasks}.rs`, `src-tauri/src/commands/{assistant,tasks}.rs` |
| Import | `crates/import`, `crates/store/src/imports.rs`, `crates/store/migrations/0004_imports.sql`, `src-tauri/src/commands/import.rs`, `src/features/import`, `src/ui/ImportParts.tsx` |
| Server | `crates/web`, `src/ipc/web`, `src/features/web`, `src/app/WebApp.tsx`, `tools/build-web-core.ts`, `crates/sync`, `crates/domain/src/server.rs`, `crates/store/src/sync/`, `crates/store/migrations/0015_sync.sql`, `src-tauri/src/commands/account.rs`, `src-tauri/src/commands/encryption.rs`, `src-tauri/src/commands/sync.rs`, `src/features/account`, `src/ui/SyncMark.tsx`, `src/ipc/mock/sync.ts`, `src/features/onboarding/AccountStep.tsx`, `src/ui/Account.tsx`, `src/ui/RecoveryKey.tsx`, `src/lib/recoveryKey.ts`, `src/ipc/mock/account.ts`, `src/ipc/mock/encryption.ts`, `src-tauri/src/commands/server_services.rs`, `src/features/services`, `src/ipc/mock/services.ts` (with AI for `llm/src/cilica.rs` and Audio for `stt/src/cloud/cilica.rs`) |

Shared files (`Cargo.toml` manifests, `src-tauri/src/lib.rs` command list, `crates/domain`): make small additive edits only, and re-read the file right before editing because another agent may have just changed it.

## Seams already stubbed in code

| Seam | Provided by | Used by |
| --- | --- | --- |
| `Db` methods in `crates/store/src/notes.rs` (signatures fixed, bodies `todo!()`) | Core | AI (tools, undo), Audio (pipeline) |
| `Db` methods in `crates/store/src/transcripts.rs` (signatures fixed) | Audio | AI (tools, summariser) |
| `commands::recording::toggle_recording(app, trigger)` | Audio | Core (global hotkey, tray) |
| `commands::recording::is_recording(app)` | Audio | AI (scheduler) |
| `commands::assistant::summarizer(app)` | AI | Audio (pipeline, at end of meeting) |

Until the owner lands the real body, code that calls a seam compiles but the call fails or panics at run time (`todo!()`), so test your own area against in-memory fakes or your own fixtures, not against another area's unfinished code.

## Windows installer

Cilica Setup (`apps/setup`, crate `cilica-setup`) is a second, small Tauri program. It draws its window with the desktop frontend (`index.html?window=installer`, `src/features/installer`, built into Setup like Cilica's own frontend) and has its own commands and one event, `SetupEvent`, reached through `src/ipc/installer/` (`bindings.ts` from `bun run bindings`). It never uses Cilica's `api` and has no access to Cilica's database.

It does no installing of its own, and it is the only file Cilica ships on Windows. One binary plays these roles:

| Copy | Built with | Started by | Does |
| --- | --- | --- | --- |
| `Cilica_<version>_x64_Setup.exe` on the release | `CILICA_SETUP_PAYLOAD` = Tauri's NSIS `*-setup.exe`, built in by `build.rs` | the person who downloaded it | unpacks the NSIS installer to its temporary folder and runs it with `/S` (plus `/NODESKTOP` or `/UPDATE`) and `/D=<folder>`, measuring the bytes it writes for the bar |
| the same file, as the update package | as above | Cilica's Restart, with `--update --version <v>`; Tauri's updater (copies from before 0.6, or Cilica's fallback) with `/P /UPDATE /R` | waits for Cilica to quit, unpacks the NSIS installer and runs it with `/S /UPDATE /D=<folder>`, checks Installed apps lists the new version and opens Cilica |
| the same file, run silently | as above | Cilica 0.6's `cilica-setup.exe`, which takes it for an NSIS installer: `/S /UPDATE /D=<folder>` | no window: runs the NSIS installer it carries with that same command line and exits with its code |
| `cilica-setup.exe` next to Cilica | no payload | Installed apps, via the `UninstallString` that `hooks.nsh` writes | copies itself to the temporary folder, starts that copy, which runs `uninstall.exe /S _?=<folder>`, then deletes Cilica's data folders and keychain entries when asked |

Everything Tauri's installer does stays its own: files, Start menu shortcut, the Installed apps entry, `MainBinaryName`, and what the updater relies on. `apps/desktop/src-tauri/windows/hooks.nsh` adds two things after install: it honours `/NODESKTOP`, and when `cilica-setup.exe` was bundled it points `UninstallString` at it (`QuietUninstallString` keeps Tauri's silent uninstaller for tools). `tauri.windows-setup.conf.json` bundles that copy; only the release and pull request test builds pass it, so `tauri build` on Windows works without Setup.

**Updates.** The updater plugin still checks, downloads and verifies (`commands/updates.rs`). latest.json's Windows entries point at Cilica Setup (the release workflow's `windows-updater` job writes them). On Windows, `install_update` keeps the verified Setup in `%TEMP%\cilica-update\` instead of running it, and `restart_app` starts it with `--update --version <v>` and exits (`commands/updates/windows.rs`); the file is verified again first. If it won't start, `restart_app` gives the bytes to the updater's own `install`, which starts the same file with `/P /UPDATE /R`, and Setup shows the same window. Setup deletes `%TEMP%\cilica-update\` after it exits. The window (`mode: "update"`) has no first screen: it starts the job as it opens and opens Cilica a moment after it finishes.

**Open Cilica when you sign in** writes the same `Run` value as the autostart plugin. On its first launch Cilica adopts that item as its Open at login setting (`shell::adopt_installer_login_item`) so its own sync keeps it.

Setup's WebView2 profile lives in its temporary folder and is removed after it exits, so it leaves nothing behind in AppData. Without WebView2 it starts Tauri's NSIS wizard (or uninstaller) instead and waits for it.

Off Windows, `bun run setup` (`cargo run -p cilica-setup`, `-- --uninstall` for the other flow) opens the window against `simulated.rs`; with the Vite dev server running it hot-reloads. In the browser, `?window=installer` uses a mock with the same steps (`&flow=uninstall`, `&flow=update`, `&existing`, `&fail=copy`).
