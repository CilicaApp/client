//! The note editor's schema as seen from Rust: the node and mark types TipTap registers in
//! `apps/desktop/src/features/note/editor/extensions.ts`, their default attributes, and the names
//! they take inside a Yjs document.
//!
//! Every list here mirrors the editor. When the editor gains a node, mark or attribute, it is
//! added here too, and the fixture cross-check (`notedoc.test.ts`) fails until it is.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

/// Node and mark attributes, exactly as ProseMirror's JSON holds them.
pub type Attrs = Map<String, Value>;

// ---------- Nodes ---------- //

/// Every node type in the editor's schema, named as ProseMirror names them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NodeType {
    Doc,
    Paragraph,
    Heading,
    Blockquote,
    BulletList,
    OrderedList,
    ListItem,
    TaskList,
    TaskItem,
    CodeBlock,
    HorizontalRule,
    HardBreak,
    /// A block image (also found inline inside a paragraph when Markdown put it there).
    Image,
    Table,
    TableRow,
    TableHeader,
    TableCell,
    /// An Obsidian `[[link]]` or `![[embed]]`: an inline atom.
    WikiLink,
    /// An equation inside a sentence (`$E = mc^2$`): an inline atom holding its LaTeX.
    MathInline,
    /// An equation on its own lines (`$$ … $$`): a block atom holding its LaTeX.
    MathBlock,
    Text,
}

impl NodeType {
    /// Every type, for lookups by name.
    const ALL: [NodeType; 21] = [
        NodeType::Doc,
        NodeType::Paragraph,
        NodeType::Heading,
        NodeType::Blockquote,
        NodeType::BulletList,
        NodeType::OrderedList,
        NodeType::ListItem,
        NodeType::TaskList,
        NodeType::TaskItem,
        NodeType::CodeBlock,
        NodeType::HorizontalRule,
        NodeType::HardBreak,
        NodeType::Image,
        NodeType::Table,
        NodeType::TableRow,
        NodeType::TableHeader,
        NodeType::TableCell,
        NodeType::WikiLink,
        NodeType::MathInline,
        NodeType::MathBlock,
        NodeType::Text,
    ];

    /// The ProseMirror name, which is also the Yjs `XmlElement` node name.
    pub fn name(self) -> &'static str {
        match self {
            NodeType::Doc => "doc",
            NodeType::Paragraph => "paragraph",
            NodeType::Heading => "heading",
            NodeType::Blockquote => "blockquote",
            NodeType::BulletList => "bulletList",
            NodeType::OrderedList => "orderedList",
            NodeType::ListItem => "listItem",
            NodeType::TaskList => "taskList",
            NodeType::TaskItem => "taskItem",
            NodeType::CodeBlock => "codeBlock",
            NodeType::HorizontalRule => "horizontalRule",
            NodeType::HardBreak => "hardBreak",
            NodeType::Image => "image",
            NodeType::Table => "table",
            NodeType::TableRow => "tableRow",
            NodeType::TableHeader => "tableHeader",
            NodeType::TableCell => "tableCell",
            NodeType::WikiLink => "wikiLink",
            NodeType::MathInline => "mathInline",
            NodeType::MathBlock => "mathBlock",
            NodeType::Text => "text",
        }
    }

    /// The type with this ProseMirror name, if the schema has one.
    pub fn from_name(name: &str) -> Option<NodeType> {
        Self::ALL.into_iter().find(|t| t.name() == name)
    }

    /// The attributes a node of this type starts with, as ProseMirror fills them in. A node built
    /// from Markdown or read from Yjs always carries the full set, so JSON compares equal to the
    /// editor's `getJSON()`.
    pub fn default_attrs(self) -> Attrs {
        let pairs: Value = match self {
            NodeType::Heading => json!({ "level": 1 }),
            NodeType::OrderedList => json!({ "start": 1, "type": null }),
            NodeType::TaskItem => json!({ "checked": false }),
            NodeType::CodeBlock => json!({ "language": null }),
            NodeType::Image => json!({
                "src": null, "alt": null, "title": null, "width": null,
                "align": null, "pending": null, "height": null
            }),
            NodeType::TableHeader | NodeType::TableCell => {
                json!({ "colspan": 1, "rowspan": 1, "colwidth": null, "align": null })
            }
            NodeType::WikiLink => json!({ "target": "", "alias": null, "embed": false }),
            NodeType::MathInline | NodeType::MathBlock => json!({ "latex": "" }),
            _ => json!({}),
        };
        match pairs {
            Value::Object(map) => map,
            _ => Attrs::new(),
        }
    }

    /// True for the types whose text is code: never escaped when written as Markdown.
    pub fn is_code(self) -> bool {
        self == NodeType::CodeBlock
    }
}

