//! The document tree in and out of Yjs, in exactly the shape y-prosemirror (`@tiptap/y-tiptap`,
//! which TipTap's Collaboration extension uses) gives it:
//!
//! - the body lives in the `XmlFragment` named [`FRAGMENT`] (`"default"`); the `doc` node itself
//!   is the fragment, its blocks are the fragment's children;
//! - every non-text node is an `XmlElement` named after its type (`paragraph`, `taskItem`…),
//!   with each attribute that is not `null` stored as an XML attribute holding a JSON value
//!   (numbers stay numbers, booleans stay booleans);
//! - neighbouring text nodes form one `XmlText`; each mark is a formatting attribute named after
//!   the mark (hash-suffixed for marks that may overlap, see [`MarkType::y_key`]) whose value is
//!   the mark's full attribute object (`{}` for most, all five keys for links);
//! - marks on inline atoms (a wiki link, an equation, an image, a hard break) are not stored,
//!   as in y-prosemirror.

use std::sync::Arc;

use serde_json::{Map, Value};
use yrs::types::Attrs as YAttrs;
use yrs::types::text::{Diff, YChange};
use yrs::types::xml::{XmlDeltaPrelim, XmlIn};
use yrs::{
    Any, Out, ReadTxn, Text, TransactionMut, Xml, XmlElementPrelim, XmlElementRef, XmlFragment,
    XmlOut, XmlTextRef,
};

use crate::Error;
use crate::markdown::text::utf16_len;
use crate::node::{Mark, Node};
use crate::schema::{Attrs, MarkType, NodeType};

/// The name of the `XmlFragment` that holds a note's body: the default of TipTap's
/// Collaboration extension (`field: "default"`).
pub const FRAGMENT: &str = "default";

// ---------- Writing ---------- //

/// Writes document nodes into a Yjs XML fragment or element.
pub(crate) struct YWriter;

impl YWriter {
    /// Inserts `nodes` as children of `parent` starting at `index`, inside `txn`.
    pub fn insert<P: XmlFragment>(
        txn: &mut TransactionMut,
        parent: &P,
        index: u32,
        nodes: &[Node],
    ) {
        let mut at = index;
        for run in runs(nodes) {
            match run {
                Run::Text(texts) => {
                    let XmlOut::Text(text) =
                        parent.insert(txn, at, XmlIn::Text(XmlDeltaPrelim::default()))
                    else {
                        unreachable!("an XmlText prelim integrates as XmlText")
                    };
                    Self::insert_text(txn, &text, 0, texts);
                }
                Run::Element(node) => {
                    let element = parent.insert(txn, at, XmlElementPrelim::empty(node.kind.name()));
                    Self::set_attrs(txn, &element, node);
                    Self::insert(txn, &element, 0, &node.content);
                }
            }
            at += 1;
        }
    }

    /// Inserts text nodes into `text` at the UTF-16 offset `index`: the characters first, then
    /// each mark applied over its ranges one mark at a time, in rank order.
    ///
    /// Formatting one mark per call keeps the order of the format items Yjs creates fixed (a
    /// multi-mark insert creates them in hash-map order), so the same nodes always produce the
    /// same Yjs items. That is what lets two devices import the same Markdown independently and
    /// merge without duplicating it (see [`crate::NoteDoc::import`]).
    pub fn insert_text(txn: &mut TransactionMut, text: &XmlTextRef, index: u32, nodes: &[Node]) {
        // The characters, with no formatting of their own
        let plain: String = nodes.iter().map(Node::text_str).collect();
        text.insert_with_attributes(txn, index, &plain, YAttrs::new());

        // Each mark over each range of neighbouring nodes that carry it
        let mut kinds: Vec<MarkType> = nodes
            .iter()
            .flat_map(|n| n.marks.iter().map(|m| m.kind))
            .collect();
        kinds.sort();
        kinds.dedup();
        for kind in kinds {
            let mut start = index;
            let mut open: Option<(u32, &Mark)> = None;
            for node in nodes {
                let len = utf16_len(node.text_str()) as u32;
                let mark = node.marks.iter().find(|m| m.kind == kind);
                if let Some((from, current)) = open
                    && mark.is_none_or(|m| m.attrs != current.attrs)
                {
                    text.format(
                        txn,
                        from,
                        start - from,
                        Self::format(std::slice::from_ref(current)),
                    );
                    open = None;
                }
                if open.is_none()
                    && let Some(m) = mark
                {
                    open = Some((start, m));
                }
                start += len;
            }
            if let Some((from, current)) = open {
                text.format(
                    txn,
                    from,
                    start - from,
                    Self::format(std::slice::from_ref(current)),
                );
            }
        }
    }

