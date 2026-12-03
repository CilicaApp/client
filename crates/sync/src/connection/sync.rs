//! The sync API (docs/sync/server-api.md, "Sync" and "Realtime"): protobuf over HTTPS as a
//! registered device, plus the realtime ticket and blob transfers to the links the server hands
//! out. Everything sent or received here is ciphertext the server can't open.

use std::time::Duration;

use prost::Message;
use reqwest::{Method, RequestBuilder, Response, StatusCode, header};
use serde::Deserialize;
use uuid::Uuid;

use super::client::ServerClient;
use super::keys::Caller;
use crate::error::{SyncError, SyncResult};
use crate::proto;

/// Protobuf content type for sync requests and answers.
const PROTOBUF: &str = "application/x-protobuf";

/// Longest wait for a big transfer (a snapshot, a blob).
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// `POST /api/v1/realtime/ticket`.
#[derive(Debug, Deserialize)]
struct TicketWire {
    ticket: String,
}

impl ServerClient {
    // ---------- Push and pull ---------- //

    /// Writes records and appends note-body updates to one space.
    pub(crate) async fn push(&self, caller: Caller<'_>, request: &proto::PushRequest) -> SyncResult<proto::PushResponse> {
        self.proto(Method::POST, "/api/v1/sync/push", caller, Some(request)).await
    }

    /// What changed in a space after `since`.
    pub(crate) async fn changes(&self, caller: Caller<'_>, space: Uuid, since: u64, limit: u32) -> SyncResult<proto::Changes> {
        self.proto(Method::GET, &format!("/api/v1/sync/spaces/{space}/changes?since={since}&limit={limit}"), caller, None::<&proto::Changes>).await
    }

    /// A note body's log after `after`: the snapshot first when `after` is older than it.
    pub(crate) async fn doc_log(&self, caller: Caller<'_>, doc: Uuid, after: u64) -> SyncResult<proto::DocLog> {
        self.proto(Method::GET, &format!("/api/v1/sync/docs/{doc}?after={after}"), caller, None::<&proto::DocLog>).await
    }

    /// Replaces a note body's snapshot, compacting its log up to the snapshot's seq.
    pub(crate) async fn snapshot(&self, caller: Caller<'_>, snapshot: &proto::Snapshot) -> SyncResult<proto::SnapshotAck> {
        self.proto(Method::POST, &format!("/api/v1/sync/docs/{}/snapshot", snapshot.doc_id), caller, Some(snapshot)).await
    }

    /// Deletes a note body for good. One that is already gone counts as deleted.
    pub(crate) async fn delete_doc(&self, caller: Caller<'_>, doc: Uuid) -> SyncResult<()> {
        let request = self.authorized(Method::DELETE, &format!("/api/v1/sync/docs/{doc}"), caller);
        let response = self.send(request).await?;
        if response.status().is_success() || response.status() == StatusCode::NOT_FOUND {
            return Ok(());
        }
        Err(self.refusal(response).await)
    }

    // ---------- The task runner's reads ---------- //

    /// For the server's task runner, with its job token: what changed in the job account's
    /// personal space after `since`.
    pub(crate) async fn runner_changes(&self, caller: Caller<'_>, since: u64, limit: u32) -> SyncResult<proto::Changes> {
        self.proto(Method::GET, &format!("/api/v1/runner/changes?since={since}&limit={limit}"), caller, None::<&proto::Changes>).await
    }

    /// For the server's task runner: a note body's log in the job account's personal space.
    pub(crate) async fn runner_doc_log(&self, caller: Caller<'_>, doc: Uuid, after: u64) -> SyncResult<proto::DocLog> {
        self.proto(Method::GET, &format!("/api/v1/runner/docs/{doc}?after={after}"), caller, None::<&proto::DocLog>).await
    }

    // ---------- Blobs ---------- //

    /// Where to upload an encrypted blob of `size` bytes.
    pub(crate) async fn start_blob_upload(&self, caller: Caller<'_>, upload: &proto::BlobUpload) -> SyncResult<proto::BlobTicket> {
        self.proto(Method::POST, "/api/v1/sync/blobs", caller, Some(upload)).await
    }

    /// Confirms an upload once its bytes are stored.
    pub(crate) async fn finish_blob_upload(&self, caller: Caller<'_>, blob: Uuid) -> SyncResult<()> {
        let request = self.authorized(Method::POST, &format!("/api/v1/sync/blobs/{blob}/complete"), caller);
        let response = self.send(request).await?;
        if response.status().is_success() {
            return Ok(());
        }
        Err(self.refusal(response).await)
    }

