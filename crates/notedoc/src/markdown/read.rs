//! Markdown to document tree, matching what the editor makes of the same Markdown.
//!
//! pulldown-cmark does the CommonMark and GFM parsing (blocks, emphasis, links, code, tables,
//! task markers, `[[wiki links]]`). On top of it this module applies what the editor's own
//! Markdown reading (marked plus TipTap's handlers) does differently: blank lines become empty
//! paragraphs, entities other than `&lt; &gt; &quot; &amp;` and numeric ones stay as written,
//! `^x^`/`~x~` follow `scripts.ts`, bare URLs are linked, mixed task and bullet items split into
//! separate lists, a lone image is a block, inline HTML maps onto marks, and `$…$` and
//! `$$…$$` are equations (found and masked before the parse, see [`math`](super::math)).

use std::ops::Range;

use pulldown_cmark::{Alignment, CodeBlockKind, Event, LinkType, Options, Parser, Tag, TagEnd};
use serde_json::Value;

use crate::markdown::html::{self, HtmlTag};
use crate::markdown::inline::{Piece, Segment, segments};
use crate::markdown::math::{Equations, Part};
use crate::markdown::text::decode_entity;
use crate::node::{Mark, Node};
use crate::schema::{MarkType, NodeType};

/// A block parsed from the source, with the source range it came from (for blank-line counting).
struct Block {
    nodes: Vec<Node>,
    range: Range<usize>,
}

/// A list item as read: its task marker (checked, and the marker as written), its blocks, and
/// its source range.
type ListItemBlocks = (Option<(bool, String)>, Vec<Block>, Range<usize>);

/// How blank lines around a run of blocks turn into empty paragraphs.
#[derive(Clone, Copy)]
enum Gaps {
    /// The document: blank lines before the first block and after the last one count too.
    Document,
    /// Inside a container: only blank lines between blocks, and before `next` (where the next
    /// list item starts) when given.
    Nested { next: Option<usize> },
}

// ---------- Reader ---------- //

/// Parses Markdown into a document tree the way the note editor does.
pub struct MarkdownReader<'a> {
    src: &'a str,
    events: Vec<(Event<'a>, Range<usize>)>,
    pos: usize,
    /// The equations masked in `src`.
    equations: Equations,
}

impl<'a> MarkdownReader<'a> {
    /// The document for `markdown`. Never fails: anything the editor would keep as text is text.
    pub fn read(markdown: &str) -> Node {
        // The editor reads `\r\n` and `\r` as `\n`
        let src = markdown.replace("\r\n", "\n").replace('\r', "\n");
        let (src, equations) = Equations::mask(src, parse);
        let mut reader = MarkdownReader::new(&src, equations);
        let blocks = reader.blocks(None);
        let mut content = reader.with_gaps(blocks, Gaps::Document);

        // ProseMirror needs at least one block
        if content.is_empty() {
            content.push(Node::new(NodeType::Paragraph));
        }
        Node::with_content(NodeType::Doc, content)
    }

    /// A reader over `src`, whose `equations` are masked already.
    fn new(src: &'a str, equations: Equations) -> Self {
        MarkdownReader {
            src,
            events: parse(src),
            pos: 0,
            equations,
        }
    }

