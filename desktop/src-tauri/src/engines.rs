//! Python sidecar lifecycle: spawn, log capture, health probes and shutdown.
//!
//! Release builds launch the PyInstaller binaries bundled with the installer
//! (`kryptos-detect`, `kryptos-relay`, `kryptos-imaging`). Debug builds prefer
//! the repository's Python environment (`python -m anonymizer.desktop <role>`)
//! so iterating on the Python code needs no repackaging. Both paths set the
//! same environment so the sidecars use the installed model bundle and accept
//! requests from the Tauri webview.
//!
//! `KRYPTOS_SIDECAR_MODE=bundled|python` forces one path.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

use crate::models::{compute_status, model_paths, ModelPaths};
use crate::AppState;

/// (role, sidecar binary stem, default port)
pub const ENGINES: [(&str, &str, u16); 3] = [
    ("detect", "kryptos-detect", 8123),
    ("relay", "kryptos-relay", 8124),
    ("imaging", "kryptos-imaging", 8765),
];

/// Origins the sidecars accept (Tauri 2 webviews + local dev servers).
pub const DESKTOP_ORIGINS: &str = "http://tauri.localhost,https://tauri.localhost,tauri://localhost,http://localhost:3000,http://127.0.0.1:3000,http://localhost:1420,http://127.0.0.1:1420";

pub struct EngineHandle {
    pub child: CommandChild,
    pub pid: u32,
    pub source: String,
    pub alive: Arc<AtomicBool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineSpawnInfo {
    pub role: String,
    pub pid: Option<u32>,
    pub source: String,
    pub alive: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineRuntime {
    pub role: String,
    pub alive: bool,
    pub running: bool,
    pub pid: Option<u32>,
    pub source: String,
}

enum SpawnMode {
    Bundled,
    Python { python: PathBuf, repo_root: PathBuf },
}

fn push_log(app: &AppHandle, role: &str, line: String) {
    let state = app.state::<AppState>();
    if let Ok(mut logs) = state.logs.lock() {
        let entry = logs.entry(role.to_string()).or_default();
        if entry.len() >= 240 {
            entry.pop_front();
        }
        entry.push_back(line);
    };
}

/// Repository checkout used for `python -m anonymizer.desktop` in dev.
fn repo_root_candidate() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("KRYPTOS_REPO_ROOT") {
        let explicit = explicit.trim();
        if !explicit.is_empty() {
            let root = PathBuf::from(explicit);
            if root.join("pyproject.toml").is_file() {
                return root.canonicalize().ok().or(Some(root));
            }
        }
    }
    if cfg!(debug_assertions) {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
        if root.join("pyproject.toml").is_file() {
            return root.canonicalize().ok().or(Some(root));
        }
    }
    None
}

fn dev_python(root: &Path) -> Option<PathBuf> {
    for key in ["KRYPTOS_DEV_PYTHON", "KRYPTOS_PYTHON"] {
        if let Ok(value) = std::env::var(key) {
            let value = value.trim();
            if !value.is_empty() {
                let path = PathBuf::from(value);
                if path.is_file() {
                    return Some(path);
                }
            }
        }
    }
    let candidates: Vec<PathBuf> = if cfg!(windows) {
        vec![root.join(".venv").join("Scripts").join("python.exe")]
    } else {
        vec![
            root.join(".venv").join("bin").join("python3"),
            root.join(".venv").join("bin").join("python"),
        ]
    };
    candidates.into_iter().find(|path| path.is_file())
}

fn spawn_mode() -> SpawnMode {
    let forced = std::env::var("KRYPTOS_SIDECAR_MODE")
        .unwrap_or_default()
        .to_ascii_lowercase();
    if forced == "bundled" {
        return SpawnMode::Bundled;
    }
    let dev = repo_root_candidate().and_then(|root| {
        dev_python(&root).map(|python| SpawnMode::Python {
            python,
            repo_root: root,
        })
    });
    if forced == "python" || (forced.is_empty() && cfg!(debug_assertions)) {
        if let Some(mode) = dev {
            return mode;
        }
    }
    SpawnMode::Bundled
}

/// Folder where PyInstaller extracts the onefile sidecars. Isolating it from
/// the system temp folder lets the shell remove stale `_MEI*` directories
/// left behind when a previous run was killed or crashed.
fn sidecar_temp_dir(app: &AppHandle) -> PathBuf {
    let base = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("kryptos-local"));
    base.join("sidecar-tmp")
}

