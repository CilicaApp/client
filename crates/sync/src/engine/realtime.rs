//! The live connection (docs/sync/server-api.md, "Realtime"): one WebSocket that follows the
//! personal space and the notes open in the editor. It is only a fast hint: the server's log is
//! the source of truth, so the worker pulls every time the socket (re)connects, and a lost
//! socket reconnects with backoff and jitter, or after the pause a closing server asks for.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use cilica_domain::Id;
use futures_util::{SinkExt, StreamExt};
use prost::Message as _;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::Shared;
use super::worker::jitter;
use crate::account::Session;
use crate::connection::Caller;
use crate::error::{SyncError, SyncResult};
use crate::proto::{self, client_frame, server_frame};

/// How often the app pings, so a dead connection is noticed.
const PING_EVERY: Duration = Duration::from_secs(30);

/// Asks the live connection to do something.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Live {
    /// The notes open in the editor changed: follow those.
    Follow,
}

/// Something the live connection heard that the worker handles.
#[derive(Debug)]
pub(crate) enum Signal {
    /// Updates to a followed note, to apply at once when they follow on.
    DocUpdates { doc: Id, updates: Vec<proto::DocUpdate> },
    /// The account's plan or features changed.
    EntitlementsChanged,
}

/// How a connection ended.
enum Ended {
    /// The engine stopped.
    Cancelled,
    /// The server closed it, asking for a pause first.
    GoingAway(Duration),
    /// It dropped.
    Lost,
}

/// Starts the live connection for `space` as `device`, until `cancel`. Returns where to send it
/// requests.
pub(super) fn start(shared: Arc<Shared>, session: &Session, space: Uuid, device: Uuid, cancel: CancellationToken, signals: mpsc::UnboundedSender<Signal>) -> mpsc::UnboundedSender<Live> {
    let (requests, mut inbox) = mpsc::unbounded_channel();
    let session = Session { connection: session.connection.clone(), client: session.client.clone(), token: session.token.clone() };
    tokio::spawn(async move {
        let mut failures = 0u32;
        loop {
            let ended = connect(&shared, &session, space, device, &cancel, &mut inbox, &signals).await;
            let wait = match ended {
                Ok(Ended::Cancelled) => return,
                Ok(Ended::GoingAway(pause)) => {
                    failures = 0;
                    pause + jitter(Duration::from_secs(2))
                }
                Ok(Ended::Lost) => {
                    failures = failures.saturating_add(1);
                    reconnect_wait(&shared, failures)
                }
                Err(error) => {
                    failures = failures.saturating_add(1);
                    tracing::debug!(code = ?error.code(), "the live connection couldn't open");
                    match error {
                        SyncError::Busy { retry_after, .. } => retry_after + jitter(retry_after / 4),
                        _ => reconnect_wait(&shared, failures),
                    }
                }
            };
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(wait) => {}
            }
        }
    });
    requests
}

/// The wait before reconnecting after `failures` drops in a row.
fn reconnect_wait(shared: &Shared, failures: u32) -> Duration {
    let base = shared.timing.backoff.saturating_mul(1u32 << failures.saturating_sub(1).min(16)).min(shared.timing.max_backoff);
    base / 2 + jitter(base / 2)
}

