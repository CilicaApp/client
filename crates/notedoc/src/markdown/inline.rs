//! The inline syntax the editor reads on top of CommonMark, applied to plain text runs once
//! pulldown-cmark has found emphasis, code, links and HTML: Pandoc sub/superscript (`H~2~O`,
//! `x^2^`) and GFM's bare-URL autolinks, each with the exact rules the editor uses.

use crate::markdown::text::is_js_space;

// ---------- Pieces ---------- //

/// One character of a text run, or one escape or entity that reads as text.
///
/// `protected` pieces came from a backslash escape or an entity: they are text, never syntax,
/// so `\^` or `&#94;` cannot open a superscript.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Piece {
    /// What the piece reads as.
    pub text: String,
    /// The source it came from, used where the editor works on raw Markdown.
    pub raw: String,
    pub protected: bool,
}

impl Piece {
    /// A plain character.
    pub fn plain(c: char) -> Self {
        Piece {
            text: c.to_string(),
            raw: c.to_string(),
            protected: false,
        }
    }

    /// An escape or entity that reads as `text`.
    pub fn protected(text: impl Into<String>, raw: impl Into<String>) -> Self {
        Piece {
            text: text.into(),
            raw: raw.into(),
            protected: true,
        }
    }

    /// True for an unprotected piece that is exactly `c`.
    fn is(&self, c: char) -> bool {
        !self.protected && self.text.len() == c.len_utf8() && self.text.starts_with(c)
    }

    /// The single character of an unprotected piece.
    fn plain_char(&self) -> Option<char> {
        let mut chars = self.text.chars();
        match (self.protected, chars.next(), chars.next()) {
            (false, Some(c), None) => Some(c),
            _ => None,
        }
    }
}

// ---------- Segments ---------- //

/// A stretch of a text run after the editor's inline extensions have been applied.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Segment {
    /// Plain text.
    Text(String),
    /// A superscript (`^`) or subscript (`~`) run.
    Script { superscript: bool, text: String },
    /// A bare URL or email address, linked.
    Autolink { text: String, href: String },
}

/// Splits a text run into plain text, sub/superscripts and (unless `in_link`) autolinks.
pub(crate) fn segments(pieces: &[Piece], in_link: bool) -> Vec<Segment> {
    let mut out: Vec<Segment> = Vec::new();
    let mut plain = String::new();
    let mut i = 0;
    while i < pieces.len() {
        // A superscript or subscript starting here
        if let Some((superscript, text, len)) = script_at(pieces, i) {
            flush_plain(&mut out, &mut plain);
            out.push(Segment::Script { superscript, text });
            i += len;
            continue;
        }

        // A bare URL or email address starting here
        if !in_link && let Some((text, href, len)) = autolink_at(pieces, i) {
            flush_plain(&mut out, &mut plain);
            out.push(Segment::Autolink { text, href });
            i += len;
            continue;
        }

        plain.push_str(&pieces[i].text);
        i += 1;
    }
    flush_plain(&mut out, &mut plain);
    out
}

/// Moves pending plain text into `out`.
fn flush_plain(out: &mut Vec<Segment>, plain: &mut String) {
    if !plain.is_empty() {
        out.push(Segment::Text(std::mem::take(plain)));
    }
}

// ---------- Sub- and superscript ---------- //

/// `^body^` or `~body~` starting at `start`, with the editor's rule (`scripts.ts`): the body is
/// not empty, has no unescaped whitespace, and neither marker is doubled. A backslash inside
/// escapes the next character (Pandoc's `\ ` included). Returns the kind, the body's text and
/// how many pieces it spans.
pub(crate) fn script_at(pieces: &[Piece], start: usize) -> Option<(bool, String, usize)> {
    let marker = match pieces[start].plain_char()? {
        '^' => '^',
        '~' => '~',
        _ => return None,
    };
    let doubled = |i: usize| pieces.get(i).is_some_and(|p| p.raw.starts_with(marker));
    if doubled(start + 1) {
        return None;
    }

    // The body runs to the next unescaped marker
    let mut body = String::new();
    let mut i = start + 1;
    loop {
        let piece = pieces.get(i)?;
        if piece.is(marker) {
            break;
        }
        match piece.plain_char() {
            Some('\\') => {
                let escaped = pieces.get(i + 1)?;
                body.push_str(&escaped.raw);
                i += 2;
                continue;
            }
            Some(c) if is_js_space(c) => return None,
            _ => body.push_str(if piece.raw.starts_with('&') {
                &piece.raw
            } else {
                &piece.text
            }),
        }
        i += 1;
    }
    if body.is_empty() || doubled(i + 1) {
        return None;
    }
    Some((marker == '^', body, i + 1 - start))
}

// ---------- Autolinks ---------- //

/// A bare `https://`, `http://`, `ftp://` or `www.` URL, or an email address, starting at
/// `start`, as marked's GFM `url` rule finds it. Returns the text, the link target and how
/// many pieces it spans.
fn autolink_at(pieces: &[Piece], start: usize) -> Option<(String, String, usize)> {
    pieces[start].plain_char()?;
    url_at(pieces, start).or_else(|| email_at(pieces, start))
}