/// Clear extraction folders from earlier runs before any engine starts.
pub fn prepare_sidecar_temp(app: &AppHandle) {
    let dir = sidecar_temp_dir(app);
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::create_dir_all(&dir);
}

/// Best-effort cleanup once the engines have been stopped. Windows keeps the
/// extracted DLLs locked for a moment while the just-terminated sidecars are
/// reaped, so retry before giving up (the next launch clears it anyway).
pub fn cleanup_sidecar_temp(app: &AppHandle) {
    let dir = sidecar_temp_dir(app);
    for _ in 0..50 {
        if !dir.exists() || std::fs::remove_dir_all(&dir).is_ok() {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn engine_envs(role: &str, paths: &ModelPaths, temp_dir: &Path) -> Vec<(String, String)> {
    let temp = temp_dir.display().to_string();
    let mut envs: Vec<(String, String)> = vec![
        ("KRYPTOS_PARENT_PID".into(), std::process::id().to_string()),
        ("PYTHONUNBUFFERED".into(), "1".into()),
        ("PYTHONIOENCODING".into(), "utf-8".into()),
        ("KRYPTOS_ORIGINS".into(), DESKTOP_ORIGINS.into()),
        ("ANONYMIZER_ALLOWED_ORIGINS".into(), DESKTOP_ORIGINS.into()),
        ("TEMP".into(), temp.clone()),
        ("TMP".into(), temp.clone()),
        ("TMPDIR".into(), temp),
    ];
    match role {
        "detect" => {
            envs.push(("KRYPTOS_PORT".into(), "8123".into()));
            envs.push((
                "KRYPTOS_MODEL_DIR".into(),
                paths.model_dir.display().to_string(),
            ));
        }
        "relay" => {
            envs.push(("KRYPTOS_RELAY_PORT".into(), "8124".into()));
        }
        "imaging" => {
            envs.push(("KRYPTOS_IMAGING_PORT".into(), "8765".into()));
            envs.push(("KRYPTOS_OFFLINE".into(), "1".into()));
            envs.push((
                "ANONYMIZER_YUNET_MODEL".into(),
                paths.yunet.display().to_string(),
            ));
            envs.push((
                "ANONYMIZER_RAPIDOCR_LATIN_MODEL".into(),
                paths.rapidocr.display().to_string(),
            ));
            envs.push((
                "EASYOCR_MODULE_PATH".into(),
                paths.easyocr_module.display().to_string(),
            ));
            envs.push((
                "KRYPTOS_MODEL_DIR".into(),
                paths.model_dir.display().to_string(),
            ));
        }
        _ => {}
    }
    envs
}

fn spawn_engine(
    app: &AppHandle,
    paths: &ModelPaths,
    role: &str,
    sidecar: &str,
    alive: Arc<AtomicBool>,
) -> Result<(CommandChild, u32, String), String> {
    let temp_dir = sidecar_temp_dir(app);
    std::fs::create_dir_all(&temp_dir)
        .map_err(|err| format!("Could not prepare the engine temp folder: {err}"))?;
    let envs = engine_envs(role, paths, &temp_dir);
    let mode = spawn_mode();
    let (command, source): (tauri_plugin_shell::process::Command, String) = match mode {
        SpawnMode::Bundled => (
            app.shell()
                .sidecar(sidecar)
                .map_err(|err| format!("Could not resolve bundled engine {sidecar}: {err}"))?,
            "bundled".to_string(),
        ),
        SpawnMode::Python { python, repo_root } => (
            app.shell()
                .command(python.display().to_string())
                .args(["-m", "anonymizer.desktop", role])
                .current_dir(&repo_root)
                .env("PYTHONPATH", repo_root.join("src").display().to_string()),
            format!("python:{}", python.display()),
        ),
    };
    let command = command
        .envs(envs)
        .set_process_group(true)
        .kill_on_drop(true);
    let (mut rx, child) = command
        .spawn()
        .map_err(|err| format!("Could not start {sidecar}: {err}"))?;
    let pid = child.pid();
    push_log(
        app,
        role,
        format!("[starting] {sidecar} via {source} (pid {pid})"),
    );
    let log_app = app.clone();
    let role_owned = role.to_string();
    let alive_task = alive;
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(line) | CommandEvent::Stderr(line) => {
                    let text = String::from_utf8_lossy(&line).trim_end().to_string();
                    if !text.is_empty() {
                        push_log(&log_app, &role_owned, text);
                    }
                }
                CommandEvent::Error(err) => {
                    push_log(&log_app, &role_owned, format!("[error] {err}"));
                }
                CommandEvent::Terminated(payload) => {
                    alive_task.store(false, Ordering::SeqCst);
                    push_log(
                        &log_app,
                        &role_owned,
                        format!("[exited] code={:?}", payload.code),
                    );
                    break;
                }
                _ => {}
            }
        }
        alive_task.store(false, Ordering::SeqCst);
    });
    Ok((child, pid, source))
}

