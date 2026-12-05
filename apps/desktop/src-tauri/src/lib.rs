//! The Tauri shell. It only wires crates together: commands, events, windows, tray.
//! Business logic lives in `crates/*`.

pub mod commands;
pub mod core;
pub mod events;
pub mod keychain;
pub mod legacy;
pub mod shell;
pub mod text_recognition;

use tauri::Manager;
use tauri_specta::{Builder, collect_commands, collect_events};

/// The typed IPC surface. Adding a command: write it in its `commands/*` module, then list it here
/// (append to your own module's block) and run `bun run bindings`.
pub fn specta_builder() -> Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new()
        .commands(collect_commands![
            commands::notes::list_notes,
            commands::notes::get_home_glance,
            commands::notes::note_about,
            commands::notes::list_trash,
            commands::notes::get_note,
            commands::notes::create_note,
            commands::notes::rename_note,
            commands::notes::update_note_body,
            commands::notes::get_note_doc_update,
            commands::notes::apply_note_doc_update,
            commands::notes::move_note,
            commands::notes::trash_note,
            commands::notes::restore_note,
            commands::notes::delete_note_forever,
            commands::notes::discard_empty_note,
            commands::notes::empty_trash,
            commands::notes::trash_notes,
            commands::notes::restore_notes,
            commands::notes::delete_notes_forever,
            commands::notes::move_notes,
            commands::notes::list_categories,
            commands::notes::create_category,
            commands::notes::rename_category,
            commands::notes::reorder_category,
            commands::notes::set_category_collapsed,
            commands::notes::set_category_color,
            commands::notes::delete_category,
            commands::notes::search_notes,
            commands::notes::find_notes,
            commands::notes::search_facets,
            commands::notes::search_threads,
            commands::notes::near_words,
            commands::notes::list_note_versions,
            commands::notes::restore_note_version,
            commands::notes::export_note_markdown,
            commands::notes::get_link_graph,
            commands::notes::get_backlinks,
            commands::notes::link_mention,
            commands::notes::get_link_suggestions,
            commands::notes::accept_link_suggestion,
            commands::notes::dismiss_link_suggestion,
            commands::notes::remove_related_link,
            commands::thesaurus::get_synonyms,
            commands::settings::get_settings,
            commands::settings::update_settings,
            commands::settings::get_app_info,
            commands::settings::show_main_window,
            commands::settings::show_onboarding_window,
            commands::settings::finish_onboarding,
            commands::settings::open_onboarding,
            commands::settings::title_bar_double_click,
            commands::settings::perform_haptic,
            commands::recording::get_recording_state,
            commands::recording::start_recording,
            commands::recording::stop_recording,
            commands::recording::keep_recording,
            commands::recording::pause_recording,
            commands::recording::resume_recording,
            commands::recording::list_input_devices,
            commands::recording::get_permissions,
            commands::recording::request_permission,
            commands::recording::open_permission_settings,
            commands::recording::list_stt_models,
            commands::recording::download_stt_model,
            commands::recording::download_and_use_stt_model,
            commands::recording::list_speaker_models,
            commands::recording::download_and_use_speaker_model,
            commands::recording::get_hardware_profile,
            commands::recording::get_stt_provider_status,
            commands::recording::set_stt_provider_key,
            commands::recording::clear_stt_provider_key,
            commands::recording::test_transcription,
            commands::dictation::start_dictation,
            commands::dictation::stop_dictation,
            commands::dictation::cancel_dictation,
            commands::recording::cancel_stt_model_download,
            commands::recording::delete_stt_model,
            commands::recording::get_transcript,
            commands::recording::get_audio_path,
            commands::recording::rename_speaker,
            commands::recording::link_speaker,
            commands::recording::merge_speakers,
            commands::recording::move_words,
            commands::recording::restore_moved_words,
            commands::recording::save_speaker_as_person,
            commands::recording::list_speaker_suggestions,
            commands::recording::list_people,
            commands::recording::rename_person,
            commands::recording::set_person_color,
            commands::recording::merge_people,
            commands::recording::delete_person,
            commands::recording::forget_person_voice,
            commands::recording::get_person_voice,
            commands::recording::list_person_meetings,
            commands::recording::remove_voice_sample,
            commands::recording::forget_all_voices,
            commands::recording::regenerate_summary,
            commands::assistant::list_threads,
            commands::assistant::create_thread,
            commands::assistant::delete_thread,
            commands::assistant::get_thread_messages,
            commands::assistant::send_message,
            commands::assistant::set_message_kept,
            commands::assistant::get_follow_ups,
            commands::assistant::cancel_turn,
            commands::assistant::get_prompt_chips,
            commands::assistant::get_week_line,
            commands::assistant::list_proposals,
            commands::assistant::get_proposal,
            commands::assistant::apply_proposal,
            commands::assistant::dismiss_proposal,
            commands::assistant::list_ai_actions,
            commands::assistant::undo_ai_action,
            commands::assistant::undo_turn,
            commands::assistant::get_ai_models,
            commands::assistant::note_left,
            commands::assistant::get_gist_status,
            commands::assistant::start_gist_backfill,
            commands::assistant::cancel_gist_backfill,
            commands::assistant::set_provider_key,
            commands::assistant::clear_provider_key,
            commands::assistant::set_model_key,
            commands::assistant::clear_model_key,
            commands::assistant::detect_claude_code,
            commands::assistant::assistant_image_support,
            commands::ollama::get_ollama_status,
            commands::ollama::list_local_models,
            commands::ollama::set_up_ollama,
            commands::ollama::pull_local_model,
            commands::ollama::cancel_local_model_pull,
            commands::ollama::delete_local_model,
            commands::ollama::select_local_model,
            commands::tasks::list_tasks,
            commands::tasks::create_task,
            commands::tasks::update_task,
            commands::tasks::set_task_runner,
            commands::tasks::remote_tasks_info,
            commands::tasks::run_task_on_server,
            commands::tasks::delete_task,
            commands::tasks::run_task_now,
            commands::tasks::list_task_runs,
            commands::tasks::get_task_run,
            commands::swears::get_swear_jar,
            commands::swears::list_swear_words,
            commands::swears::add_swear_coin,
            commands::swears::empty_swear_jar,
            commands::achievements::transcription_totals,
            commands::achievements::list_achievements,
            commands::achievements::mark_achievements_seen,
            commands::updates::check_for_update,
            commands::updates::install_update,
            commands::updates::restart_app,
            commands::import::import_detect,
            commands::import::import_detect_all,
            commands::import::import_save_key,
            commands::import::import_clear_key,
            commands::import::import_scan,
            commands::import::import_start,
            commands::import::import_cancel,
            commands::import::import_undo,
            commands::attachments::save_image,
            commands::attachments::capture_window,
            commands::attachments::import_image_file,
            commands::attachments::fetch_image,
            commands::attachments::attachments_dir,
            commands::attachments::save_image_copy,
            commands::image_text::image_text_status,
            commands::account::account_status,
            commands::account::account_refresh,
            commands::account::account_inspect_server,
            commands::account::account_start_sign_in,
            commands::account::account_sign_in_with_password,
            commands::account::account_verify_code,
            commands::account::account_cancel_code,
            commands::account::account_cancel_sign_in,
            commands::account::account_sign_out,
            commands::encryption::encryption_status,
            commands::encryption::encryption_refresh,
            commands::encryption::encryption_start_fresh,
            commands::encryption::encryption_set_up,
            commands::encryption::encryption_unlock_with_password,
            commands::encryption::encryption_recover,
            commands::encryption::encryption_new_recovery_key,
            commands::encryption::encryption_confirm_recovery_key,
            commands::encryption::encryption_save_recovery_key,
            commands::encryption::encryption_unlock_with_passkey,
            commands::encryption::encryption_cancel_passkey,
            commands::encryption::encryption_open_passkey_page,
            commands::encryption::passkeys_list,
            commands::encryption::passkeys_add,
            commands::encryption::passkeys_remove,
            commands::encryption::devices_list,
            commands::encryption::devices_remove,
            commands::sync::sync_status,
            commands::sync::sync_overview,
            commands::sync::sync_now,
            commands::sync::sync_follow_notes,
            commands::sync::sync_fetch_attachment,
            commands::sync::sync_set_back_up_recordings,
            commands::sharing::sharing_get,
            commands::sharing::sharing_add_person,
            commands::sharing::sharing_search_people,
            commands::sharing::sharing_set_role,
            commands::sharing::sharing_remove_person,
            commands::sharing::sharing_cancel_invite,
            commands::sharing::sharing_set_link,
            commands::sharing::sharing_transfer,
            commands::sharing::sharing_trust_new_keys,
            commands::sharing::sharing_trust_owner_keys,
            commands::sharing::sharing_stop,
            commands::sharing::sharing_leave,
            commands::sharing::sharing_shared_with_me,
            commands::sharing::sharing_presence,
            commands::server_services::choose_cilica_assistant,
            commands::server_services::choose_cilica_transcription
        ])
        .events(collect_events![events::BackendEvent])
}

