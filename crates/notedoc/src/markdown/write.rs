//! Document tree to Markdown, byte for byte what the editor's `getMarkdown()` writes.
//!
//! This is a port of `@tiptap/markdown`'s `MarkdownManager` serializer together with the
//! `renderMarkdown` of every extension the note editor uses (StarterKit, lists, tasks, tables,
//! the note image, sub/superscript, wiki links, equations and the paragraph that keeps its
//! indent). Its quirks are kept on purpose, so the
//! derived Markdown of a note does not change when the editor moves to Yjs: for example `#`,
//! `>` and `1.` are never escaped, and list items do not indent their own continuation lines.

use std::collections::{HashMap, HashSet};

use crate::markdown::math::{escape_dollars, math_markdown};
use crate::markdown::text::{is_js_space, js_trim, utf16_len};
use crate::node::{Mark, Node};
use crate::schema::{MarkType, NodeType};

/// What an empty paragraph after another empty paragraph is written as, so blank lines survive.
const EMPTY_PARAGRAPH: &str = "&nbsp;";
/// The editor's list indentation (`Markdown.configure({ indentation: { size: 2 } })`).
const INDENT: &str = "  ";

// ---------- Entry point ---------- //

/// Serialises a document the way the note editor does.
#[derive(Debug, Default, Clone, Copy)]
pub struct MarkdownWriter;

impl MarkdownWriter {
    /// The Markdown for `doc` (a [`NodeType::Doc`] node). A document with nothing but empty
    /// paragraphs writes as `""`.
    pub fn write(doc: &Node) -> String {
        let out = Self::render_node(doc, None, 0, 0);
        let visible = out.replace(EMPTY_PARAGRAPH, "").replace('\u{a0}', "");
        if js_trim(&visible).is_empty() {
            String::new()
        } else {
            out
        }
    }

    /// Renders one node. `parent` and `index` locate it among its siblings (an empty paragraph
    /// looks at the one before it) and `level` counts the list levels it sits in.
    fn render_node(node: &Node, parent: Option<&Node>, index: usize, level: usize) -> String {
        match node.kind {
            NodeType::Text => encode_text(node, parent),
            NodeType::Doc => Self::render_nodes(&node.content, node, "\n\n", level),
            NodeType::Paragraph => Self::paragraph(node, parent, index, level),
            NodeType::Heading => Self::heading(node, level),
            NodeType::Blockquote => Self::blockquote(node, level),
            NodeType::BulletList | NodeType::OrderedList | NodeType::TaskList => {
                Self::render_nodes(&node.content, node, "\n", level + 1)
            }
            NodeType::ListItem => Self::list_item(node, parent, index, level),
            NodeType::TaskItem => {
                let checked = node.attr_bool("checked").unwrap_or(false);
                let prefix = if checked { "- [x] " } else { "- [ ] " };
                Self::nested_content(node, prefix, level, true, false)
            }
            NodeType::CodeBlock => Self::code_block(node, level),
            NodeType::HorizontalRule => "---".into(),
            NodeType::HardBreak => "  \n".into(),
            NodeType::Image => image_markdown(node),
            NodeType::WikiLink => wiki_markdown(node),
            NodeType::MathInline => math_markdown(node.attr_str("latex").unwrap_or(""), false),
            NodeType::MathBlock => math_markdown(node.attr_str("latex").unwrap_or(""), true),
            NodeType::Table => Self::table(node, level),
            NodeType::TableRow | NodeType::TableHeader | NodeType::TableCell => String::new(),
        }
    }

    // ---------- Blocks ---------- //

    /// A paragraph: its inline content with its indent kept, or a marker for the second of two
    /// empty paragraphs.
    fn paragraph(node: &Node, parent: Option<&Node>, index: usize, level: usize) -> String {
        if !node.content.is_empty() {
            return keep_indent(&Self::render_nodes(&node.content, node, "", level));
        }
        // An empty paragraph is a blank line; a run of them needs a visible marker
        let previous = index.checked_sub(1).and_then(|i| parent?.content.get(i));
        match previous {
            Some(p) if p.kind == NodeType::Paragraph && p.content.is_empty() => {
                EMPTY_PARAGRAPH.into()
            }
            _ => String::new(),
        }
    }