    /// The next event, without consuming it.
    fn peek(&self) -> Option<&Event<'a>> {
        self.events.get(self.pos).map(|(e, _)| e)
    }

    /// Consumes and returns the next event.
    fn next(&mut self) -> Option<(Event<'a>, Range<usize>)> {
        let item = self.events.get(self.pos).cloned();
        self.pos += 1;
        item
    }

    /// Skips events up to and including the `End` of the tag just started.
    fn skip_tag(&mut self) {
        let mut depth = 1;
        while let Some((event, _)) = self.next() {
            match event {
                Event::Start(_) => depth += 1,
                Event::End(_) => depth -= 1,
                _ => {}
            }
            if depth == 0 {
                return;
            }
        }
    }

    // ---------- Blocks ---------- //

    /// Reads blocks until the `end` tag closes (consumed), or to the end of the source.
    fn blocks(&mut self, end: Option<TagEnd>) -> Vec<Block> {
        let mut blocks = Vec::new();
        while let Some(event) = self.peek() {
            match event {
                Event::End(tag) if Some(*tag) == end => {
                    self.pos += 1;
                    break;
                }
                Event::End(_) => {
                    self.pos += 1;
                }
                Event::Start(tag) if is_block(tag) => {
                    if let Some(block) = self.block() {
                        blocks.push(block);
                    }
                }
                Event::Rule => {
                    let (_, range) = self.next().unwrap_or((Event::Rule, 0..0));
                    blocks.push(Block {
                        nodes: vec![Node::new(NodeType::HorizontalRule)],
                        range,
                    });
                }
                // Inline content straight inside a tight list item is its paragraph
                _ => {
                    let start = self.events[self.pos].1.start;
                    let (content, last) = self.inline(|e| {
                        is_block_event(e) || matches!(e, Event::End(t) if !is_inline_end(t))
                    });
                    let range = start..last.max(start);
                    blocks.push(Block {
                        nodes: self.paragraph(content, &range),
                        range,
                    });
                }
            }
        }
        blocks
    }

    /// Reads the block whose `Start` is next.
    fn block(&mut self) -> Option<Block> {
        let (event, range) = self.next()?;
        let Event::Start(tag) = event else {
            return None;
        };
        let nodes = match tag {
            Tag::Paragraph => {
                let (content, _) = self.inline_to(TagEnd::Paragraph);
                self.paragraph(content, &range)
            }
            Tag::Heading { level, .. } => {
                let (content, _) = self.inline_to(TagEnd::Heading(level));
                vec![Node::with_content(NodeType::Heading, content).attr("level", level as i64)]
            }
            Tag::BlockQuote(_) => {
                let children = self.blocks(Some(TagEnd::BlockQuote(None)));
                vec![Node::with_content(
                    NodeType::Blockquote,
                    self.with_gaps(children, Gaps::Nested { next: None }),
                )]
            }
            Tag::CodeBlock(kind) => vec![self.code_block(kind)],
            Tag::List(start) => self.list(start),
            Tag::Table(aligns) => vec![self.table(&aligns)],
            // A block equation, masked as an HTML comment
            Tag::HtmlBlock if self.equations.block_in(&range).is_some() => {
                let latex = self.equations.block_in(&range).unwrap_or_default();
                let node = Node::new(NodeType::MathBlock).attr("latex", latex);
                self.skip_tag();
                vec![node]
            }
            Tag::HtmlBlock => {
                let mut raw = String::new();
                while let Some((event, _)) = self.next() {
                    match event {
                        Event::Html(h) | Event::Text(h) => raw.push_str(&h),
                        Event::End(TagEnd::HtmlBlock) => break,
                        _ => {}
                    }
                }
                html::block_nodes(&raw)
            }
            _ => {
                self.skip_tag();
                Vec::new()
            }
        };
        Some(Block { nodes, range })
    }

    /// A paragraph from its inline content. A paragraph of only `&nbsp;` is an empty one (how
    /// the editor writes blank lines), and images come out as blocks of their own.
    fn paragraph(&self, mut content: Vec<Node>, range: &Range<usize>) -> Vec<Node> {
        // Trailing spaces on the last line are kept as text, as the editor keeps them
        let trailing = self.src[..range.end.min(self.src.len())].trim_end_matches('\n');
        let spaces = trailing.len() - trailing.trim_end_matches([' ', '\t']).len();
        if spaces > 0 && content.last().is_some_and(Node::is_text) {
            let last = content
                .last_mut()
                .map(|n| n.text.get_or_insert_with(String::new));
            if let Some(text) = last {
                text.push_str(&trailing[trailing.len() - spaces..]);
            }
        }

        match content.as_slice() {
            [only]
                if only.is_text()
                    && only.marks.is_empty()
                    && matches!(only.text_str(), "&nbsp;" | "\u{a0}") =>
            {
                vec![Node::new(NodeType::Paragraph)]
            }
            _ => hoist_images(content),
        }
    }

    /// A fenced or indented code block; its text loses the final line break.
    fn code_block(&mut self, kind: CodeBlockKind<'a>) -> Node {
        let mut text = String::new();
        while let Some((event, _)) = self.next() {
            match event {
                Event::Text(t) => text.push_str(&t),
                Event::End(TagEnd::CodeBlock) => break,
                _ => {}
            }
        }
        match kind {
            CodeBlockKind::Indented => {
                text.truncate(text.trim_end_matches('\n').len());
            }
            CodeBlockKind::Fenced(_) => {
                if text.ends_with('\n') {
                    text.pop();
                }
            }
        }
        let language = match &kind {
            CodeBlockKind::Fenced(info) if !info.trim().is_empty() => Value::from(info.trim()),
            _ => Value::Null,
        };
        let content = if text.is_empty() {
            Vec::new()
        } else {
            vec![Node::text(text, Vec::new())]
        };
        Node::with_content(NodeType::CodeBlock, content).attr("language", language)
    }

    /// A list. Bullet items with task markers become task lists; a list mixing both splits into
    /// consecutive bullet and task lists, as the editor does.
    fn list(&mut self, start: Option<u64>) -> Vec<Node> {
        // Each item's blocks and task marker
        let mut items: Vec<ListItemBlocks> = Vec::new();
        while let Some((event, range)) = self.next() {
            match event {
                Event::Start(Tag::Item) => {
                    let task = self.take_task_marker();
                    let blocks = self.blocks(Some(TagEnd::Item));
                    items.push((task, blocks, range));
                }
                Event::End(TagEnd::List(_)) => break,
                _ => {}
            }
        }

        // Item content, with blank lines before the next item as empty paragraphs
        let starts: Vec<usize> = items.iter().map(|(_, _, r)| r.start).collect();
        let mut built: Vec<(Option<bool>, Vec<Node>)> = Vec::new();
        for (i, (task, blocks, _)) in items.into_iter().enumerate() {
            let mut content = item_content(self.with_gaps(
                blocks,
                Gaps::Nested {
                    next: starts.get(i + 1).copied(),
                },
            ));
            match task {
                // Only bullet items are tasks; a numbered item keeps its marker as text
                Some((_, raw)) if start.is_some() => {
                    let first = &mut content[0].content;
                    first.insert(0, Node::text(format!("{raw} "), Vec::new()));
                    *first = Node::merge_text(std::mem::take(first));
                    built.push((None, content));
                }
                task => built.push((task.map(|(checked, _)| checked), content)),
            }
        }

        // Numbered lists keep their items as they are (a list from 0 counts from 1, as in the editor)
        if let Some(first) = start {
            let items = built
                .into_iter()
                .map(|(_, c)| Node::with_content(NodeType::ListItem, c))
                .collect();
            return vec![
                Node::with_content(NodeType::OrderedList, items).attr("start", first.max(1) as i64),
            ];
        }

        // Bullet lists split into runs of task and plain items
        let mut lists: Vec<Node> = Vec::new();
        for (task, content) in built {
            let (list_kind, item) = match task {
                Some(checked) => (
                    NodeType::TaskList,
                    Node::with_content(NodeType::TaskItem, content).attr("checked", checked),
                ),
                None => (
                    NodeType::BulletList,
                    Node::with_content(NodeType::ListItem, content),
                ),
            };
            match lists.last_mut() {
                Some(list) if list.kind == list_kind => list.content.push(item),
                _ => lists.push(Node::with_content(list_kind, vec![item])),
            }
        }
        lists
    }

    /// Takes the `[ ]`/`[x]` marker that opens the list item just started: the item's first
    /// event, or the first inside its first paragraph when the list is loose.
    fn take_task_marker(&mut self) -> Option<(bool, String)> {
        let at = match self.events.get(self.pos..self.pos + 2) {
            Some([(Event::TaskListMarker(_), _), ..]) => self.pos,
            Some(
                [
                    (Event::Start(Tag::Paragraph), _),
                    (Event::TaskListMarker(_), _),
                ],
            ) => self.pos + 1,
            _ => return None,
        };
        match self.events.remove(at) {
            (Event::TaskListMarker(checked), range) => Some((checked, self.src[range].to_string())),
            _ => None,
        }
    }

    /// A GFM table: a header row of `tableHeader` cells, then rows of `tableCell`s, each holding
    /// one paragraph and the column's alignment.
    fn table(&mut self, aligns: &[Alignment]) -> Node {
        let mut rows: Vec<Node> = Vec::new();
        let mut cells: Vec<Node> = Vec::new();
        let mut header = false;
        while let Some((event, _)) = self.next() {
            match event {
                Event::Start(Tag::TableHead) => header = true,
                Event::Start(Tag::TableRow) => header = false,
                Event::End(TagEnd::TableHead | TagEnd::TableRow) => {
                    rows.push(Node::with_content(
                        NodeType::TableRow,
                        std::mem::take(&mut cells),
                    ));
                }
                Event::Start(Tag::TableCell) => {
                    let (content, _) = self.inline_to(TagEnd::TableCell);
                    let kind = if header {
                        NodeType::TableHeader
                    } else {
                        NodeType::TableCell
                    };
                    let align = match aligns.get(cells.len()) {
                        Some(Alignment::Left) => Value::from("left"),
                        Some(Alignment::Center) => Value::from("center"),
                        Some(Alignment::Right) => Value::from("right"),
                        _ => Value::Null,
                    };
                    cells
                        .push(Node::with_content(kind, hoist_images(content)).attr("align", align));
                }
                Event::End(TagEnd::Table) => break,
                _ => {}
            }
        }
        Node::with_content(NodeType::Table, rows)
    }

    /// Flattens blocks into nodes, adding the empty paragraphs blank lines stand for: every two
    /// line breaks between blocks beyond the first two, and (in the document) every two before
    /// the first block and after the last.
    fn with_gaps(&self, blocks: Vec<Block>, gaps: Gaps) -> Vec<Node> {
        let pairs = |from: usize, to: usize| -> usize {
            if from >= to {
                return 0;
            }
            self.src[from..to]
                .replace(['>', ' ', '\t'], "")
                .matches("\n\n")
                .count()
        };
        let content_end = |r: &Range<usize>| {
            r.start
                + self.src[r.clone()]
                    .trim_end_matches(['\n', ' ', '\t'])
                    .len()
        };
        let empties = |n: usize| std::iter::repeat_with(|| Node::new(NodeType::Paragraph)).take(n);

        let mut out = Vec::new();
        let last = blocks.len().saturating_sub(1);
        for (i, block) in blocks.iter().enumerate() {
            // Blank lines before this block
            if i == 0 {
                if matches!(gaps, Gaps::Document) {
                    out.extend(empties(pairs(0, block.range.start)));
                }
            } else {
                let previous = content_end(&blocks[i - 1].range);
                out.extend(empties(
                    pairs(previous, block.range.start).saturating_sub(1),
                ));
            }
            out.extend(block.nodes.iter().cloned());

            // Blank lines after the last block
            if i == last {
                let end = content_end(&block.range);
                match gaps {
                    Gaps::Document => out.extend(empties(pairs(end, self.src.len()))),
                    Gaps::Nested { next: Some(next) } => {
                        out.extend(empties(pairs(end, next).saturating_sub(1)))
                    }
                    Gaps::Nested { next: None } => {}
                }
            }
        }
        out
    }

    // ---------- Inline content ---------- //

    /// Reads inline content up to and including the `end` tag.
    fn inline_to(&mut self, end: TagEnd) -> (Vec<Node>, usize) {
        let result = self.inline(|e| matches!(e, Event::End(t) if *t == end));
        self.pos += 1;
        result
    }

    /// Reads inline events until `stop` matches the next one (left unconsumed). Returns the
    /// nodes and where the last event read ends.
    fn inline(&mut self, stop: impl Fn(&Event<'a>) -> bool) -> (Vec<Node>, usize) {
        let mut out = InlineBuilder::default();
        let mut last_end = 0;
        let mut text_end = 0;
        while let Some(event) = self.peek() {
            if stop(event) {
                break;
            }
            let Some((event, range)) = self.next() else {
                break;
            };
            last_end = range.end;
            match event {
                Event::Text(text) => {
                    for part in self.equations.split(range.clone()) {
                        match part {
                            Part::Text(r) if r == range => {
                                out.pieces.extend(self.text_pieces(&text, &r, text_end));
                            }
                            Part::Text(r) => {
                                let raw = &self.src[r.clone()];
                                out.pieces.extend(self.text_pieces(raw, &r, text_end));
                                text_end = r.end;
                            }
                            Part::Math(latex) => {
                                out.atom(Node::new(NodeType::MathInline).attr("latex", latex))
                            }
                        }
                    }
                    text_end = range.end;
                }
                Event::Code(code) => out.atom_text(&code, Mark::new(MarkType::Code)),
                Event::SoftBreak => out.pieces.push(Piece::plain('\n')),
                Event::HardBreak => out.atom(Node::new(NodeType::HardBreak)),
                Event::InlineHtml(raw) | Event::Html(raw) => self.inline_html(&mut out, &raw),
                Event::Start(Tag::Emphasis) => out.open(Mark::new(MarkType::Italic)),
                Event::Start(Tag::Strong) => out.open(Mark::new(MarkType::Bold)),
                Event::Start(Tag::Strikethrough) => out.open(Mark::new(MarkType::Strike)),
                Event::End(TagEnd::Emphasis) => out.close(MarkType::Italic),
                Event::End(TagEnd::Strong) => out.close(MarkType::Bold),
                Event::End(TagEnd::Strikethrough) => out.close(MarkType::Strike),
                // Single-tilde runs are re-read from source with the editor's rule
                Event::Start(Tag::Subscript | Tag::Superscript) => {
                    self.skip_tag();
                    for part in self.equations.split(range.clone()) {
                        match part {
                            Part::Text(r) => out.pieces.extend(raw_pieces(&self.src[r])),
                            Part::Math(latex) => {
                                out.atom(Node::new(NodeType::MathInline).attr("latex", latex))
                            }
                        }
                    }
                    text_end = range.end;
                }
                Event::Start(Tag::Link {
                    link_type: LinkType::WikiLink { .. },
                    ..
                }) => {
                    self.skip_tag();
                    self.wiki(&mut out, range.clone());
                }
                Event::Start(Tag::Link {
                    link_type,
                    dest_url,
                    title,
                    ..
                }) => {
                    let href = if link_type == LinkType::Email {
                        format!("mailto:{dest_url}")
                    } else {
                        dest_url.to_string()
                    };
                    out.open(Mark::link(
                        &href,
                        Some(&title).filter(|t| !t.is_empty()).map(|t| t.as_ref()),
                    ));
                }
                Event::End(TagEnd::Link) => out.close(MarkType::Link),
                Event::Start(Tag::Image {
                    link_type: LinkType::WikiLink { .. },
                    ..
                }) => {
                    self.skip_tag();
                    self.wiki(&mut out, range.clone());
                }
                Event::Start(Tag::Image {
                    dest_url, title, ..
                }) => {
                    let alt = self.plain_text_to(TagEnd::Image);
                    out.atom(image_node(&dest_url, &title, &alt));
                }
                Event::Start(_) => self.skip_tag(),
                _ => {}
            }
        }
        (out.finish(), last_end)
    }

    /// The pieces of one text event. Entities and backslash escapes are protected so they never
    /// act as syntax, and named entities the editor does not decode keep their source.
    fn text_pieces(
        &self,
        text: &str,
        range: &Range<usize>,
        previous_text_end: usize,
    ) -> Vec<Piece> {
        let raw = &self.src[range.clone()];

        // An entity reference, decoded only where the editor decodes it
        if raw.starts_with('&') && raw.ends_with(';') && raw != text {
            let decoded = decode_entity(raw).unwrap_or_else(|| raw.to_string());
            return vec![Piece::protected(decoded, raw)];
        }

        // A backslash escape: pulldown drops the backslash, leaving it outside every event
        let mut chars = text.chars();
        let mut pieces = Vec::with_capacity(text.len());
        let backslash = range
            .start
            .checked_sub(1)
            .filter(|at| *at >= previous_text_end);
        let escaped = backslash.is_some_and(|at| self.src.as_bytes()[at] == b'\\')
            && text.starts_with(|c: char| c.is_ascii_punctuation());
        if escaped && let Some(c) = chars.next() {
            pieces.push(Piece::protected(c.to_string(), format!("\\{c}")));
        }
        pieces.extend(chars.map(Piece::plain));
        pieces
    }

    /// The text inside an image's alt, up to its `End`.
    fn plain_text_to(&mut self, end: TagEnd) -> String {
        let mut text = String::new();
        let mut depth = 0;
        while let Some((event, _)) = self.next() {
            match event {
                Event::Text(t) | Event::Code(t) => text.push_str(&t),
                Event::SoftBreak | Event::HardBreak => text.push(' '),
                Event::Start(_) => depth += 1,
                Event::End(tag) if depth == 0 && tag == end => break,
                Event::End(_) => depth -= 1,
                _ => {}
            }
        }
        text
    }

    /// A `[[link]]` or `![[embed]]` from its source, parsed like `wikiLink.ts`; text when the
    /// editor's pattern does not match.
    fn wiki(&self, out: &mut InlineBuilder, range: Range<usize>) {
        let raw = &self.src[range];
        match wiki_node(raw) {
            Some(node) => out.atom(node),
            None => out.pieces.extend(raw_pieces(raw)),
        }
    }

    /// Inline HTML: mark tags (`<b>`, `<em>`, `<sup>`, …) with a closing tag later in the run
    /// become marks, `<br>` a line break, other standard tags vanish (their text stays), and
    /// unknown tags stay as literal text.
    fn inline_html(&self, out: &mut InlineBuilder, raw: &str) {
        match html::tag(raw) {
            Some(HtmlTag {
                mark: Some(mark),
                closing: false,
                name,
                ..
            }) if self.closes_later(&name) => {
                out.open(Mark::new(mark));
                out.html_marks.push((name, mark));
            }
            Some(HtmlTag {
                closing: true,
                name,
                ..
            }) => {
                if let Some(at) = out.html_marks.iter().rposition(|(n, _)| *n == name) {
                    let (_, mark) = out.html_marks.remove(at);
                    out.close(mark);
                }
            }
            Some(HtmlTag { name, .. }) if name == "br" => out.atom(Node::new(NodeType::HardBreak)),
            Some(HtmlTag { known: true, .. }) => {}
            Some(HtmlTag { known: false, .. }) => {
                let text = raw.trim_end();
                out.pieces.extend(
                    text.chars()
                        .map(|c| Piece::protected(c.to_string(), c.to_string())),
                );
            }
            None => {}
        }
    }

    /// True when a closing tag for `name` follows in the current run of inline events.
    fn closes_later(&self, name: &str) -> bool {
        self.events[self.pos..]
            .iter()
            .take_while(|(e, _)| !is_block_event(e) && !matches!(e, Event::End(TagEnd::Paragraph | TagEnd::Heading(_) | TagEnd::TableCell | TagEnd::Item)))
            .any(|(e, _)| matches!(e, Event::InlineHtml(h) if html::tag(h).is_some_and(|t| t.closing && t.name == name)))
    }
}

