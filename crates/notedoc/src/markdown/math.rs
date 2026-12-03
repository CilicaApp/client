//! Equations, as `math.ts` in the editor reads and writes them: `$E = mc^2$` inside a sentence
//! and a `$$ … $$` block on its own lines (or one line), with Pandoc's dollar rules so prices
//! stay prices.
//!
//! pulldown-cmark knows nothing of the editor's dollar rules, and LaTeX is full of characters
//! Markdown reads as syntax (`a_1 * b_2`). So equations are found first, the way the editor's
//! tokenizers find them inside marked, and masked before the real parse:
//!
//! - a block equation becomes an HTML comment block, which ends any paragraph above it and is
//!   never part of one below, as the editor's block tokenizer does;
//! - an inline equation keeps its two `$` and has its LaTeX replaced by `x`s of the same byte
//!   length, so nothing inside it is syntax and nothing around it moves.
//!
//! [`Equations`] remembers where each one sits in the masked source and what its LaTeX is, and
//! the reader puts the equation nodes back there.

use std::collections::BTreeMap;
use std::ops::Range;

use pulldown_cmark::{Event, HeadingLevel, LinkType, Tag, TagEnd};

use crate::markdown::inline::{Piece, script_at, url_at};
use crate::markdown::text::{is_js_space, js_trim};

/// What a block equation is masked as.
const BLOCK_PLACEHOLDER: &str = "<!--notedoc-math-->";

// ---------- Syntax ---------- //

/// The inline equation at the start of `src` (`matchInlineMath`): its Markdown length in bytes
/// and its LaTeX.
///
/// `$`, then a body that does not start with whitespace or `$`, holds no newline or unescaped
/// `$`, and does not end with whitespace, then `$`. A body starting with a digit must not have
/// a digit right after the closing `$` ("$5 and $10" is text).
pub(crate) fn match_inline(src: &str) -> Option<(usize, &str)> {
    let body = src.strip_prefix('$')?;
    let first = body.chars().next()?;
    if is_js_space(first) || first == '$' {
        return None;
    }

    // The body runs to the first unescaped `$`; a backslash escapes any character
    let mut chars = body.char_indices();
    let end = loop {
        let (at, c) = chars.next()?;
        match c {
            '\\' => {
                chars.next()?;
            }
            '$' => break at,
            '\n' => return None,
            _ => {}
        }
    };
    let latex = &body[..end];
    if latex.is_empty() || latex.ends_with(is_js_space) {
        return None;
    }

    // A price is not an equation
    let after = &body[end + 1..];
    let digit = |s: &str| s.starts_with(|c: char| c.is_ascii_digit());
    if digit(latex) && digit(after) {
        return None;
    }
    Some((end + 2, latex))
}

/// The block equation at the start of `src` (`matchBlockMath`): its Markdown length in bytes
/// (with the line breaks after it) and its LaTeX. Either `$$…$$` on one line, or `$$` lines
/// around the LaTeX; up to three spaces may come before a `$$`.
pub(crate) fn match_block(src: &str) -> Option<(usize, String)> {
    let indent = leading_spaces(src, 3);
    let rest = src[indent..].strip_prefix("$$")?;
    let open = indent + 2;
    one_line(open, rest).or_else(|| lines(open, rest))
}

/// `$$latex$$` on one line: the body is the shortest run of other characters after which `$$`
/// ends the line (spaces and tabs aside). The LaTeX is the body trimmed.
fn one_line(open: usize, rest: &str) -> Option<(usize, String)> {
    if rest.starts_with('$') {
        return None;
    }
    let line = &rest[..rest.find('\n').unwrap_or(rest.len())];
    let close = line
        .match_indices("$$")
        .map(|(at, _)| at)
        .find(|at| *at >= 1 && only_blanks(&line[at + 2..]))?;
    let latex = js_trim(&line[..close]).to_string();
    Some((open + line.len() + newlines(&rest[line.len()..]), latex))
}