/// Where the generated TypeScript bindings are written.
#[cfg(debug_assertions)]
fn bindings_path() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/ipc/bindings.ts")
}

#[cfg(debug_assertions)]
pub fn export_bindings() {
    use specta_typescript::Typescript;
    specta_builder()
        .export(
            Typescript::default().header("// @ts-nocheck\n/* biome-ignore-all lint: generated */"),
            bindings_path(),
        )
        .expect("failed to export TypeScript bindings");
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    legacy::rename_bundle();
    // Bindings are regenerated by `bun run bindings`, not at launch: writing them from the app would
    // touch the source tree (often under ~/Documents) and make macOS ask for folder access.
    let builder = specta_builder();
    #[cfg(target_os = "macos")]
    shell::spelling::enable_before_webviews();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            shell::show_main(app)
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(
            // Size and position of the main window only; never visibility or decorations.
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION,
                )
                .with_denylist(&[shell::onboarding::LABEL])
                .build(),
        )
        .invoke_handler(builder.invoke_handler())
        .on_window_event(shell::on_window_event);
    #[cfg(target_os = "linux")]
    let app = app.on_page_load(|webview, _| shell::spelling::enable(webview));
    #[cfg(target_os = "windows")]
    let app = app.plugin(shell::spelling::windows_plugin());
    #[cfg(target_os = "macos")]
    let app = app.menu(shell::menu::build);
    app.setup(move |app| {
        builder.mount_events(app);
        let handle = app.handle().clone();
        let core = tauri::async_runtime::block_on(core::Core::init(&handle))?;
        legacy::remove_login_item();
        commands::settings::setup(&handle, &core)?;
        commands::achievements::setup(&handle, &core)?;
        commands::notes::setup(&handle, &core)?;
        commands::attachments::setup(&handle, &core)?;
        commands::recording::setup(&handle, &core)?;
        commands::image_text::setup(&handle, &core)?;
        commands::assistant::setup(&handle, &core)?;
        commands::ollama::setup(&handle, &core)?;
        commands::tasks::setup(&handle, &core)?;
        commands::import::setup(&handle, &core)?;
        commands::account::setup(&handle, &core)?;
        commands::encryption::setup(&handle, &core)?;
        commands::sync::setup(&handle, &core)?;
        commands::sharing::setup(&handle, &core)?;
        commands::tasks::setup_remote(&handle, &core)?;
        commands::server_services::setup(&handle, &core)?;
        commands::updates::setup(&handle);
        app.manage(core);
        Ok(())
    })
    .build(tauri::generate_context!())
    .expect("error while building Cilica")
    .run(shell::on_run_event);
}

#[cfg(test)]
mod tests {
    /// `bun run bindings` runs this to regenerate `src/ipc/bindings.ts` without launching the app.
    #[test]
    fn export_bindings() {
        super::export_bindings();
    }
}
