//! Capture and apply, against an in-memory database.

use cilica_domain::{AudioChannel, Author, DataScope, Segment, Settings, ThemeMode, new_id};
use cilica_notedoc::NoteDoc;
use serde_json::{Value, json};

use super::*;
use crate::{NewNote, NewSpeaker};

async fn db() -> Db {
    Db::open_in_memory().await.unwrap()
}

async fn note(db: &Db, title: &str, body: &str) -> Id {
    db.create_note(NewNote { title: title.into(), body_md: body.into(), ..Default::default() }).await.unwrap().id
}

/// The distinct (collection, local id) pairs in the change feed.
async fn changes(db: &Db) -> Vec<(String, String)> {
    let mut seen: Vec<(String, String)> = db.sync_changes(10_000).await.unwrap().into_iter().map(|c| (c.collection, c.local_id)).collect();
    seen.dedup();
    seen
}

fn fields(value: Value) -> Fields {
    value.as_object().unwrap().clone()
}

fn segment(note_id: Id, text: &str, is_final: bool) -> Segment {
    Segment { id: new_id(), note_id, speaker_id: None, channel: AudioChannel::Mic, start_ms: 0, end_ms: 1000, text: text.into(), is_final }
}

// ---------- Capture ---------- //

#[tokio::test]
async fn nothing_is_captured_until_sync_starts() {
    let db = db().await;
    let id = note(&db, "Plan", "Body").await;
    db.set_note_body(id, "Body, typed", Author::User, None).await.unwrap();
    assert!(changes(&db).await.is_empty());
    assert!(db.sync_outbox(10).await.unwrap().is_empty());
    assert!(!db.sync_state().await.unwrap().capturing);
}

#[tokio::test]
async fn starting_queues_every_row_and_then_follows_writes() {
    let db = db().await;
    let before = note(&db, "Before", "Old body").await;
    assert!(db.sync_start("https://a.example acct").await.unwrap(), "a first start is fresh");
    let queued = changes(&db).await;
    assert!(queued.contains(&("note".into(), codec::id(before))));
    assert!(queued.contains(&("setting".into(), "settings".into())));
    assert_eq!(db.sync_docs_to_upload(10).await.unwrap(), vec![before], "its body still has to go up");
    let last = db.sync_changes(1000).await.unwrap().last().unwrap().seq;
    db.sync_drop_changes(last).await.unwrap();

    // Writes after that are captured: rows as changes, bodies as updates
    let after = note(&db, "After", "New").await;
    db.rename_note(before, "Renamed").await.unwrap();
    db.set_note_body(before, "Old body, typed", Author::User, None).await.unwrap();
    db.upsert_segment(&segment(after, "live words", false)).await.unwrap();
    let final_line = segment(after, "said and done", true);
    db.upsert_segment(&final_line).await.unwrap();
    let seen = changes(&db).await;
    assert!(seen.contains(&("note".into(), codec::id(after))));
    assert!(seen.contains(&("note".into(), codec::id(before))));
    assert!(seen.contains(&("segment".into(), codec::id(final_line.id))));
    assert_eq!(seen.iter().filter(|(c, _)| c == "segment").count(), 1, "live partial lines aren't captured");
    let outbox = db.sync_outbox(10).await.unwrap();
    assert!(outbox.iter().any(|u| u.note_id == after), "a new note's whole document is queued");
    assert!(outbox.iter().any(|u| u.note_id == before), "an edit is queued");

    // Starting again for the same account carries on; another account starts afresh
    assert!(!db.sync_start("https://a.example acct").await.unwrap());
    assert!(!changes(&db).await.is_empty());
    assert!(db.sync_start("https://b.example other").await.unwrap());
    assert!(db.sync_outbox(10).await.unwrap().is_empty());
    db.sync_stop().await.unwrap();
    assert!(changes(&db).await.is_empty());
    assert_eq!(db.sync_state().await.unwrap(), SyncState { capturing: false, account: String::new(), hlc: String::new() });
}

#[tokio::test]
async fn queued_updates_rebuild_the_document_elsewhere() {
    let db = db().await;
    db.sync_start("acct").await.unwrap();
    let id = note(&db, "Plan", "One").await;
    db.set_note_body(id, "One\n\nTwo", Author::User, None).await.unwrap();
    db.set_note_body(id, "Zero\n\nOne\n\nTwo", Author::Ai, None).await.unwrap();
    let replica = NoteDoc::with_client_id(77);
    for update in db.sync_outbox(10).await.unwrap() {
        replica.apply_update_v2(&update.update).unwrap();
    }
    assert_eq!(replica.to_markdown().unwrap(), "Zero\n\nOne\n\nTwo");
    let last = db.sync_outbox_last(id).await.unwrap().unwrap();
    db.sync_drop_outbox(id, last).await.unwrap();
    assert!(db.sync_outbox(10).await.unwrap().is_empty());
}

