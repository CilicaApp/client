# Server API for clients

What the desktop app and the web editor call on a Cilica server. The server's source is the `cilica-server` repository; its sync protocol schema is `proto/cilica/sync/v1/sync.proto` there (vendored into this repo by `crates/sync`). Encryption formats are in [crypto.md](crypto.md).

## Conventions

- Base URL: the server address the person chose. All paths below are absolute on it.
- **Session:** `Authorization: Bearer <token>` from device sign-in (stored in the OS keychain only). The web editor, served by the server at `/app`, uses the server's own session cookie instead; changes made with a cookie must come from the server's origin (`Origin`), or they answer 403.
- **Device:** most routes also need `X-Cilica-Device: <device id>`, which must be a registered device bound to this session (see Devices). Without it, or from another session, they answer 403.
- JSON routes take and return JSON with bytes as **unpadded base64url**. Sync routes take and return `application/x-protobuf`.
- Errors from `/api/v1` and `/api/manage` are `{ "error": { "code", "message", "requestId" } }`. Errors from `/api/auth` are Better Auth's `{ "message", "code"? }`, or OAuth-style `{ "error", "error_description" }` for device sign-in. Messages are written for people and can be shown as they are.
- Ids are lowercase UUID strings. Epochs start at 0.

## Server and account

| | |
| --- | --- |
| `GET /.well-known/cilica` | Public capabilities: name, version, `protocol { current, minimum }`, sign-in methods, sign-up policy, `features` (with details), operator `links`, limits. The client supports protocol 1. |
| `POST /api/auth/device/code` `{ client_id: "cilica-desktop" }` | Starts device sign-in. Open `verification_uri_complete` in the browser. |
| `POST /api/auth/device/token` | Poll with the device code (RFC 8628 errors: `authorization_pending`, `slow_down`, `expired_token`, `access_denied`). Success: `{ access_token, token_type: "Bearer" }`. |
| `GET /api/v1/me` | `{ account, entitlements: { plan, addons, features, quotas, state, validUntil }, usage: { period, aiCredits, transcriptionSeconds, storageBytes } }`. 401 means the session ended. |
| `POST /api/auth/sign-out` | Ends the session. |
| `GET /api/v1/web-editor` | `{ state: "ready" \| "off" \| "not_installed" \| "no_plan", upgradeUrl }`: whether the web editor opens for the signed-in person. |

## Keys and devices (phase 2)

Browsers are devices with platform `web`. Registering one, and every request from one, answers 403 `web_editor_unavailable` while the server's web editor is off or the person's plan doesn't include it.

