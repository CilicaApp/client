//! Turning one document tree into another inside a Yjs transaction with as small a change as
//! possible, so edits made elsewhere at the same time merge instead of being overwritten.

use yrs::types::text::YChange;
use yrs::{Any, Out, Text, TransactionMut, Xml, XmlElementRef, XmlFragment, XmlOut};

use crate::markdown::text::utf16_len;
use crate::node::{Mark, Node};
use crate::schema::NodeType;
use crate::ydoc::YWriter;

/// One step of a block-level diff.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Step {
    /// The old and new child are equal.
    Keep,
    /// The old child is not in the new list.
    Delete,
    /// The new child is not in the old list.
    Insert,
}

/// Minimal-change updates of Yjs elements towards a target tree.
pub(crate) struct Sync;

impl Sync {
    /// Makes `parent`'s children (currently `old`) match `new`. Unchanged children stay; a changed
    /// child is updated in place when it keeps its type, and replaced otherwise.
    pub fn children<P: XmlFragment>(
        txn: &mut TransactionMut,
        parent: &P,
        old: &[Node],
        new: &[Node],
    ) {
        let steps = diff(old, new);
        let (mut oi, mut ni, mut y) = (0usize, 0usize, 0u32);
        let mut s = 0;
        while s < steps.len() {
            if steps[s] == Step::Keep {
                oi += 1;
                ni += 1;
                y += 1;
                s += 1;
                continue;
            }

            // A run of changes: pair deleted and inserted children of the same type
            let run_end = steps[s..]
                .iter()
                .position(|st| *st == Step::Keep)
                .map_or(steps.len(), |p| s + p);
            let deleted = steps[s..run_end]
                .iter()
                .filter(|st| **st == Step::Delete)
                .count();
            let inserted = run_end - s - deleted;
            for k in 0..deleted.max(inserted) {
                match (
                    old.get(oi).filter(|_| k < deleted),
                    new.get(ni).filter(|_| k < inserted),
                ) {
                    (Some(o), Some(n)) if o.kind == n.kind => {
                        Self::node(txn, parent, y, o, n);
                        oi += 1;
                        ni += 1;
                        y += 1;
                    }
                    (Some(_), Some(n)) => {
                        parent.remove_range(txn, y, 1);
                        YWriter::insert(txn, parent, y, std::slice::from_ref(n));
                        oi += 1;
                        ni += 1;
                        y += 1;
                    }
                    (Some(_), None) => {
                        parent.remove_range(txn, y, 1);
                        oi += 1;
                    }
                    (None, Some(n)) => {
                        YWriter::insert(txn, parent, y, std::slice::from_ref(n));
                        ni += 1;
                        y += 1;
                    }
                    (None, None) => {}
                }
            }
            s = run_end;
        }
    }

    /// Updates the element at `index` of `parent` from `old` to `new` (same type): attributes
    /// first, then its text or its children.
    fn node<P: XmlFragment>(
        txn: &mut TransactionMut,
        parent: &P,
        index: u32,
        old: &Node,
        new: &Node,
    ) {
        let Some(XmlOut::Element(element)) = parent.get(txn, index) else {
            return;
        };

        // Changed attributes; null ones are removed, as y-prosemirror never stores them
        for (key, value) in &new.attrs {
            if old.attrs.get(key) != Some(value) {
                if value.is_null() {
                    element.remove_attribute(txn, key);
                } else {
                    let mut single = Node::new(new.kind);
                    single.attrs = [(key.clone(), value.clone())].into_iter().collect();
                    YWriter::set_attrs(txn, &element, &single);
                }
            }
        }

        // Text blocks splice their text; containers recurse into their children
        if matches!(
            new.kind,
            NodeType::Paragraph | NodeType::Heading | NodeType::CodeBlock
        ) {
            Self::inline(txn, &element, old, new);
        } else {
            Self::children(txn, &element, &old.content, &new.content);
        }
    }