// ---------- Inline builder ---------- //

/// Collects inline content: text pieces under the marks open at the time, and atoms.
#[derive(Default)]
struct InlineBuilder {
    /// Marks open now, innermost last.
    marks: Vec<Mark>,
    /// Text read since the marks last changed.
    pieces: Vec<Piece>,
    /// Marks opened by HTML tags, with their tag name, so the closing tag finds them.
    html_marks: Vec<(String, MarkType)>,
    out: Vec<Node>,
}

impl InlineBuilder {
    /// Turns pending text into text nodes under the current marks, applying sub/superscript and
    /// autolinks.
    fn flush(&mut self) {
        if self.pieces.is_empty() {
            return;
        }
        let pieces = std::mem::take(&mut self.pieces);
        let in_link = self.marks.iter().any(|m| m.kind == MarkType::Link);
        for segment in segments(&pieces, in_link) {
            let node = match segment {
                Segment::Text(text) => Node::text(text, self.current_marks()),
                Segment::Script { superscript, text } => {
                    let kind = if superscript {
                        MarkType::Superscript
                    } else {
                        MarkType::Subscript
                    };
                    let mut marks = self.current_marks();
                    marks
                        .retain(|m| !matches!(m.kind, MarkType::Superscript | MarkType::Subscript));
                    marks.push(Mark::new(kind));
                    Node::text(text, marks)
                }
                Segment::Autolink { text, href } => {
                    let mut marks = self.current_marks();
                    marks.push(Mark::link(&href, None));
                    Node::text(text, marks)
                }
            };
            self.out.push(node);
        }
    }

