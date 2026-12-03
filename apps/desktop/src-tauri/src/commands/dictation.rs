//! Dictation in Cilica's message box: a short take from the microphone, transcribed by the
//! transcription engine chosen in Settings (the same one meetings use), and returned as text.
//! The audio stays in memory and is dropped once it is transcribed.

use std::sync::Mutex;
use std::time::Duration;

use cilica_audio::MicClip;
use cilica_domain::{AppError, AppResult};
use cilica_pipeline::SpeechBackend;
use tauri::State;

use super::recording::{RecordingArea, blocking};
use crate::core::Core;

/// A take ends by itself after this long, keeping what was said.
const MAX_TAKE: Duration = Duration::from_secs(180);
/// Shorter takes than this (16 kHz samples) are a slip of the hand, not speech.
const MIN_SAMPLES: usize = 16_000 / 4;

/// The take in progress, if any.
#[derive(Default)]
pub struct Dictation {
    take: Mutex<Option<MicClip>>,
}

/// Start listening. Fails with what to do when a recording is running, the transcription model
/// is not ready, or the microphone cannot be opened.
#[tauri::command]
#[specta::specta]
pub async fn start_dictation(core: State<'_, Core>, area: State<'_, RecordingArea>, dictation: State<'_, Dictation>) -> AppResult<()> {
    if area.service.is_busy() {
        return Err(AppError::invalid("Cilica is recording a meeting. Finish it first, then dictate."));
    }
    if dictation.take.lock().unwrap().is_some() {
        return Ok(());
    }
    let settings = core.db.get_settings().await?;
    area.speech().check(&settings)?;
    let device = settings.recording.input_device_id.clone();
    let take = blocking(move || MicClip::start(device, MAX_TAKE)).await??;
    *dictation.take.lock().unwrap() = Some(take);
    Ok(())
}

/// Stop listening and return what was said, transcribed. Empty when nothing was said.
#[tauri::command]
#[specta::specta]
pub async fn stop_dictation(core: State<'_, Core>, area: State<'_, RecordingArea>, dictation: State<'_, Dictation>) -> AppResult<String> {
    let Some(take) = dictation.take.lock().unwrap().take() else { return Ok(String::new()) };
    let settings = core.db.get_settings().await?;
    let speech = area.speech();
    blocking(move || {
        let samples = take.stop()?;
        if samples.len() < MIN_SAMPLES {
            return Ok(String::new());
        }
        let transcriber = speech.transcriber(&settings)?;
        let said = transcriber.transcribe(&samples, settings.transcription.language.as_deref())?;
        Ok(said.iter().map(|u| u.text.trim()).filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" "))
    })
    .await?
}

/// Stop listening and throw the audio away.
#[tauri::command]
#[specta::specta]
pub async fn cancel_dictation(dictation: State<'_, Dictation>) -> AppResult<()> {
    dictation.take.lock().unwrap().take();
    Ok(())
}
