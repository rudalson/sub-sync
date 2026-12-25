mod agent;
mod backend;
mod commands;
mod download;
mod files;
mod fonts;
mod notify;
mod project;
mod refine;
mod sentence_agent;
mod stream;
#[cfg(test)]
mod tests;
mod translate;
mod ytdlp;

use std::sync::{Arc, Mutex};
use tauri::Manager;

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::LaunchProject(Mutex::new(
            project::launch_argument(std::env::args_os()),
        )))
        .setup(|app| {
            let state =
                backend::Backend::new(app.path().app_data_dir()?, app.path().resource_dir()?)
                    .map_err(std::io::Error::other)?;
            let state = Arc::new(state);
            download::refresh_in_background(state.clone());
            app.manage(state);
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("media", |context, request, responder| {
            let state = context
                .app_handle()
                .state::<backend::Shared>()
                .inner()
                .clone();
            tauri::async_runtime::spawn_blocking(move || {
                let token = request.uri().path().trim_start_matches('/');
                let path = state.streams.read().unwrap().get(token).cloned();
                let response = path
                    .and_then(|path| stream::serve(&path, &request).ok())
                    .unwrap_or_else(|| {
                        tauri::http::Response::builder()
                            .status(404)
                            .body(Vec::new())
                            .unwrap()
                    });
                responder.respond(response);
            });
        })
        .invoke_handler(tauri::generate_handler![
            commands::pick_media,
            commands::pick_import_directory,
            commands::import_video,
            commands::cancel_import_video,
            commands::open_media,
            commands::load_peaks,
            commands::pick_srt,
            commands::list_project_subtitles,
            commands::read_project_srt,
            commands::save_srt,
            commands::pick_export_path,
            commands::confirm,
            commands::load_project,
            commands::pick_project,
            commands::open_launch_project,
            commands::save_project,
            commands::autosave_project,
            commands::load_settings,
            commands::save_settings,
            commands::start_stt,
            commands::cancel_stt,
            commands::downloaded_stt_models,
            commands::sentence_boundaries,
            commands::list_fonts,
            commands::start_export,
            commands::cancel_export,
            commands::start_agent_translate,
            commands::cancel_agent_translate,
            commands::agent_split_sentences,
            commands::cancel_agent_split,
            commands::start_agent_refine,
            commands::cancel_agent_refine,
            commands::notify,
            commands::set_fullscreen,
            commands::close_window
        ])
        .build(tauri::generate_context!())
        .expect("Sub Sync 실행 실패");
    app.run(|app, event| {
        if matches!(
            event,
            tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
        ) {
            notify::clear();
            app.state::<backend::Shared>().cancel_jobs();
        }
    });
}