#[tokio::test]
async fn rows_read_as_fields_with_properties() {
    let db = db().await;
    let id = note(&db, "Plan", "---\naliases: [Roadmap]\n---\nBody").await;
    let row = db.sync_read_local("note", &codec::id(id)).await.unwrap().unwrap();
    assert_eq!(row.fields["title"], "Plan");
    assert_eq!(row.fields["properties"], "aliases: [Roadmap]");
    assert_eq!(row.fields["deleted_at"], Value::Null);
    assert!(row.stamp.is_some());
    assert!(!row.fields.contains_key("body_md") && !row.fields.contains_key("audio_path"));
    assert!(db.sync_read_local("note", &codec::id(new_id())).await.unwrap().is_none());
    let settings = db.sync_read_local("setting", "settings").await.unwrap().unwrap();
    assert_eq!(settings.fields["/appearance/theme"], "system");
    assert!(!settings.fields.contains_key("/transcription/engine"), "device settings stay here");
}

// ---------- Apply ---------- //

#[tokio::test]
async fn applying_writes_rows_without_capturing_them() {
    let db = db().await;
    db.sync_start("acct").await.unwrap();
    db.sync_drop_changes(i64::MAX).await.unwrap();
    let id = new_id().to_string();
    let note_fields = fields(json!({
        "title": "From the other computer", "kind": "manual", "position": 1.0, "created_at": "2026-11-20T10:00:00.000000Z",
        "updated_at": "2026-11-20T10:00:00.000000Z", "deleted_at": null, "properties": "aliases: [Far]", "snippet": ""
    }));
    let report = db.sync_apply(&[RemoteRow { collection: "note".into(), local_id: id.clone(), fields: Some(note_fields) }]).await.unwrap();
    assert_eq!(report.outcomes, vec![Applied::Done]);
    assert!(report.scopes.contains(&DataScope::Notes));
    let note_id = codec::parse_id(&id).unwrap();
    let stored = db.get_note(note_id).await.unwrap();
    assert_eq!(stored.title, "From the other computer");
    assert_eq!(stored.body_md, "---\naliases: [Far]\n---\n\n");
    assert_eq!(db.search_notes("other computer", 5).await.unwrap().len(), 1, "it has its search row");
    assert!(changes(&db).await.is_empty(), "nothing echoes back");

    // Its body arrives as document updates
    let remote = NoteDoc::with_client_id(5);
    remote.apply_markdown("Written far away").unwrap();
    let outcome = db.apply_remote_doc(note_id, &[remote.encode_state_v2()]).await.unwrap();
    assert_eq!(outcome, RemoteDoc::Changed { body_md: "---\naliases: [Far]\n---\n\nWritten far away".into() });
    assert_eq!(db.apply_remote_doc(note_id, &[remote.encode_state_v2()]).await.unwrap(), RemoteDoc::Unchanged);
    assert_eq!(db.apply_remote_doc(new_id(), &[remote.encode_state_v2()]).await.unwrap(), RemoteDoc::MissingNote);
    assert!(changes(&db).await.is_empty() && db.sync_outbox(10).await.unwrap().is_empty());
    assert_eq!(db.search_notes("far away", 5).await.unwrap().len(), 1);

    // Deleted elsewhere: gone here, search row too
    db.sync_apply(&[RemoteRow { collection: "note".into(), local_id: id, fields: None }]).await.unwrap();
    assert!(db.get_note(note_id).await.is_err());
    assert!(db.search_notes("far away", 5).await.unwrap().is_empty());
}

#[tokio::test]
async fn a_row_waits_for_its_parent_and_a_local_change_waits_to_be_recorded() {
    let db = db().await;
    db.sync_start("acct").await.unwrap();
    let note_id = new_id().to_string();
    let line = fields(json!({ "note_id": note_id, "speaker_id": null, "channel": "mic", "start_ms": 0, "end_ms": 900, "text": "hello there", "is_final": 1 }));
    let segment_row = RemoteRow { collection: "segment".into(), local_id: new_id().to_string(), fields: Some(line) };
    let report = db.sync_apply(std::slice::from_ref(&segment_row)).await.unwrap();
    assert_eq!(report.outcomes, vec![Applied::Deferred]);

    // Once the note is there it applies, and its transcript is searchable
    let note_fields = fields(json!({ "title": "Call", "kind": "meeting", "position": 1.0, "created_at": "2026-11-20T10:00:00.000000Z", "updated_at": "2026-11-20T10:00:00.000000Z" }));
    let note_row = RemoteRow { collection: "note".into(), local_id: note_id.clone(), fields: Some(note_fields) };
    let report = db.sync_apply(&[segment_row.clone(), note_row]).await.unwrap();
    assert_eq!(report.outcomes, vec![Applied::Done, Applied::Done], "parents apply first within a batch");
    assert!(report.notes.contains(&codec::parse_id(&note_id).unwrap()));
    assert_eq!(db.search_notes("hello there", 5).await.unwrap().len(), 1);

    // A local rename not yet recorded isn't overwritten
    db.sync_drop_changes(i64::MAX).await.unwrap();
    db.rename_note(codec::parse_id(&note_id).unwrap(), "Mine").await.unwrap();
    let theirs = RemoteRow { collection: "note".into(), local_id: note_id.clone(), fields: Some(fields(json!({ "title": "Theirs" }))) };
    assert_eq!(db.sync_apply(&[theirs]).await.unwrap().outcomes, vec![Applied::Busy]);
    assert_eq!(db.get_note(codec::parse_id(&note_id).unwrap()).await.unwrap().title, "Mine");

    // Unknown collections and bad values are skipped, not fatal
    let odd = RemoteRow { collection: "hologram".into(), local_id: "x".into(), fields: Some(Fields::new()) };
    let bad = RemoteRow { collection: "category".into(), local_id: new_id().to_string(), fields: Some(fields(json!({ "name": 5, "position": 1.0 }))) };
    assert_eq!(db.sync_apply(&[odd, bad]).await.unwrap().outcomes, vec![Applied::Skipped, Applied::Skipped]);
}

