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
      encryption.rs   end-to-end encryption and devices: set up, unlock (approval, recovery key), approve others, remove devices, recovery key; keys in the keychain (`server.device-keys`, `server.account-keys`, `server.space-keys`), never over IPC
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
    ipc/              bindings.ts (generated) + client.ts (real or mock backend) + event bus; installer/ is the same for Cilica Setup
    styles/           tokens.css (generated), theme.css (Tailwind ↔ tokens), components.css (design-system classes)
apps/setup/           Cilica Setup, the Windows installer window (see Windows installer below)
  src/plan.rs         modes, steps and their weights, folders, NSIS command lines (no I/O; tested everywhere)
  src/system/         windows.rs does it; simulated.rs plays the same steps on macOS and Linux
  src/job.rs          SetupEvent(JobEvent): progress to the window and the taskbar button
crates/
  domain/             shared types, AppError, AppEvent + EventSink, MeetingSummarizer trait
  store/              SQLite (sqlx), migrations, FTS5. One module per schema area, each `impl Db`; `docs.rs` keeps each note body as a Yjs document (see Note documents)
  notedoc/            note bodies as Yjs documents: Markdown in and out, the deterministic import, minimal-diff edits (`apply_markdown`); no app dependencies, builds for WASM (docs/sync/notedoc-spike.md)
  audio/              mic + system capture, echo cancellation, resampling, Opus/WAV writing
  detect/             meeting detection per OS
  stt/                Transcriber trait: whisper_local (+ model catalogue, download, hardware recommendation), cloud adapters (Soniox, Deepgram, AssemblyAI over WebSocket; OpenAI-compatible over HTTP)
  diarize/            live speaker detection (segmentation, embeddings), voiceprints
  pipeline/           one recording session end to end: capture → VAD → STT + live speakers → store → events → summarise
  llm/                Provider trait: anthropic, openai_compat, ollama, claude_code; which models see images (`Provider::sees_images`, `vision`)
  agent/              tool registry, view context, tiers, proposals, audit log, undo, summariser, prompt chips, `view_images` (ModelImages: note images loaded, fitted and cached per request)
  scheduler/          task runner, the default Notes review
  mcp/                the agent's tools over MCP (stdio) for the Claude Code bridge
  attachments/        images as files: ImageStore (type sniffing, decode checks, TIFF/HEIC conversion, shrinking, content-hash names), WebFetcher (safe downloads), Markdown helpers, NoteImages (move inline images out of notes, find references, delete unused files), ImageTextQueue (reads text in note images in the background, one at a time, through a `TextRecognizer`; pauses while recording)
  import/             notes from other apps: file formats, local databases, API-key accounts, preview, re-import, undo (docs/import.md)
  thesaurus/          synonyms for the selection toolbar, from the bundled ABC Thesaurus, cleaned (no network)
  sync/               the connection to a Cilica server (docs/proposals/server-plan.md): `connection` (addresses, the HTTP client, capabilities and the protocol check), `account` (device sign-in through the browser, the account and plan, sign-out; the connection kept under the settings key `server_connection`, the token only in a `SessionVault`), `keys` (end-to-end encryption, docs/sync/crypto.md: first-device setup, approval and recovery, approving others, removing devices with a personal-space key rotation, recovery keys; secret keys only in a `KeyVault`, the account's public keys pinned on first sight under the settings key `server_account_keys`). The sync engine will live here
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
- `account_changed { status }`: signed in, signed out (here or by the server) or the account's details refreshed; the UI replaces its `account` query. `sign_in_finished { id, error }`: a browser sign-in started with `account_start_sign_in` ended (`error` is `None` when it worked, `cancelled` when stopped).

## Startup

`lib.rs` opens the database (`Core::init`), then calls each `commands::<area>::setup(app, &core)` in order: settings, notes, recording, assistant, tasks, import, account (which checks a signed-in account in the background). Each area builds its own service there and registers it with `app.manage(...)`; commands take it as `State<'_, YourService>` alongside `State<'_, Core>`. The main window starts hidden; the UI calls `showMainWindow` after first paint.

Every window loads the same bundle; `main.tsx` picks the root from `?window=`: the main app or `onboarding` (first-run setup). There is no floating recording window: a recording shows in the note's title band, the tray and the taskbar or Dock (see Recording status below). On a first launch (`onboarding_done` false) `shell::setup` also builds the setup window (`shell/onboarding.rs`), and `showMainWindow` leaves the main window hidden while it is open. `finish_onboarding` (Open Cilica, or closing the window) marks setup done, writes the welcome note (`Db::create_welcome_note`), emits `open_note`, closes setup and shows the main window. `open_onboarding` reopens setup from Settings.

## Recording status

`shell/status.rs` turns the recording state and the clock into every label the shell shows: the tray title (“12:04”, “Paused 12:04”, “Stops in 8s”), the tooltip, the menu's status line, the Dock badge and the window title. It is pure and unit-tested. `tray.rs` applies them to the tray icon, title, tooltip and menu; `taskbar.rs` to the main window (macOS Dock badge, progress and bounce; Windows overlay icon, progress, flash and title; Linux progress through libunity where the desktop has it); `thumbbar.rs` adds the Windows thumbnail toolbar (Pause or Resume, Stop and write notes, Open note, Keep recording). Pause and Resume reach `RecordingService::pause`/`resume`, which flag the capture session (`cilica_audio::CaptureSession::set_paused`) so paused audio is read and dropped without moving the recording's timeline. A once-a-second ticker in the shell refreshes them while a recording is live. Open note shows and focuses the main window on the recording's note. Inside the app the only recording surface is the neutral recording control in the note's title band (`src/features/recorder/RecordingChip.tsx`). The capabilities are `default.json` (main window) and `onboarding.json`.

## Cross-area seams

- **Recording → summary.** `pipeline` does not depend on `agent`. It takes an `Arc<dyn MeetingSummarizer>` (trait in `domain`, implemented in `agent`), injected in `commands::recording::setup` from a service the assistant area manages.
- **Scheduler ↔ recording.** Scheduled tasks never run while recording: the scheduler checks a `fn is_recording() -> bool` closure supplied at setup.
- **Assistant ↔ note images.** `agent` and `mcp` read attachments through `cilica_attachments::ImageStore` (`read_for_model`, `note_images`); `commands::assistant::setup` hands the folder to the agent and passes `--attachments <dir>` to the MCP server. Tool results store image paths only; bytes are loaded before each request and only for models that see images. The UI asks `assistant_image_support` to show when they can't.
- **AI writes** go only through the `agent` tool registry, which snapshots a version, writes the audit row and emits `data_changed`.

## Note documents

A note's body is a Yjs document (`cilica-notedoc`, the shape TipTap's Collaboration extension binds to, fragment `default`), stored in `note_docs` as a v2 update with its state vector. `notes.body_md` is derived from it on every write, with the note's properties (the YAML block, which the editor never shows and the document does not hold) put back on top; search, links, the graph, export and the assistant keep reading Markdown.

