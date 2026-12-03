//! Assistant edits as Yjs transactions, merged with concurrent typing.
//!
//! One replica types into a paragraph (what the editor's binding does for each keystroke:
//! an insert into the paragraph's `XmlText`); another applies an assistant-style edit through
//! [`NoteDoc::apply_markdown`]. They exchange updates in both directions and must converge on the
//! same document, keep the typing unless the assistant deleted that block, and keep the edit.

use std::fs;
use std::path::Path;

use cilica_notedoc::{FRAGMENT, Node, NodeType, NoteDoc, markdown_to_node, node_to_markdown};
use proptest::prelude::*;
use serde_json::json;
use yrs::types::text::YChange;
use yrs::{Any, Out, Text, Transact, XmlFragment, XmlOut, XmlTextRef};

// ---------- Replicas ---------- //

/// A replica opened from `update` with its own client ID.
fn replica(update: &[u8], client_id: u64) -> NoteDoc {
    let note = NoteDoc::with_client_id(client_id);
    note.apply_update(update).expect("update applies");
    note
}

/// Sends each replica what the other is missing.
fn exchange(a: &NoteDoc, b: &NoteDoc) {
    let to_b = a.encode_diff(&b.state_vector()).expect("diff");
    let to_a = b.encode_diff(&a.state_vector()).expect("diff");
    b.apply_update(&to_b).expect("apply");
    a.apply_update(&to_a).expect("apply");
}

/// Every word of a document's text, for checking what survived a merge.
fn plain_text(node: &Node) -> String {
    let mut out = String::from(node.text_str());
    for child in &node.content {
        out.push_str(&plain_text(child));
        out.push(' ');
    }
    out
}

/// The text runs a person can type into (inside paragraphs and headings), with the index of
/// the top-level block each sits in.
fn typing_slots(note: &NoteDoc) -> Vec<(u32, XmlTextRef)> {
    /// Collects text runs under `parent`, remembering the top-level block.
    fn walk<P: XmlFragment>(
        txn: &yrs::Transaction,
        parent: &P,
        top: Option<u32>,
        in_text_block: bool,
        out: &mut Vec<(u32, XmlTextRef)>,
    ) {
        for (i, child) in parent.children(txn).enumerate() {
            let top = top.unwrap_or(i as u32);
            match child {
                XmlOut::Text(text) if in_text_block => out.push((top, text)),
                XmlOut::Element(element) => {
                    let text_block = matches!(element.tag().as_ref(), "paragraph" | "heading");
                    walk(txn, &element, Some(top), text_block, out);
                }
                _ => {}
            }
        }
    }
    let fragment = note.doc().get_or_insert_xml_fragment(FRAGMENT);
    let txn = note.doc().transact();
    let mut out = Vec::new();
    walk(&txn, &fragment, None, false, &mut out);
    out
}

/// Types `typed` into one text run at a character boundary picked by `at`, as the editor does.
/// Returns the top-level block typed into, or `None` when the note has nowhere to type.
fn type_into(note: &NoteDoc, slot: usize, at: usize, typed: &str) -> Option<u32> {
    let slots = typing_slots(note);
    let (top, text) = slots.get(slot % slots.len().max(1))?.clone();
    let mut txn = note.doc().transact_mut();
    let current: String = text
        .diff(&txn, YChange::identity)
        .into_iter()
        .filter_map(|d| match d.insert {
            Out::Any(Any::String(s)) => Some(s.to_string()),
            _ => None,
        })
        .collect();
    let boundaries: Vec<u32> = std::iter::once(0)
        .chain(current.chars().scan(0u32, |acc, c| {
            *acc += c.len_utf16() as u32;
            Some(*acc)
        }))
        .collect();
    let offset = boundaries[at % boundaries.len()];
    text.insert(&mut txn, offset, typed);
    Some(top)
}

// ---------- Assistant edits ---------- //

/// An edit the assistant proposes, as a change to the Markdown of the note.
#[derive(Debug, Clone, Copy)]
enum AssistantEdit {
    /// Rewrite a paragraph's text.
    Rewrite,
    /// Add a sentence to the end of a paragraph.
    Append,
    /// Insert a new paragraph after a block.
    InsertAfter,
    /// Add an item to the first list.
    AddListItem,
    /// Delete a block.
    Delete,
    /// Turn a paragraph into a heading.
    MakeHeading,
}

