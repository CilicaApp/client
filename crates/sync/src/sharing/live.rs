//! The live socket for shared notes: follows every shared space and the shared notes open in the
//! editor, applies updates that follow on at once, hands presence to the editor once it verifies,
//! and sends this person's presence. Like the personal engine's socket it's only a fast hint; the
//! rounds pull whatever it misses.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use base64ct::{Base64, Encoding};
use cilica_crypto::Kind;
use cilica_domain::{AppEvent, Id};
use futures_util::{SinkExt, StreamExt};
use prost::Message as _;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::Sharing;
use crate::connection::Caller;
use crate::error::{SyncError, SyncResult};
use crate::proto::{self, client_frame, server_frame};

/// How often the app pings, so a dead connection is noticed.
const PING_EVERY: Duration = Duration::from_secs(30);

/// What the service asks the socket to send.
pub(crate) enum Outgoing {
    /// The shared spaces or the open notes changed: follow those.
    Follow,
    /// This person's sealed presence in a note.
    Presence { note: Id, envelope: Vec<u8> },
}

/// Starts the socket until `cancel`, reconnecting with backoff.
pub(super) fn start(sharing: Arc<Sharing>, cancel: CancellationToken) {
    let (sender, mut inbox) = mpsc::unbounded_channel();
    sharing.state().socket = Some(sender);
    tokio::spawn(async move {
        let mut failures = 0u32;
        loop {
            match connect(&sharing, &cancel, &mut inbox).await {
                Ok(true) => return,
                Ok(false) => failures = 0,
                Err(error) => {
                    failures = failures.saturating_add(1);
                    tracing::debug!(code = ?error.code(), "the shared notes' live connection couldn't open");
                }
            }
            let wait = Duration::from_secs(2u64.saturating_mul(1 << failures.min(6)));
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(wait) => {}
            }
        }
    });
}

/// One connection, until it ends. `Ok(true)` when cancelled.
async fn connect(sharing: &Arc<Sharing>, cancel: &CancellationToken, inbox: &mut mpsc::UnboundedReceiver<Outgoing>) -> SyncResult<bool> {
    let session = sharing.session().await?;
    let identity = sharing.keys.unlocked()?;
    let ticket = session.client.realtime_ticket(Caller::device(&session.token, identity.device_id)).await?;
    let url = session.client.realtime_url(&ticket)?;
    let (socket, _) = tokio_tungstenite::connect_async(url).await.map_err(|_| SyncError::Unreachable { host: session.client.address().host() })?;
    let (mut sink, mut stream) = socket.split();
    let lost = || SyncError::Unreachable { host: session.client.address().host() };

    // Follow what's shared and open, then catch up
    let mut next_ref = 1u32;
    let mut followed: (BTreeSet<String>, BTreeSet<String>) = Default::default();
    follow(sharing, &mut sink, &mut next_ref, &mut followed).await.map_err(|_| lost())?;
    sharing.wake.notify_one();

    let mut ping = tokio::time::interval(PING_EVERY);
    ping.tick().await;
    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                let _ = sink.close().await;
                return Ok(true);
            }
            Some(outgoing) = inbox.recv() => match outgoing {
                Outgoing::Follow => follow(sharing, &mut sink, &mut next_ref, &mut followed).await.map_err(|_| lost())?,
                Outgoing::Presence { note, envelope } => {
                    let message = client_frame::Message::Presence(proto::Presence { doc_id: note.to_string(), envelope });
                    send(&mut sink, &mut next_ref, message).await.map_err(|_| lost())?;
                }
            },
            _ = ping.tick() => send(&mut sink, &mut next_ref, client_frame::Message::Ping(proto::Ping {})).await.map_err(|_| lost())?,
            incoming = stream.next() => {
                let bytes = match incoming {
                    Some(Ok(Message::Binary(bytes))) => bytes,
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return Ok(false),
                    Some(Ok(_)) => continue,
                };
                let Ok(frame) = proto::ServerFrame::decode(bytes.as_ref()) else { continue };
                match frame.message {
                    Some(server_frame::Message::SpaceChanged(_) | server_frame::Message::SharesChanged(_)) => sharing.wake.notify_one(),
                    Some(server_frame::Message::Updates(updates)) => {
                        if let Ok(note) = Id::parse_str(&updates.doc_id) {
                            live_updates(sharing, note, updates.updates).await;
                        }
                    }
                    Some(server_frame::Message::Presence(presence)) => presence_in(sharing, &presence),
                    Some(server_frame::Message::GoingAway(_)) => {
                        let _ = sink.close().await;
                        return Ok(false);
                    }
                    _ => {}
                }
            }
        }
    }
}

