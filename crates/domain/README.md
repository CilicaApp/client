# cilica-domain

The shared contract: every type that crosses a crate boundary or IPC, and the two traits that let crates reach the UI and each other without depending on the app. Changes here are additive only (see `docs/architecture.md` › The contract).

## Public API

- **Basics** (`lib.rs`): `Id` (UUID v7, `new_id()`), `Timestamp` (UTC, `now()`); re-exports `chrono` and `uuid`.
- **Errors** (`error.rs`): `AppError { code, message }`, `ErrorCode` (`not_found`, `invalid`, `conflict`, `permission_denied`, `unavailable`, `upstream`, `cancelled`, `not_implemented`, `internal`) and `AppResult<T>`, which every command returns. Constructors such as `AppError::invalid(…)` and `AppError::unavailable(…)` take a message written for people.
- **Events** (`events.rs`): `AppEvent`, the single backend → UI event (tagged by `type`), `DataScope` for `data_changed`, and `EventSink` / `Events` (`Arc<dyn EventSink>`), which crates are handed instead of Tauri. `NullSink` and `RecordingSink` are for tests.
- **Traits implemented elsewhere**: `MeetingSummarizer` (`assistant.rs`, implemented by `cilica-agent`, used by `cilica-pipeline`) and `TextRecognizer` (`attachment.rs`, text recognition in images, used by `cilica-attachments` and implemented in the app with the OS recognizer).
- **Types by area**, one module each: `note`, `graph` (links and the graph), `home`, `recording`, `transcript`, `assistant`, `tasks`, `settings` (`Settings`, every field with a serde default), `import`, `attachment`, `swears`, `thesaurus`, `server` (account, plan, encryption and sync status; never the session token), `sharing`.
- **`properties`**: reading and writing a note's YAML properties block (`split`, `body`, `join`, `list`, `aliases`), shared by the store, the agent and the app.

## Rules

- Depends on nothing app-specific: no `tauri`, no `sqlx`, no other `cilica-*` crate.
- Every IPC type derives `Serialize, Deserialize, specta::Type`. No `i64`/`u64` in IPC types (they don't fit a JavaScript number): use `u32`, `i32` or `f64`.
- Enums are `snake_case` on the wire; enums carrying data are internally tagged with `type`.
- A new field on a stored or synced type gets a serde default, so older data still reads.
- After changing a type that crosses IPC, run `bun run bindings` to regenerate `apps/desktop/src/ipc/bindings.ts`.

## Testing

`cargo test -p cilica-domain` (properties, settings defaults, swear words, server types).