// ---------- Marks ---------- //

/// Every mark type, declared in the schema's rank order (ProseMirror sorts a node's marks by
/// it, and the Markdown writer nests by it: earlier marks wrap later ones).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MarkType {
    Link,
    Bold,
    Code,
    Italic,
    Strike,
    Superscript,
    Subscript,
}

impl MarkType {
    /// Every type, for lookups by name.
    const ALL: [MarkType; 7] = [
        MarkType::Link,
        MarkType::Bold,
        MarkType::Code,
        MarkType::Italic,
        MarkType::Strike,
        MarkType::Superscript,
        MarkType::Subscript,
    ];

    /// The ProseMirror name.
    pub fn name(self) -> &'static str {
        match self {
            MarkType::Link => "link",
            MarkType::Bold => "bold",
            MarkType::Code => "code",
            MarkType::Italic => "italic",
            MarkType::Strike => "strike",
            MarkType::Superscript => "superscript",
            MarkType::Subscript => "subscript",
        }
    }

    /// The type with this ProseMirror name, if the schema has one.
    pub fn from_name(name: &str) -> Option<MarkType> {
        Self::ALL.into_iter().find(|t| t.name() == name)
    }

    /// The formatting key this mark takes on Yjs text.
    ///
    /// y-prosemirror suffixes a mark that does not exclude itself with a hash of its JSON
    /// (`marksToAttributes`), so several can overlap. Superscript and subscript are such marks
    /// (they exclude each other, not themselves), and carry no attributes, so their key is fixed:
    /// the first 6 bytes of `sha256(lib0.encodeAny({ type }))`, folded and base64-encoded.
    pub fn y_key(self) -> &'static str {
        match self {
            MarkType::Superscript => "superscript--bvwcCTfA",
            MarkType::Subscript => "subscript--u+herLyy",
            other => other.name(),
        }
    }

    /// The mark a Yjs formatting key stands for, with any overlap hash (`--xxxxxxxx`) dropped.
    pub fn from_y_key(key: &str) -> Option<MarkType> {
        let name = match key.rsplit_once("--") {
            Some((name, hash)) if hash.len() == 8 => name,
            _ => key,
        };
        Self::from_name(name)
    }

    /// The attributes a mark of this type starts with, as ProseMirror fills them in.
    pub fn default_attrs(self) -> Attrs {
        match self {
            MarkType::Link => match json!({
                "href": null,
                "target": "_blank",
                "rel": "noopener noreferrer nofollow",
                "class": null,
                "title": null
            }) {
                Value::Object(map) => map,
                _ => Attrs::new(),
            },
            _ => Attrs::new(),
        }
    }

    /// The opening and closing HTML tags the Markdown writer falls back to when two marks'
    /// delimiters would otherwise interleave (TipTap's `htmlReopen`).
    pub fn html_reopen(self) -> Option<(&'static str, &'static str)> {
        match self {
            MarkType::Bold => Some(("<strong>", "</strong>")),
            MarkType::Italic => Some(("<em>", "</em>")),
            _ => None,
        }
    }
}

/// Fills in the attributes a type defines but `attrs` leaves out, and drops ones it does not
/// define, the way ProseMirror's `computeAttrs` does when it builds a node or mark.
pub fn complete_attrs(defaults: Attrs, attrs: &Attrs) -> Attrs {
    defaults
        .into_iter()
        .map(|(key, default)| {
            let value = attrs.get(&key).cloned().unwrap_or(default);
            (key, value)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every type's name, serde name and Yjs key map back to it.
    #[test]
    fn names_round_trip() {
        for t in NodeType::ALL {
            assert_eq!(NodeType::from_name(t.name()), Some(t));
            assert_eq!(serde_json::to_value(t).unwrap(), Value::from(t.name()));
        }
        for t in MarkType::ALL {
            assert_eq!(MarkType::from_name(t.name()), Some(t));
            assert_eq!(MarkType::from_y_key(t.y_key()), Some(t));
        }
    }

    /// Fills defaults in and drops keys the type does not define.
    #[test]
    fn completes_attrs_from_defaults() {
        let given = json!({ "level": 3, "stray": true });
        let Value::Object(given) = given else {
            unreachable!()
        };
        let attrs = complete_attrs(NodeType::Heading.default_attrs(), &given);
        assert_eq!(Value::Object(attrs), json!({ "level": 3 }));
    }
}
