//! Character-level helpers that make Rust agree with JavaScript where the editor's Markdown code
//! depends on JavaScript's idea of whitespace, string length and HTML entities.

/// JavaScript's `\s` (and what `String.prototype.trim` removes).
pub(crate) fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// JavaScript's `String.prototype.trim`.
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// JavaScript's `String.prototype.length`: UTF-16 code units.
pub(crate) fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Decodes one HTML entity the way the editor does (TipTap's `decodeHtmlEntities`): numeric
/// references (with the Windows-1252 fix-ups browsers apply) and `&lt;`, `&gt;`, `&quot;` and
/// `&amp;`. Every other named entity stays as written, so `&copy;` reads back as `&copy;`.
pub(crate) fn decode_entity(raw: &str) -> Option<String> {
    let body = raw.strip_prefix('&')?.strip_suffix(';')?;
    let code = if let Some(hex) = body.strip_prefix("#x").or_else(|| body.strip_prefix("#X")) {
        (1..=6)
            .contains(&hex.len())
            .then(|| u32::from_str_radix(hex, 16).ok())
            .flatten()?
    } else if let Some(dec) = body.strip_prefix('#') {
        (1..=7)
            .contains(&dec.len())
            .then(|| dec.parse::<u32>().ok())
            .flatten()?
    } else {
        return match body {
            "lt" => Some("<".into()),
            "gt" => Some(">".into()),
            "quot" => Some("\"".into()),
            "amp" => Some("&".into()),
            _ => None,
        };
    };
    Some(decode_code_point(code).to_string())
}

/// A numeric character reference's character: invalid code points become U+FFFD and the C1
/// range maps through Windows-1252, as in browsers.
fn decode_code_point(code: u32) -> char {
    /// C1 code points browsers read as Windows-1252 characters.
    const WINDOWS_1252: [(u32, u32); 27] = [
        (128, 8364),
        (130, 8218),
        (131, 402),
        (132, 8222),
        (133, 8230),
        (134, 8224),
        (135, 8225),
        (136, 710),
        (137, 8240),
        (138, 352),
        (139, 8249),
        (140, 338),
        (142, 381),
        (145, 8216),
        (146, 8217),
        (147, 8220),
        (148, 8221),
        (149, 8226),
        (150, 8211),
        (151, 8212),
        (152, 732),
        (153, 8482),
        (154, 353),
        (155, 8250),
        (156, 339),
        (158, 382),
        (159, 376),
    ];
    if code == 0 || code > 0x10ffff || (0xd800..=0xdfff).contains(&code) {
        return '\u{fffd}';
    }
    let mapped = WINDOWS_1252
        .iter()
        .find(|(from, _)| *from == code)
        .map_or(code, |(_, to)| *to);
    char::from_u32(mapped).unwrap_or('\u{fffd}')
}

/// Trims spaces, tabs and blank lines from the end of `s` and normalises line endings, so
/// Markdown that differs only there compares equal. The Rust twin of the app's
/// `normalizeMarkdown` (`apps/desktop/src/features/note/editor/markdown.ts`).
pub fn normalize_markdown(markdown: &str) -> String {
    // Unify line endings and drop trailing spaces on every line
    let unified = markdown.replace("\r\n", "\n");
    let lines: Vec<&str> = unified
        .split('\n')
        .map(|l| l.trim_end_matches([' ', '\t']))
        .collect();
    let joined = lines.join("\n");

    // Drop leading blank lines and collapse runs of blank lines to one
    let mut out = String::with_capacity(joined.len());
    let mut newlines = 0;
    for c in joined.trim_start_matches('\n').chars() {
        if c == '\n' {
            newlines += 1;
            continue;
        }
        out.push_str(&"\n".repeat(newlines.min(2)));
        newlines = 0;
        out.push(c);
    }
    out.truncate(out.trim_end_matches(is_js_space).len());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Decodes numeric and four named entities, nothing else.
    #[test]
    fn decodes_entities_like_the_editor() {
        assert_eq!(decode_entity("&amp;").as_deref(), Some("&"));
        assert_eq!(decode_entity("&#169;").as_deref(), Some("©"));
        assert_eq!(decode_entity("&#x1F600;").as_deref(), Some("😀"));
        assert_eq!(decode_entity("&#150;").as_deref(), Some("–"));
        assert_eq!(decode_entity("&#0;").as_deref(), Some("\u{fffd}"));
        assert_eq!(decode_entity("&copy;"), None);
        assert_eq!(decode_entity("&nbsp;"), None);
    }

    /// Matches `normalizeMarkdown` in the app.
    #[test]
    fn normalises_like_the_app() {
        assert_eq!(normalize_markdown("\n\nA  \n\n\n\nB\n\n"), "A\n\nB");
        assert_eq!(normalize_markdown("a\r\nb \t"), "a\nb");
    }

    /// Counts UTF-16 units and trims JavaScript whitespace.
    #[test]
    fn counts_like_javascript() {
        assert_eq!(utf16_len("😀a"), 3);
        assert_eq!(js_trim("\u{feff} a\u{a0}"), "a");
    }
}
