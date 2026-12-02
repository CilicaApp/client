//! Turning what an OS text recognizer found into the text Cilica stores, the same way on every OS:
//! lines in reading order ([`reading_order`]), and tall images read in overlapping strips when the
//! recognizer has a size limit ([`strips`]). Pure layout; the recognizers live in the app.

/// One line (or piece of a line) of text a recognizer found, with where it sits. Any unit works
/// as long as every line uses the same one; `top` grows downward.
#[derive(Debug, Clone, PartialEq)]
pub struct TextLine {
    pub text: String,
    pub left: f64,
    pub top: f64,
    pub height: f64,
}

/// Top to bottom, then left to right. Pieces whose middles sit within the first piece of a row
/// join it with a space; rows are separated by `\n`. Blank pieces are dropped.
pub fn reading_order(mut lines: Vec<TextLine>) -> String {
    lines.retain(|line| !line.text.trim().is_empty());
    lines.sort_by(|a, b| a.top.total_cmp(&b.top));

    // Group into rows by the first piece of each row
    let mut rows: Vec<Vec<TextLine>> = Vec::new();
    for line in lines {
        let middle = line.top + line.height / 2.0;
        match rows.last_mut() {
            Some(row) if middle >= row[0].top && middle <= row[0].top + row[0].height => row.push(line),
            _ => rows.push(vec![line]),
        }
    }

    // Each row left to right
    rows.into_iter()
        .map(|mut row| {
            row.sort_by(|a, b| a.left.total_cmp(&b.left));
            row.into_iter().map(|line| line.text.trim().to_string()).collect::<Vec<_>>().join(" ")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Join the words of one line with spaces, except between two characters of scripts written
/// without them (Chinese, Japanese), which recognizers that work word by word split apart.
pub fn join_words<'a>(words: impl IntoIterator<Item = &'a str>) -> String {
    let mut line = String::new();
    for word in words.into_iter().map(str::trim).filter(|w| !w.is_empty()) {
        let joins = match (line.chars().last(), word.chars().next()) {
            (Some(before), Some(after)) => is_unspaced(before) && is_unspaced(after),
            _ => true,
        };
        if !line.is_empty() && !joins {
            line.push(' ');
        }
        line.push_str(word);
    }
    line
}

/// Han, kana and CJK punctuation: characters written without spaces between words.
fn is_unspaced(c: char) -> bool {
    matches!(c,
        '\u{3000}'..='\u{30FF}'   // CJK punctuation, hiragana, katakana
        | '\u{3400}'..='\u{4DBF}' // Han extension A
        | '\u{4E00}'..='\u{9FFF}' // Han
        | '\u{F900}'..='\u{FAFF}' // Han compatibility
        | '\u{FF00}'..='\u{FFEF}' // full-width forms
        | '\u{20000}'..='\u{2FA1F}' // Han extensions B onwards
    )
}

// ---------- Strips ---------- //

/// A band of rows of a tall image, read on its own. Neighbouring strips overlap so a line cut by
/// one edge is whole in the other; each line is kept only by the strip that owns its middle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Strip {
    /// First row of the strip in the whole image.
    pub top: u32,
    /// Rows in the strip.
    pub height: u32,
    /// Rows `[own_from, own_to)` of the whole image whose lines this strip keeps.
    own_from: u32,
    own_to: u32,
}

impl Strip {
    /// Whether this strip keeps a line found at `top` (in the strip's own rows) that is `height`
    /// rows tall: its middle lies in the rows this strip owns.
    pub fn owns(&self, top: f64, height: f64) -> bool {
        let middle = f64::from(self.top) + top + height / 2.0;
        middle >= f64::from(self.own_from) && middle < f64::from(self.own_to)
    }
}

/// Cut an image `height` rows tall into strips of at most `max` rows that overlap by `overlap`
/// rows (clamped to a quarter of `max`). One strip when it already fits. Every row is owned by
/// exactly one strip, and a line shorter than the overlap is always whole in the strip that owns
/// its middle.
pub fn strips(height: u32, max: u32, overlap: u32) -> Vec<Strip> {
    let max = max.max(1);
    if height <= max {
        return vec![Strip { top: 0, height, own_from: 0, own_to: height }];
    }
    let overlap = overlap.min(max / 4);
    let step = max - overlap;

    // Strips every `step` rows, the last one ending at the bottom
    let mut tops: Vec<u32> = (0..).map(|i| i * step).take_while(|top| top + max < height).collect();
    tops.push(height - max);

    // Ownership switches halfway through each overlap
    let mut out = Vec::with_capacity(tops.len());
    for (i, &top) in tops.iter().enumerate() {
        let own_from = if i == 0 { 0 } else { (top + (tops[i - 1] + max)) / 2 };
        let own_to = match tops.get(i + 1) {
            Some(&next) => (next + top + max) / 2,
            None => height,
        };
        out.push(Strip { top, height: max, own_from, own_to });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(text: &str, left: f64, top: f64, height: f64) -> TextLine {
        TextLine { text: text.into(), left, top, height }
    }

    #[test]
    fn reads_rows_top_to_bottom_and_left_to_right() {
        let lines = vec![
            line("Friday", 0.5, 0.30, 0.1),
            line("Invoice", 0.1, 0.10, 0.1),
            line("2041", 0.5, 0.12, 0.1),
            line("Due", 0.1, 0.31, 0.1),
            line("  ", 0.0, 0.5, 0.1),
        ];
        assert_eq!(reading_order(lines), "Invoice 2041\nDue Friday");
        assert_eq!(reading_order(Vec::new()), "");
    }

    #[test]
    fn joins_words_with_spaces_except_inside_chinese_and_japanese() {
        assert_eq!(join_words(["Invoice", "2041", " ", "due"]), "Invoice 2041 due");
        assert_eq!(join_words(["請求", "書", "2041", "番"]), "請求書 2041 番");
        assert_eq!(join_words(["こんにちは", "、", "世界"]), "こんにちは、世界");
        assert_eq!(join_words(["안녕하세요", "세계"]), "안녕하세요 세계");
        assert_eq!(join_words([]), "");
    }

    #[test]
    fn short_images_are_one_strip() {
        assert_eq!(strips(800, 2600, 200), vec![Strip { top: 0, height: 800, own_from: 0, own_to: 800 }]);
        assert_eq!(strips(2600, 2600, 200).len(), 1);
    }

    #[test]
    fn tall_images_are_cut_into_overlapping_strips_that_own_every_row_once() {
        for (height, max) in [(2601, 2600), (5000, 2600), (9000, 2600), (20_000, 2600), (1000, 300)] {
            let all = strips(height, max, 200);
            assert!(all.len() > 1);
            assert_eq!(all[0].top, 0);
            assert_eq!(all.last().map(|s| s.top + s.height), Some(height));
            for pair in all.windows(2) {
                // They overlap, and ownership hands over inside the overlap
                assert!(pair[1].top < pair[0].top + pair[0].height);
                assert_eq!(pair[0].own_to, pair[1].own_from);
                assert!(pair[1].own_from >= pair[1].top && pair[0].own_to <= pair[0].top + pair[0].height);
            }
            assert!(all.iter().all(|s| s.height == max && s.own_from < s.own_to));
            assert_eq!(all.last().map(|s| s.own_to), Some(height));
        }
    }

    #[test]
    fn a_line_on_a_cut_is_kept_once() {
        let all = strips(5000, 2600, 200);
        // A 40-row line whose middle sits at row 2500 of the whole image, seen by every strip
        // that contains it
        let kept = all.iter().filter(|s| s.top <= 2480 && 2520 <= s.top + s.height).filter(|s| s.owns(f64::from(2480 - s.top), 40.0)).count();
        assert_eq!(kept, 1);
        // The partial piece a strip sees at its very bottom edge belongs to the next strip
        let first = all[0];
        assert!(!first.owns(f64::from(first.height - 10), 10.0));
    }
}