/// Start every engine that is not already running. Must run off the main
/// thread (it spawns processes and reads the model folder).
pub fn start_engines_blocking(app: &AppHandle) -> Result<Vec<EngineSpawnInfo>, String> {
    let state = app.state::<AppState>();
    let _guard = state
        .engine_lock
        .lock()
        .map_err(|_| "Engine state lock was poisoned.".to_string())?;
    let status = compute_status(app, state.downloading.load(Ordering::SeqCst));
    if !status.ready {
        return Err("The model bundle is not installed yet. Finish the download first.".into());
    }
    let paths = model_paths(app);
    let mut spawned = Vec::new();
    for (role, sidecar, _port) in ENGINES {
        let already_running = {
            let engines = state
                .engines
                .lock()
                .map_err(|_| "Engine state lock was poisoned.".to_string())?;
            engines
                .get(role)
                .filter(|handle| handle.alive.load(Ordering::SeqCst))
                .map(|handle| (handle.pid, handle.source.clone()))
        };
        if let Some((pid, source)) = already_running {
            spawned.push(EngineSpawnInfo {
                role: role.to_string(),
                pid: Some(pid),
                source,
                alive: true,
            });
            continue;
        }
        // Drop and kill a dead handle before replacing it.
        let stale = {
            let mut engines = state
                .engines
                .lock()
                .map_err(|_| "Engine state lock was poisoned.".to_string())?;
            engines.remove(role)
        };
        if let Some(old) = stale {
            old.alive.store(false, Ordering::SeqCst);
            let _ = old.child.kill();
        }
        let alive = Arc::new(AtomicBool::new(true));
        match spawn_engine(app, &paths, role, sidecar, alive.clone()) {
            Ok((child, pid, source)) => {
                {
                    let mut engines = state
                        .engines
                        .lock()
                        .map_err(|_| "Engine state lock was poisoned.".to_string())?;
                    engines.insert(
                        role.to_string(),
                        EngineHandle {
                            child,
                            pid,
                            source: source.clone(),
                            alive,
                        },
                    );
                }
                spawned.push(EngineSpawnInfo {
                    role: role.to_string(),
                    pid: Some(pid),
                    source,
                    alive: true,
                });
            }
            Err(err) => {
                push_log(app, role, format!("[spawn failed] {err}"));
                spawned.push(EngineSpawnInfo {
                    role: role.to_string(),
                    pid: None,
                    source: "error".to_string(),
                    alive: false,
                });
            }
        }
    }
    Ok(spawned)
}

