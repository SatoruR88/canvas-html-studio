#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod files;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::http::{header, Response, StatusCode};
use tauri::{AppHandle, Manager, State};

/// The folder currently open and whether the editor has unsaved changes.
#[derive(Default)]
struct AppState {
    root: Mutex<Option<PathBuf>>,
    dirty: AtomicBool,
}

impl AppState {
    fn root(&self) -> Result<PathBuf, String> {
        self.root
            .lock()
            .map_err(|_| "内部状態を読めません".to_string())?
            .clone()
            .ok_or_else(|| "フォルダーが開かれていません".to_string())
    }
}

/// Runs filesystem / dialog work off the main thread.
async fn blocking<T, F>(job: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|e| format!("処理を実行できません: {e}"))?
}

#[tauri::command]
async fn pick_folder() -> Result<Option<String>, String> {
    blocking(|| {
        Ok(rfd::FileDialog::new()
            .set_title("Webサイトのフォルダーを選択")
            .pick_folder()
            .map(|path| files::display_path(&path)))
    })
    .await
}

#[tauri::command]
async fn open_project(app: AppHandle, root: String) -> Result<files::Project, String> {
    blocking(move || {
        let (root, project) = files::load(&PathBuf::from(root))?;
        let state = app.state::<AppState>();
        *state.root.lock().map_err(|_| "内部状態を更新できません")? = Some(root);
        state.dirty.store(false, Ordering::Relaxed);
        Ok(project)
    })
    .await
}

#[tauri::command]
async fn save_files(
    app: AppHandle,
    files: Vec<files::OutFile>,
    force: bool,
) -> Result<files::SaveResult, String> {
    blocking(move || files::save(&app.state::<AppState>().root()?, files, force)).await
}

#[tauri::command]
async fn list_backups(app: AppHandle) -> Result<Vec<files::Backup>, String> {
    blocking(move || Ok(files::list_backups(&app.state::<AppState>().root()?))).await
}

#[tauri::command]
async fn restore_backup(app: AppHandle, id: String) -> Result<usize, String> {
    blocking(move || files::restore(&app.state::<AppState>().root()?, &id)).await
}

#[tauri::command]
async fn import_assets(app: AppHandle) -> Result<Vec<String>, String> {
    blocking(move || {
        let root = app.state::<AppState>().root()?;
        let picked = rfd::FileDialog::new()
            .set_title("追加する素材を選択")
            .add_filter(
                "画像・フォント・動画",
                &["png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "ico", "woff", "woff2", "ttf", "otf", "mp4", "webm"],
            )
            .pick_files()
            .unwrap_or_default();
        files::import_assets(&root, picked)
    })
    .await
}

#[tauri::command]
fn set_dirty(state: State<'_, AppState>, dirty: bool) {
    state.dirty.store(dirty, Ordering::Relaxed);
}

/// `canvas://` (or `http://canvas.localhost` on Windows): files of the open folder only.
fn serve(root: Option<PathBuf>, path: &str) -> Response<Vec<u8>> {
    match root.and_then(|root| files::read_served(&root, path)) {
        Some((bytes, mime)) => Response::builder()
            .header(header::CONTENT_TYPE, mime)
            .body(bytes),
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Vec::new()),
    }
    .unwrap_or_default()
}

fn confirm_discard() -> bool {
    matches!(
        rfd::MessageDialog::new()
            .set_level(rfd::MessageLevel::Warning)
            .set_title("Canvas HTML Studio")
            .set_description("保存していない変更があります。破棄して終了しますか？")
            .set_buttons(rfd::MessageButtons::YesNo)
            .show(),
        rfd::MessageDialogResult::Yes
    )
}

fn main() {
    let result = tauri::Builder::default()
        .manage(AppState::default())
        .register_asynchronous_uri_scheme_protocol("canvas", |ctx, request, responder| {
            let root = ctx.app_handle().state::<AppState>().root().ok();
            let path = request.uri().path().to_owned();
            tauri::async_runtime::spawn_blocking(move || responder.respond(serve(root, &path)));
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let dirty = window.state::<AppState>().dirty.load(Ordering::Relaxed);
                if dirty && !confirm_discard() {
                    api.prevent_close();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            pick_folder,
            open_project,
            save_files,
            list_backups,
            restore_backup,
            import_assets,
            set_dirty
        ])
        .run(tauri::generate_context!());
    if let Err(error) = result {
        eprintln!("Canvas HTML Studio を起動できません: {error}");
    }
}