| | |
| --- | --- |
| `GET /api/v1/keys` | `{ account: { signPk, encPk } \| null, hasRecovery, devices: [{ id, name, platform, signPk, encPk, certificate, certifiedAtMs, createdAt, lastSeenAt }], removedDevices: [{ id, name, signPk, encPk, certificate, certifiedAtMs, revokedAt }] }`. `certificate` is the 64-byte signature of crypto.md §1. Removed devices stay listed so their earlier writes can still be verified; the server refuses anything new from them. |
| `POST /api/v1/keys` | First device sets up encryption: `{ signPk, encPk, recoveryWrap, device: { id, name, platform, signPk, encPk, certificate, certifiedAtMs }, personalSpace: { id, grant: { wrapped, signature } } }`. The grant is for epoch 0, role owner, signed by this device (crypto.md §4: `wrapped` is `enc ‖ ciphertext`, `signature` covers the granter device id). 409 `keys_exist` if already set up. Binds this session to the device. |
| `POST /api/v1/devices/approvals` | A signed-in device without keys asks to join: `{ id, name, platform, signPk, encPk }` → `{ id, expiresAt }` (10 minutes). Show the pairing code (crypto.md §13). |
| `GET /api/v1/devices/approvals/{id}/result` | The new device polls: `{ status: "pending" \| "denied" \| "expired" }`, or once `{ status: "approved", sealedAccountKeys, certificate, certifiedAtMs }` (the request is then gone). |
| `GET /api/v1/devices/approvals` *(device)* | Requests an existing device can approve. Show each with its pairing code; only offer Approve after the person confirms the codes match. |
| `POST /api/v1/devices/approvals/{id}/approve` *(device)* | `{ sealedAccountKeys, certificate, certifiedAtMs }` — the account keys sealed to the new device (§2) and its certificate (§1). |
| `POST /api/v1/devices/approvals/{id}/deny` *(device)* | |
| `GET /api/v1/keys/recovery` | `{ wrapped }` — the recovery wrap (§3), for a device that has the recovery key. |
| `POST /api/v1/devices/recovered` | A device that unlocked with the recovery key registers itself with a self-made certificate: same body as `device` above. |
| `PUT /api/v1/keys/recovery` *(device)* | `{ wrapped }` — replace the recovery wrap after making a new recovery key. |
| `POST /api/v1/devices/{id}/challenge` | After signing in again on a registered device: `{ challenge }`. |
| `POST /api/v1/devices/{id}/rebind` | `{ challenge, signature }` (crypto.md §12) — binds the new session to the device. |
| `DELETE /api/v1/devices/{id}` *(device)* | Removes a device and ends its session. Then rotate the personal space key. |
| `GET /api/v1/spaces` *(device)* | Spaces the account belongs to with its newest grant: `{ spaces: [{ spaceId, epoch, role, wrapped, grantedBy, signature, kind, currentEpoch, ownerId }] }`. |
| `GET /api/v1/spaces/{id}/chain` *(device)* | `{ chain: [{ epoch, wrappedPrevious }] }` (§5). |
| `POST /api/v1/spaces/{id}/rotate` *(device, editor or owner)* | `{ epoch: current + 1, grants: [{ userId, role, wrapped, signature }], wrappedPrevious }`. 409 `epoch_conflict` if someone else rotated first. |

## Sync (phase 4)

Protobuf, device required. Envelope headers (crypto.md §7) must match the request: right kind, space, item id and this device as author, and an epoch no newer than the space's. Writing needs the space owner's plan to include sync (402 `sync_unavailable` otherwise; reads always work).