    /// Where to download a stored blob from.
    pub(crate) async fn blob_download(&self, caller: Caller<'_>, blob: Uuid) -> SyncResult<proto::BlobTicket> {
        self.proto(Method::GET, &format!("/api/v1/sync/blobs/{blob}"), caller, None::<&proto::BlobTicket>).await
    }

    /// Sends a blob's `length` bytes to an upload ticket. The ticket's URL carries its own
    /// signature, so no session goes with it.
    pub(crate) async fn upload_to(&self, ticket: &proto::BlobTicket, body: reqwest::Body, length: u64) -> SyncResult<()> {
        let method = Method::from_bytes(ticket.method.as_bytes()).map_err(|_| self.unexpected())?;
        let mut request = self.http.request(method, self.ticket_url(&ticket.url)?).timeout(TRANSFER_TIMEOUT).header(header::CONTENT_LENGTH, length).body(body);
        for (name, value) in &ticket.headers {
            request = request.header(name, value);
        }
        let response = self.send(request).await?;
        if response.status().is_success() {
            return Ok(());
        }
        Err(self.refusal(response).await)
    }

    /// Starts fetching the bytes behind a download ticket.
    pub(crate) async fn download_stream(&self, ticket: &proto::BlobTicket) -> SyncResult<Response> {
        let method = Method::from_bytes(ticket.method.as_bytes()).unwrap_or(Method::GET);
        let mut request = self.http.request(method, self.ticket_url(&ticket.url)?).timeout(TRANSFER_TIMEOUT);
        for (name, value) in &ticket.headers {
            request = request.header(name, value);
        }
        let response = self.send(request).await?;
        if !response.status().is_success() {
            return Err(self.refusal(response).await);
        }
        Ok(response)
    }

    /// A ticket's URL, resolved against the server (a disk-backed server hands out paths).
    /// Only web addresses are followed.
    fn ticket_url(&self, url: &str) -> SyncResult<String> {
        let base = url::Url::parse(&self.address().endpoint("/")).map_err(|_| self.unexpected())?;
        let resolved = base.join(url).map_err(|_| self.unexpected())?;
        if !matches!(resolved.scheme(), "https" | "http") {
            return Err(self.unexpected());
        }
        Ok(resolved.to_string())
    }

    // ---------- Realtime ---------- //

    /// A one-minute ticket to open the realtime socket.
    pub(crate) async fn realtime_ticket(&self, caller: Caller<'_>) -> SyncResult<String> {
        let request = self.authorized(Method::POST, "/api/v1/realtime/ticket", caller).json(&serde_json::json!({}));
        let ticket: TicketWire = self.read(self.send(request).await?).await?;
        Ok(ticket.ticket)
    }

    /// The realtime socket's address for `ticket`: `wss://` for an `https://` server.
    pub(crate) fn realtime_url(&self, ticket: &str) -> SyncResult<String> {
        let mut url = url::Url::parse(&self.address().endpoint("/api/v1/realtime")).map_err(|_| self.unexpected())?;
        let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
        url.set_scheme(scheme).map_err(|_| self.unexpected())?;
        url.query_pairs_mut().append_pair("ticket", ticket);
        Ok(url.to_string())
    }

    // ---------- Requests ---------- //

    /// A request as `caller` to a path on this server.
    fn authorized(&self, method: Method, path: &str, caller: Caller<'_>) -> RequestBuilder {
        let mut request = self.http.request(method, self.address().endpoint(path)).bearer_auth(caller.token.expose());
        if let Some(device) = caller.device {
            request = request.header("x-cilica-device", device.to_string());
        }
        request
    }

    /// Sends one protobuf request as `caller` and decodes the protobuf answer.
    async fn proto<Req: Message, Resp: Message + Default>(&self, method: Method, path: &str, caller: Caller<'_>, body: Option<&Req>) -> SyncResult<Resp> {
        let mut request = self.authorized(method, path, caller).timeout(TRANSFER_TIMEOUT);
        if let Some(body) = body {
            request = request.header(header::CONTENT_TYPE, PROTOBUF).body(body.encode_to_vec());
        }
        let response = self.send(request).await?;
        if !response.status().is_success() {
            return Err(self.refusal(response).await);
        }
        let bytes = response.bytes().await.map_err(|_| self.unexpected())?;
        Resp::decode(bytes).map_err(|_| self.unexpected())
    }

    /// The error a refused request stands for, carrying the server's `retry-after` when it asks
    /// the app to back off (429, 503).
    async fn refusal(&self, response: Response) -> SyncError {
        let wait = response
            .headers()
            .get(header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<u64>().ok())
            .map(Duration::from_secs);
        let status = response.status();
        let error = self.failure(response).await;
        match (status, wait) {
            (StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE, Some(wait)) => SyncError::Busy { retry_after: wait, message: error.to_string() },
            _ => error,
        }
    }
}
