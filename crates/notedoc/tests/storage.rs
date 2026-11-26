//! Documents as the app stores them: v2 state, reopened for each edit with the device's client ID.

use cilica_notedoc::{IMPORT_CLIENT_ID, NoteDoc};

/// The client ID the tests use for "this device".
const DEVICE: u64 = 0x1234_5678;
/// The client ID of a live editor replica.
const EDITOR: u64 = 0x0abc_def0;

/// Opens `state`, applies `markdown` as an edit by the device, and returns the new state.
fn edit_stored(state: &[u8], markdown: &str) -> Vec<u8> {
    let note = NoteDoc::load(state, DEVICE).expect("stored state opens");
    note.apply_markdown(markdown).expect("edit applies");
    note.encode_state_v2()
}

#[test]
fn stored_state_round_trips_in_v2() {
    let note = NoteDoc::from_update(&NoteDoc::import("# Plan\n\n- ship\n- hire")).unwrap();
    let state = note.encode_state_v2();
    let opened = NoteDoc::load(&state, DEVICE).unwrap();
    assert_eq!(opened.to_markdown().unwrap(), "# Plan\n\n- ship\n- hire");
    assert_eq!(opened.state_vector(), note.state_vector());
}

#[test]
fn edits_from_reopened_state_reuse_the_device_id_safely() {
    let mut state = NoteDoc::from_update(&NoteDoc::import("One"))
        .unwrap()
        .encode_state_v2();

    // An editor opened before the device's edits keeps up only through diffs
    let editor = NoteDoc::with_client_id(EDITOR);
    editor
        .apply_update(&NoteDoc::load(&state, DEVICE).unwrap().encode_state_as_update())
        .unwrap();

    // Each edit reopens the stored state; the device's clock carries on from it
    for (i, markdown) in ["One two", "One two three", "Zero one two three"].iter().enumerate() {
        let before = editor.state_vector();
        state = edit_stored(&state, markdown);
        let stored = NoteDoc::load(&state, DEVICE).unwrap();
        editor
            .apply_update(&stored.encode_diff(&before).unwrap())
            .unwrap();
        assert_eq!(editor.to_markdown().unwrap(), *markdown, "edit {i}");
    }

    // The editor's own typing merges back into the stored state
    let stored = NoteDoc::load(&state, DEVICE).unwrap();
    let theirs = NoteDoc::with_client_id(EDITOR);
    theirs.apply_update(&editor.encode_state_as_update()).unwrap();
    theirs.apply_markdown("Zero one two three four").unwrap();
    stored
        .apply_update(&theirs.encode_diff(&stored.state_vector()).unwrap())
        .unwrap();
    assert_eq!(stored.to_markdown().unwrap(), "Zero one two three four");
}

#[test]
fn an_import_is_pristine_until_edited() {
    let state = NoteDoc::from_update(&NoteDoc::import("Notes"))
        .unwrap()
        .encode_state_v2();
    assert!(NoteDoc::load(&state, DEVICE).unwrap().is_pristine_import());
    let edited = edit_stored(&state, "Notes, edited");
    assert!(!NoteDoc::load(&edited, DEVICE).unwrap().is_pristine_import());
    assert_ne!(DEVICE, IMPORT_CLIENT_ID);
}

#[test]
fn a_damaged_state_is_an_error_not_an_empty_note() {
    assert!(NoteDoc::load(&[0xff, 0x00, 0x13], DEVICE).is_err());
}

#[test]
fn changes_are_tracked_for_edits_and_updates() {
    let note = NoteDoc::load(&NoteDoc::from_markdown("Same").encode_state_v2(), DEVICE).unwrap();
    let changes = note.track_changes().unwrap();
    note.apply_markdown("Same").unwrap();
    assert!(!changes.any(), "an edit to the same text changes nothing");
    note.apply_markdown("").unwrap();
    assert!(changes.any(), "a deletion is a change");

    // What was recorded brings another replica to the same document
    let replica = NoteDoc::load(&NoteDoc::from_markdown("Same").encode_state_v2(), DEVICE + 2).unwrap();
    let base = replica.encode_state_v2();
    let fresh = NoteDoc::load(&base, DEVICE).unwrap();
    let recorder = fresh.track_changes().unwrap();
    fresh.apply_markdown("Same, longer").unwrap();
    let updates = recorder.take();
    assert_eq!(updates.len(), 1);
    assert!(recorder.take().is_empty(), "taking leaves nothing behind");
    for update in &updates {
        replica.apply_update_v2(update).unwrap();
    }
    assert_eq!(replica.to_markdown().unwrap(), "Same, longer");
}

#[test]
fn an_empty_document_takes_an_edit() {
    let note = NoteDoc::with_client_id(DEVICE);
    note.apply_markdown("# Heading\n\nmore").unwrap();
    assert_eq!(note.to_markdown().unwrap(), "# Heading\n\nmore");
    note.apply_markdown("").unwrap();
    assert_eq!(note.to_markdown().unwrap(), "");
    note.apply_markdown("Again").unwrap();
    assert_eq!(note.to_markdown().unwrap(), "Again");
}
