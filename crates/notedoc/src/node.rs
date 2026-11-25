//! A ProseMirror-shaped document tree: the meeting point between Markdown and Yjs.
//!
//! [`Node`] serialises to exactly the JSON ProseMirror's `Node.toJSON()` (TipTap's `getJSON()`)
//! produces for the same content, so a tree built here can be compared with, or handed to, the
//! editor as is.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::schema::{Attrs, MarkType, NodeType, complete_attrs};

// ---------- Marks ---------- //

/// A mark on a run of text: its type and full set of attributes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Mark {
    #[serde(rename = "type")]
    pub kind: MarkType,
    #[serde(default, skip_serializing_if = "Attrs::is_empty")]
    pub attrs: Attrs,
}

impl Mark {
    /// A mark of `kind` with its default attributes.
    pub fn new(kind: MarkType) -> Self {
        Mark {
            kind,
            attrs: kind.default_attrs(),
        }
    }

    /// A mark of `kind` with `attrs` laid over its defaults (unknown keys are dropped).
    pub fn with_attrs(kind: MarkType, attrs: &Attrs) -> Self {
        Mark {
            kind,
            attrs: complete_attrs(kind.default_attrs(), attrs),
        }
    }

    /// A link mark to `href`, with an optional title.
    pub fn link(href: &str, title: Option<&str>) -> Self {
        let mut mark = Mark::new(MarkType::Link);
        mark.attrs.insert("href".into(), Value::from(href));
        mark.attrs
            .insert("title".into(), title.map_or(Value::Null, Value::from));
        mark
    }
}

// ---------- Nodes ---------- //

/// A node of the note's document: a block, an inline atom, or a run of text with marks.
///
/// Invariants kept by every constructor here and by the Markdown and Yjs readers:
/// - `attrs` holds the type's full attribute set (see [`NodeType::default_attrs`]);
/// - `text` is `Some` (and non-empty) exactly when `kind` is [`NodeType::Text`];
/// - `marks` are sorted by [`MarkType`] rank, at most one per type, and only on text.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Node {
    #[serde(rename = "type")]
    pub kind: NodeType,
    #[serde(default, skip_serializing_if = "Attrs::is_empty")]
    pub attrs: Attrs,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub content: Vec<Node>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub marks: Vec<Mark>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

impl Node {
    /// An empty node of `kind` with its default attributes.
    pub fn new(kind: NodeType) -> Self {
        Node {
            kind,
            attrs: kind.default_attrs(),
            content: Vec::new(),
            marks: Vec::new(),
            text: None,
        }
    }

    /// A node of `kind` holding `content`.
    pub fn with_content(kind: NodeType, content: Vec<Node>) -> Self {
        Node {
            content,
            ..Node::new(kind)
        }
    }

    /// A text node; `marks` are sorted into rank order.
    pub fn text(text: impl Into<String>, mut marks: Vec<Mark>) -> Self {
        marks.sort_by_key(|m| m.kind);
        Node {
            marks,
            text: Some(text.into()),
            ..Node::new(NodeType::Text)
        }
    }

    /// Sets one attribute, returning the node (for building trees in one expression).
    pub fn attr(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.attrs.insert(key.into(), value.into());
        self
    }

    /// Lays `attrs` over the type's defaults, dropping keys the type does not define.
    pub fn set_attrs(&mut self, attrs: &Attrs) {
        self.attrs = complete_attrs(self.kind.default_attrs(), attrs);
    }

    /// The text of a text node, or `""` for any other node.
    pub fn text_str(&self) -> &str {
        self.text.as_deref().unwrap_or("")
    }

    /// True for a text node.
    pub fn is_text(&self) -> bool {
        self.kind == NodeType::Text
    }

    /// The attribute `key` as a string, if it is one.
    pub fn attr_str(&self, key: &str) -> Option<&str> {
        self.attrs.get(key).and_then(Value::as_str)
    }

    /// The attribute `key` as a number, if it is one.
    pub fn attr_f64(&self, key: &str) -> Option<f64> {
        self.attrs.get(key).and_then(Value::as_f64)
    }

    /// The attribute `key` as a boolean, if it is one.
    pub fn attr_bool(&self, key: &str) -> Option<bool> {
        self.attrs.get(key).and_then(Value::as_bool)
    }

    /// The document as ProseMirror JSON.
    pub fn to_json(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }

    /// Joins neighbouring text nodes whose marks are equal, as ProseMirror does when it builds a
    /// fragment, and drops empty ones. Applied to inline content after it is assembled.
    pub fn merge_text(nodes: Vec<Node>) -> Vec<Node> {
        let mut out: Vec<Node> = Vec::with_capacity(nodes.len());
        for node in nodes {
            if node.is_text() && node.text_str().is_empty() {
                continue;
            }
            match out.last_mut() {
                Some(last) if last.is_text() && node.is_text() && last.marks == node.marks => {
                    last.text
                        .get_or_insert_with(String::new)
                        .push_str(node.text_str());
                }
                _ => out.push(node),
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Omits empty attrs and content, as `Node.toJSON()` does.
    #[test]
    fn serialises_like_prosemirror() {
        let doc = Node::with_content(
            NodeType::Doc,
            vec![
                Node::with_content(NodeType::Heading, vec![Node::text("Hi", vec![])])
                    .attr("level", 2),
                Node::new(NodeType::Paragraph),
            ],
        );
        assert_eq!(
            doc.to_json(),
            json!({ "type": "doc", "content": [
                { "type": "heading", "attrs": { "level": 2 }, "content": [{ "type": "text", "text": "Hi" }] },
                { "type": "paragraph" }
            ]})
        );
    }

    /// Joins equally marked text and drops empty text.
    #[test]
    fn merges_neighbouring_text_with_equal_marks() {
        let bold = || vec![Mark::new(MarkType::Bold)];
        let merged = Node::merge_text(vec![
            Node::text("a", bold()),
            Node::text("b", bold()),
            Node::text("", vec![]),
            Node::text("c", vec![]),
        ]);
        assert_eq!(
            merged,
            vec![Node::text("ab", bold()), Node::text("c", vec![])]
        );
    }
}