/// What the assistant writes, so tests can find it after the merge.
const WRITTEN: &str = "Cilica wrote this";

/// Applies `edit` to block `block` (wrapping around) of `note` the way the assistant would: by
/// proposing new Markdown. Returns the top-level block the edit removed, if any.
fn assistant_edit(note: &NoteDoc, edit: AssistantEdit, block: usize) -> Option<u32> {
    let mut doc = note.to_node().expect("readable");
    let paragraphs: Vec<usize> = doc
        .content
        .iter()
        .enumerate()
        .filter(|(_, n)| n.kind == NodeType::Paragraph && !n.content.is_empty())
        .map(|(i, _)| i)
        .collect();
    let target = paragraphs.get(block % paragraphs.len().max(1)).copied();
    let text = |s: &str| Node::text(s, vec![]);
    let mut removed = None;
    match (edit, target) {
        (AssistantEdit::Rewrite, Some(i)) => {
            doc.content[i].content = vec![text(&format!("{WRITTEN}, replacing the paragraph."))]
        }
        (AssistantEdit::Append, Some(i)) => {
            doc.content[i].content.push(text(&format!(" {WRITTEN}.")))
        }
        (AssistantEdit::InsertAfter, _) => {
            let at = (block % doc.content.len()) + 1;
            doc.content.insert(
                at,
                Node::with_content(NodeType::Paragraph, vec![text(WRITTEN)]),
            );
        }
        (AssistantEdit::AddListItem, _) => match doc
            .content
            .iter_mut()
            .find(|n| n.kind == NodeType::BulletList)
        {
            Some(list) => list.content.push(Node::with_content(
                NodeType::ListItem,
                vec![Node::with_content(NodeType::Paragraph, vec![text(WRITTEN)])],
            )),
            None => doc
                .content
                .push(markdown_to_node(&format!("- {WRITTEN}")).content.remove(0)),
        },
        (AssistantEdit::Delete, Some(i)) => {
            doc.content.remove(i);
            removed = Some(i as u32);
        }
        (AssistantEdit::MakeHeading, Some(i)) => {
            let content = std::mem::take(&mut doc.content[i].content);
            doc.content[i] = Node::with_content(NodeType::Heading, content).attr("level", 2);
            removed = Some(i as u32);
        }
        _ => doc
            .content
            .push(Node::with_content(NodeType::Paragraph, vec![text(WRITTEN)])),
    }
    note.apply_markdown(&node_to_markdown(&doc))
        .expect("edit applies");
    removed
}

/// Notes the merge tests start from.
const BASES: &[&str] = &[
    "# Weekly sync\n\nWe agreed to ship the shorter onboarding.\n\nPricing stays as it is for now.\n\n- Priya drafts the email\n- Marco fixes the bug",
    "First paragraph with **bold** and *italic* words.\n\nSecond paragraph with a [link](https://cilica.app).\n\nThird, with [[A wiki link]] in it.",
    "- [ ] open task\n- [x] done task\n\nA closing paragraph, with ü and 日本語.\n\n> A quote that stays put.",
];

// ---------- Properties ---------- //