    /// The open marks, one per type (the innermost wins).
    fn current_marks(&self) -> Vec<Mark> {
        let mut marks: Vec<Mark> = Vec::new();
        for mark in self.marks.iter().rev() {
            if !marks.iter().any(|m| m.kind == mark.kind) {
                marks.push(mark.clone());
            }
        }
        marks
    }

    /// Opens a mark for the text that follows.
    fn open(&mut self, mark: Mark) {
        self.flush();
        self.marks.push(mark);
    }

    /// Closes the innermost open mark of type `kind`.
    fn close(&mut self, kind: MarkType) {
        self.flush();
        if let Some(at) = self.marks.iter().rposition(|m| m.kind == kind) {
            self.marks.remove(at);
        }
    }

    /// Adds an inline atom (marks are not applied to atoms, as in the editor).
    fn atom(&mut self, node: Node) {
        self.flush();
        self.out.push(node);
    }

    /// Adds text carrying one extra mark (inline code).
    fn atom_text(&mut self, text: &str, mark: Mark) {
        self.flush();
        let mut marks = self.current_marks();
        marks.push(mark);
        self.out.push(Node::text(text, marks));
    }

    /// The inline nodes read, neighbouring text with equal marks joined.
    fn finish(mut self) -> Vec<Node> {
        self.flush();
        Node::merge_text(self.out)
    }
}