    /// Stores a node's non-null attributes on its element.
    pub fn set_attrs(txn: &mut TransactionMut, element: &XmlElementRef, node: &Node) {
        for (key, value) in &node.attrs {
            if let Some(any) = to_any(value) {
                element.insert_attribute(txn, key.as_str(), any);
            }
        }
    }

    /// The Yjs formatting attributes for a text node's marks.
    pub fn format(marks: &[Mark]) -> YAttrs {
        marks
            .iter()
            .map(|m| {
                (
                    Arc::from(m.kind.y_key()),
                    to_any(&Value::Object(m.attrs.clone())).unwrap_or(Any::Null),
                )
            })
            .collect()
    }
}

/// Children of a node as y-prosemirror groups them: runs of text, and single elements.
enum Run<'a> {
    Text(&'a [Node]),
    Element(&'a Node),
}

/// Splits `nodes` into [`Run`]s.
fn runs(nodes: &[Node]) -> Vec<Run<'_>> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < nodes.len() {
        if nodes[i].is_text() {
            let end = nodes[i..]
                .iter()
                .position(|n| !n.is_text())
                .map_or(nodes.len(), |p| i + p);
            out.push(Run::Text(&nodes[i..end]));
            i = end;
        } else {
            out.push(Run::Element(&nodes[i]));
            i += 1;
        }
    }
    out
}

/// A JSON value as a Yjs value; `None` for `null`, which y-prosemirror never stores.
fn to_any(value: &Value) -> Option<Any> {
    Some(match value {
        Value::Null => return None,
        Value::Bool(b) => Any::Bool(*b),
        Value::Number(n) => Any::Number(n.as_f64().unwrap_or(0.0)),
        Value::String(s) => Any::String(Arc::from(s.as_str())),
        Value::Array(items) => Any::Array(
            items
                .iter()
                .map(|v| to_any(v).unwrap_or(Any::Null))
                .collect(),
        ),
        Value::Object(map) => Any::Map(Arc::new(
            map.iter()
                .map(|(k, v)| (k.clone(), to_any(v).unwrap_or(Any::Null)))
                .collect(),
        )),
    })
}

// ---------- Reading ---------- //

/// Reads document nodes back out of a Yjs XML fragment.
pub(crate) struct YReader;

impl YReader {
    /// The nodes held by `parent`'s children.
    pub fn children<T: ReadTxn, P: XmlFragment>(txn: &T, parent: &P) -> Result<Vec<Node>, Error> {
        let mut out = Vec::new();
        for child in parent.children(txn) {
            match child {
                XmlOut::Element(element) => out.push(Self::element(txn, &element)?),
                XmlOut::Text(text) => out.extend(Self::text(txn, &text)?),
                XmlOut::Fragment(_) => return Err(Error::Shape("a nested XML fragment".into())),
            }
        }
        Ok(Node::merge_text(out))
    }

    /// The node an element stands for, with attributes completed from the schema defaults.
    pub fn element<T: ReadTxn>(txn: &T, element: &XmlElementRef) -> Result<Node, Error> {
        let name = element.tag();
        let kind = NodeType::from_name(name)
            .ok_or_else(|| Error::Shape(format!("an unknown node type `{name}`")))?;
        let mut node = Node::with_content(kind, Self::children(txn, element)?);
        let attrs: Attrs = element
            .attributes(txn)
            .map(|(k, v)| (k.to_string(), out_to_json(&v)))
            .collect();
        node.set_attrs(&attrs);
        Ok(node)
    }

