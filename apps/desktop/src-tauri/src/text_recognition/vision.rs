//! Text recognition through Apple Vision (`VNRecognizeTextRequest`), entirely on the device.

use std::path::Path;

use cilica_attachments::text_layout::{TextLine, reading_order};
use cilica_domain::TextRecognizer;
use objc2::AnyThread;
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::AnyObject;
use objc2_foundation::{NSArray, NSDictionary, NSLocale, NSString, NSURL};
use objc2_vision::{VNImageRequestHandler, VNRecognizeTextRequest, VNRecognizedTextObservation, VNRequest, VNRequestTextRecognitionLevel};

/// Reads text with Vision's accurate recogniser, language correction on, in the user's preferred
/// languages where Vision knows them.
pub struct VisionRecognizer;

impl TextRecognizer for VisionRecognizer {
    fn recognize(&self, path: &Path) -> Result<String, String> {
        autoreleasepool(|_| recognize(path))
    }
}

/// Run one request over the file and join what it found in reading order.
fn recognize(path: &Path) -> Result<String, String> {
    // The request
    let request = VNRecognizeTextRequest::new();
    request.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
    request.setUsesLanguageCorrection(true);
    request.setAutomaticallyDetectsLanguage(true);
    // SAFETY: a plain property setter on a request we own.
    unsafe { request.setPreferBackgroundProcessing(true) };
    if let Some(languages) = languages(&request) {
        request.setRecognitionLanguages(&languages);
    }

    // The image, by file URL
    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    let options = NSDictionary::<NSString, AnyObject>::new();
    // SAFETY: the options dictionary is empty, so its value type can't be wrong.
    let handler = unsafe { VNImageRequestHandler::initWithURL_options(VNImageRequestHandler::alloc(), &url, &options) };
    let as_request: &VNRequest = &request;
    handler.performRequests_error(&NSArray::from_slice(&[as_request])).map_err(|e| e.localizedDescription().to_string())?;

    // Each observation's best candidate, with its position
    let lines = request.results().unwrap_or_default().iter().filter_map(|observation| top_candidate(&observation)).collect();
    Ok(reading_order(lines))
}

/// The best reading of one observation, if it has any text. Vision's boxes are normalised with
/// the origin bottom left; lines want it top left.
fn top_candidate(observation: &VNRecognizedTextObservation) -> Option<TextLine> {
    let candidate = observation.topCandidates(1).firstObject()?;
    // SAFETY: reading a struct property of a finished observation.
    let rect = unsafe { observation.boundingBox() };
    Some(TextLine { text: candidate.string().to_string(), left: rect.origin.x, top: 1.0 - rect.origin.y - rect.size.height, height: rect.size.height })
}

/// The user's preferred languages that Vision can read, in the user's order (matched exactly or
/// by language, so `en-GB` picks `en-US`). `None` keeps Vision's default.
fn languages(request: &VNRecognizeTextRequest) -> Option<Retained<NSArray<NSString>>> {
    // SAFETY: a query on a configured request; errors come back as `Err`.
    let supported: Vec<String> = unsafe { request.supportedRecognitionLanguagesAndReturnError() }.ok()?.iter().map(|l| l.to_string()).collect();
    let preferred: Vec<String> = NSLocale::preferredLanguages().iter().map(|l| l.to_string()).collect();
    let picked = pick_languages(&preferred, &supported);
    if picked.is_empty() {
        return None;
    }
    let strings: Vec<Retained<NSString>> = picked.iter().map(|l| NSString::from_str(l)).collect();
    Some(NSArray::from_retained_slice(&strings))
}

/// For each preferred language, the supported one that equals it, or else the first that shares
/// its language code. Each at most once.
fn pick_languages(preferred: &[String], supported: &[String]) -> Vec<String> {
    let code = |tag: &str| tag.split(['-', '_']).next().unwrap_or(tag).to_ascii_lowercase();
    let mut picked: Vec<String> = Vec::new();
    for want in preferred {
        let exact = supported.iter().find(|s| s.eq_ignore_ascii_case(want));
        let by_code = || supported.iter().find(|s| code(s) == code(want));
        if let Some(found) = exact.or_else(by_code)
            && !picked.contains(found)
        {
            picked.push(found.clone());
        }
    }
    picked
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn picks_preferred_languages_vision_knows() {
        let supported = strings(&["en-US", "fr-FR", "de-DE", "zh-Hans", "pt-BR"]);
        assert_eq!(pick_languages(&strings(&["en-GB", "sl-SI", "fr-CA", "en-US"]), &supported), strings(&["en-US", "fr-FR"]));
        assert_eq!(pick_languages(&strings(&["zh-Hans-CN"]), &supported), strings(&["zh-Hans"]));
        assert!(pick_languages(&strings(&["sl-SI"]), &supported).is_empty());
    }
}
