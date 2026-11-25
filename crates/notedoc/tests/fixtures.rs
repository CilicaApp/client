//! The fixture corpus against the real editor.
//!
//! For every `tests/fixtures/*.md` this builds the document tree, the Yjs document and the
//! Markdown, and checks them against what the editor produced (`golden/<name>.editor.json` and
//! `.editor.ybin`, written by `apps/desktop/src/features/note/editor/notedoc.test.ts`). Run with
//! `NOTEDOC_BLESS=1` to rewrite this side's goldens (`<name>.rust.json`, `.rust.ybin`), which the
//! editor's test checks in turn.

use std::fs;
use std::path::{Path, PathBuf};

use cilica_notedoc::{NoteDoc, markdown_to_node, node_to_markdown};
use serde_json::{Value, json};

/// Fixtures where the editor and this crate are known to disagree, with why. Each is a lossy
/// case written up in `docs/sync/notedoc-spike.md`.
const KNOWN_DIFFERENCES: &[(&str, &str)] = &[
    (
        "inline-images",
        "the editor keeps an image inside a paragraph (or a link), which its schema rejects and \
         y-prosemirror deletes on read; the crate makes the image a block of its own",
    ),
    (
        "divergent-crossing-marks",
        "marked and CommonMark pair crossing `**`/`*` delimiters differently",
    ),
    (
        "divergent-ordered-indent",
        "marked nests a child indented less than a wide marker; CommonMark does not",
    ),
    (
        "divergent-empty-item",
        "marked reads a bare `- ` line after an empty item as text; CommonMark as an empty item",
    ),
    (
        "divergent-break-indent",
        "marked keeps spaces at the start of the line after a hard break; CommonMark drops them",
    ),
];

/// Fixed so blessed updates are reproducible.
const CLIENT_ID: u64 = 1;

/// The directory of fixtures.
fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

/// Every fixture's name, sorted.
fn names() -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(fixtures())
        .expect("fixtures directory")
        .filter_map(|e| {
            e.ok()?
                .file_name()
                .to_str()?
                .strip_suffix(".md")
                .map(str::to_string)
        })
        .collect();
    names.sort();
    names
}

/// What this crate makes of one fixture, in the editor golden's shape, and its Yjs update.
fn rust_golden(markdown: &str) -> (Value, Vec<u8>) {
    let node = markdown_to_node(markdown);
    let note = NoteDoc::with_client_id(CLIENT_ID);
    note.set_node(&node);
    let golden = json!({
        "pm": node.to_json(),
        "ydoc": note.dump(),
        "markdown": node_to_markdown(&node),
        "markdownFromY": note.to_markdown().expect("readable document"),
    });
    (golden, note.encode_state_as_update())
}

/// Reads a JSON file.
fn read_json(path: &Path) -> Value {
    serde_json::from_str(
        &fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display())),
    )
    .expect("valid JSON")
}

/// Every fixture builds the editor's tree, Yjs structure and Markdown, and opens the editor's update.
#[test]
fn fixtures_match_the_editor() {
    let golden_dir = fixtures().join("golden");
    let bless = std::env::var("NOTEDOC_BLESS").is_ok_and(|v| v == "1");
    let mut failures: Vec<String> = Vec::new();

    for name in names() {
        let markdown = fs::read_to_string(fixtures().join(format!("{name}.md"))).expect("fixture");
        let (rust, update) = rust_golden(&markdown);
        let rust_file = golden_dir.join(format!("{name}.rust.json"));

        // Bless this side, or check it is current
        if bless {
            fs::write(
                &rust_file,
                format!("{}\n", serde_json::to_string_pretty(&rust).expect("JSON")),
            )
            .expect("write golden");
            fs::write(golden_dir.join(format!("{name}.rust.ybin")), &update).expect("write update");
        } else if !rust_file.exists() || read_json(&rust_file) != rust {
            failures.push(format!(
                "{name}: rust golden is stale, run with NOTEDOC_BLESS=1"
            ));
        }

        // Compare with the editor
        let editor = read_json(&golden_dir.join(format!("{name}.editor.json")));
        let known = KNOWN_DIFFERENCES.iter().any(|(n, _)| *n == name);
        for key in ["pm", "ydoc", "markdown", "markdownFromY"] {
            if rust[key] != editor[key] && !known {
                failures.push(format!(
                    "{name}: {key} differs\n  rust:   {}\n  editor: {}",
                    serde_json::to_string(&rust[key]).unwrap_or_default(),
                    serde_json::to_string(&editor[key]).unwrap_or_default()
                ));
            }
        }

        // Reading what the editor wrote and writing it again gives what the editor writes again
        if let Some(written) = editor["markdown"].as_str() {
            let again = node_to_markdown(&markdown_to_node(written));
            if editor["markdownTwice"] != again.as_str() && !known {
                failures.push(format!(
                    "{name}: second pass differs\n  rust:   {again:?}\n  editor: {}",
                    editor["markdownTwice"]
                ));
            }
        }

        // The editor's own Yjs update opens here as the same Markdown
        let editor_update =
            fs::read(golden_dir.join(format!("{name}.editor.ybin"))).expect("editor update");
        let opened = NoteDoc::from_update(&editor_update).and_then(|d| d.to_markdown());
        match opened {
            Ok(md) if editor["markdownFromY"] == md.as_str() => {}
            Ok(md) if known => drop(md),
            Ok(md) => failures.push(format!("{name}: editor update opens as {md:?}")),
            Err(e) => failures.push(format!("{name}: editor update does not open: {e}")),
        }
    }
    assert!(
        failures.is_empty(),
        "{} problems:\n{}",
        failures.len(),
        failures.join("\n")
    );
}