// ---------- Helpers ---------- //

/// The events and source ranges of `src`, parsed with the extensions the editor's dialect
/// needs.
fn parse(src: &str) -> Vec<(Event<'_>, Range<usize>)> {
    let options = Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_WIKILINKS
        // Read so a single `~` is never strikethrough; the runs are re-read as text below
        | Options::ENABLE_SUBSCRIPT;
    Parser::new_ext(src, options).into_offset_iter().collect()
}

/// True for tags that start a block.
fn is_block(tag: &Tag) -> bool {
    matches!(
        tag,
        Tag::Paragraph
            | Tag::Heading { .. }
            | Tag::BlockQuote(_)
            | Tag::CodeBlock(_)
            | Tag::HtmlBlock
            | Tag::List(_)
            | Tag::Item
            | Tag::Table(_)
            | Tag::FootnoteDefinition(_)
            | Tag::DefinitionList
            | Tag::MetadataBlock(_)
    )
}

/// True for the ends of inline tags (emphasis, links…), as opposed to the end of a block.
fn is_inline_end(tag: &TagEnd) -> bool {
    matches!(
        tag,
        TagEnd::Emphasis
            | TagEnd::Strong
            | TagEnd::Strikethrough
            | TagEnd::Superscript
            | TagEnd::Subscript
            | TagEnd::Link
            | TagEnd::Image
    )
}

