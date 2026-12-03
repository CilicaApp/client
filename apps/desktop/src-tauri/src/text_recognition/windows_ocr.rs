//! Text recognition through the OCR built into Windows 10 and 11 (`Windows.Media.Ocr`), entirely
//! on the device, in the first of the user's Windows display languages that has text recognition
//! installed.
//!
//! Windows OCR refuses images larger than [`OcrEngine::MaxImageDimension`] on a side, so images
//! are decoded here (upright, on white), narrowed to fit (and to [`WORKING_SIDE`], to keep memory
//! down), and tall ones are read in overlapping strips ([`strips`]) rather than shrunk until their
//! text is too small to read.

use std::path::Path;

use cilica_attachments::TextImage;
use cilica_attachments::format::for_text;
use cilica_attachments::text_layout::{TextLine, join_words, reading_order, strips};
use cilica_domain::TextRecognizer;
use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::{OcrEngine, OcrLine};
use windows::Security::Cryptography::CryptographicBuffer;
use windows::Win32::System::Com::CoIncrementMTAUsage;

/// Widest image and tallest strip handed to Windows, whatever its own limit: text stays legible
/// at this size and a strip costs at most 64 MB.
const WORKING_SIDE: u32 = 4096;

/// Smallest side limit worth reading with.
const MIN_SIDE: u32 = 400;

/// Reads text with one Windows OCR engine, made at startup.
pub struct WindowsRecognizer {
    engine: OcrEngine,
    /// Widest image and tallest strip read, in pixels: just under Windows' limit, at most
    /// [`WORKING_SIDE`].
    max_side: u32,
}

impl WindowsRecognizer {
    /// The recognizer, or `None` when this Windows can't read text in images: OCR missing (some
    /// Server and N editions) or none of the user's languages has text recognition installed.
    pub fn new() -> Option<Self> {
        // The queue calls in from Tokio's blocking threads, which never set up COM. Keeping a
        // multithreaded apartment alive for the whole process lets those threads use WinRT.
        // SAFETY: takes no arguments; the cookie is never released, so the apartment lasts as long
        // as the app.
        if let Err(error) = unsafe { CoIncrementMTAUsage() } {
            tracing::warn!(%error, "could not set up COM for reading text in images");
            return None;
        }

        // An engine in the user's languages, and the size limit
        let engine = match OcrEngine::TryCreateFromUserProfileLanguages() {
            Ok(engine) => engine,
            Err(error) => {
                tracing::info!(%error, "Windows has no text recognition for the user's languages; finding text in images is off");
                return None;
            }
        };
        let max_side = OcrEngine::MaxImageDimension().ok()?.saturating_sub(1).min(WORKING_SIDE);
        if max_side < MIN_SIDE {
            return None;
        }
        let language = engine.RecognizerLanguage().and_then(|l| l.LanguageTag()).map(|tag| tag.to_string()).unwrap_or_default();
        tracing::info!(language, max_side, "reading text in images with Windows OCR");
        Some(Self { engine, max_side })
    }

    /// The lines Windows finds in rows `top..top + height` of `image`, positioned in those rows.
    fn read_rows(&self, image: &TextImage, top: u32, height: u32) -> windows::core::Result<Vec<TextLine>> {
        // The rows as a bitmap
        let buffer = CryptographicBuffer::CreateFromByteArray(image.rows(top, height))?;
        let bitmap = SoftwareBitmap::CreateCopyFromBuffer(&buffer, BitmapPixelFormat::Bgra8, image.width as i32, height as i32)?;

        // Read it, waiting on this (blocking) thread
        let result = self.engine.RecognizeAsync(&bitmap)?.join()?;
        let mut lines = Vec::new();
        for line in result.Lines()? {
            lines.extend(text_line(&line)?);
        }
        Ok(lines)
    }
}

impl WindowsRecognizer {
    /// Rows neighbouring strips share (an eighth of a strip), so a line cut by one strip's edge is
    /// whole in the other; lines up to this tall are kept exactly once.
    fn overlap(&self) -> u32 {
        self.max_side / 8
    }
}

impl TextRecognizer for WindowsRecognizer {
    fn recognize(&self, path: &Path) -> Result<String, String> {
        let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
        let image = for_text(&bytes, self.max_side).map_err(|e| e.message)?;

        // Strip by strip, keeping each line once, in the whole image's rows
        let mut lines = Vec::new();
        for strip in strips(image.height, self.max_side, self.overlap()) {
            let found = self.read_rows(&image, strip.top, strip.height).map_err(|e| e.message())?;
            lines.extend(found.into_iter().filter(|line| strip.owns(line.top, line.height)).map(|line| TextLine { top: line.top + f64::from(strip.top), ..line }));
        }
        Ok(reading_order(lines))
    }
}

/// One OCR line with the box around its words, or `None` when it has no words. Windows gives
/// boxes per word, in pixels from the top left. The text is rebuilt from the words, because
/// `OcrLine::Text` puts a space between every Chinese or Japanese character.
fn text_line(line: &OcrLine) -> windows::core::Result<Option<TextLine>> {
    let (mut left, mut top, mut bottom) = (f64::MAX, f64::MAX, f64::MIN);
    let mut words = Vec::new();
    for word in line.Words()? {
        let rect = word.BoundingRect()?;
        left = left.min(f64::from(rect.X));
        top = top.min(f64::from(rect.Y));
        bottom = bottom.max(f64::from(rect.Y + rect.Height));
        words.push(word.Text()?.to_string());
    }
    if words.is_empty() {
        return Ok(None);
    }
    Ok(Some(TextLine { text: join_words(words.iter().map(String::as_str)), left, top, height: bottom - top }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::text_recognition::tests::fixture;

    /// With a small size limit a tall page is read in strips, and a line lying across a cut is
    /// found once, in order.
    #[test]
    fn reads_tall_images_in_strips_without_repeating_lines() {
        let Some(mut recognizer) = WindowsRecognizer::new() else {
            eprintln!("no Windows OCR on this machine; skipping");
            return;
        };
        recognizer.max_side = 600;
        assert!(strips(1500, 600, recognizer.overlap()).len() > 1);

        // The middle line straddles the first strip's bottom edge (row 600)
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("tall.png");
        std::fs::write(&png, fixture::page(&[("INVOICE", 100), ("2041", 570), ("NICE 40", 1300)], 6, 1500)).unwrap();

        let text = recognizer.recognize(&png).unwrap();
        eprintln!("read {text:?}");
        assert_eq!(text.matches("INVOICE").count(), 1, "{text}");
        assert_eq!(text.matches("2041").count(), 1, "{text}");
        let (invoice, number) = (text.find("INVOICE").unwrap(), text.find("2041").unwrap());
        assert!(invoice < number, "{text}");
    }
}