/// A URL: a scheme or `www.`, a domain character, then everything up to whitespace or `<`,
/// minus trailing punctuation and unbalanced closing brackets.
pub(crate) fn url_at(pieces: &[Piece], start: usize) -> Option<(String, String, usize)> {
    let head: String = pieces[start..]
        .iter()
        .take(8)
        .map(|p| p.text.as_str())
        .collect();
    let prefix = ["https://", "http://", "ftp://", "www."]
        .into_iter()
        .find(|p| head.starts_with(p))?;
    let prefix_len = prefix.chars().count();
    let first = pieces.get(start + prefix_len)?.text.chars().next()?;
    if !(first.is_ascii_alphanumeric() || first == '-') {
        return None;
    }

    // Everything up to whitespace or `<`
    let mut end = start + prefix_len;
    while let Some(p) = pieces.get(end) {
        if p.text.chars().any(|c| is_js_space(c) || c == '<') {
            break;
        }
        end += 1;
    }

    // Give back trailing punctuation, entities and unbalanced `)`
    loop {
        let text: String = pieces[start..end].iter().map(|p| p.text.as_str()).collect();
        let last = text.chars().last()?;
        let opens = text.matches('(').count();
        let closes = text.matches(')').count();
        if "?!.,:;*_'\"~".contains(last) || (last == ')' && closes > opens) {
            end -= 1;
        } else {
            break;
        }
    }
    let text: String = pieces[start..end].iter().map(|p| p.text.as_str()).collect();
    if text.chars().count() <= prefix_len {
        return None;
    }
    let href = if prefix == "www." {
        format!("http://{text}")
    } else {
        text.clone()
    };
    Some((text, href, end - start))
}

/// An email address: `local@domain.tld`, where the local part starts at a word boundary.
fn email_at(pieces: &[Piece], start: usize) -> Option<(String, String, usize)> {
    let is_local = |c: char| c.is_ascii_alphanumeric() || "._+-".contains(c);
    let is_domain = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
    let char_at = |i: usize| pieces.get(i).and_then(Piece::plain_char);

    // The local part must start here, not in the middle of a longer one
    if start > 0
        && char_at(start - 1)
            .is_some_and(|c| c.is_ascii_alphanumeric() || ".!#$%&'*+/=?_`{|}~-".contains(c))
    {
        return None;
    }
    let mut i = start;
    while char_at(i).is_some_and(is_local) {
        i += 1;
    }
    if i == start || char_at(i) != Some('@') {
        return None;
    }

    // A domain label, then one or more `.label` parts ending in a letter or digit
    i += 1;
    let label_start = i;
    while char_at(i).is_some_and(is_domain) {
        i += 1;
    }
    if i == label_start {
        return None;
    }
    let mut end = None;
    while char_at(i) == Some('.') {
        let mut j = i + 1;
        while char_at(j).is_some_and(is_domain) {
            j += 1;
        }
        match char_at(j - 1) {
            Some(c) if j > i + 1 && c.is_ascii_alphanumeric() => {
                end = Some(j);
                i = j;
            }
            _ => break,
        }
    }
    let end = end?;
    if char_at(end).is_some_and(|c| c == '-' || c == '_') {
        return None;
    }
    let text: String = pieces[start..end].iter().map(|p| p.text.as_str()).collect();
    Some((text.clone(), format!("mailto:{text}"), end - start))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Plain pieces for every character of `s`.
    fn pieces(s: &str) -> Vec<Piece> {
        s.chars().map(Piece::plain).collect()
    }

    /// Applies `scripts.ts`'s rule: no unescaped whitespace, no doubled marker.
    #[test]
    fn finds_scripts_like_the_editor() {
        assert_eq!(
            segments(&pieces("x^2^ H~2~O"), false),
            vec![
                Segment::Text("x".into()),
                Segment::Script {
                    superscript: true,
                    text: "2".into()
                },
                Segment::Text(" H".into()),
                Segment::Script {
                    superscript: false,
                    text: "2".into()
                },
                Segment::Text("O".into()),
            ]
        );
        assert_eq!(
            segments(&pieces("~5 min ~10 ^ ok ^"), false),
            vec![Segment::Text("~5 min ~10 ^ ok ^".into())]
        );
        assert_eq!(
            segments(&pieces("x^a\\ b^"), false)[1],
            Segment::Script {
                superscript: true,
                text: "a b".into()
            }
        );
    }

    /// Links bare URLs and emails, minus trailing punctuation, outside links only.
    #[test]
    fn finds_autolinks_like_marked() {
        let found = segments(
            &pieces("see https://a.io/x. or (www.b.io) or me@c.io!"),
            false,
        );
        assert_eq!(
            found,
            vec![
                Segment::Text("see ".into()),
                Segment::Autolink {
                    text: "https://a.io/x".into(),
                    href: "https://a.io/x".into()
                },
                Segment::Text(". or (".into()),
                Segment::Autolink {
                    text: "www.b.io".into(),
                    href: "http://www.b.io".into()
                },
                Segment::Text(") or ".into()),
                Segment::Autolink {
                    text: "me@c.io".into(),
                    href: "mailto:me@c.io".into()
                },
                Segment::Text("!".into()),
            ]
        );
        assert_eq!(
            segments(&pieces("https://a.io"), true),
            vec![Segment::Text("https://a.io".into())]
        );
    }
}