proptest! {
    #![proptest_config(ProptestConfig::with_cases(192))]

    /// Typing and an assistant edit made at the same time converge, and keep both.
    #[test]
    fn typing_and_assistant_edits_converge(
        base in 0..BASES.len(),
        slot in 0usize..16,
        at in 0usize..200,
        typed in "[a-zA-Z]{1,12}",
        edit in prop_oneof![
            Just(AssistantEdit::Rewrite),
            Just(AssistantEdit::Append),
            Just(AssistantEdit::InsertAfter),
            Just(AssistantEdit::AddListItem),
            Just(AssistantEdit::Delete),
            Just(AssistantEdit::MakeHeading),
        ],
        block in 0usize..8,
        typing_first in any::<bool>(),
    ) {
        let update = NoteDoc::import(BASES[base]);
        let person = replica(&update, 101);
        let assistant = replica(&update, 202);

        // Both change the note before hearing from the other
        let typed = format!("Q{typed}Z");
        let (typed_block, removed) = if typing_first {
            let t = type_into(&person, slot, at, &typed);
            (t, assistant_edit(&assistant, edit, block))
        } else {
            let r = assistant_edit(&assistant, edit, block);
            (type_into(&person, slot, at, &typed), r)
        };
        exchange(&person, &assistant);

        // Same document and Markdown on both sides
        prop_assert_eq!(person.dump(), assistant.dump());
        let markdown = person.to_markdown().expect("readable");
        prop_assert_eq!(&markdown, &assistant.to_markdown().expect("readable"));

        // The typing survives unless its block was removed, and the edit is there
        let text = plain_text(&person.to_node().expect("readable"));
        if typed_block.is_some() && typed_block != removed {
            prop_assert!(text.contains(&typed), "typing lost: {typed:?} not in {markdown:?}");
        }
        if !matches!(edit, AssistantEdit::Delete | AssistantEdit::MakeHeading) {
            prop_assert!(text.contains(WRITTEN), "edit lost in {markdown:?}");
        }

        // The merged document reads back as itself
        let reread = NoteDoc::from_markdown(&markdown).to_markdown().expect("readable");
        prop_assert_eq!(reread, markdown);
    }

    /// Two people typing at once (one of them being the assistant streaming text) converge.
    #[test]
    fn concurrent_typing_converges(
        base in 0..BASES.len(),
        slots in (0usize..16, 0usize..16),
        ats in (0usize..200, 0usize..200),
        typed in ("[a-z]{1,8}", "[A-Z]{1,8}"),
    ) {
        let update = NoteDoc::import(BASES[base]);
        let a = replica(&update, 7);
        let b = replica(&update, 8);
        type_into(&a, slots.0, ats.0, &typed.0);
        type_into(&b, slots.1, ats.1, &typed.1);
        exchange(&a, &b);
        prop_assert_eq!(a.dump(), b.dump());
        let text = plain_text(&a.to_node().expect("readable"));
        prop_assert!(text.contains(&typed.0) && text.contains(&typed.1));
    }
}

// ---------- Scenarios ---------- //

/// The assistant rewriting the end of a paragraph while the person types at its start keeps
/// both: the paragraph's text is spliced, not replaced.
#[test]
fn assistant_and_person_in_the_same_paragraph() {
    let update = NoteDoc::import("Ship the shorter onboarding on Monday.\n\nPricing stays.");
    let person = replica(&update, 1);
    let assistant = replica(&update, 2);

    type_into(&person, 0, 0, "Please ");
    assistant
        .apply_markdown("Ship the shorter onboarding on **Tuesday**.\n\nPricing stays.")
        .expect("edit");
    exchange(&person, &assistant);

    let expected = "Please Ship the shorter onboarding on **Tuesday**.\n\nPricing stays.";
    assert_eq!(person.to_markdown().expect("readable"), expected);
    assert_eq!(assistant.to_markdown().expect("readable"), expected);
}

/// Importing the same Markdown on two devices gives the same items, so merging the two
/// imports does not double the note.
#[test]
fn imports_on_two_devices_merge_into_one() {
    let markdown = "# Plan\n\n- [ ] **Ship** it\n- [x] Test [it](https://x.y)\n\n| a | b |\n| --- | --- |\n| 1 | 2 |";
    let laptop = NoteDoc::from_update(&NoteDoc::import(markdown)).expect("opens");
    let desktop = NoteDoc::from_update(&NoteDoc::import(markdown)).expect("opens");
    exchange(&laptop, &desktop);
    let once = NoteDoc::from_markdown(markdown)
        .to_markdown()
        .expect("readable");
    assert_eq!(laptop.to_markdown().expect("readable"), once);
    assert_eq!(desktop.to_markdown().expect("readable"), once);
}

/// A note converted independently with random client IDs (what the plan must avoid) doubles.
#[test]
fn independent_conversions_double_the_note() {
    let a = NoteDoc::from_markdown("One paragraph.");
    let b = NoteDoc::from_markdown("One paragraph.");
    exchange(&a, &b);
    assert_eq!(
        a.to_markdown()
            .expect("readable")
            .matches("One paragraph.")
            .count(),
        2
    );
}