/// `$$` alone on a line, the LaTeX, then `$$` (after up to three spaces) ending a line. The
/// LaTeX runs to the earliest place the closing `$$` can start, its line break before it
/// dropped.
fn lines(open: usize, rest: &str) -> Option<(usize, String)> {
    let first = rest.find('\n')?;
    if !only_blanks(&rest[..first]) {
        return None;
    }
    let body = &rest[first + 1..];
    let mut line_start = 0;
    loop {
        let line_end = body[line_start..]
            .find('\n')
            .map_or(body.len(), |at| line_start + at);
        let line = &body[line_start..line_end];
        if let Some(end) = closing_on_line(line) {
            // The earliest start: the line break before an indented `$$`, or the spaces before it
            let spaces = line[..end].len() - line[..end].trim_end_matches(' ').len();
            let latex_end = if spaces == end && end <= 3 && line_start > 0 {
                line_start - 1
            } else {
                line_start + end - spaces.min(3)
            };
            let after = &body[line_end..];
            let len = open + first + 1 + line_end + newlines(after);
            return Some((len, body[..latex_end].to_string()));
        }
        if line_end == body.len() {
            return None;
        }
        line_start = line_end + 1;
    }
}

/// Where a closing `$$` starts on `line`: it must end the line, spaces and tabs aside.
fn closing_on_line(line: &str) -> Option<usize> {
    let trimmed = line.trim_end_matches([' ', '\t']);
    trimmed.ends_with("$$").then(|| trimmed.len() - 2)
}

/// True when `s` holds only spaces and tabs.
fn only_blanks(s: &str) -> bool {
    s.bytes().all(|b| b == b' ' || b == b'\t')
}

/// How many `\n` start `s`.
fn newlines(s: &str) -> usize {
    s.len() - s.trim_start_matches('\n').len()
}

/// How many spaces (at most `max`) start `s`.
fn leading_spaces(s: &str, max: usize) -> usize {
    s.bytes().take(max).take_while(|b| *b == b' ').count()
}

/// True when the `$` at `at` is escaped by an odd run of backslashes before it.
fn escaped(text: &str, at: usize) -> bool {
    let run = text[..at].len() - text[..at].trim_end_matches('\\').len();
    run % 2 == 1
}

/// Text with every `$` that would read back as an equation written as `\$` (`escapeDollars`):
/// one that opens an inline equation, and every `$` in a `$$` run. `text` is already escaped
/// Markdown; only the text of one text node is looked at, as in the editor.
pub(crate) fn escape_dollars(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for (at, _) in text.match_indices('$') {
        if escaped(text, at) {
            continue;
        }
        let doubled = (at > 0 && bytes[at - 1] == b'$') || bytes.get(at + 1) == Some(&b'$');
        if !doubled && match_inline(&text[at..]).is_none() {
            continue;
        }
        out.push_str(&text[last..at]);
        out.push_str("\\$");
        last = at + 1;
    }
    out.push_str(&text[last..]);
    out
}

/// The Markdown for an equation (`mathMarkdown`): a block on its own lines, or an inline
/// equation on one line (nothing at all when it is empty).
pub(crate) fn math_markdown(latex: &str, display: bool) -> String {
    let latex = js_trim(latex);
    if display {
        return format!("$$\n{latex}\n$$");
    }
    let body = one_line_body(latex);
    if body.is_empty() {
        String::new()
    } else {
        format!("${body}$")
    }
}

/// LaTeX with every run of whitespace that holds a line break as one space
/// (`replace(/\s*\n\s*/g, " ")`).
fn one_line_body(latex: &str) -> String {
    let mut out = String::with_capacity(latex.len());
    let mut run = String::new();
    for c in latex.chars().map(Some).chain([None]) {
        if let Some(space) = c.filter(|c| is_js_space(*c)) {
            run.push(space);
            continue;
        }
        if run.contains('\n') {
            out.push(' ');
        } else {
            out.push_str(&run);
        }
        run.clear();
        out.extend(c);
    }
    out
}

// ---------- Masking ---------- //

/// The equations found in a source, keyed by where they sit in the masked source.
#[derive(Debug, Default)]
pub(crate) struct Equations {
    /// Block equations: where the placeholder starts, and the LaTeX.
    blocks: BTreeMap<usize, String>,
    /// Inline equations: where the opening `$` is, the Markdown's end, and the LaTeX.
    inline: BTreeMap<usize, (usize, String)>,
}

/// A stretch of a text run: text, or an inline equation.
pub(crate) enum Part {
    Text(Range<usize>),
    Math(String),
}

