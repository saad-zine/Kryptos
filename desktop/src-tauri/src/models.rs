// First-run model bundle: status checks and resumable, hash-verified downloads.
//
// The manifest is embedded at compile time (`desktop/model-manifest.json`).
// Files are downloaded to `<app local data>/models` (or `KRYPTOS_MODELS_DIR`)
// using the installed layout:
//
//   model_v2/...            PII detector (Hugging Face transformers)
//   vision/...              YuNet face detector + RapidOCR Latin model
//   easyocr/model/...       EasyOCR detector + Arabic recogniser
//
// A small `.kryptos-verified.json` marker records SHA-256 digests of files
// this app downloaded and verified, so status checks stay instant on later
// launches. Existing files without a marker (for example copied by hand) are
// hashed in place before being accepted or re-downloaded.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

use crate::AppState;

pub const MANIFEST_JSON: &str = include_str!("../../model-manifest.json");
pub const PROGRESS_EVENT: &str = "models-progress";
pub const MODEL_DIR_ENV: &str = "KRYPTOS_MODELS_DIR";
pub const MODEL_BASE_URL_ENV: &str = "KRYPTOS_MODEL_BASE_URL";

const NO_URL_MESSAGE: &str =
    "This build has no model download URL configured. Set KRYPTOS_MODEL_BASE_URL and restart Kryptos Local.";

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ManifestFile {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Manifest {
    pub schema: u32,
    pub name: String,
    pub display_name: String,
    pub base_url: String,
    pub total_bytes: u64,
    pub files: Vec<ManifestFile>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelFileStatus {
    pub path: String,
    pub size: u64,
    /// True when the file is fully present and verified.
    pub ready: bool,
    /// Bytes currently on disk for this file (full size when ready, else
    /// partial download bytes).
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatus {
    pub ready: bool,
    pub downloading: bool,
    /// True when the model bundle is being read straight from a source
    /// checkout during development (nothing to download).
    pub repo_layout: bool,
    pub models_dir: String,
    /// Effective download base URL, or an empty string when unconfigured.
    pub base_url: String,
    pub total_bytes: u64,
    pub installed_bytes: u64,
    pub total_files: usize,
    pub ready_files: usize,
    pub files: Vec<ModelFileStatus>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    /// downloading | verifying | done | cancelled | error
    pub phase: String,
    pub file_index: usize,
    pub file_count: usize,
    pub file_path: String,
    pub file_downloaded: u64,
    pub file_size: u64,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub speed_bytes_per_second: u64,
    pub eta_seconds: Option<u64>,
    pub error: Option<String>,
}

/// Where the model files live for the current run.
#[derive(Debug, Clone)]
pub struct ModelPaths {
    pub model_dir: PathBuf,
    pub yunet: PathBuf,
    pub rapidocr: PathBuf,
    pub easyocr_module: PathBuf,
}

pub fn model_paths(app: &AppHandle) -> ModelPaths {
    let manifest = manifest();
    let (root, repo_layout) = resolve_status_root(app, &manifest);
    let env = model_env(&root, repo_layout);
    ModelPaths {
        model_dir: PathBuf::from(env.model_dir),
        yunet: PathBuf::from(env.yunet),
        rapidocr: PathBuf::from(env.rapidocr),
        easyocr_module: PathBuf::from(env.easyocr_module),
    }
}

/// Paths the detector / imaging sidecars need, in one shape.
#[derive(Debug, Clone)]
pub struct ModelEnv {
    pub model_dir: String,
    pub yunet: String,
    pub rapidocr: String,
    pub easyocr_module: String,
}

pub fn manifest() -> Manifest {
    serde_json::from_str(MANIFEST_JSON).expect("embedded model-manifest.json must be valid")
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

pub fn explicit_models_dir() -> Option<PathBuf> {
    non_empty_env(MODEL_DIR_ENV).map(PathBuf::from)
}

/// Effective download base URL: runtime override, then build-time override,
/// then the URL stored in the manifest.
pub fn effective_base_url(manifest: &Manifest) -> String {
    if let Some(runtime) = non_empty_env(MODEL_BASE_URL_ENV) {
        return runtime.trim_end_matches('/').to_string();
    }
    let compiled = option_env!("KRYPTOS_MODEL_BASE_URL").unwrap_or("").trim();
    if !compiled.is_empty() {
        return compiled.trim_end_matches('/').to_string();
    }
    manifest.base_url.trim().trim_end_matches('/').to_string()
}

/// Download URLs must be HTTPS; plain HTTP is only allowed on loopback for tests.
pub fn base_url_allowed(base: &str) -> bool {
    base.starts_with("https://")
        || base.starts_with("http://127.0.0.1")
        || base.starts_with("http://localhost")
        || base.starts_with("http://[::1]")
}

/// Candidate source checkout for development builds.
pub fn repository_root() -> Option<PathBuf> {
    if let Some(root) = non_empty_env("KRYPTOS_REPO_ROOT") {
        return Some(PathBuf::from(root));
    }
    if cfg!(debug_assertions) {
        let candidate = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
        if let Ok(root) = candidate.canonicalize() {
            if root.join("pyproject.toml").is_file() && root.join("src").join("anonymizer").is_dir() {
                return Some(root);
            }
        }
    }
    None
}

fn safe_relative(path: &str) -> Option<PathBuf> {
    if path.is_empty() || path.starts_with('/') || path.starts_with('\\') || path.contains(':') || path.contains('\\') {
        return None;
    }
    let mut out = PathBuf::new();
    for part in path.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return None;
        }
        out.push(part);
    }
    Some(out)
}

/// Resolve one manifest entry inside `root`.
///
/// Installed layout mirrors the manifest paths. A source checkout uses the
/// repository's own layout (`training/model_v2`, `models/`).
pub fn resolve_file(root: &Path, repo_layout: bool, manifest_path: &str) -> PathBuf {
    if repo_layout {
        if let Some(rest) = manifest_path.strip_prefix("model_v2/") {
            return root.join("training").join("model_v2").join(rest);
        }
        if let Some(rest) = manifest_path.strip_prefix("vision/") {
            return root.join("models").join(rest);
        }
        if let Some(rest) = manifest_path.strip_prefix("easyocr/") {
            return root.join("models").join(rest);
        }
    }
    match safe_relative(manifest_path) {
        Some(rel) => root.join(rel),
        None => root.join(manifest_path),
    }
}

fn repo_checkout_complete(root: &Path, manifest: &Manifest) -> bool {
    if !root.join("training").join("model_v2").join("config.json").is_file() {
        return false;
    }
    manifest.files.iter().all(|file| {
        let target = resolve_file(root, true, &file.path);
        fs::metadata(&target)
            .map(|meta| meta.is_file() && meta.len() == file.size)
            .unwrap_or(false)
    })
}

/// Root status is computed against: an explicit `KRYPTOS_MODELS_DIR`, a
/// complete source checkout in debug builds, or the install directory.
pub fn resolve_status_root(app: &AppHandle, manifest: &Manifest) -> (PathBuf, bool) {
    if let Some(dir) = explicit_models_dir() {
        return (dir, false);
    }
    if cfg!(debug_assertions) {
        if let Some(repo) = repository_root() {
            if repo_checkout_complete(&repo, manifest) {
                return (repo, true);
            }
        }
    }
    (install_root(app), false)
}

/// Directory downloads are written to (always the installed layout).
pub fn install_root(app: &AppHandle) -> PathBuf {
    if let Some(dir) = explicit_models_dir() {
        return dir;
    }
    match app.path().app_local_data_dir() {
        Ok(dir) => dir.join("models"),
        Err(_) => std::env::temp_dir().join("kryptos-local-models"),
    }
}

/// Environment variables pointing the sidecars at the model files.
pub fn model_env(root: &Path, repo_layout: bool) -> ModelEnv {
    let base = if repo_layout { root.join("models") } else { root.to_path_buf() };
    let (model_dir, easyocr_module) = if repo_layout {
        (root.join("training").join("model_v2"), base.join("easyocr"))
    } else {
        (base.join("model_v2"), base.join("easyocr"))
    };
    ModelEnv {
        model_dir: model_dir.to_string_lossy().into_owned(),
        yunet: resolve_file(root, repo_layout, "vision/face_detection_yunet_2023mar.onnx")
            .to_string_lossy()
            .into_owned(),
        rapidocr: resolve_file(root, repo_layout, "vision/latin_PP-OCRv5_rec_mobile.onnx")
            .to_string_lossy()
            .into_owned(),
        easyocr_module: easyocr_module.to_string_lossy().into_owned(),
    }
}

fn marker_path(root: &Path) -> PathBuf {
    root.join(".kryptos-verified.json")
}

fn load_verified(root: &Path) -> HashMap<String, String> {
    fs::read_to_string(marker_path(root))
        .ok()
        .and_then(|raw| serde_json::from_str::<HashMap<String, String>>(&raw).ok())
        .unwrap_or_default()
}

fn record_verified(root: &Path, manifest_path: &str, sha256: &str) -> Result<(), String> {
    let mut map = load_verified(root);
    map.insert(manifest_path.to_string(), sha256.to_ascii_lowercase());
    let serialized = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    fs::write(marker_path(root), serialized)
        .map_err(|e| format!("Could not write {}: {e}", marker_path(root).display()))
}

fn is_verified(map: &HashMap<String, String>, file: &ManifestFile) -> bool {
    map.get(&file.path)
        .map(|value| value.eq_ignore_ascii_case(&file.sha256))
        .unwrap_or(false)
}

fn partial_path(target: &Path) -> PathBuf {
    let mut name = target
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_default();
    name.push(".part");
    target.with_file_name(name)
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file =
        fs::File::open(path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|e| format!("Could not read {}: {e}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    Ok(out)
}

pub fn compute_status(app: &AppHandle, downloading: bool) -> ModelStatus {
    let manifest = manifest();
    let (root, repo_layout) = resolve_status_root(app, &manifest);
    let verified = if repo_layout { HashMap::new() } else { load_verified(&root) };
    let mut files = Vec::with_capacity(manifest.files.len());
    let mut ready_files = 0usize;
    let mut installed_bytes = 0u64;
    let mut total_bytes = 0u64;
    for file in &manifest.files {
        let target = resolve_file(&root, repo_layout, &file.path);
        let target_len = fs::metadata(&target)
            .ok()
            .filter(|meta| meta.is_file())
            .map(|meta| meta.len());
        let size_ok = target_len == Some(file.size);
        let ready = size_ok && (repo_layout || is_verified(&verified, file));
        let partial = if size_ok {
            file.size
        } else {
            fs::metadata(partial_path(&target))
                .ok()
                .map(|meta| meta.len().min(file.size))
                .unwrap_or(0)
        };
        if ready {
            ready_files += 1;
        }
        installed_bytes = installed_bytes.saturating_add(partial);
        total_bytes = total_bytes.saturating_add(file.size);
        files.push(ModelFileStatus {
            path: file.path.clone(),
            size: file.size,
            ready,
            bytes: partial,
        });
    }
    let ready = !manifest.files.is_empty() && ready_files == manifest.files.len();
    ModelStatus {
        ready,
        downloading,
        repo_layout,
        models_dir: root.to_string_lossy().into_owned(),
        base_url: effective_base_url(&manifest),
        total_bytes,
        installed_bytes: installed_bytes.min(total_bytes),
        total_files: manifest.files.len(),
        ready_files,
        files,
    }
}

fn percent_encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len() + 8);
    for byte in path.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' => {
                out.push(byte as char)
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

fn file_url(base: &str, manifest_path: &str) -> String {
    format!("{}/{}", base.trim_end_matches('/'), percent_encode_path(manifest_path))
}

fn progress_payload(
    manifest: &Manifest,
    progress: &[u64],
    file_index: usize,
    phase: &str,
    speed: u64,
    error: Option<String>,
) -> DownloadProgress {
    let total_bytes: u64 = manifest.files.iter().map(|f| f.size).sum();
    let downloaded = progress.iter().fold(0u64, |acc, bytes| acc.saturating_add(*bytes)).min(total_bytes);
    let index = file_index.min(manifest.files.len().saturating_sub(1));
    let file = &manifest.files[index];
    let file_downloaded = progress.get(index).copied().unwrap_or(0).min(file.size);
    let remaining = total_bytes.saturating_sub(downloaded);
    let eta_seconds = if speed > 0 && remaining > 0 {
        Some(remaining.saturating_add(speed - 1) / speed)
    } else {
        None
    };
    DownloadProgress {
        phase: phase.to_string(),
        file_index: index,
        file_count: manifest.files.len(),
        file_path: file.path.clone(),
        file_downloaded,
        file_size: file.size,
        downloaded_bytes: downloaded,
        total_bytes,
        speed_bytes_per_second: if phase == "downloading" { speed } else { 0 },
        eta_seconds: if phase == "downloading" { eta_seconds } else { None },
        error,
    }
}

struct EmitterCtx<'a> {
    app: &'a AppHandle,
    manifest: &'a Manifest,
}

impl EmitterCtx<'_> {
    fn emit(
        &self,
        progress: &[u64],
        file_index: usize,
        phase: &str,
        speed: u64,
        error: Option<String>,
    ) {
        let payload = progress_payload(self.manifest, progress, file_index, phase, speed, error);
        let _ = self.app.emit(PROGRESS_EVENT, payload);
    }
}

fn fail(ctx: &EmitterCtx<'_>, progress: &[u64], file_index: usize, message: String) -> Result<(), String> {
    ctx.emit(progress, file_index, "error", 0, Some(message.clone()));
    Err(message)
}

/// Blocking download worker. Must run off the async runtime (spawn_blocking).
pub fn download_blocking(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let manifest = manifest();
    let ctx = EmitterCtx { app, manifest: &manifest };
    let root = install_root(app);
    let base = effective_base_url(&manifest);
    let total_bytes: u64 = manifest.files.iter().map(|f| f.size).sum();

    let mut progress: Vec<u64> = vec![0; manifest.files.len()];
    // Fill progress from whatever is already on disk so resumed runs show
    // accurate totals from the first event.
    for (index, file) in manifest.files.iter().enumerate() {
        let target = resolve_file(&root, false, &file.path);
        let target_len = fs::metadata(&target).ok().filter(|m| m.is_file()).map(|m| m.len());
        if target_len == Some(file.size) {
            progress[index] = file.size;
        } else if let Ok(meta) = fs::metadata(partial_path(&target)) {
            progress[index] = meta.len().min(file.size);
        }
    }

    if base.is_empty() {
        return fail(&ctx, &progress, 0, NO_URL_MESSAGE.to_string());
    }
    if !base_url_allowed(&base) {
        return fail(&ctx, &progress, 0, "KRYPTOS_MODEL_BASE_URL must start with https://.".to_string());
    }
    let safe_files: Result<Vec<PathBuf>, String> = manifest
        .files
        .iter()
        .map(|file| safe_relative(&file.path).ok_or_else(|| format!("Invalid path in model manifest: {}", file.path)))
        .collect();
    let safe_files = match safe_files {
        Ok(list) => list,
        Err(message) => return fail(&ctx, &progress, 0, message),
    };
    if let Err(err) = fs::create_dir_all(&root) {
        return fail(&ctx, &progress, 0, format!("Could not create {}: {err}", root.display()));
    }

    let client = match reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .user_agent(format!("KryptosLocal/{}", env!("CARGO_PKG_VERSION")))
        .build()
    {
        Ok(client) => client,
        Err(err) => return fail(&ctx, &progress, 0, format!("Could not prepare the download client: {err}")),
    };

    ctx.emit(&progress, 0, "downloading", 0, None);

    for (index, file) in manifest.files.iter().enumerate() {
        if state.cancel_download.load(Ordering::SeqCst) {
            ctx.emit(&progress, index, "cancelled", 0, None);
            return Ok(());
        }
        let target = root.join(&safe_files[index]);
        let part = partial_path(&target);

        // 1. Already-complete file from an earlier run?
        if let Some(meta) = fs::metadata(&target).ok().filter(|m| m.is_file()) {
            if meta.len() == file.size {
                let verified_map = load_verified(&root);
                if is_verified(&verified_map, file) {
                    progress[index] = file.size;
                    continue;
                }
                let digest = match sha256_file(&target) {
                    Ok(digest) => digest,
                    Err(message) => return fail(&ctx, &progress, index, message),
                };
                if digest.eq_ignore_ascii_case(&file.sha256) {
                    if let Err(message) = record_verified(&root, &file.path, &file.sha256) {
                        return fail(&ctx, &progress, index, message);
                    }
                    progress[index] = file.size;
                    continue;
                }
                // Wrong content: discard and download fresh.
                let _ = fs::remove_file(&target);
                progress[index] = 0;
            } else {
                let _ = fs::remove_file(&target);
                progress[index] = 0;
            }
        }

        // 2. Resume an interrupted partial download when its size matches.
        let mut have = fs::metadata(&part).ok().map(|m| m.len()).unwrap_or(0);
        if have > file.size {
            let _ = fs::remove_file(&part);
            have = 0;
        }
        progress[index] = have;

        if let Some(parent) = target.parent() {
            if let Err(err) = fs::create_dir_all(parent) {
                return fail(&ctx, &progress, index, format!("Could not create {}: {err}", parent.display()));
            }
        }

        let url = file_url(&base, &file.path);
        while have < file.size {
            if state.cancel_download.load(Ordering::SeqCst) {
                ctx.emit(&progress, index, "cancelled", 0, None);
                return Ok(());
            }
            let mut request = client.get(&url);
            if have > 0 {
                request = request.header(reqwest::header::RANGE, format!("bytes={have}-"));
            }
            let mut response = match request.send() {
                Ok(response) => response,
                Err(err) => {
                    let message = format!("Download of {} failed: {}. Check your connection and click Retry to resume.", file.path, root_cause(&err));
                    return fail(&ctx, &progress, index, message);
                }
            };
            let status = response.status();
            if have > 0 && status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
                // The partial file does not line up with the remote object; restart it.
                let _ = fs::remove_file(&part);
                have = 0;
                progress[index] = 0;
                continue;
            }
            if !status.is_success() {
                let message = if status == reqwest::StatusCode::NOT_FOUND {
                    format!("Model file {} was not found on the model host (HTTP 404).", file.path)
                } else {
                    format!("Model host returned HTTP {} for {}.", status.as_u16(), file.path)
                };
                return fail(&ctx, &progress, index, message);
            }
            let appending = have > 0 && status == reqwest::StatusCode::PARTIAL_CONTENT;
            if !appending {
                // Server ignored Range (or this is a fresh download): start over.
                have = 0;
                progress[index] = 0;
            }
            let mut out = match OpenOptions::new()
                .create(true)
                .write(true)
                .append(appending)
                .truncate(!appending)
                .open(&part)
            {
                Ok(out) => out,
                Err(err) => return fail(&ctx, &progress, index, format!("Could not write {}: {err}", part.display())),
            };
            let mut buffer = vec![0u8; 256 * 1024];
            let mut last_emit = Instant::now() - Duration::from_secs(1);
            let mut window_start = Instant::now();
            let mut window_bytes = 0u64;
            let mut interrupted: Option<String> = None;
            loop {
                if state.cancel_download.load(Ordering::SeqCst) {
                    drop(out);
                    ctx.emit(&progress, index, "cancelled", 0, None);
                    return Ok(());
                }
                let read = match response.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(err) => {
                        interrupted = Some(root_cause(&err));
                        break;
                    }
                };
                if let Err(err) = out.write_all(&buffer[..read]) {
                    drop(out);
                    return fail(&ctx, &progress, index, format!("Could not write {}: {err}", part.display()));
                }
                have += read as u64;
                progress[index] = have.min(file.size);
                window_bytes += read as u64;
                if have > file.size {
                    drop(out);
                    let _ = fs::remove_file(&part);
                    progress[index] = 0;
                    return fail(&ctx, &progress, index, format!("Model host sent more data than expected for {}.", file.path));
                }
                if last_emit.elapsed() >= Duration::from_millis(150) {
                    let elapsed = window_start.elapsed().as_secs_f64().max(0.001);
                    let speed = (window_bytes as f64 / elapsed) as u64;
                    ctx.emit(&progress, index, "downloading", speed, None);
                    last_emit = Instant::now();
                    window_start = Instant::now();
                    window_bytes = 0;
                }
            }
            let _ = out.flush();
            drop(out);
            if let Some(reason) = interrupted {
                return fail(&ctx, &progress, index, format!("Download of {} was interrupted: {reason}. Click Retry to resume.", file.path));
            }
            // Loop again if the connection closed before the full size arrived;
            // the next iteration asks for the remaining bytes with Range.
            if have < file.size && have == 0 {
                return fail(&ctx, &progress, index, format!("Model host returned an empty response for {}.", file.path));
            }
        }

        // 3. Verify the completed file and move it into place.
        ctx.emit(&progress, index, "verifying", 0, None);
        let digest = match sha256_file(&part) {
            Ok(digest) => digest,
            Err(message) => return fail(&ctx, &progress, index, message),
        };
        if !digest.eq_ignore_ascii_case(&file.sha256) {
            let _ = fs::remove_file(&part);
            progress[index] = 0;
            return fail(
                &ctx,
                &progress,
                index,
                format!("Checksum mismatch for {}. The damaged download was removed; please download it again.", file.path),
            );
        }
        if target.exists() {
            let _ = fs::remove_file(&target);
        }
        if let Err(err) = fs::rename(&part, &target) {
            return fail(&ctx, &progress, index, format!("Could not move {} into place: {err}", file.path));
        }
        if let Err(message) = record_verified(&root, &file.path, &file.sha256) {
            return fail(&ctx, &progress, index, message);
        }
        progress[index] = file.size;
        ctx.emit(&progress, index, "downloading", 0, None);
    }

    if state.cancel_download.load(Ordering::SeqCst) {
        ctx.emit(&progress, manifest.files.len().saturating_sub(1), "cancelled", 0, None);
        return Ok(());
    }
    ctx.emit(&progress, manifest.files.len().saturating_sub(1), "done", 0, None);
    debug_assert_eq!(progress.iter().sum::<u64>(), total_bytes);
    Ok(())
}