    /// The text nodes of an `XmlText`, one per formatted run.
    pub fn text<T: ReadTxn>(txn: &T, text: &XmlTextRef) -> Result<Vec<Node>, Error> {
        text.diff(txn, YChange::identity)
            .into_iter()
            .map(
                |Diff {
                     insert, attributes, ..
                 }| {
                    let Out::Any(Any::String(s)) = insert else {
                        return Err(Error::Shape("an embed inside text".into()));
                    };
                    let marks = attributes.map(|a| marks_of(&a)).unwrap_or_default();
                    Ok(Node::text(s.to_string(), marks))
                },
            )
            .collect()
    }
}

/// The marks a run of Yjs text carries; formatting the schema does not know is dropped.
pub(crate) fn marks_of(attrs: &YAttrs) -> Vec<Mark> {
    attrs
        .iter()
        .filter_map(|(key, value)| {
            let kind = MarkType::from_y_key(key)?;
            let Value::Object(given) = any_to_json(value) else {
                return Some(Mark::new(kind));
            };
            Some(Mark::with_attrs(kind, &given))
        })
        .collect()
}

/// A Yjs output value as JSON; shared types (never stored as attributes by notes) are `null`.
fn out_to_json(out: &Out) -> Value {
    match out {
        Out::Any(any) => any_to_json(any),
        _ => Value::Null,
    }
}

/// A Yjs value as JSON; whole numbers come back as integers, as in JavaScript.
pub(crate) fn any_to_json(any: &Any) -> Value {
    match any {
        Any::Null | Any::Undefined => Value::Null,
        Any::Bool(b) => Value::Bool(*b),
        Any::Number(n) if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 => {
            Value::from(*n as i64)
        }
        Any::Number(n) => serde_json::Number::from_f64(*n).map_or(Value::Null, Value::Number),
        Any::BigInt(n) => Value::from(*n),
        Any::String(s) => Value::String(s.to_string()),
        Any::Buffer(bytes) => Value::Array(bytes.iter().map(|b| Value::from(*b)).collect()),
        Any::Array(items) => Value::Array(items.iter().map(any_to_json).collect()),
        Any::Map(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), any_to_json(v)))
                .collect(),
        ),
    }
}

// ---------- Canonical dump ---------- //

/// A stable JSON picture of a fragment's Yjs structure, the same one `notedoc.test.ts` builds
/// with yjs: `{ element, attrs, children }` for elements and `{ text: [delta ops] }` for text.
/// Two documents with equal dumps open as the same content in the editor.
pub fn dump<T: ReadTxn, P: XmlFragment>(txn: &T, parent: &P) -> Value {
    let children = parent
        .children(txn)
        .map(|child| match child {
            XmlOut::Element(element) => {
                let attrs: Map<String, Value> = element.attributes(txn).map(|(k, v)| (k.to_string(), out_to_json(&v))).collect();
                serde_json::json!({ "element": element.tag().to_string(), "attrs": attrs, "children": dump(txn, &element) })
            }
            XmlOut::Text(text) => {
                let ops: Vec<Value> = text
                    .diff(txn, YChange::identity)
                    .into_iter()
                    .map(|d| {
                        let insert = match &d.insert {
                            Out::Any(any) => any_to_json(any),
                            other => out_to_json(other),
                        };
                        match d.attributes.filter(|a| !a.is_empty()) {
                            Some(attrs) => {
                                let attrs: Map<String, Value> = attrs.iter().map(|(k, v)| (k.to_string(), any_to_json(v))).collect();
                                serde_json::json!({ "insert": insert, "attributes": attrs })
                            }
                            None => serde_json::json!({ "insert": insert }),
                        }
                    })
                    .collect();
                serde_json::json!({ "text": ops })
            }
            XmlOut::Fragment(fragment) => serde_json::json!({ "fragment": dump(txn, &fragment) }),
        })
        .collect();
    Value::Array(children)
}