impl Equations {
    /// Finds the equations in `src` and masks them. Returns the source to parse and where its
    /// equations are; a source with no `$` comes back as it is.
    pub(crate) fn mask(
        src: String,
        parse: impl Fn(&str) -> Vec<(Event<'_>, Range<usize>)>,
    ) -> (String, Self) {
        let mut equations = Equations::default();
        if !src.contains('$') {
            return (src, equations);
        }
        let src = match BlockScan::mask(&src, &parse) {
            Some((masked, blocks)) => {
                equations.blocks = blocks;
                masked
            }
            None => src,
        };
        let inline = InlineScan::find(&src, &parse(&src));
        if inline.is_empty() {
            return (src, equations);
        }

        // Each inline body becomes `x`s, so the parse sees plain text of the same length
        let mut masked = src.into_bytes();
        for (start, (end, _)) in &inline {
            masked[start + 1..end - 1].fill(b'x');
        }
        equations.inline = inline;
        (String::from_utf8(masked).unwrap_or_default(), equations)
    }

    /// The LaTeX of the block equation masked inside `range`, if there is one.
    pub(crate) fn block_in(&self, range: &Range<usize>) -> Option<&str> {
        self.blocks
            .range(range.clone())
            .next()
            .map(|(_, latex)| latex.as_str())
    }

    /// `range` split around the inline equations in it, in order.
    pub(crate) fn split(&self, range: Range<usize>) -> Vec<Part> {
        let mut parts = Vec::new();
        let mut at = range.start;
        for (start, (end, latex)) in self.inline.range(range.clone()) {
            if *end > range.end {
                break;
            }
            if *start > at {
                parts.push(Part::Text(at..*start));
            }
            parts.push(Part::Math(latex.clone()));
            at = *end;
        }
        if at < range.end || parts.is_empty() {
            parts.push(Part::Text(at..range.end));
        }
        parts
    }
}

// ---------- Block equations ---------- //

/// A container a paragraph line sits in, for taking its prefix off the lines that follow.
#[derive(Debug, Clone, Copy)]
enum Container {
    /// A blockquote: `>` and one optional space.
    Quote,
    /// A list item whose content starts at this byte column of its first line.
    Item(usize),
}

/// Where a text event sits on its line, for finding where a block can start.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Line {
    /// The first line of a paragraph or list item: a block can start here.
    First,
    /// A paragraph's later line: a block can start here if it is not indented as code.
    Continuation,
    /// Anywhere else.
    Inside,
}

/// Finds block equations the way the editor's block tokenizer does: at the start of any
/// paragraph line (marked cuts a paragraph where one starts), inside whatever containers the
/// line is in.
struct BlockScan;

