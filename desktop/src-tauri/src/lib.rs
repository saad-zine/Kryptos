//! Kryptos Local desktop shell.
//!
//! The Rust side does three things:
//! * first-run setup: download, resume and SHA-256 verify the model bundle
//!   (`models`),
//! * run the three local Python sidecars and report their health (`engines`),
//! * expose a few small commands to the bundled web UI (updates, external
//!   links, logs).

mod engines;
mod models;

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager, RunEvent, State};
use tauri_plugin_opener::OpenerExt;

use engines::{EngineHandle, EngineRuntime, EngineSpawnInfo};
use models::ModelStatus;

const RELEASES_FALLBACK_URL: &str = "https://github.com/saad-zine/Kryptos/releases/latest";
const UPDATE_FEED_URL: &str =
    "https://github.com/saad-zine/Kryptos/releases/latest/download/latest.json";

pub struct AppState {
    /// Rejects a second concurrent download.
    pub downloading: AtomicBool,
    /// Set by `cancel_model_download`; polled by the download worker.
    pub cancel_download: AtomicBool,
    /// Serialises engine startup/shutdown.
    pub engine_lock: Mutex<()>,
    pub engines: Mutex<HashMap<String, EngineHandle>>,
    pub logs: Mutex<HashMap<String, VecDeque<String>>>,
}

impl AppState {
    fn new() -> Self {
        AppState {
            downloading: AtomicBool::new(false),
            cancel_download: AtomicBool::new(false),
            engine_lock: Mutex::new(()),
            engines: Mutex::new(HashMap::new()),
            logs: Mutex::new(HashMap::new()),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current: String,
    pub latest: String,
    pub available: bool,
    pub url: String,
    pub notes: String,
    pub published_at: String,
}

/// True when `candidate` is a strictly newer `MAJOR.MINOR.PATCH` version.
fn version_is_newer(candidate: &str, current: &str) -> bool {
    fn parts(version: &str) -> Vec<u64> {
        version
            .trim()
            .trim_start_matches(['v', 'V'])
            .split(|ch: char| ch == '.' || ch == '-' || ch == '+')
            .take(3)
            .map(|part| part.parse::<u64>().unwrap_or(0))
            .collect()
    }
    let latest = parts(candidate);
    let now = parts(current);
    for index in 0..3 {
        let left = latest.get(index).copied().unwrap_or(0);
        let right = now.get(index).copied().unwrap_or(0);
        if left != right {
            return left > right;
        }
    }
    false
}

#[tauri::command]
fn model_status(app: AppHandle, state: State<'_, AppState>) -> ModelStatus {
    models::compute_status(&app, state.downloading.load(Ordering::SeqCst))
}

#[tauri::command]
async fn download_models(app: AppHandle) -> Result<ModelStatus, String> {
    {
        let state = app.state::<AppState>();
        if state
            .downloading
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("A model download is already running.".to_string());
        }
        state.cancel_download.store(false, Ordering::SeqCst);
    }
    let worker = app.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || models::download_blocking(&worker)).await;
    let state = app.state::<AppState>();
    state.downloading.store(false, Ordering::SeqCst);
    state.cancel_download.store(false, Ordering::SeqCst);
    match joined {
        Ok(Ok(())) => {
            let status = models::compute_status(&app, false);
            if status.ready {
                Ok(status)
            } else {
                Err("The download stopped before every model file was installed.".to_string())
            }
        }
        Ok(Err(message)) => Err(message),
        Err(err) => Err(format!("The download task stopped unexpectedly: {err}")),
    }
}

#[tauri::command]
fn cancel_model_download(state: State<'_, AppState>) {
    state.cancel_download.store(true, Ordering::SeqCst);
}

#[tauri::command]
async fn start_engines(app: AppHandle) -> Result<Vec<EngineSpawnInfo>, String> {
    let worker = app.clone();
    let joined =
        tauri::async_runtime::spawn_blocking(move || engines::start_engines_blocking(&worker)).await;
    match joined {
        Ok(result) => result,
        Err(err) => Err(format!("Engine startup task failed: {err}")),
    }
}

#[tauri::command]
async fn engine_status(app: AppHandle) -> Vec<EngineRuntime> {
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        engines::probe_all(&state)
    })
    .await;
    joined.unwrap_or_default()
}

#[tauri::command]
fn engine_logs(state: State<'_, AppState>, role: String) -> Vec<String> {
    state
        .logs
        .lock()
        .ok()
        .and_then(|logs| logs.get(&role).map(|lines| lines.iter().cloned().collect()))
        .unwrap_or_default()
}

#[tauri::command]
fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    let url = url.trim();
    if !url.starts_with("https://") {
        return Err("Only https:// links can be opened.".to_string());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|err| format!("Could not open the link: {err}"))
}

#[tauri::command]
async fn check_update() -> Result<UpdateInfo, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let joined = tauri::async_runtime::spawn_blocking(move || -> Result<UpdateInfo, String> {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(15))
            .connect_timeout(Duration::from_secs(8))
            .user_agent(format!("KryptosLocal/{current}"))
            .build()
            .map_err(|err| format!("Could not prepare the update check: {err}"))?;
        let response = client
            .get(UPDATE_FEED_URL)
            .send()
            .map_err(|_| "Could not check for updates. Check your connection and try again.".to_string())?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(UpdateInfo {
                current: current.clone(),
                latest: current.clone(),
                available: false,
                url: RELEASES_FALLBACK_URL.to_string(),
                notes: String::new(),
                published_at: String::new(),
            });
        }
        if !response.status().is_success() {
            return Err(format!(
                "The update server answered HTTP {}.",
                response.status().as_u16()
            ));
        }
        let feed: serde_json::Value = response
            .json()
            .map_err(|_| "The update feed could not be read.".to_string())?;
        let latest = feed
            .get("version")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let feed_url = feed
            .get("url")
            .and_then(|v| v.as_str())
            .filter(|url| url.starts_with("https://"))
            .map(|url| url.to_string())
            .unwrap_or_else(|| RELEASES_FALLBACK_URL.to_string());
        let notes = feed
            .get("notes")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .chars()
            .take(1200)
            .collect::<String>();
        let published_at = feed
            .get("pub_date")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let available = !latest.is_empty() && version_is_newer(&latest, &current);
        Ok(UpdateInfo {
            current,
            latest,
            available,
            url: feed_url,
            notes,
            published_at,
        })
    })
    .await;
    match joined {
        Ok(result) => result,
        Err(err) => Err(format!("The update check failed: {err}")),
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::new())
        .invoke_handler(tauri::generate_handler![
            model_status,
            download_models,
            cancel_model_download,
            start_engines,
            engine_status,
            engine_logs,
            open_external,
            check_update,
        ])
        .setup(|app| {
            engines::prepare_sidecar_temp(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Kryptos Local")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                engines::stop_all_engines(&app.state::<AppState>());
                engines::cleanup_sidecar_temp(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_versions() {
        assert!(version_is_newer("1.0.1", "1.0.0"));
        assert!(version_is_newer("v1.1.0", "1.0.9"));
        assert!(version_is_newer("2.0.0", "1.9.9"));
        assert!(!version_is_newer("1.0.0", "1.0.0"));
        assert!(!version_is_newer("v1.0.0", "1.0"));
        assert!(!version_is_newer("0.9.9", "1.0.0"));
        assert!(!version_is_newer("", "1.0.0"));
        assert!(!version_is_newer("1.0.0-beta.1", "1.0.0"));
    }
}