    /// Updates a text block's inline content by replacing only what lies between the common
    /// start and end of the old and new content (characters with their marks, and inline atoms
    /// such as wiki links and line breaks). Text typed concurrently outside that stretch, or
    /// inside it, survives the merge.
    fn inline(txn: &mut TransactionMut, element: &XmlElementRef, old: &Node, new: &Node) {
        let old_items = items(&old.content);
        let new_items = items(&new.content);
        let Some(places) = places(txn, element, old_items.len()) else {
            // The Yjs content does not line up with what was read: replace it whole
            let len = element.len(txn);
            element.remove_range(txn, 0, len);
            YWriter::insert(txn, element, 0, &new.content);
            return;
        };

        // Common start and end
        let prefix = old_items
            .iter()
            .zip(&new_items)
            .take_while(|(a, b)| a == b)
            .count();
        let max_suffix = old_items.len().min(new_items.len()) - prefix;
        let suffix = old_items
            .iter()
            .rev()
            .zip(new_items.iter().rev())
            .take(max_suffix)
            .take_while(|(a, b)| a == b)
            .count();
        let (old_end, new_end) = (old_items.len() - suffix, new_items.len() - suffix);
        if prefix == old_end && prefix == new_end {
            return;
        }

        // Where the new middle goes, decided before anything is removed
        let anchor = match (
            prefix.checked_sub(1).map(|i| (&old_items[i], places[i])),
            places.get(old_end),
        ) {
            (Some((Item::Char(c, _), place)), _) => Anchor::Text {
                child: place.child,
                offset: place.offset + c.len_utf16() as u32,
                original: place.child,
            },
            (_, Some(place)) if matches!(old_items[old_end], Item::Char(..)) => {
                // Removed text before it in its child, and removed atoms before its child, shift it
                let removed_before: u32 = (prefix..old_end)
                    .filter(|i| places[*i].child == place.child)
                    .map(|i| old_items[i].len_utf16())
                    .sum();
                let atoms_before = (prefix..old_end)
                    .filter(|i| {
                        matches!(old_items[*i], Item::Atom(_)) && places[*i].child < place.child
                    })
                    .count() as u32;
                Anchor::Text {
                    child: place.child - atoms_before,
                    offset: place.offset - removed_before,
                    original: place.child,
                }
            }
            (Some((_, place)), _) => Anchor::Child(place.child + 1),
            (None, _) => Anchor::Child(0),
        };

        // Remove the old middle, last child first so earlier indices stay put
        let mut i = old_end;
        while i > prefix {
            let child = places[i - 1].child;
            let first = (prefix..i)
                .rev()
                .take_while(|j| places[*j].child == child)
                .last()
                .unwrap_or(i - 1);
            match element.get(txn, child) {
                Some(XmlOut::Text(text)) => {
                    let len: u32 = (first..i).map(|j| old_items[j].len_utf16()).sum();
                    text.remove_range(txn, places[first].offset, len);
                }
                _ => element.remove_range(txn, child, 1),
            }
            i = first;
        }

        // Write the new middle at the anchor
        let middle = nodes_of(&new_items[prefix..new_end]);
        match anchor {
            Anchor::Text {
                child,
                offset,
                original,
            } => {
                let Some(XmlOut::Text(text)) = element.get(txn, child) else {
                    return;
                };
                let split = middle
                    .iter()
                    .position(|n| !n.is_text())
                    .unwrap_or(middle.len());
                YWriter::insert_text(txn, &text, offset, &middle[..split]);
                if split < middle.len() {
                    // An atom lands inside the text: the rest of the text (found by the child it
                    // was in before atoms were removed) moves after it
                    let inserted: u32 = middle[..split]
                        .iter()
                        .map(|n| utf16_len(n.text_str()) as u32)
                        .sum();
                    let tail: Vec<Node> = nodes_of(
                        &old_items[old_end..]
                            .iter()
                            .zip(&places[old_end..])
                            .take_while(|(_, p)| p.child == original)
                            .map(|(it, _)| it.clone())
                            .collect::<Vec<_>>(),
                    );
                    let tail_len: u32 = tail.iter().map(|n| utf16_len(n.text_str()) as u32).sum();
                    if tail_len > 0 {
                        text.remove_range(txn, offset + inserted, tail_len);
                    }
                    let rest: Vec<Node> = middle[split..].iter().cloned().chain(tail).collect();
                    YWriter::insert(txn, element, child + 1, &Node::merge_text(rest));
                }
            }
            Anchor::Child(index) => {
                YWriter::insert(txn, element, index.min(element.len(txn)), &middle);
            }
        }
    }
}

/// Where new inline content goes: inside a text child at a UTF-16 offset (`original` is that
/// child's index before the old content was removed), or as new children before the child at
/// an index.
enum Anchor {
    Text { child: u32, offset: u32, original: u32 },
    Child(u32),
}

/// Where an inline item lives in Yjs: which child of the text block, and (for a character) its
/// UTF-16 offset inside that child's text.
#[derive(Clone, Copy)]
struct Place {
    child: u32,
    offset: u32,
}

/// One unit of inline content: a character with its marks, or an inline atom.
#[derive(Clone, PartialEq)]
enum Item<'a> {
    Char(char, &'a [Mark]),
    Atom(&'a Node),
}

impl Item<'_> {
    /// The item's length in Yjs text offsets (an atom is its own child, so 0 inside text).
    fn len_utf16(&self) -> u32 {
        match self {
            Item::Char(c, _) => c.len_utf16() as u32,
            Item::Atom(_) => 0,
        }
    }
}