impl BlockScan {
    /// The source with every block equation replaced by [`BLOCK_PLACEHOLDER`], and the LaTeX of
    /// each by where its placeholder starts. `None` when there are none.
    fn mask<'s>(
        src: &'s str,
        parse: &impl Fn(&'s str) -> Vec<(Event<'s>, Range<usize>)>,
    ) -> Option<(String, BTreeMap<usize, String>)> {
        if !src.contains("$$") {
            return None;
        }
        let mut out = String::with_capacity(src.len());
        let mut blocks = BTreeMap::new();
        let mut copied = 0;
        let mut containers: Vec<Container> = Vec::new();
        let mut line = Line::Inside;
        for (event, range) in parse(src) {
            let next = match event {
                Event::Start(Tag::BlockQuote(_)) => {
                    containers.push(Container::Quote);
                    Line::Inside
                }
                Event::Start(Tag::Item) => {
                    containers.push(Container::Item(item_column(src, range.start)));
                    Line::First
                }
                Event::End(TagEnd::BlockQuote(_) | TagEnd::Item) => {
                    containers.pop();
                    Line::Inside
                }
                Event::Start(Tag::Paragraph) => {
                    // marked looks for a block from the paragraph's second character on, so
                    // `a$$x$$` is a paragraph `a` and an equation (outside list items)
                    let first = src[range.start..].chars().next();
                    let second = range.start + first.map_or(0, char::len_utf8);
                    let top = containers.iter().all(|c| matches!(c, Container::Quote));
                    if top && second > copied && src[second..].starts_with("$$")
                        && let Some((end, latex)) =
                            Self::block_at(src, second, &containers, Line::Inside)
                    {
                        // The paragraph keeps its first character on a line of its own
                        let line_begin = src[..range.start].rfind('\n').map_or(0, |n| n + 1);
                        out.push_str(&src[copied..second]);
                        out.push('\n');
                        out.push_str(&src[line_begin..range.start]);
                        blocks.insert(out.len(), latex);
                        out.push_str(BLOCK_PLACEHOLDER);
                        copied = end;
                    }
                    Line::First
                }
                Event::TaskListMarker(_) => Line::First,
                Event::SoftBreak | Event::HardBreak => Line::Continuation,
                // A setext heading's first line is a paragraph line to the editor
                Event::Start(Tag::Heading {
                    level: HeadingLevel::H1 | HeadingLevel::H2,
                    ..
                }) if !src[range.clone()].starts_with('#') => Line::First,
                Event::Text(_) if line != Line::Inside && range.start >= copied => {
                    let found = Self::block_at(src, range.start, &containers, line);
                    if let Some((end, latex)) = found {
                        out.push_str(&src[copied..range.start]);
                        blocks.insert(out.len(), latex);
                        out.push_str(BLOCK_PLACEHOLDER);
                        copied = end;
                    }
                    Line::Inside
                }
                _ => Line::Inside,
            };
            line = next;
        }
        if blocks.is_empty() {
            return None;
        }
        out.push_str(&src[copied..]);
        Some((out, blocks))
    }

    /// The block equation whose `$$` is at `at`, where `line` says it sits: where its last line
    /// ends in `src` (before the line break) and its LaTeX. Lines after the first lose the
    /// prefixes of `containers`; a line outside them ends the search.
    fn block_at(
        src: &str,
        at: usize,
        containers: &[Container],
        line: Line,
    ) -> Option<(usize, String)> {
        if !src[at..].starts_with("$$") {
            return None;
        }

        // Only at the start of a line's content (`\$$` is not one), and a continuation line
        // only with at most three spaces of its own before it
        let before = src[..at].chars().next_back();
        if line != Line::Inside && before.is_some_and(|c| !matches!(c, '\n' | ' ' | '\t' | '>')) {
            return None;
        }
        if line == Line::Continuation {
            let line_begin = src[..at].rfind('\n').map_or(0, |n| n + 1);
            let line_end = src[at..].find('\n').map_or(src.len(), |e| at + e);
            let full = &src[line_begin..line_end];
            let content = line_begin + full.len() - strip_prefixes(full, containers)?.len();
            let lead = src.get(content..at)?;
            if lead.len() > 3 || lead.bytes().any(|b| b != b' ') {
                return None;
            }
        }

        // The equation's lines as the editor sees them inside its containers
        let mut text = String::new();
        let mut ends: Vec<(usize, usize)> = Vec::new();
        let mut line_start = at;
        loop {
            let line_end = src[line_start..]
                .find('\n')
                .map_or(src.len(), |e| line_start + e);
            let line = if line_start == at {
                Some(&src[at..line_end])
            } else {
                strip_prefixes(&src[line_start..line_end], containers)
            };
            let Some(line) = line else { break };
            if line_start != at {
                text.push('\n');
            }
            text.push_str(line);
            ends.push((text.len(), line_end));

            // Stop once a line closes it; a first line that opens neither form is not one
            if line_start == at {
                if one_line(2, &text[2..]).is_some() {
                    break;
                }
                if !only_blanks(&text[2..]) {
                    return None;
                }
            } else if closing_on_line(line).is_some() {
                break;
            }
            if line_end == src.len() {
                break;
            }
            line_start = line_end + 1;
        }

        // Where the match ends in the source: the end of the line it ends on
        let (len, latex) = match_block(&text)?;
        let matched = text[..len].trim_end_matches('\n').len();
        let end = ends
            .iter()
            .find(|(text_end, _)| *text_end >= matched)
            .map(|(_, src_end)| *src_end)?;
        Some((end, latex))
    }
}

