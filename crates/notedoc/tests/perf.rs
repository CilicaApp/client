//! Conversion speed on a large note. Prints timings with `--nocapture` (use `--release` for
//! real numbers); the bounds only catch something pathological.

use std::time::{Duration, Instant};

use cilica_notedoc::{NoteDoc, markdown_to_node, node_to_markdown};

/// A note of about `bytes` of Markdown mixing every block and mark the editor has.
fn large_note(bytes: usize) -> String {
    let section = |i: usize| {
        format!(
            "## Section {i}\n\nA paragraph with **bold**, *italic*, ~~strike~~, `code`, a [link](https://cilica.app/{i}), \
             [[Note {i}|an alias]], #tag/{i} and H~2~O at x^2^. It runs on for a while so the text is a fair size.\n\n\
             - First point for {i}\n- Second point with *emphasis*\n  - Nested detail\n\n\
             - [ ] Open task {i}\n- [x] Done task {i}\n\n\
             | Owner | Task | Due |\n| --- | --- | --- |\n| Priya | Email {i} | Fri |\n| Marco | Bug {i} | Thu |\n\n\
             > A quote for section {i}.\n\n```rust\nfn section_{i}() -> u32 {{ {i} }}\n```\n\n"
        )
    };
    let mut out = String::new();
    let mut i = 0;
    while out.len() < bytes {
        out.push_str(&section(i));
        i += 1;
    }
    out
}

/// Runs `f` `runs` times and returns the fastest run and the last result.
fn time<T>(runs: usize, mut f: impl FnMut() -> T) -> (Duration, T) {
    let mut best = Duration::MAX;
    let mut result = None;
    for _ in 0..runs {
        let start = Instant::now();
        let value = f();
        best = best.min(start.elapsed());
        result = Some(value);
    }
    (best, result.expect("at least one run"))
}

/// Every conversion of a 50 KB note, timed.
#[test]
fn converts_a_50kb_note_quickly() {
    let markdown = large_note(50_000);
    let runs = 5;

    let (parse, node) = time(runs, || markdown_to_node(&markdown));
    let (write_md, written) = time(runs, || node_to_markdown(&node));
    let (to_yjs, note) = time(runs, || {
        let note = NoteDoc::new();
        note.set_node(&node);
        note
    });
    let (from_yjs, read) = time(runs, || note.to_node().expect("readable"));
    let (round_trip, _) = time(runs, || {
        NoteDoc::from_markdown(&markdown)
            .to_markdown()
            .expect("readable")
    });
    let update = note.encode_state_as_update();
    let (open_update, opened) = time(runs, || NoteDoc::from_update(&update).expect("opens"));
    let edited = written.replacen("Second point with", "Second point, edited, with", 1);
    let (assistant_edit, _) = time(runs, || {
        let copy = NoteDoc::from_update(&update).expect("opens");
        copy.apply_markdown(&edited).expect("edit");
    });

    assert_eq!(read, node);
    assert_eq!(opened.to_markdown().expect("readable"), written);
    println!(
        "{} KB Markdown, {} blocks, Yjs update {} KB\n  Markdown -> tree      {parse:?}\n  tree -> Markdown      {write_md:?}\n  \
         tree -> Yjs           {to_yjs:?}\n  Yjs -> tree           {from_yjs:?}\n  Markdown -> Yjs -> Markdown {round_trip:?}\n  \
         open update           {open_update:?}\n  open + assistant edit {assistant_edit:?}",
        markdown.len() / 1000,
        node.content.len(),
        update.len() / 1000,
    );
    assert!(
        round_trip < Duration::from_secs(5),
        "round trip took {round_trip:?}"
    );
}