fn root_cause(err: &dyn std::error::Error) -> String {
    let mut current: &dyn std::error::Error = err;
    while let Some(next) = current.source() {
        current = next;
    }
    current.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_manifest_is_well_formed() {
        let manifest = manifest();
        assert_eq!(manifest.schema, 1);
        assert!(!manifest.files.is_empty());
        let mut total = 0u64;
        for file in &manifest.files {
            assert!(safe_relative(&file.path).is_some(), "bad path {}", file.path);
            assert!(file.size > 0, "empty size for {}", file.path);
            assert_eq!(file.sha256.len(), 64, "bad sha for {}", file.path);
            assert!(file.sha256.chars().all(|c| c.is_ascii_hexdigit()));
            total += file.size;
        }
        assert_eq!(manifest.total_bytes, total);
    }

    #[test]
    fn model_base_url_must_be_https_or_loopback() {
        assert!(base_url_allowed("https://cdn.example.com/kryptos"));
        assert!(base_url_allowed("http://127.0.0.1:8765/models"));
        assert!(base_url_allowed("http://localhost:8765/models"));
        assert!(base_url_allowed("http://[::1]:8765/models"));
        assert!(!base_url_allowed("http://example.com/kryptos"));
        assert!(!base_url_allowed("ftp://example.com/kryptos"));
        assert!(!base_url_allowed(""));
    }

    #[test]
    fn rejects_unsafe_manifest_paths() {
        assert_eq!(
            safe_relative("model_v2/model.safetensors"),
            Some(PathBuf::from("model_v2").join("model.safetensors"))
        );
        for path in ["../secret", "a//b", "a/./b", "C:/Windows/x", "/etc/passwd", "a\\b", ""] {
            assert!(safe_relative(path).is_none(), "should reject {path:?}");
        }
    }
}