/// The byte column where a list item's content starts, from the item's marker at `marker`:
/// the marker, then one to four spaces (or one, when more follow or the line ends there).
fn item_column(src: &str, marker: usize) -> usize {
    let line_begin = src[..marker].rfind('\n').map_or(0, |n| n + 1);
    let rest = &src[marker..];
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    let width = if digits > 0 { digits + 1 } else { 1 };
    let after = &rest[width.min(rest.len())..];
    let line = &after[..after.find('\n').unwrap_or(after.len())];
    let spaces = line.bytes().take_while(|b| *b == b' ').count();
    let gap = if spaces == 0 || spaces > 4 || spaces == line.len() {
        1
    } else {
        spaces
    };
    marker - line_begin + width + gap
}

/// A line without the prefixes of the containers it is in. A line that leaves a container
/// without being blank is a lazy continuation and is kept whole; a blank one outside a
/// blockquote ends it (`None`).
fn strip_prefixes<'l>(line: &'l str, containers: &[Container]) -> Option<&'l str> {
    let mut rest = line;
    for container in containers {
        match container {
            Container::Quote => {
                let after = &rest[leading_spaces(rest, 3)..];
                match after.strip_prefix('>') {
                    Some(inner) => rest = inner.strip_prefix([' ', '\t']).unwrap_or(inner),
                    None if js_trim(rest).is_empty() => return None,
                    None => return Some(rest),
                }
            }
            Container::Item(column) => {
                if js_trim(rest).is_empty() {
                    return Some("");
                }
                let need = column.saturating_sub(line.len() - rest.len());
                if leading_spaces(rest, need) < need {
                    return Some(rest);
                }
                rest = &rest[need..];
            }
        }
    }
    Some(rest)
}

// ---------- Inline equations ---------- //

/// Finds inline equations the way marked meets them with the editor's tokenizer: walking each
/// run of inline content left to right, an equation starts at any `$` where a token starts,
/// and at any other `$` not right after a `$` (the tokenizer's `start` skips those), unless
/// something that started earlier (code, a tag, a link's target, a bare URL, an escape) holds
/// it. An equation never leaves the emphasis, link text or table cell it starts in.
struct InlineScan<'s> {
    src: &'s str,
    found: BTreeMap<usize, (usize, String)>,
    /// Everything before this is inside an equation found already.
    consumed: usize,
    /// A token starts at the current position.
    at_start: bool,
    /// A token started at the position before.
    prev_start: bool,
}

/// An inline container being walked: where its content ends, and whether its content is not
/// inline Markdown at all (an image's alt, an autolink, code).
#[derive(Clone, Copy)]
struct Frame {
    limit: usize,
    opaque: bool,
    in_link: bool,
}

