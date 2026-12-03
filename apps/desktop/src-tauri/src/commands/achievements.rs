//! Achievements (Settings › Achievements) and the count of audio transcribed on this computer
//! (Settings › Transcription). Both are counted here from this computer's own notes and
//! meetings; nothing is sent anywhere.

use cilica_domain::*;
use tauri::{AppHandle, State};

use crate::core::Core;

/// The cloud speech services a key can be kept for.
const KEYED_ENGINES: [SttEngine; 5] = [SttEngine::Deepgram, SttEngine::Soniox, SttEngine::AssemblyAi, SttEngine::OpenAi, SttEngine::OpenAiCompatible];

/// Count the meetings recorded before Cilica kept totals, once, before any new recording is
/// added. They count as transcribed here only when nothing says a cloud service was ever used:
/// the engine on this computer is chosen, no service has a key and no Cilica server relays
/// transcription.
pub fn setup(_app: &AppHandle, core: &Core) -> AppResult<()> {
    tauri::async_runtime::block_on(async {
        if core.db.transcribed_totals().await?.backfilled {
            return Ok(());
        }
        let transcription = core.db.get_settings().await?.transcription;
        let local = !transcription.engine.is_cloud()
            && transcription.cloud.relay.is_none()
            && KEYED_ENGINES.into_iter().all(|engine| !super::recording::has_stt_key(engine));
        core.db.backfill_transcribed(local).await?;
        Ok(())
    })
}

/// How much audio this computer has transcribed, and whether any of it left the computer.
#[tauri::command]
#[specta::specta]
pub async fn transcription_totals(core: State<'_, Core>) -> AppResult<TranscriptionTotals> {
    let totals = core.db.transcribed_totals().await?;
    let engine = core.db.get_settings().await?.transcription.engine;
    let minutes = |ms: u64| (ms / 60_000).min(u64::from(u32::MAX)) as u32;
    Ok(TranscriptionTotals {
        local_minutes: minutes(totals.local_ms),
        cloud_minutes: minutes(totals.cloud_ms),
        unknown_minutes: minutes(totals.unknown_ms),
        nothing_sent: totals.all_local() && !engine.is_cloud(),
    })
}

/// Every achievement with its earned date or how far along it is. Counting records the ones
/// newly earned; those come back `unseen` until [`mark_achievements_seen`]. Clean week and Clean
/// month are left out while the swear jar is off or Safe for work is on.
#[tauri::command]
#[specta::specta]
pub async fn list_achievements(core: State<'_, Core>) -> AppResult<Vec<Achievement>> {
    let settings = core.db.get_settings().await?;
    let jar = settings.swear_jar_on().then_some(&settings.swear_jar);
    Ok(core.db.achievements(jar).await?)
}

/// The toasts for these achievements were shown (or toasts are off), so they are not new any more.
#[tauri::command]
#[specta::specta]
pub async fn mark_achievements_seen(core: State<'_, Core>, ids: Vec<AchievementId>) -> AppResult<()> {
    Ok(core.db.mark_achievements_seen(&ids).await?)
}