    /// `## Title`; an empty heading writes nothing at all.
    fn heading(node: &Node, level: usize) -> String {
        if node.content.is_empty() {
            return String::new();
        }
        let depth = node.attr_f64("level").map_or(1, |l| l as usize);
        format!(
            "{} {}",
            "#".repeat(depth),
            Self::render_nodes(&node.content, node, "", level)
        )
    }

    /// Each child prefixed with `> ` (a bare `>` on blank lines), children split by `>` lines.
    fn blockquote(node: &Node, level: usize) -> String {
        node.content
            .iter()
            .enumerate()
            .map(|(i, child)| {
                Self::render_node(child, Some(node), i, level)
                    .split('\n')
                    .map(|line| {
                        if js_trim(line).is_empty() {
                            ">".into()
                        } else {
                            format!("> {line}")
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .collect::<Vec<_>>()
            .join("\n>\n")
    }

    /// A bullet (`- `) or numbered (`3. `) item. A nested item whose first paragraph is empty
    /// writes `&nbsp;` so the marker is not read as a bare list marker.
    fn list_item(node: &Node, parent: Option<&Node>, index: usize, level: usize) -> String {
        let ordered = parent.is_some_and(|p| p.kind == NodeType::OrderedList);
        let prefix = if ordered {
            let start = parent
                .and_then(|p| p.attr_f64("start"))
                .filter(|s| *s != 0.0)
                .unwrap_or(1.0);
            format!("{}. ", start as i64 + index as i64)
        } else {
            "- ".into()
        };
        let output = Self::nested_content(node, &prefix, level, false, ordered);
        let empty_lead = node
            .content
            .first()
            .is_some_and(|f| f.kind == NodeType::Paragraph && f.content.is_empty());
        if empty_lead && level > 1 {
            format!("{prefix}{EMPTY_PARAGRAPH}{}", &output[prefix.len()..])
        } else {
            output
        }
    }

    /// TipTap's `renderNestedMarkdownContent`: the prefix and first child on the marker line, the
    /// other children indented under it (to the marker's width when `align_to_prefix`).
    fn nested_content(
        node: &Node,
        prefix: &str,
        level: usize,
        indent_main: bool,
        align_to_prefix: bool,
    ) -> String {
        let Some((first, rest)) = node.content.split_first() else {
            return String::new();
        };
        // First child on the marker line, continuation lines indented only for task items
        let main = Self::render_nodes(std::slice::from_ref(first), node, "", level);
        let mut output = String::from(prefix);
        if indent_main {
            output.push_str(
                &main
                    .split('\n')
                    .enumerate()
                    .map(|(i, l)| {
                        if i == 0 {
                            l.to_string()
                        } else {
                            format!("{INDENT}{l}")
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n"),
            );
        } else {
            output.push_str(&main);
        }

        // Every other child indented under the marker
        let indent = if align_to_prefix && prefix.chars().count() > INDENT.len() {
            " ".repeat(prefix.chars().count())
        } else {
            INDENT.to_string()
        };
        for (i, child) in rest.iter().enumerate() {
            let rendered = Self::render_node(child, Some(node), i + 1, level);
            let indented = rendered
                .split('\n')
                .map(|line| format!("{indent}{line}"))
                .collect::<Vec<_>>()
                .join("\n");
            let gap = if child.kind == NodeType::Paragraph {
                "\n\n"
            } else {
                "\n"
            };
            output.push_str(gap);
            output.push_str(&indented);
        }
        output
    }

    /// A fenced block; the language follows the opening fence.
    fn code_block(node: &Node, level: usize) -> String {
        let language = node.attr_str("language").unwrap_or("");
        if node.content.is_empty() {
            return format!("```{language}\n\n```");
        }
        format!(
            "```{language}\n{}\n```",
            Self::render_nodes(&node.content, node, "", level)
        )
    }

    /// A GFM table padded to column width, with the header row first (an empty one when the
    /// table has no header cells) and a blank line before and after.
    fn table(node: &Node, level: usize) -> String {
        /// One cell flattened to a line of Markdown.
        struct Cell {
            text: String,
            header: bool,
            align: Option<String>,
        }

        // Every cell flattened to one line: line breaks become <br>, pipes are escaped
        let rows: Vec<Vec<Cell>> = node
            .content
            .iter()
            .map(|row| {
                row.content
                    .iter()
                    .map(|cell| {
                        let raw = if cell.content.len() > 1 {
                            cell.content
                                .iter()
                                .map(|child| Self::render_nodes(&child.content, node, "", level))
                                .collect::<Vec<_>>()
                                .join("\n")
                        } else {
                            Self::render_nodes(&cell.content, node, "", level)
                        };
                        Cell {
                            text: escape_cell_pipes(&collapse_whitespace(&join_cell_lines(&raw))),
                            header: cell.kind == NodeType::TableHeader,
                            align: cell
                                .attr_str("align")
                                .filter(|a| matches!(*a, "left" | "right" | "center"))
                                .map(str::to_string),
                        }
                    })
                    .collect()
            })
            .collect();

        // Column widths (in UTF-16 units, as JavaScript counts) and alignments
        let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
        if columns == 0 {
            return String::new();
        }
        let cell_text =
            |row: &[Cell], i: usize| row.get(i).map_or("", |c| c.text.as_str()).to_string();
        let widths: Vec<usize> = (0..columns)
            .map(|i| {
                rows.iter()
                    .map(|r| utf16_len(&cell_text(r, i)))
                    .max()
                    .unwrap_or(0)
                    .max(3)
            })
            .collect();
        let aligns: Vec<Option<&str>> = (0..columns)
            .map(|i| {
                rows.iter()
                    .find_map(|r| r.get(i).and_then(|c| c.align.as_deref()))
            })
            .collect();
        let pad = |s: &str, width: usize| {
            format!("{s}{}", " ".repeat(width.saturating_sub(utf16_len(s))))
        };
        let line = |texts: Vec<String>| {
            format!(
                "| {} |\n",
                texts
                    .iter()
                    .zip(&widths)
                    .map(|(t, w)| pad(t, *w))
                    .collect::<Vec<_>>()
                    .join(" | ")
            )
        };

        // Header, delimiter row, then the body rows
        let has_header = rows[0].iter().any(|c| c.header);
        let mut out = String::from("\n");
        out.push_str(&line(
            (0..columns)
                .map(|i| {
                    if has_header {
                        cell_text(&rows[0], i)
                    } else {
                        String::new()
                    }
                })
                .collect(),
        ));
        let delimiters: Vec<String> = widths
            .iter()
            .zip(&aligns)
            .map(|(w, align)| {
                let dashes = "-".repeat(*w);
                match align {
                    Some("left") => format!(":{dashes}"),
                    Some("right") => format!("{dashes}:"),
                    Some("center") => format!(":{dashes}:"),
                    _ => dashes,
                }
            })
            .collect();
        out.push_str(&format!("| {} |\n", delimiters.join(" | ")));
        for row in rows.iter().skip(usize::from(has_header)) {
            out.push_str(&line((0..columns).map(|i| cell_text(row, i)).collect()));
        }
        out
    }

    // ---------- Inline content and marks ---------- //

    /// Renders sibling nodes joined by `separator`, opening and closing mark delimiters at run
    /// boundaries. A port of TipTap's `renderNodesWithMarkBoundaries`, including how it moves
    /// whitespace outside delimiters and falls back to HTML tags where delimiters would cross.
    fn render_nodes(nodes: &[Node], parent: &Node, separator: &str, level: usize) -> String {
        let spans = mark_span_texts(nodes);
        let mut state = MarkState::default();
        let mut result: Vec<String> = Vec::with_capacity(nodes.len());

        for (i, node) in nodes.iter().enumerate() {
            let next = nodes.get(i + 1);
            let span = |t: MarkType| spans[i].get(&t).map(String::as_str);
            if !node.is_text() {
                result.push(state.around_atom(node, i, &spans, || {
                    Self::render_node(node, Some(parent), i, level)
                }));
                continue;
            }

            // Marks to open and close on this text, ignoring marks that only cover whitespace
            let mut text = encode_text(node, Some(parent));
            let mut current: Vec<&Mark> = node.marks.iter().collect();
            let mut to_open = state.to_open(&current, next);
            let mut to_close = to_close(&current, next);
            if !text.is_empty() && js_trim(&text).is_empty() && !current.is_empty() {
                let transient: Vec<MarkType> = to_close
                    .iter()
                    .copied()
                    .filter(|t| !state.is_active(*t))
                    .collect();
                if !transient.is_empty() {
                    current.retain(|m| !transient.contains(&m.kind));
                    to_open = state.to_open(&current, next);
                    to_close = self::to_close(&current, next);
                }
            }
            let active_closing: Vec<MarkType> = to_close
                .iter()
                .copied()
                .filter(|t| state.is_active(*t))
                .collect();
            let crossed = !active_closing.is_empty() && !to_open.is_empty();
            let mark_of = |t: MarkType| current.iter().find(|m| m.kind == t).copied();

            // Close marks that end here, keeping trailing whitespace outside them
            let mut middle_ws = String::new();
            if !to_close.is_empty() && !crossed {
                middle_ws = split_trailing_ws(&mut text);
                for t in to_close.iter().rev() {
                    if state.is_active(*t) {
                        let closing = state.closing(*t, mark_of(*t), span(*t));
                        text.push_str(&closing);
                        state.deactivate(*t);
                    }
                }
            }

            // Open marks that start here, keeping leading whitespace outside them
            let mut leading_ws = String::new();
            if !to_open.is_empty() {
                let trimmed = text.trim_start_matches(is_js_space).len();
                leading_ws = text[..text.len() - trimmed].to_string();
                text = text[text.len() - trimmed..].to_string();
            }
            for mark in &to_open {
                let html = state.reopen_html.remove(&mark.kind);
                let opening = mark_opening(mark.kind, html, span(mark.kind));
                text.insert_str(0, &opening);
                state.modes.insert(mark.kind, html);
            }
            if !crossed {
                for mark in to_open.iter().rev() {
                    state.activate(mark);
                }
            }
            text.insert_str(0, &leading_ws);

            // Marks to close at the end of this text
            let close_at_end: Vec<MarkType> = if crossed {
                let next_types: HashSet<MarkType> = next
                    .map(|n| n.marks.iter().map(|m| m.kind).collect())
                    .unwrap_or_default();
                for mark in &to_open {
                    if next_types.contains(&mark.kind) && mark.kind.html_reopen().is_some() {
                        state.reopen_html.insert(mark.kind);
                    }
                }
                let mut lifo = active_closing.clone();
                lifo.sort_by_key(|t| std::cmp::Reverse(state.position(*t)));
                to_open.iter().map(|m| m.kind).chain(lifo).collect()
            } else {
                state.to_close_at_end(&current, next)
            };
            let trailing_ws = if close_at_end.is_empty() {
                String::new()
            } else {
                split_trailing_ws(&mut text)
            };
            for t in close_at_end {
                let mark = state.active_mark(t).or_else(|| mark_of(t));
                let closing = state.closing(t, mark, span(t));
                text.push_str(&closing);
                state.deactivate(t);
            }
            text.push_str(&trailing_ws);
            text.push_str(&middle_ws);
            result.push(text);
        }

        // A `!` right before a `[` would turn a link into an image
        if separator.is_empty() {
            escape_bang_before_bracket(&mut result);
        }
        result.join(separator)
    }
}

// ---------- Mark state ---------- //

/// The marks open while a run of inline nodes is written, in the order they were opened, and
/// how each was opened (Markdown delimiters, or HTML tags after crossing another mark).
#[derive(Default)]
struct MarkState<'a> {
    active: Vec<&'a Mark>,
    /// Marks opened as HTML; absent means Markdown.
    modes: HashMap<MarkType, bool>,
    /// Marks to reopen as HTML the next time they open.
    reopen_html: HashSet<MarkType>,
}

impl<'a> MarkState<'a> {
    /// True when a mark of type `t` is open.
    fn is_active(&self, t: MarkType) -> bool {
        self.active.iter().any(|m| m.kind == t)
    }

    /// The open mark of type `t`.
    fn active_mark(&self, t: MarkType) -> Option<&'a Mark> {
        self.active.iter().find(|m| m.kind == t).copied()
    }

    /// Where `t` sits in opening order.
    fn position(&self, t: MarkType) -> usize {
        self.active
            .iter()
            .position(|m| m.kind == t)
            .unwrap_or(usize::MAX)
    }

    /// Opens `mark`, replacing an open mark of its type in place (like `Map.set`).
    fn activate(&mut self, mark: &'a Mark) {
        match self.active.iter_mut().find(|m| m.kind == mark.kind) {
            Some(slot) => *slot = mark,
            None => self.active.push(mark),
        }
    }

    /// Forgets an open mark and how it was opened.
    fn deactivate(&mut self, t: MarkType) {
        self.active.retain(|m| m.kind != t);
        self.modes.remove(&t);
    }

    /// The closing delimiter for `t`, in the mode it was opened in.
    fn closing(&self, t: MarkType, mark: Option<&Mark>, span: Option<&str>) -> String {
        let html = self.modes.get(&t).copied().unwrap_or(false);
        mark.map_or_else(String::new, |m| mark_closing(t, m, html, span))
    }

    /// Marks on this text that are not open yet (or open with other attributes), ordered so the
    /// ones ending here are innermost, then by rank (higher rank inside).
    fn to_open(&self, current: &[&'a Mark], next: Option<&Node>) -> Vec<&'a Mark> {
        let opening: Vec<&'a Mark> = current
            .iter()
            .copied()
            .filter(|m| self.active_mark(m.kind).is_none_or(|a| a.attrs != m.attrs))
            .collect();
        if opening.len() <= 1 {
            return opening;
        }
        let continues = |m: &Mark| {
            next.is_some_and(|n| {
                n.marks
                    .iter()
                    .any(|x| x.kind == m.kind && x.attrs == m.attrs)
            })
        };
        let inner_first =
            |marks: &mut Vec<&'a Mark>| marks.sort_by_key(|m| std::cmp::Reverse(m.kind));
        let (mut ending, mut continuing): (Vec<&'a Mark>, Vec<&'a Mark>) =
            opening.into_iter().partition(|m| !continues(m));
        inner_first(&mut ending);
        inner_first(&mut continuing);
        ending.extend(continuing);
        ending
    }

    /// TipTap's `findMarksToCloseAtEnd`: open marks the next node does not continue.
    fn to_close_at_end(&self, current: &[&Mark], next: Option<&Node>) -> Vec<MarkType> {
        let next_marks = next.map(|n| n.marks.as_slice()).unwrap_or(&[]);
        let differs = next.is_some()
            && !next_marks.is_empty()
            && (current.len() != next_marks.len()
                || current.iter().any(|m| {
                    !next_marks
                        .iter()
                        .any(|n| n.kind == m.kind && n.attrs == m.attrs)
                }));
        if next.is_some() && next_marks.is_empty() || next.is_none() {
            return self.active.iter().rev().map(|m| m.kind).collect();
        }
        if differs {
            return self
                .active
                .iter()
                .rev()
                .filter(|a| {
                    !next_marks
                        .iter()
                        .any(|n| n.kind == a.kind && n.attrs == a.attrs)
                })
                .map(|m| m.kind)
                .collect();
        }
        Vec::new()
    }

    /// Closes every open mark before an atom (image, link, line break) and reopens the ones the
    /// atom shares after it, as TipTap does.
    fn around_atom(
        &mut self,
        node: &Node,
        i: usize,
        spans: &[HashMap<MarkType, String>],
        render: impl FnOnce() -> String,
    ) -> String {
        let span = |index: Option<usize>, t: MarkType| {
            index
                .and_then(|x| spans.get(x))
                .and_then(|s| s.get(&t))
                .map(String::as_str)
        };

        // Marks to reopen after the atom, with how they were opened
        let reopen: Vec<(&'a Mark, bool)> = self
            .active
            .iter()
            .filter(|a| node.marks.iter().any(|m| m.kind == a.kind))
            .map(|a| (*a, self.modes.get(&a.kind).copied().unwrap_or(false)))
            .collect();

        // Close everything open (TipTap prepends in reverse, so closings come out in opening order)
        let mut before = String::new();
        for mark in self.active.iter().rev() {
            let closing = self.closing(mark.kind, Some(mark), span(i.checked_sub(1), mark.kind));
            before.insert_str(0, &closing);
        }
        self.active.clear();
        self.modes.clear();

        // The atom, then the shared marks reopened
        let mut out = before + &render();
        if node.kind != NodeType::HardBreak {
            for (mark, html) in reopen {
                self.modes.insert(mark.kind, html);
                out.push_str(&mark_opening(mark.kind, html, span(Some(i + 1), mark.kind)));
                self.activate(mark);
            }
        }
        out
    }
}

/// TipTap's `findMarksToClose`: marks on this text the next node does not carry.
fn to_close(current: &[&Mark], next: Option<&Node>) -> Vec<MarkType> {
    current
        .iter()
        .filter(|m| {
            next.is_none_or(|n| {
                !n.marks
                    .iter()
                    .any(|x| x.kind == m.kind && x.attrs == m.attrs)
            })
        })
        .map(|m| m.kind)
        .collect()
}

/// For each node, the full text of every mark run it belongs to (by mark type), which decides
/// code fences and whether sub/superscript falls back to HTML. Atoms end every run.
fn mark_span_texts(nodes: &[Node]) -> Vec<HashMap<MarkType, String>> {
    let mut spans: Vec<HashMap<MarkType, String>> = vec![HashMap::new(); nodes.len()];
    let mut open: Vec<(MarkType, Vec<usize>, String)> = Vec::new();
    let flush = |spans: &mut Vec<HashMap<MarkType, String>>,
                 run: (MarkType, Vec<usize>, String)| {
        for index in run.1 {
            spans[index].insert(run.0, run.2.clone());
        }
    };
    for (i, node) in nodes.iter().enumerate() {
        // Runs end at atoms and where their mark stops
        let types: Vec<MarkType> = if node.is_text() {
            node.marks.iter().map(|m| m.kind).collect()
        } else {
            Vec::new()
        };
        let (ended, kept): (Vec<_>, Vec<_>) = open
            .into_iter()
            .partition(|run| !node.is_text() || !types.contains(&run.0));
        open = kept;
        for run in ended {
            flush(&mut spans, run);
        }
        if !node.is_text() {
            continue;
        }

        // Extend or start a run for each mark on this text
        for t in types {
            match open.iter_mut().find(|run| run.0 == t) {
                Some(run) => {
                    run.1.push(i);
                    run.2.push_str(node.text_str());
                }
                None => open.push((t, vec![i], node.text_str().to_string())),
            }
        }
    }
    for run in open {
        flush(&mut spans, run);
    }
    spans
}

/// The delimiter that opens a mark of type `t` (`span` is the text of the whole run, `html`
/// the mode).
fn mark_opening(t: MarkType, html: bool, span: Option<&str>) -> String {
    if html {
        return t.html_reopen().map_or("", |(open, _)| open).to_string();
    }
    match t {
        MarkType::Bold => "**".into(),
        MarkType::Italic => "*".into(),
        MarkType::Strike => "~~".into(),
        MarkType::Link => "[".into(),
        MarkType::Code => {
            let (fence, pad) = code_fence(span.unwrap_or(""));
            format!("{fence}{pad}")
        }
        MarkType::Superscript => script_delimiter(span, "^", "<sup>").into(),
        MarkType::Subscript => script_delimiter(span, "~", "<sub>").into(),
    }
}

/// The delimiter that closes `mark`.
fn mark_closing(t: MarkType, mark: &Mark, html: bool, span: Option<&str>) -> String {
    if html {
        return t.html_reopen().map_or("", |(_, close)| close).to_string();
    }
    match t {
        MarkType::Bold => "**".into(),
        MarkType::Italic => "*".into(),
        MarkType::Strike => "~~".into(),
        MarkType::Link => {
            let href = mark
                .attrs
                .get("href")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            match mark
                .attrs
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|t| !t.is_empty())
            {
                Some(title) => format!("]({href} \"{title}\")"),
                None => format!("]({href})"),
            }
        }
        MarkType::Code => {
            let (fence, pad) = code_fence(span.unwrap_or(""));
            format!("{pad}{fence}")
        }
        MarkType::Superscript => script_delimiter(span, "^", "</sup>").into(),
        MarkType::Subscript => script_delimiter(span, "~", "</sub>").into(),
    }
}

/// The shortest backtick run not inside `code`, and a space of padding when the code starts or
/// ends with a backtick.
fn code_fence(code: &str) -> (String, &'static str) {
    let mut runs = HashSet::new();
    let mut run = 0;
    for c in code.chars().chain(std::iter::once('\0')) {
        if c == '`' {
            run += 1;
        } else if run > 0 {
            runs.insert(run);
            run = 0;
        }
    }
    let length = (1..).find(|n| !runs.contains(n)).unwrap_or(1);
    let pad = if code.starts_with('`') || code.ends_with('`') {
        " "
    } else {
        ""
    };
    ("`".repeat(length), pad)
}

/// `^`/`~` around a run, or its HTML tag when the run holds whitespace or a caret, which the
/// short form cannot.
fn script_delimiter<'s>(span: Option<&str>, short: &'s str, tag: &'s str) -> &'s str {
    if span
        .unwrap_or("")
        .chars()
        .any(|c| is_js_space(c) || c == '^')
    {
        tag
    } else {
        short
    }
}

// ---------- Text and atoms ---------- //

/// Text as Markdown: HTML-significant characters as entities and inline syntax characters
/// backslash-escaped (a `$` only where it would read back as an equation), except inside code.
fn encode_text(node: &Node, parent: Option<&Node>) -> String {
    let in_code = parent.is_some_and(|p| p.kind.is_code())
        || node.marks.iter().any(|m| m.kind == MarkType::Code);
    if in_code {
        return node.text_str().to_string();
    }
    let mut out = String::with_capacity(node.text_str().len());
    for c in node.text_str().chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\\' | '`' | '*' | '_' | '[' | ']' | '~' => {
                out.push('\\');
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    escape_dollars(&out)
}

/// A paragraph's Markdown with its indent kept (`keepIndent` in `indent.ts`): Markdown drops a
/// line's leading spaces and tabs (or reads four as code), so the first one on each line is
/// written as a character reference (`&#32;`, `&#9;`) and the rest follow as they are.
fn keep_indent(paragraph: &str) -> String {
    let mut out = String::with_capacity(paragraph.len());
    for (i, line) in paragraph.split('\n').enumerate() {
        if i > 0 {
            out.push('\n');
        }
        match line.as_bytes().first() {
            Some(b' ') => out.push_str("&#32;"),
            Some(b'\t') => out.push_str("&#9;"),
            _ => {
                out.push_str(line);
                continue;
            }
        }
        out.push_str(&line[1..]);
    }
    out
}

/// Moves trailing whitespace off the end of `text` and returns it.
fn split_trailing_ws(text: &mut String) -> String {
    let kept = text.trim_end_matches(is_js_space).len();
    text.split_off(kept)
}

/// Escapes a `!` that ends one piece when the next piece starts with `[`.
fn escape_bang_before_bracket(pieces: &mut [String]) {
    let mut previous: Option<usize> = None;
    for i in 0..pieces.len() {
        if pieces[i].is_empty() {
            continue;
        }
        if let Some(p) = previous
            && pieces[i].starts_with('[')
            && pieces[p].ends_with('!')
        {
            let backslashes = pieces[p][..pieces[p].len() - 1]
                .chars()
                .rev()
                .take_while(|c| *c == '\\')
                .count();
            if backslashes % 2 == 0 {
                pieces[p].pop();
                pieces[p].push_str("\\!");
            }
        }
        previous = Some(i);
    }
}

/// The note image as written by `image.ts`: `![alt|center|400](src "Caption")`. Images still
/// in memory (`blob:`) or without a source write nothing.
pub(crate) fn image_markdown(node: &Node) -> String {
    let src = node.attr_str("src").unwrap_or("");
    if src.is_empty() || src.starts_with("blob:") {
        return String::new();
    }

    // Alt text carries the placement and width
    let mut parts = vec![node.attr_str("alt").unwrap_or("").replace(['[', ']'], "")];
    if let Some(align) = node
        .attr_str("align")
        .filter(|a| !a.is_empty() && *a != "left")
    {
        parts.push(align.to_string());
    }
    if let Some(width) = node.attr_f64("width").filter(|w| *w > 0.0) {
        parts.push(format!("{}", js_round(width)));
    }
    let alt = parts.join("|");

    // Spaces or brackets in the path need the <…> form
    let dest = if src.chars().any(|c| is_js_space(c) || c == '(' || c == ')') {
        format!("<{src}>")
    } else {
        src.to_string()
    };
    match node
        .attr_str("title")
        .map(js_trim)
        .filter(|t| !t.is_empty())
    {
        Some(title) => format!("![{alt}]({dest} \"{}\")", title.replace('"', "\\\"")),
        None => format!("![{alt}]({dest})"),
    }
}

/// `[[target|alias]]`, with `!` in front for an embed.
pub(crate) fn wiki_markdown(node: &Node) -> String {
    let bang = if node.attr_bool("embed").unwrap_or(false) {
        "!"
    } else {
        ""
    };
    let target = node.attr_str("target").unwrap_or("");
    match node.attrs.get("alias").and_then(|a| a.as_str()) {
        Some(alias) => format!("{bang}[[{target}|{alias}]]"),
        None => format!("{bang}[[{target}]]"),
    }
}

/// JavaScript's `Math.round`: halves round up.
fn js_round(value: f64) -> i64 {
    (value + 0.5).floor() as i64
}

// ---------- Table cells ---------- //

/// Line breaks inside a cell, with the spaces around them, become `<br>`.
fn join_cell_lines(raw: &str) -> String {
    let lines: Vec<&str> = raw.split('\n').collect();
    if lines.len() == 1 {
        return raw.to_string();
    }
    lines
        .iter()
        .enumerate()
        .map(|(i, line)| {
            let line = line.strip_suffix('\r').unwrap_or(line);
            let line = if i > 0 {
                line.trim_start_matches([' ', '\t'])
            } else {
                line
            };
            if i + 1 < lines.len() {
                line.trim_end_matches([' ', '\t'])
            } else {
                line
            }
        })
        .collect::<Vec<_>>()
        .join("<br>")
}

/// Runs of whitespace become one space, ends trimmed.
fn collapse_whitespace(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars().map(|c| if c == '\u{1f}' { ' ' } else { c }) {
        if is_js_space(c) {
            in_space = true;
        } else {
            if in_space && !out.is_empty() {
                out.push(' ');
            }
            in_space = false;
            out.push(c);
        }
    }
    out
}

/// Escapes bare `|` in cell text, leaving existing backslash escapes alone.
fn escape_cell_pipes(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                out.push(c);
                if let Some(next) = chars.next() {
                    out.push(next);
                }
            }
            '|' => out.push_str("\\|"),
            _ => out.push(c),
        }
    }
    out
}