impl<'s> InlineScan<'s> {
    /// Every inline equation in `src`, given its parse: where it starts, where its Markdown
    /// ends, and its LaTeX.
    fn find(
        src: &'s str,
        events: &[(Event<'_>, Range<usize>)],
    ) -> BTreeMap<usize, (usize, String)> {
        let mut scan = InlineScan {
            src,
            found: BTreeMap::new(),
            consumed: 0,
            at_start: true,
            prev_start: false,
        };
        let limits = content_ends(events);
        let mut frames: Vec<Frame> = Vec::new();
        let mut previous_end = 0;
        let mut i = 0;
        while i < events.len() {
            let (event, range) = &events[i];
            let parent = frames.last().copied();
            let opaque = parent.is_some_and(|f| f.opaque);
            match event {
                // Sub/superscript runs are read from their source as text
                Event::Start(Tag::Subscript | Tag::Superscript) => {
                    if !opaque {
                        let limit = parent.map_or(range.end, |f| f.limit);
                        scan.walk(range.clone(), limit, parent.is_some_and(|f| f.in_link));
                    }
                    i = skip_tag(events, i);
                    previous_end = range.end;
                    continue;
                }
                Event::Start(tag) => {
                    let closed = matches!(
                        tag,
                        Tag::Image { .. }
                            | Tag::CodeBlock(_)
                            | Tag::HtmlBlock
                            | Tag::MetadataBlock(_)
                            | Tag::Link {
                                link_type: LinkType::Autolink
                                    | LinkType::Email
                                    | LinkType::WikiLink { .. },
                                ..
                            }
                    );
                    let link = matches!(tag, Tag::Link { .. });
                    frames.push(Frame {
                        limit: limits[i],
                        opaque: opaque || closed,
                        in_link: link || parent.is_some_and(|f| f.in_link),
                    });
                    scan.boundary();
                }
                Event::End(_) => {
                    frames.pop();
                    scan.boundary();
                }
                Event::Text(_) if !opaque => {
                    let limit = parent.map_or(range.end, |f| f.limit);
                    let mut from = range.start;

                    // A backslash escape: the escaped character is the escape's, never a `$`
                    let escape = from > previous_end
                        && src[..from].ends_with('\\')
                        && src[from..].starts_with(|c: char| c.is_ascii_punctuation());
                    if escape && from >= scan.consumed {
                        from += 1;
                        scan.boundary();
                    }
                    scan.walk(from..range.end, limit, parent.is_some_and(|f| f.in_link));
                }
                // An HTML element is read as HTML, its text and all
                Event::InlineHtml(raw) if !opaque => {
                    if let Some(close) = closing_tag(events, i, raw) {
                        i = close;
                    }
                    scan.boundary();
                }
                Event::SoftBreak => scan.step(),
                _ => scan.boundary(),
            }
            previous_end = range.end;
            i += 1;
        }
        scan.found
    }

    /// Marks the current position as one where a token starts.
    fn boundary(&mut self) {
        self.prev_start = false;
        self.at_start = true;
    }

    /// Moves one character on through plain text.
    fn step(&mut self) {
        self.prev_start = self.at_start;
        self.at_start = false;
    }

    /// Walks the text in `range`, whose container ends at `limit`, finding equations.
    fn walk(&mut self, range: Range<usize>, limit: usize, in_link: bool) {
        let src = self.src;
        let mut at = range.start;
        while at < range.end {
            if at < self.consumed {
                at = self.consumed;
                continue;
            }
            let rest = &src[at..];
            let line_end = rest.find('\n').map_or(src.len(), |e| at + e);
            let end = limit.min(line_end).max(at);

            // An equation where the tokenizer would meet this `$`
            if rest.starts_with('$') {
                let after_dollar = at > 0 && src.as_bytes()[at - 1] == b'$';
                let reached = self.at_start || !after_dollar || self.prev_start;
                if reached && let Some((len, latex)) = match_inline(&src[at..end]) {
                    self.found.insert(at, (at + len, latex.to_string()));
                    self.consumed = at + len;
                    self.boundary();
                    at += len;
                    continue;
                }
            }

            // A sub- or superscript takes every `$` in it
            if rest.starts_with(['^', '~']) {
                let pieces: Vec<Piece> = src[at..end].chars().map(Piece::plain).collect();
                if let Some((_, _, count)) = script_at(&pieces, 0) {
                    let len: usize = pieces[..count].iter().map(|p| p.raw.len()).sum();
                    self.consumed = at + len;
                    self.boundary();
                    at += len;
                    continue;
                }
            }

            // A bare URL takes every `$` in it
            let url = ["https://", "http://", "ftp://", "www."];
            if !in_link && url.iter().any(|p| rest.starts_with(p)) {
                let pieces: Vec<Piece> = src[at..end].chars().map(Piece::plain).collect();
                if let Some((_, _, count)) = url_at(&pieces, 0) {
                    let len: usize = pieces[..count].iter().map(|p| p.raw.len()).sum();
                    self.consumed = at + len;
                    self.boundary();
                    at += len;
                    continue;
                }
            }

            self.step();
            at += rest.chars().next().map_or(1, char::len_utf8);
        }
    }
}

/// For each `Start` event, where the content of its tag ends: the end of its last descendant
/// (its own start when it has none).
fn content_ends(events: &[(Event<'_>, Range<usize>)]) -> Vec<usize> {
    let mut ends = vec![0; events.len()];
    let mut open: Vec<usize> = Vec::new();
    for (i, (event, range)) in events.iter().enumerate() {
        let end = match event {
            Event::Start(_) => {
                ends[i] = range.start;
                open.push(i);
                continue;
            }
            Event::End(_) => match open.pop() {
                Some(start) => ends[start],
                None => continue,
            },
            _ => range.end,
        };
        if let Some(&parent) = open.last() {
            ends[parent] = ends[parent].max(end);
        }
    }
    ends
}

/// Where the closing tag of the inline HTML element opened at `i` is, among its siblings
/// (TipTap reads an element from its opening tag to its closing one as one piece of HTML).
fn closing_tag(events: &[(Event<'_>, Range<usize>)], i: usize, raw: &str) -> Option<usize> {
    // An opening tag, not self-closing: `<name`, then a space, `>`, `/` or the end
    let inner = raw.strip_prefix('<')?.trim_start();
    let name_len = inner
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        .unwrap_or(inner.len());
    let (name, after) = inner.split_at(name_len);
    let ends_name =
        after.is_empty() || after.starts_with(|c: char| c.is_whitespace() || c == '>' || c == '/');
    if name.is_empty() || !ends_name || raw.trim_end().ends_with("/>") {
        return None;
    }

    // The first sibling that closes it: `</name` and a word boundary
    let closes = |html: &str| {
        let Some(rest) = html.strip_prefix("</") else { return false };
        let rest = rest.trim_start();
        rest.len() >= name.len()
            && rest.is_char_boundary(name.len())
            && rest[..name.len()].eq_ignore_ascii_case(name)
            && !rest[name.len()..].starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
    };
    let mut depth = 0usize;
    for (j, (event, _)) in events.iter().enumerate().skip(i + 1) {
        match event {
            Event::Start(_) => depth += 1,
            Event::End(_) if depth == 0 => return None,
            Event::End(_) => depth -= 1,
            Event::InlineHtml(html) if depth == 0 && closes(html) => return Some(j),
            _ => {}
        }
    }
    None
}

/// The index after the `End` of the tag started at `i`.
fn skip_tag(events: &[(Event<'_>, Range<usize>)], i: usize) -> usize {
    let mut depth = 0;
    for (j, (event, _)) in events.iter().enumerate().skip(i) {
        match event {
            Event::Start(_) => depth += 1,
            Event::End(_) => {
                depth -= 1;
                if depth == 0 {
                    return j + 1;
                }
            }
            _ => {}
        }
    }
    events.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Pandoc's rules: no space inside the dollars, prices are text, `\$` is escaped.
    #[test]
    fn matches_inline_like_the_editor() {
        assert_eq!(match_inline("$x^2$ and"), Some((5, "x^2")));
        assert_eq!(match_inline("$a\\$b$"), Some((6, "a\\$b")));
        assert_eq!(match_inline("$5 and $10"), None);
        assert_eq!(match_inline("$5$2"), None);
        assert_eq!(match_inline("$x$2"), Some((3, "x")));
        assert_eq!(match_inline("$ x$"), None);
        assert_eq!(match_inline("$x $"), None);
        assert_eq!(match_inline("$$x$"), None);
        assert_eq!(match_inline("$a\nb$"), None);
    }

    /// One-line and multi-line blocks, with the line breaks after them.
    #[test]
    fn matches_blocks_like_the_editor() {
        assert_eq!(match_block("$$x$$\n\nnext"), Some((7, "x".into())));
        assert_eq!(match_block("$$\na\nb\n$$\n"), Some((10, "a\nb".into())));
        assert_eq!(match_block("$$\na $$"), Some((7, "a".into())));
        assert_eq!(match_block("$$\n$$"), Some((5, String::new())));
        assert_eq!(match_block("$$x$$ y"), None);
        assert_eq!(match_block("$$\nno end"), None);
    }

    /// Escapes only dollars that would read back as equations.
    #[test]
    fn escapes_dollars_like_the_editor() {
        assert_eq!(escape_dollars("costs $5 and $10"), "costs $5 and $10");
        assert_eq!(escape_dollars("a $x$ b"), "a \\$x$ b");
        assert_eq!(escape_dollars("$$"), "\\$\\$");
        assert_eq!(escape_dollars("\\\\$x$"), "\\\\\\$x$");
    }

    /// Joins lines of an inline equation and trims it.
    #[test]
    fn writes_equations_like_the_editor() {
        assert_eq!(math_markdown(" a \n  b\nc ", false), "$a b c$");
        assert_eq!(math_markdown("  ", false), "");
        assert_eq!(math_markdown(" x \n", true), "$$\nx\n$$");
    }
}