- **Every body write goes through `crates/store/src/docs.rs`.** Markdown writes (`set_note_body`, `create_note`, `restore_note_version`, `insert_imported_note`, `replace_note_body_in_place`, so the assistant, summaries, imports, the welcome note, link renames, the MCP server and the Claude Code bridge) land on the document as the smallest edit (`NoteDoc::apply_markdown`), one Yjs transaction, so they merge with typing. Nothing writes `body_md` directly.
- **The editor binds to the document.** `features/note/noteDoc.ts` keeps a replica (its own random 32-bit client ID): `get_note_doc_update(note_id, state_vector)` loads it, or only what it lacks; local changes go back merged and debounced through `apply_note_doc_update(note_id, update)` (base64 v1 updates), which returns the derived body. When the note's body in the query cache changes to something the editor did not save (after `data_changed`, a restore), the editor pulls what it lacks. Undo is the Collaboration extension's and only undoes the editor's own changes. A streaming summary shows in a read-only preview and lands in the document once, when saved.
- **Client IDs.** Rust edits use one random 32-bit ID per device (settings key `notes.doc_client_id`). That is safe because every edit reopens the stored state inside a `BEGIN IMMEDIATE` transaction, so the ID's clock carries on; the tool server process reads the same ID and is serialised the same way.
- **Converting existing notes.** `Core::init` copies the database to `backups/before-note-documents.db` (once, `VACUUM INTO`) while any note has no document, and refuses to start if it cannot. `commands::notes::setup` then converts every note with the deterministic `NoteDoc::import` (two devices converting the same note make the same items), one transaction per note, so an interrupted conversion carries on next launch; a note written or opened first is converted then. Each note is checked by round trip: one whose Markdown reads differently keeps its original as its newest version, and is logged by id (content changes as warnings; spacing, blank lines and escapes count as layout).

## Ownership (who edits what)

| Area | Files |
| --- | --- |
| UI | `apps/desktop/src/**` (except `ipc/bindings.ts`, generated), `apps/desktop/index.html`, frontend config |
| Core | `crates/attachments`, `crates/store/src/{lib,notes,settings,attachments,image_text}.rs` (`image_text`: `attachment_text`, `image_text_fts`, migration `0013_image_text.sql`), `src-tauri/src/commands/{attachments,image_text}.rs`, `src-tauri/src/{lib,core,events}.rs`, `src-tauri/src/commands/{notes,settings}.rs`, `src-tauri/{tauri.conf.json,capabilities,Info.plist,Entitlements.plist}`, tray, windows, vibrancy, global shortcuts |
| Audio | `crates/{audio,detect,stt,diarize,pipeline}`, `crates/store/src/transcripts.rs`, `src-tauri/src/commands/recording.rs` |
| AI | `crates/{llm,agent,scheduler,mcp}`, `crates/store/src/{assistant,tasks}.rs`, `src-tauri/src/commands/{assistant,tasks}.rs` |
| Import | `crates/import`, `crates/store/src/imports.rs`, `crates/store/migrations/0004_imports.sql`, `src-tauri/src/commands/import.rs`, `src/features/import`, `src/ui/ImportParts.tsx` |
| Server | `crates/sync`, `crates/domain/src/server.rs`, `src-tauri/src/commands/account.rs`, `src-tauri/src/commands/encryption.rs`, `src/features/account`, `src/features/onboarding/AccountStep.tsx`, `src/ui/Account.tsx`, `src/ui/RecoveryKey.tsx`, `src/lib/recoveryKey.ts`, `src/ipc/mock/account.ts`, `src/ipc/mock/encryption.ts` |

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