/// True for events that start a block (ending a tight item's implicit paragraph).
fn is_block_event(event: &Event) -> bool {
    match event {
        Event::Start(tag) => is_block(tag),
        Event::Rule => true,
        _ => false,
    }
}

/// Source text as pieces: backslash escapes and entities protected, the rest plain.
fn raw_pieces(raw: &str) -> Vec<Piece> {
    let mut pieces = Vec::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(c) = rest.chars().next() {
        // A backslash escape
        if c == '\\'
            && let Some(next) = rest[1..].chars().next().filter(char::is_ascii_punctuation)
        {
            pieces.push(Piece::protected(next.to_string(), format!("\\{next}")));
            rest = &rest[1 + next.len_utf8()..];
            continue;
        }

        // An entity reference the editor decodes
        if c == '&'
            && let Some(end) = rest.find(';').filter(|e| *e <= 33)
            && let Some(decoded) = decode_entity(&rest[..=end])
        {
            pieces.push(Piece::protected(decoded, &rest[..=end]));
            rest = &rest[end + 1..];
            continue;
        }
        pieces.push(Piece::plain(c));
        rest = &rest[c.len_utf8()..];
    }
    pieces
}

/// Inline content as blocks: one paragraph, or, when it holds images, paragraphs for the text
/// around them and each image as a block of its own.
///
/// The image is a block node, so a paragraph may not contain it. The editor's Markdown reading
/// puts it there anyway (`Text ![a](x.png) text`), building a document its own schema rejects,
/// and y-prosemirror deletes such a paragraph the first time it reads it. Splitting keeps every
/// word and image; the whitespace next to an image is dropped.
fn hoist_images(content: Vec<Node>) -> Vec<Node> {
    if !content.iter().any(|n| n.kind == NodeType::Image) {
        return vec![Node::with_content(
            NodeType::Paragraph,
            Node::merge_text(content),
        )];
    }
    let mut blocks = Vec::new();
    let mut run: Vec<Node> = Vec::new();
    let flush = |run: &mut Vec<Node>, blocks: &mut Vec<Node>| {
        let mut nodes = Node::merge_text(std::mem::take(run));
        trim_edge_text(&mut nodes);
        if !nodes.is_empty() {
            blocks.push(Node::with_content(NodeType::Paragraph, nodes));
        }
    };
    for node in content {
        if node.kind == NodeType::Image {
            flush(&mut run, &mut blocks);
            blocks.push(node);
        } else {
            run.push(node);
        }
    }
    flush(&mut run, &mut blocks);
    blocks
}