| | |
| --- | --- |
| `POST /api/v1/sync/push` | `PushRequest { space_id, records: [RecordWrite { id, base_change, envelope, tombstone }], docs: [DocAppend { doc_id, envelopes }] }` → `PushResponse { records: [RecordResult { id, change \| current }], docs: [DocAppendResult { doc_id, first_seq, last_seq }], change }`. Record writes are compare-and-set on `base_change` (0 for new); a refused write returns the current version (change 0 and an empty envelope mean it doesn't exist) to merge and retry. At most 500 items; records ≤ 256 KiB, updates ≤ 1 MiB. |
| `GET /api/v1/sync/spaces/{space}/changes?since=&limit=` | `Changes { records, docs: [DocHead { doc_id, seq, snapshot_seq, change, deleted }], cursor, more }`. Store `cursor`; ask again while `more`. |
| `GET /api/v1/sync/docs/{doc}?after=` | `DocLog { snapshot?, updates, more }` — the snapshot first when `after` is older than it. Pages of 1000 updates. |
| `POST /api/v1/sync/docs/{doc}/snapshot` | `Snapshot { doc_id, seq, envelope }` → `SnapshotAck { seq }`. Compacts the log up to `seq`. Snapshots up to 64 MiB. |
| `DELETE /api/v1/sync/docs/{doc}` | Deletes a note body for good; others see `deleted` in changes. |
| `POST /api/v1/sync/blobs` | `BlobUpload { blob_id, space_id, size }` → `BlobTicket { url, method, headers }`. Upload the encrypted bytes (crypto.md §8) to `url`, then `POST /api/v1/sync/blobs/{blob}/complete`. 507 `storage_full` when over quota (text keeps syncing). |
| `GET /api/v1/sync/blobs/{blob}` | `BlobTicket` to download from. Links last 15 minutes. |

## Realtime (phase 4)

1. `POST /api/v1/realtime/ticket` *(device)* → `{ ticket }`, valid for one minute.
2. Open a WebSocket at `wss://<server>/api/v1/realtime?ticket=…` (binary frames: `ClientFrame` up, `ServerFrame` down).
3. `Subscribe { space_ids, doc_ids }` for open spaces and notes (only notes that exist on the server). Each frame's `ref` comes back in its `Ack` or `Error`.
4. You receive `SpaceChanged` (pull changes), `DocUpdates` (apply; your own appends come back too, which is harmless for CRDT updates), `Presence` (encrypted awareness, never stored), `EntitlementsChanged` (fetch `/api/v1/me`), and `GoingAway { retry_after_ms }` before a server restart.
5. `DocAppend` over the socket is acknowledged with `Ack { append }`, the same as an HTTP push. `Presence` needs a `presence` envelope (kind 4) for a note you follow.
6. Rate limit: 50 frames a second. Reconnect with backoff and jitter, and pull on reconnect: the socket is a fast hint, the server's log is the source of truth.

## Remote tasks (phase 9)

A task the server runs (server plan §12, crypto.md §9). JSON, device required. The task key is sealed to the runner on the device; the server seals it again under its master key and only a runner process ever opens it.

| | |
| --- | --- |
| `GET /api/v1/tasks/runner` | `{ runner: { id, keyId, encPk, signPk } \| null }`: the runner to seal task keys to, or `null` when the server doesn't run tasks or the plan doesn't include them (`features.remoteTasks` and `features.ai`). Pin it on first sight; never seal to a different one without asking the person. |
| `PUT /api/v1/tasks/remote/{task}` | `{ runnerId, runnerKeyId, sealedKey, keyEpoch, scopeTag, schedule: { type: "daily" \| "weekly" \| "every_n_days", hour, minute, weekday?, days? }, timeZone, model? }` → the task's state. Replaces any key the task had. 409 `runner_key_changed` (not the active runner key), 409 `key_outdated` (`keyEpoch` isn't the personal space's current epoch), 402 `not_included`, 402 `quota_exceeded` (`quotas.remoteTasks`), 503 `remote_tasks_unavailable`. |
| `PATCH /api/v1/tasks/remote/{task}` | `{ schedule, timeZone }`: a new schedule; the key stays. |
| `DELETE /api/v1/tasks/remote/{task}` | Destroys the key. Send when the task is turned off, deleted, given a new scope or moved to a computer. 404 when the server holds none. |
| `GET /api/v1/tasks/remote` | `{ tasks: [{ taskId, status: "active" \| "needs_key" \| "paused", reason: "space_key_rotated" \| "runner_key_changed" \| "refused" \| "plan_lapsed" \| null, activeRun: { runId, status: "queued" \| "running" } \| null, keyEpoch, nextRunAt, lastRunAt }], runs: [{ runId, taskId, status: "succeeded" \| "failed", startedAt, finishedAt, errorCode, envelope }] }`. `runs` are outcomes not collected yet: `envelope` is the sealed result (kind 5), or `null` when the runner couldn't write one and `errorCode` says why. A task whose scope changed, that was turned off or deleted, has its key destroyed by the server at its next run and drops out of `tasks`. |
| `POST /api/v1/tasks/remote/{task}/run` | Run now, on the server: 202 `{ runId, status: "queued" }`. The run is metered, collected and reported like a scheduled one. 409 `run_in_progress` while a run of the task is queued or running (the schedule skips its turn then too), 409 `needs_key`, 402 `plan_paused`. |
| `POST /api/v1/tasks/remote/runs/{run}/ack` | The outcome was collected and written here; the server drops the result. |

While the owner's plan doesn't include remote tasks, their tasks are `paused` (`plan_lapsed`): no runs and no failures, the key is kept, and they resume by themselves when the plan includes them again. Uncollected results are kept 30 days, run metadata 90 days.

Schedules are wall-clock times in `timeZone`, worked out like the app does, spread over up to five minutes of jitter. Each scheduled time runs at most once, on the server only: computers don't run a task whose runner is the server.

**The runner's routes** (`/api/v1/runner/changes?since=&limit=`, `/api/v1/runner/docs/{doc}?after=`, protobuf like Sync) and the AI gateway accept a job token (`Authorization: Bearer cilica-run.…`, `X-Cilica-Device: <runner id>`) instead of a session, for the job account's personal space only and only while its run is running. AI use with a job token is metered to the task's owner.