/// Applying any note's Markdown to any other note's document lands exactly on the target,
/// whatever mix of kept, spliced, recursed and replaced nodes that takes.
#[test]
fn apply_markdown_reaches_any_target() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let mut corpus: Vec<String> = fs::read_dir(&dir)
        .expect("fixtures")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "md"))
        .map(|p| fs::read_to_string(p).expect("fixture"))
        .collect();
    corpus.extend(BASES.iter().map(|s| s.to_string()));
    for from in &corpus {
        for to in &corpus {
            let note = NoteDoc::from_markdown(from);
            note.apply_markdown(to).expect("edit");
            assert_eq!(
                note.to_node().expect("readable"),
                markdown_to_node(to),
                "from {from:?}"
            );
        }
    }
}

/// Block-level edits by index.
#[test]
fn replaces_and_inserts_blocks() {
    let note = NoteDoc::from_markdown("A\n\nB\n\nC");
    note.replace_blocks(1, 1, "- one\n- two").expect("replace");
    note.replace_blocks(0, 0, "# Title").expect("insert");
    note.replace_blocks(3, 1, "").expect("delete");
    assert_eq!(
        note.to_markdown().expect("readable"),
        "# Title\n\nA\n\n- one\n- two"
    );
    assert!(note.replace_blocks(9, 0, "x").is_err());
}

/// Rewriting a paragraph around inline atoms keeps the text after the edit in place, even when
/// atoms before it were removed (the text that follows the new atoms moves after them).
#[test]
fn rewrites_text_between_inline_atoms() {
    let note = NoteDoc::from_markdown("Attendees: [[Priya]], [[Marco]] and more.");
    let target = "Einstein wrote $E$ in 1905, and $a$ stays.";
    note.apply_markdown(target).expect("edit");
    assert_eq!(note.to_node().expect("readable"), markdown_to_node(target));
}

// ---------- Cross-check with the editor ---------- //

/// Writes (with `NOTEDOC_BLESS=1`) or checks the merge fixture `notedoc.test.ts` replays in the
/// real editor: a base document, an assistant edit made in Rust as a Yjs update, and the
/// Markdown expected after the editor types at the end of the first paragraph and receives it.
#[test]
fn editor_merge_fixture() {
    let golden = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/golden");
    let base_md = "Ship the shorter onboarding.\n\nThe pricing paragraph the assistant rewrites.\n\n- one\n- two";
    let edited_md = "Ship the shorter onboarding.\n\nThe pricing paragraph, **rewritten** by the assistant.\n\n- one\n- two\n- three";

    // The base, the assistant's edit, and the person's typing
    let base = NoteDoc::import(base_md);
    let assistant = replica(&base, 2);
    let before = assistant.state_vector();
    assistant.apply_markdown(edited_md).expect("edit");
    let edit = assistant.encode_diff(&before).expect("diff");
    let person = replica(&base, 3);
    let paragraph_end = "Ship the shorter onboarding.".len();
    type_into(&person, 0, paragraph_end, " typed");
    person.apply_update(&edit).expect("apply");

    let expected = json!({
        "base": replica(&base, 4).to_markdown().expect("readable"),
        "edited": assistant.to_markdown().expect("readable"),
        "merged": person.to_markdown().expect("readable"),
    });
    assert_eq!(
        expected["merged"],
        "Ship the shorter onboarding. typed\n\nThe pricing paragraph, **rewritten** by the assistant.\n\n- one\n- two\n- three"
    );

    let file = golden.join("merge.rust.json");
    if std::env::var("NOTEDOC_BLESS").is_ok_and(|v| v == "1") {
        fs::write(
            &file,
            format!(
                "{}\n",
                serde_json::to_string_pretty(&expected).expect("JSON")
            ),
        )
        .expect("write");
        fs::write(golden.join("merge.base.ybin"), &base).expect("write");
        fs::write(golden.join("merge.edit.ybin"), &edit).expect("write");
    } else {
        let current: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(&file).expect("merge fixture, run with NOTEDOC_BLESS=1"),
        )
        .expect("JSON");
        assert_eq!(
            current, expected,
            "merge fixture is stale, run with NOTEDOC_BLESS=1"
        );
    }
}