/// Drops whitespace at the very start and end of inline content (and text left empty by it).
fn trim_edge_text(nodes: &mut Vec<Node>) {
    if let Some(first) = nodes.first_mut().filter(|n| n.is_text()) {
        let trimmed = first.text_str().trim_start().to_string();
        first.text = Some(trimmed);
    }
    if let Some(last) = nodes.last_mut().filter(|n| n.is_text()) {
        let trimmed = last.text_str().trim_end().to_string();
        last.text = Some(trimmed);
    }
    nodes.retain(|n| !n.is_text() || !n.text_str().is_empty());
}

/// A list item's content: it must start with a paragraph (a heading becomes one, anything
/// else gets an empty one in front), as `listItem` requires.
fn item_content(mut content: Vec<Node>) -> Vec<Node> {
    match content.first() {
        None => content.push(Node::new(NodeType::Paragraph)),
        Some(first) if first.kind == NodeType::Heading => {
            content[0] =
                Node::with_content(NodeType::Paragraph, std::mem::take(&mut content[0].content));
        }
        Some(first) if first.kind != NodeType::Paragraph => {
            content.insert(0, Node::new(NodeType::Paragraph))
        }
        Some(_) => {}
    }
    content
}

/// The note image from Markdown: the alt text's `|center|400` suffixes become placement and
/// width (`parseImageAlt` in `image.ts`).
fn image_node(src: &str, title: &str, alt: &str) -> Node {
    let (alt, align, width) = parse_image_alt(alt);
    let mut node = Node::new(NodeType::Image)
        .attr("src", src)
        .attr(
            "title",
            if title.is_empty() {
                Value::Null
            } else {
                Value::from(title)
            },
        )
        .attr(
            "alt",
            if alt.is_empty() {
                Value::Null
            } else {
                Value::from(alt)
            },
        );
    if let Some(align) = align {
        node = node.attr("align", align);
    }
    if let Some(width) = width {
        node = node.attr("width", width);
    }
    node
}