#[tokio::test]
async fn two_yous_become_one_keeping_the_lower_id() {
    let db = db().await;
    db.sync_start("acct").await.unwrap();
    let mine = db.ensure_self_person().await.unwrap();
    let note_id = note(&db, "Call", "").await;
    let speaker = db.create_speaker(note_id, NewSpeaker { label: "You".into(), color_index: 1, is_self: true, embedding: None }).await.unwrap();
    db.link_speaker(speaker.id, Some(mine.id)).await.unwrap();
    db.sync_drop_changes(i64::MAX).await.unwrap();

    // The other computer's "You" has a lower id: it's kept, and ours folds into it
    let theirs = "00000000-0000-7000-8000-000000000001".to_string();
    let you = fields(json!({ "name": "You", "color_index": 1, "voiceprint": null, "sample_count": 0, "created_at": "2026-11-01T10:00:00.000000Z", "is_self": 1 }));
    let report = db.sync_apply(&[RemoteRow { collection: "person".into(), local_id: theirs.clone(), fields: Some(you.clone()) }]).await.unwrap();
    assert_eq!(report.outcomes, vec![Applied::Done]);
    let people = db.list_people().await.unwrap();
    assert_eq!(people.iter().filter(|p| p.is_self).count(), 1);
    assert_eq!(db.ensure_self_person().await.unwrap().id.to_string(), theirs);
    assert_eq!(db.get_speaker(speaker.id).await.unwrap().person_id.map(|id| id.to_string()), Some(theirs.clone()));
    let seen = changes(&db).await;
    assert!(seen.contains(&("speaker".into(), codec::id(speaker.id))), "the moved speaker is sent");
    assert!(seen.contains(&("person".into(), codec::id(mine.id))), "and ours is deleted everywhere");

    // A higher id from elsewhere is kept as an ordinary person until its device folds it
    let higher = "ffffffff-0000-7000-8000-000000000001".to_string();
    db.sync_apply(&[RemoteRow { collection: "person".into(), local_id: higher.clone(), fields: Some(you) }]).await.unwrap();
    assert_eq!(db.ensure_self_person().await.unwrap().id.to_string(), theirs);
    assert!(db.list_people().await.unwrap().iter().any(|p| p.id.to_string() == higher && !p.is_self));
}

#[tokio::test]
async fn personal_settings_apply_and_device_ones_stay() {
    let db = db().await;
    let mut settings = Settings::default();
    settings.transcription.model_id = "small".into();
    db.set_settings(&settings).await.unwrap();
    let incoming = fields(json!({ "/appearance/theme": "dark", "/transcription/model_id": "tiny", "/sounds/enabled": "loud" }));
    let report = db.sync_apply(&[RemoteRow { collection: "setting".into(), local_id: "settings".into(), fields: Some(incoming) }]).await.unwrap();
    assert!(report.settings_changed);
    let after = db.get_settings().await.unwrap();
    assert_eq!(after.appearance.theme, ThemeMode::Dark);
    assert_eq!(after.transcription.model_id, "small", "not a personal setting");
    assert!(after.sounds.enabled, "a value that doesn't fit is dropped");
}

// ---------- Shared notes ---------- //

#[tokio::test]
async fn a_share_saved_again_takes_the_server_listing_as_it_is() {
    let db = db().await;
    let mut share = NoteShare { space_id: "space".into(), note_id: None, role: 3, owner_id: "owner".into(), owner_name: "Ada".into(), waiting: false, shared_at: cilica_domain::now() };
    db.save_share(&share).await.unwrap();

    // The server's own date replaces the one this computer set when it shared the note, so the
    // next round finds nothing changed
    share.shared_at = share.shared_at - chrono::TimeDelta::seconds(5);
    db.save_share(&share).await.unwrap();
    assert_eq!(db.shared_spaces().await.unwrap(), vec![share]);
}