/// Follows every shared space with a key and the shared notes open in the editor.
async fn follow<S>(sharing: &Sharing, sink: &mut S, next_ref: &mut u32, followed: &mut (BTreeSet<String>, BTreeSet<String>)) -> Result<(), S::Error>
where
    S: futures_util::Sink<Message> + Unpin,
{
    let (spaces, open) = {
        let live = sharing.state();
        (live.spaces.keys().map(Uuid::to_string).collect::<BTreeSet<_>>(), live.followed.clone())
    };
    let mut docs = BTreeSet::new();
    for note in open {
        if let Ok(Some(doc)) = sharing.db.shared_doc(note).await
            && spaces.contains(&doc.space_id)
        {
            docs.insert(note.to_string());
        }
    }
    let gone = proto::Unsubscribe { space_ids: followed.0.difference(&spaces).cloned().collect(), doc_ids: followed.1.difference(&docs).cloned().collect() };
    let new = proto::Subscribe { space_ids: spaces.difference(&followed.0).cloned().collect(), doc_ids: docs.difference(&followed.1).cloned().collect() };
    if !gone.space_ids.is_empty() || !gone.doc_ids.is_empty() {
        send(sink, next_ref, client_frame::Message::Unsubscribe(gone)).await?;
    }
    if !new.space_ids.is_empty() || !new.doc_ids.is_empty() {
        send(sink, next_ref, client_frame::Message::Subscribe(new)).await?;
    }
    *followed = (spaces, docs);
    Ok(())
}

/// Sends one frame.
async fn send<S>(sink: &mut S, next_ref: &mut u32, message: client_frame::Message) -> Result<(), S::Error>
where
    S: futures_util::Sink<Message> + Unpin,
{
    *next_ref = next_ref.wrapping_add(1);
    sink.send(Message::Binary(proto::ClientFrame { r#ref: *next_ref, message: Some(message) }.encode_to_vec().into())).await
}

/// Updates to an open shared note: applied at once when they follow on, otherwise a round soon.
async fn live_updates(sharing: &Sharing, note: Id, updates: Vec<proto::DocUpdate>) {
    let outcome: SyncResult<bool> = async {
        let Some(mut doc) = sharing.db.shared_doc(note).await? else { return Ok(false) };
        let Ok(space_id) = Uuid::parse_str(&doc.space_id) else { return Ok(false) };
        let Some(space) = sharing.state().spaces.get(&space_id).cloned() else { return Ok(false) };
        let fresh: Vec<&proto::DocUpdate> = updates.iter().filter(|update| i64::try_from(update.seq).unwrap_or(0) > doc.applied_seq).collect();
        let Some(first) = fresh.iter().map(|update| i64::try_from(update.seq).unwrap_or(0)).min() else { return Ok(true) };
        if first != doc.applied_seq + 1 {
            return Ok(false);
        }
        let object = Uuid::from_bytes(*note.as_bytes());
        // All or nothing: one that doesn't open yet (a guest who just joined) waits for the round,
        // which knows the roster afresh
        let Some(opened) = fresh.iter().map(|update| space.open(&update.envelope, Kind::DocumentUpdate, object).map(|(_, bytes)| bytes)).collect::<Option<Vec<Vec<u8>>>>() else { return Ok(false) };
        if let cilica_store::sync::RemoteDoc::Changed { .. } = sharing.db.apply_remote_doc(note, &opened).await? {
            sharing.events.emit(AppEvent::DataChanged { scopes: vec![cilica_domain::DataScope::Notes], note_id: Some(note) });
        }
        doc.applied_seq = fresh.iter().map(|update| i64::try_from(update.seq).unwrap_or(0)).max().unwrap_or(doc.applied_seq);
        doc.head_seq = doc.head_seq.max(doc.applied_seq);
        sharing.db.save_shared_doc(&doc).await?;
        Ok(true)
    }
    .await;
    if !matches!(outcome, Ok(true)) {
        sharing.wake.notify_one();
    }
}

/// Someone's presence: handed to the editor once it verifies as from someone in the note.
fn presence_in(sharing: &Sharing, presence: &proto::Presence) {
    let Ok(note) = Id::parse_str(&presence.doc_id) else { return };
    let spaces: Vec<_> = sharing.state().spaces.values().cloned().collect();
    let object = Uuid::from_bytes(*note.as_bytes());
    let Ok(identity) = sharing.keys.unlocked() else { return };
    for space in spaces {
        if let Some((author, update)) = space.open(&presence.envelope, Kind::Presence, object) {
            // This device's own presence comes back too
            if author != identity.device_id {
                sharing.events.emit(AppEvent::Presence { note_id: note, author: author.to_string(), update: Base64::encode_string(&update) });
            }
            return;
        }
    }
}