/// Inline content as items.
fn items(nodes: &[Node]) -> Vec<Item<'_>> {
    nodes
        .iter()
        .flat_map(|n| -> Vec<Item<'_>> {
            if n.is_text() {
                n.text_str()
                    .chars()
                    .map(|c| Item::Char(c, n.marks.as_slice()))
                    .collect()
            } else {
                vec![Item::Atom(n)]
            }
        })
        .collect()
}

/// The Yjs place of every inline item of a text block, or `None` when the element's children
/// do not hold exactly `count` items.
fn places(txn: &TransactionMut, element: &XmlElementRef, count: usize) -> Option<Vec<Place>> {
    let mut out = Vec::with_capacity(count);
    for (child, out_child) in element.children(txn).enumerate() {
        let child = child as u32;
        match out_child {
            XmlOut::Text(text) => {
                // The characters only (`get_string` would render formatting as XML tags)
                let plain: String = text
                    .diff(txn, YChange::identity)
                    .into_iter()
                    .filter_map(|d| match d.insert {
                        Out::Any(Any::String(s)) => Some(s.to_string()),
                        _ => None,
                    })
                    .collect();
                let mut offset = 0;
                for c in plain.chars() {
                    out.push(Place { child, offset });
                    offset += c.len_utf16() as u32;
                }
            }
            _ => out.push(Place { child, offset: 0 }),
        }
    }
    (out.len() == count).then_some(out)
}

/// Items back into inline nodes, neighbouring characters with equal marks joined.
fn nodes_of(items: &[Item]) -> Vec<Node> {
    let mut out: Vec<Node> = Vec::new();
    for item in items {
        match item {
            Item::Char(c, marks) => match out.last_mut() {
                Some(last) if last.is_text() && last.marks.as_slice() == *marks => {
                    last.text.get_or_insert_with(String::new).push(*c)
                }
                _ => out.push(Node::text(c.to_string(), marks.to_vec())),
            },
            Item::Atom(node) => out.push((*node).clone()),
        }
    }
    out
}

/// The longest common subsequence alignment of two child lists, as keep/delete/insert steps.
/// Children are compared whole; notes have at most a few thousand blocks, so the quadratic
/// table stays small, and the common start and end are skipped before it is built.
fn diff(old: &[Node], new: &[Node]) -> Vec<Step> {
    // Common start and end need no table
    let prefix = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let max_suffix = old.len().min(new.len()) - prefix;
    let suffix = old
        .iter()
        .rev()
        .zip(new.iter().rev())
        .take(max_suffix)
        .take_while(|(a, b)| a == b)
        .count();
    let (a, b) = (
        &old[prefix..old.len() - suffix],
        &new[prefix..new.len() - suffix],
    );

    // Longest common subsequence of the middle
    let mut table = vec![vec![0u32; b.len() + 1]; a.len() + 1];
    for i in (0..a.len()).rev() {
        for j in (0..b.len()).rev() {
            table[i][j] = if a[i] == b[j] {
                table[i + 1][j + 1] + 1
            } else {
                table[i + 1][j].max(table[i][j + 1])
            };
        }
    }

    // Walk it into steps, deletions before insertions within a run
    let mut steps = vec![Step::Keep; prefix];
    let (mut i, mut j) = (0, 0);
    let mut pending_inserts = 0;
    while i < a.len() || j < b.len() {
        if i < a.len() && j < b.len() && a[i] == b[j] {
            steps.extend(std::iter::repeat_n(Step::Insert, pending_inserts));
            pending_inserts = 0;
            steps.push(Step::Keep);
            i += 1;
            j += 1;
        } else if i < a.len() && (j == b.len() || table[i + 1][j] >= table[i][j + 1]) {
            steps.push(Step::Delete);
            i += 1;
        } else {
            pending_inserts += 1;
            j += 1;
        }
    }
    steps.extend(std::iter::repeat_n(Step::Insert, pending_inserts));
    steps.extend(std::iter::repeat_n(Step::Keep, suffix));
    steps
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A paragraph of plain text.
    fn p(text: &str) -> Node {
        Node::with_content(NodeType::Paragraph, vec![Node::text(text, vec![])])
    }

    /// Keeps equal children and marks the rest as deleted or inserted.
    #[test]
    fn aligns_children() {
        use Step::*;
        assert_eq!(
            diff(&[p("a"), p("b"), p("c")], &[p("a"), p("x"), p("c")]),
            vec![Keep, Delete, Insert, Keep]
        );
        assert_eq!(diff(&[p("a")], &[p("a"), p("b")]), vec![Keep, Insert]);
        assert_eq!(diff(&[p("a"), p("b")], &[p("b")]), vec![Delete, Keep]);
    }
}
