//! The small part of HTML the editor reads out of Markdown.
//!
//! The editor hands HTML in Markdown to the browser's parser and keeps what its schema knows.
//! Without a DOM this keeps the parts that matter for notes: tags that are marks (`<b>`,
//! `<em>`, `<sup>`…), `<br>`, and the text of everything else. A tag that is not HTML at all
//! (`<enter foo>`) stays as literal text, as in the editor.

use crate::markdown::text::{decode_entity, is_js_space};
use crate::node::Node;
use crate::schema::{MarkType, NodeType};

/// Standard HTML and SVG element names (TipTap's `STANDARD_HTML_TAGS`). Any other tag without
/// a hyphen is not HTML, so the editor keeps it as text.
const STANDARD_TAGS: &[&str] = &[
    "a",
    "abbr",
    "address",
    "area",
    "article",
    "aside",
    "audio",
    "b",
    "base",
    "bdi",
    "bdo",
    "blockquote",
    "body",
    "br",
    "button",
    "canvas",
    "caption",
    "cite",
    "code",
    "col",
    "colgroup",
    "data",
    "datalist",
    "dd",
    "del",
    "details",
    "dfn",
    "dialog",
    "div",
    "dl",
    "dt",
    "em",
    "embed",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "head",
    "header",
    "hgroup",
    "hr",
    "html",
    "i",
    "iframe",
    "img",
    "input",
    "ins",
    "kbd",
    "label",
    "legend",
    "li",
    "link",
    "main",
    "map",
    "mark",
    "menu",
    "meta",
    "meter",
    "nav",
    "noscript",
    "object",
    "ol",
    "optgroup",
    "option",
    "output",
    "p",
    "param",
    "picture",
    "pre",
    "progress",
    "q",
    "rp",
    "rt",
    "ruby",
    "s",
    "samp",
    "script",
    "search",
    "section",
    "select",
    "slot",
    "small",
    "source",
    "span",
    "strong",
    "style",
    "sub",
    "summary",
    "sup",
    "svg",
    "circle",
    "clippath",
    "defs",
    "ellipse",
    "foreignobject",
    "g",
    "image",
    "line",
    "lineargradient",
    "mask",
    "path",
    "polygon",
    "polyline",
    "radialgradient",
    "rect",
    "stop",
    "switch",
    "symbol",
    "textpath",
    "tspan",
    "use",
    "table",
    "tbody",
    "td",
    "template",
    "textarea",
    "tfoot",
    "th",
    "thead",
    "time",
    "title",
    "tr",
    "track",
    "u",
    "ul",
    "var",
    "video",
    "wbr",
];

/// One HTML tag, as far as the reader cares.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct HtmlTag {
    /// Lower-cased element name.
    pub name: String,
    pub closing: bool,
    /// The mark this element stands for in the editor's schema, if any.
    pub mark: Option<MarkType>,
    /// False for a name that is neither HTML nor a custom element (kept as text).
    pub known: bool,
}

/// The tag `raw` holds (`<sup>`, `</b>`, `<br/>`), or `None` for comments, declarations and
/// anything that is not a single tag.
pub(crate) fn tag(raw: &str) -> Option<HtmlTag> {
    let inner = raw.trim().strip_prefix('<')?.strip_suffix('>')?;
    let (closing, inner) = match inner.strip_prefix('/') {
        Some(rest) => (true, rest.trim_start()),
        None => (false, inner),
    };
    let name: String = inner
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect();
    if name.is_empty() || !name.starts_with(|c: char| c.is_ascii_alphabetic()) {
        return None;
    }
    let name = name.to_ascii_lowercase();
    let mark = match name.as_str() {
        "b" | "strong" => Some(MarkType::Bold),
        "i" | "em" => Some(MarkType::Italic),
        "s" | "del" | "strike" => Some(MarkType::Strike),
        "code" => Some(MarkType::Code),
        "sup" => Some(MarkType::Superscript),
        "sub" => Some(MarkType::Subscript),
        _ => None,
    };
    let known = name.contains('-') || STANDARD_TAGS.contains(&name.as_str());
    Some(HtmlTag {
        name,
        closing,
        mark,
        known,
    })
}

/// The blocks an HTML block reads as: literal text when it holds a tag that is not HTML,
/// otherwise its text with tags removed and whitespace collapsed, as a paragraph.
pub(crate) fn block_nodes(raw: &str) -> Vec<Node> {
    // Unknown tags keep the whole block as written
    let unknown = tags_in(raw).any(|t| tag(t).is_some_and(|t| !t.known));
    let text = if unknown {
        raw.trim_end().to_string()
    } else {
        collapse(&strip_tags(raw))
    };
    if text.is_empty() {
        return Vec::new();
    }
    vec![Node::with_content(
        NodeType::Paragraph,
        vec![Node::text(text, Vec::new())],
    )]
}

/// Every `<…>` in `raw`.
fn tags_in(raw: &str) -> impl Iterator<Item = &str> {
    raw.match_indices('<')
        .filter_map(|(at, _)| raw[at..].find('>').map(|end| &raw[at..=at + end]))
}

/// `raw` without its tags, entities decoded.
fn strip_tags(raw: &str) -> String {
    let mut out = String::new();
    let mut rest = raw;
    while let Some(c) = rest.chars().next() {
        if c == '<'
            && let Some(end) = rest.find('>')
        {
            rest = &rest[end + 1..];
            continue;
        }
        if c == '&'
            && let Some(end) = rest.find(';')
            && let Some(decoded) = decode_entity(&rest[..=end])
        {
            out.push_str(&decoded);
            rest = &rest[end + 1..];
            continue;
        }
        out.push(c);
        rest = &rest[c.len_utf8()..];
    }
    out
}

/// Runs of whitespace as one space, ends trimmed (how a browser shows HTML text).
fn collapse(s: &str) -> String {
    s.split(is_js_space)
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Tells mark tags, closing tags and non-HTML tags apart.
    #[test]
    fn reads_tags() {
        let sup = tag("<sup>").unwrap();
        assert_eq!(
            (sup.name.as_str(), sup.closing, sup.mark, sup.known),
            ("sup", false, Some(MarkType::Superscript), true)
        );
        assert!(tag("</B>").unwrap().closing);
        assert!(!tag("<enter foo bar>").unwrap().known);
        assert!(tag("<my-el>").unwrap().known);
        assert_eq!(tag("<!-- note -->"), None);
    }

    /// Keeps an HTML block's text and drops comments.
    #[test]
    fn reads_blocks() {
        let nodes = block_nodes("<div>A  block\nof html</div>\n");
        assert_eq!(nodes[0].content[0].text_str(), "A block of html");
        assert!(block_nodes("<!-- only a comment -->").is_empty());
    }
}