pub fn stop_all_engines(state: &AppState) {
    if let Ok(mut engines) = state.engines.lock() {
        for (_, handle) in engines.drain() {
            handle.alive.store(false, Ordering::SeqCst);
            let _ = handle.child.kill();
        }
    }
}

fn probe_one(port: u16) -> bool {
    let client = match reqwest::blocking::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(4000))
        .connect_timeout(Duration::from_millis(500))
        .build()
    {
        Ok(client) => client,
        Err(_) => return false,
    };
    matches!(
        client
            .get(format!("http://127.0.0.1:{port}/health"))
            .send(),
        Ok(response) if response.status().is_success()
    )
}

/// Probe every engine's `/health` endpoint in parallel (non-blocking form: run
/// from `spawn_blocking`).
pub fn probe_all(state: &AppState) -> Vec<EngineRuntime> {
    let handles: Vec<(String, u16, bool, Option<u32>, String)> = ENGINES
        .iter()
        .map(|(role, _sidecar, port)| {
            let handle = state
                .engines
                .lock()
                .ok()
                .and_then(|engines| {
                    engines.get(*role).map(|item| {
                        (
                            item.alive.load(Ordering::SeqCst),
                            Some(item.pid),
                            item.source.clone(),
                        )
                    })
                });
            let (alive, pid, source) = handle.unwrap_or((false, None, String::new()));
            (role.to_string(), *port, alive, pid, source)
        })
        .collect();
    std::thread::scope(|scope| {
        let joins: Vec<_> = handles
            .into_iter()
            .map(|(role, port, alive, pid, source)| {
                scope.spawn(move || {
                    let running = alive && probe_one(port);
                    EngineRuntime {
                        role,
                        alive,
                        running,
                        pid,
                        source,
                    }
                })
            })
            .collect();
        joins
            .into_iter()
            .map(|join| join.join().unwrap_or_else(|_| EngineRuntime {
                role: String::new(),
                alive: false,
                running: false,
                pid: None,
                source: String::new(),
            }))
            .collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_engine_environment() {
        let paths = ModelPaths {
            model_dir: PathBuf::from("/models/model_v2"),
            yunet: PathBuf::from("/models/vision/face.onnx"),
            rapidocr: PathBuf::from("/models/vision/ocr.onnx"),
            easyocr_module: PathBuf::from("/models/easyocr"),
        };
        let temp = Path::new("/tmp/kryptos-sidecars");
        let imaging = engine_envs("imaging", &paths, temp);
        let get = |key: &str| {
            imaging
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| value.as_str())
        };
        assert_eq!(get("ANONYMIZER_YUNET_MODEL"), Some("/models/vision/face.onnx"));
        assert_eq!(
            get("ANONYMIZER_RAPIDOCR_LATIN_MODEL"),
            Some("/models/vision/ocr.onnx")
        );
        assert_eq!(get("EASYOCR_MODULE_PATH"), Some("/models/easyocr"));
        assert_eq!(get("KRYPTOS_OFFLINE"), Some("1"));
        assert_eq!(get("TEMP"), Some("/tmp/kryptos-sidecars"));
        assert_eq!(get("TMP"), Some("/tmp/kryptos-sidecars"));
        assert_eq!(get("TMPDIR"), Some("/tmp/kryptos-sidecars"));
        let detect = engine_envs("detect", &paths, temp);
        assert!(detect
            .iter()
            .any(|(name, value)| name == "KRYPTOS_MODEL_DIR" && value == "/models/model_v2"));
        assert!(detect.iter().any(|(name, _)| name == "KRYPTOS_PARENT_PID"));
    }
}