/// A wiki link node from `[[target|alias]]` or `![[target]]`, as `wikiAttrs` reads it: the
/// target is trimmed (and loses a trailing backslash), the alias is kept exactly.
pub(crate) fn wiki_node(raw: &str) -> Option<Node> {
    let (embed, rest) = match raw.strip_prefix('!') {
        Some(rest) => (true, rest),
        None => (false, raw),
    };
    let inner = rest.strip_prefix("[[")?.strip_suffix("]]")?;
    if inner.is_empty() || inner.contains(['[', ']', '\n']) {
        return None;
    }
    let (target, alias) = match inner.split_once('|') {
        Some((target, alias)) => (target, Value::from(alias)),
        None => (inner, Value::Null),
    };
    let target = target.strip_suffix('\\').unwrap_or(target).trim();
    Some(
        Node::new(NodeType::WikiLink)
            .attr("target", target)
            .attr("alias", alias)
            .attr("embed", embed),
    )
}

/// `Whiteboard|center|400` split into alt text, placement and width (`parseImageAlt`). `left`
/// is the default and reads as no placement; Obsidian's `400x300` keeps the width.
fn parse_image_alt(raw: &str) -> (String, Option<&'static str>, Option<i64>) {
    let mut parts: Vec<&str> = raw.split('|').collect();

    // A trailing width (`400` or `400x300`)
    let mut width = None;
    if parts.len() > 1 {
        let last = parts[parts.len() - 1].trim();
        let number = last
            .split_once('x')
            .map_or(last, |(w, h)| if is_digits(h) { w } else { "" });
        if is_digits(number) && number.len() <= 5 {
            width = number.parse::<i64>().ok().filter(|w| *w > 0);
            parts.pop();
        }
    }

    // A trailing placement
    let mut align = None;
    if parts.len() > 1 {
        let last = parts[parts.len() - 1].trim().to_lowercase();
        if let Some(found) = ["left", "center", "right"].into_iter().find(|a| *a == last) {
            align = (found != "left").then_some(found);
            parts.pop();
        }
    }
    (parts.join("|"), align, width)
}

/// True for a non-empty run of ASCII digits (at most 5, as the editor's pattern allows).
fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.len() <= 5 && s.bytes().all(|b| b.is_ascii_digit())
}