/// Opens one connection, follows the space and the open notes, and relays what arrives until it
/// ends.
async fn connect(
    shared: &Shared,
    session: &Session,
    space: Uuid,
    device: Uuid,
    cancel: &CancellationToken,
    inbox: &mut mpsc::UnboundedReceiver<Live>,
    signals: &mpsc::UnboundedSender<Signal>,
) -> SyncResult<Ended> {
    // A fresh ticket, then the socket
    let caller = Caller::device(&session.token, device);
    let ticket = session.client.realtime_ticket(caller).await?;
    let url = session.client.realtime_url(&ticket)?;
    let (socket, _) = tokio_tungstenite::connect_async(url).await.map_err(|_| SyncError::Unreachable { host: session.client.address().host() })?;
    let (mut sink, mut stream) = socket.split();

    // Follow the space and the open notes, then catch up on what was missed while away
    let mut next_ref = 1u32;
    let mut frame = |message: client_frame::Message| {
        next_ref = next_ref.wrapping_add(1);
        Message::Binary(proto::ClientFrame { r#ref: next_ref, message: Some(message) }.encode_to_vec().into())
    };
    let follow = proto::Subscribe { space_ids: vec![space.to_string()], doc_ids: Vec::new() };
    sink.send(frame(client_frame::Message::Subscribe(follow))).await.map_err(|_| lost(session))?;
    let mut followed = BTreeSet::new();
    resubscribe(shared, &mut followed, &mut sink, &mut frame).await?;
    shared.wake.notify_one();

    let mut ping = tokio::time::interval(PING_EVERY);
    ping.tick().await;
    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                let _ = sink.close().await;
                return Ok(Ended::Cancelled);
            }
            Some(Live::Follow) = inbox.recv() => resubscribe(shared, &mut followed, &mut sink, &mut frame).await?,
            _ = ping.tick() => sink.send(frame(client_frame::Message::Ping(proto::Ping {}))).await.map_err(|_| lost(session))?,
            incoming = stream.next() => {
                let bytes = match incoming {
                    Some(Ok(Message::Binary(bytes))) => bytes,
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return Ok(Ended::Lost),
                    Some(Ok(_)) => continue,
                };
                let Ok(frame) = proto::ServerFrame::decode(bytes.as_ref()) else { continue };
                match frame.message {
                    Some(server_frame::Message::SpaceChanged(_)) => shared.wake.notify_one(),
                    Some(server_frame::Message::Updates(updates)) => {
                        if let Ok(doc) = Id::parse_str(&updates.doc_id) {
                            let _ = signals.send(Signal::DocUpdates { doc, updates: updates.updates });
                        }
                    }
                    Some(server_frame::Message::EntitlementsChanged(_)) => {
                        let _ = signals.send(Signal::EntitlementsChanged);
                    }
                    Some(server_frame::Message::GoingAway(going)) => {
                        let _ = sink.close().await;
                        return Ok(Ended::GoingAway(Duration::from_millis(u64::from(going.retry_after_ms))));
                    }
                    Some(server_frame::Message::Error(error)) => tracing::debug!(code = %error.code, "the live connection refused a message"),
                    _ => {}
                }
            }
        }
    }
}

/// Follows exactly the open notes the server has a log for.
async fn resubscribe<S>(shared: &Shared, followed: &mut BTreeSet<Id>, sink: &mut S, frame: &mut impl FnMut(client_frame::Message) -> Message) -> SyncResult<()>
where
    S: futures_util::Sink<Message> + Unpin,
{
    let open: Vec<Id> = shared.following.lock().unwrap_or_else(|p| p.into_inner()).iter().copied().collect();
    let mut wanted = BTreeSet::new();
    for note in open {
        if shared.db.sync_doc(note).await?.is_some_and(|doc| !doc.deleted && (doc.head_seq > 0 || doc.uploaded)) {
            wanted.insert(note);
        }
    }
    let gone: Vec<String> = followed.difference(&wanted).map(Id::to_string).collect();
    let new: Vec<String> = wanted.difference(followed).map(Id::to_string).collect();
    if !gone.is_empty() {
        let _ = sink.send(frame(client_frame::Message::Unsubscribe(proto::Unsubscribe { space_ids: Vec::new(), doc_ids: gone }))).await;
    }
    if !new.is_empty() {
        let _ = sink.send(frame(client_frame::Message::Subscribe(proto::Subscribe { space_ids: Vec::new(), doc_ids: new }))).await;
    }
    *followed = wanted;
    Ok(())
}

/// The error for a socket that stopped taking messages.
fn lost(session: &Session) -> SyncError {
    SyncError::Unreachable { host: session.client.address().host() }
}
