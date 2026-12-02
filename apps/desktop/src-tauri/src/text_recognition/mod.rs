//! The OS's on-device text recognizer for finding text in note images: Apple Vision on macOS, the
//! built-in Windows OCR (`Windows.Media.Ocr`) on Windows, none on Linux. Both put what they find
//! in reading order with [`cilica_attachments::text_layout`], so the stored text looks the same on
//! every OS. The queue that drives them is `cilica_attachments::ImageTextQueue`.

use std::sync::Arc;

use cilica_domain::TextRecognizer;

#[cfg(target_os = "macos")]
mod vision;
#[cfg(target_os = "windows")]
mod windows_ocr;

/// This device's recognizer, or `None` where it can't read text in images (Linux; Windows without
/// OCR or without a language it can read). Decided once at startup.
pub fn recognizer() -> Option<Arc<dyn TextRecognizer>> {
    #[cfg(target_os = "macos")]
    {
        Some(Arc::new(vision::VisionRecognizer))
    }
    #[cfg(target_os = "windows")]
    {
        windows_ocr::WindowsRecognizer::new().map(|recognizer| Arc::new(recognizer) as Arc<dyn TextRecognizer>)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

/// Tests shared by every recognizer: a generated image with known text.
#[cfg(all(test, any(target_os = "macos", target_os = "windows")))]
pub(crate) mod tests {
    use std::path::{Path, PathBuf};

    use super::recognizer;

    /// A black-on-white PNG of a phrase, drawn as blocks so no font is needed. Each glyph is 5 × 7
    /// cells of `cell` pixels.
    fn phrase_png(dir: &Path, cell: u32) -> PathBuf {
        let png = dir.join("text.png");
        std::fs::write(&png, fixture::render("INVOICE 2041", cell)).unwrap();
        png
    }

    /// Reads a generated image with the real recognizer, twice (cold and warm).
    #[test]
    fn reads_text_in_a_real_image() {
        let Some(recognizer) = recognizer() else {
            eprintln!("no text recognizer on this machine; skipping");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let png = phrase_png(dir.path(), 8);

        let started = std::time::Instant::now();
        let text = recognizer.recognize(&png).unwrap();
        eprintln!("read {text:?} in {:?}", started.elapsed());
        assert_eq!(recognizer.recognize(&png).unwrap(), text);
        assert!(text.to_uppercase().contains("INVOICE"), "{text}");
        assert!(text.contains("2041"), "{text}");
    }

    /// An image with no text reads as empty, not as an error.
    #[test]
    fn a_blank_image_has_no_text() {
        let Some(recognizer) = recognizer() else { return };
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("blank.png");
        std::fs::write(&png, fixture::blank(300, 200)).unwrap();
        assert_eq!(recognizer.recognize(&png).unwrap(), "");
    }

    /// Tiny PNG drawing without a font crate: a 5 × 7 block font for the few glyphs the tests use.
    pub(crate) mod fixture {
        use std::io::Cursor;

        use image::{GrayImage, ImageFormat, Luma};

        /// Rows of each glyph, five bits wide, top row first.
        fn glyph(c: char) -> [u8; 7] {
            match c {
                'I' => [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b11111],
                'N' => [0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001],
                'V' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
                'O' => [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
                'C' => [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
                'E' => [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
                '2' => [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111],
                '0' => [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
                '4' => [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
                '1' => [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
                _ => [0; 7],
            }
        }

        /// `text` in black on white, with a margin and a one-cell gap between glyphs.
        pub fn render(text: &str, cell: u32) -> Vec<u8> {
            let margin = cell * 4;
            page(&[(text, margin)], cell, margin * 2 + 7 * cell)
        }

        /// A white page `height` pixels tall with each `(text, top)` drawn from row `top`, as
        /// wide as the longest line plus margins.
        pub fn page(lines: &[(&str, u32)], cell: u32, height: u32) -> Vec<u8> {
            let margin = cell * 4;
            let longest = lines.iter().map(|(text, _)| text.chars().count() as u32).max().unwrap_or(0);
            let mut image = GrayImage::from_pixel(margin * 2 + longest * 6 * cell, height, Luma([255]));
            for (text, top) in lines {
                for (i, c) in text.chars().enumerate() {
                    for (row, bits) in glyph(c).iter().enumerate() {
                        for col in 0..5 {
                            if bits & (0b10000 >> col) == 0 {
                                continue;
                            }
                            let (x0, y0) = (margin + (i as u32 * 6 + col) * cell, top + row as u32 * cell);
                            for y in y0..y0 + cell {
                                for x in x0..x0 + cell {
                                    image.put_pixel(x, y, Luma([0]));
                                }
                            }
                        }
                    }
                }
            }
            encode(image)
        }

        /// A plain white image.
        pub fn blank(width: u32, height: u32) -> Vec<u8> {
            encode(GrayImage::from_pixel(width, height, Luma([255])))
        }

        fn encode(image: GrayImage) -> Vec<u8> {
            let mut out = Cursor::new(Vec::new());
            image.write_to(&mut out, ImageFormat::Png).unwrap();
            out.into_inner()
        }
    }
}
