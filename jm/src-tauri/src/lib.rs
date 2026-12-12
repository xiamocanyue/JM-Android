// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
use std::collections::HashMap;
use std::error::Error as _;
use std::future::Future;
use std::io::Write as _;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use aes::Aes256;
use base64::Engine as _;
use cipher::{block_padding::NoPadding, BlockDecryptMut, KeyInit};
use image::ImageFormat;
use serde::de::Deserializer;
use serde::{Deserialize, Serialize};
use tauri::Emitter;
use tauri::Manager;

mod paths;
mod pdf;
mod route_health;
mod scramble;

use paths::{normalize_image_url, picture_name_of, picture_page_key, sanitize_path_component};
use scramble::{descramble_image_bytes, descramble_image_bytes_with_cancel};

static LOG_WRITER: OnceLock<Mutex<LogWriter>> = OnceLock::new();
static LOG_LINE_COUNT: AtomicUsize = AtomicUsize::new(0);
static LOG_LEVEL: OnceLock<LogLevel> = OnceLock::new();
static APP_CONFIG: OnceLock<Mutex<AppConfig>> = OnceLock::new();
static HTTP_CLIENT_CACHE: OnceLock<Mutex<Option<(Option<String>, reqwest::Client)>>> =
    OnceLock::new();
static COVER_SEMAPHORE: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
static COVER_TEMP_FILE_NONCE: AtomicUsize = AtomicUsize::new(0);
static REGISTER_COOKIE_JAR: OnceLock<Arc<reqwest::cookie::Jar>> = OnceLock::new();
static JM_API_BASES: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
static JM_API_BASE_INDEX: AtomicUsize = AtomicUsize::new(0);
static LAST_AUTO_DOMAIN_REFRESH_MS: AtomicU64 = AtomicU64::new(0);
static READ_PROGRESS_DB: OnceLock<Result<sled::Db, String>> = OnceLock::new();
static READ_PROGRESS_BACKUP_LOCK: Mutex<()> = Mutex::new(());
static OFFLINE_META_LOCK: Mutex<()> = Mutex::new(());
static READ_CACHE_CLEANUP_LOCK: Mutex<()> = Mutex::new(());
static READ_CACHE_STATS_LOCK: Mutex<()> = Mutex::new(());
static READ_CACHE_WRITES_SINCE_TRIM: AtomicUsize = AtomicUsize::new(0);
static READ_CACHE_LAST_TRIM_MS: AtomicU64 = AtomicU64::new(0);
static READ_CACHE_TRIM_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

const JM_HEADER_VER: &str = "1.7.5";
const JM_APP_VERSION: &str = "2.0.6";
const JM_API_BASE_DEFAULT: &str = "https://www.cdnhth.club";
const JM_API_BASE_LIST_DEFAULT: &[&str] = &["www.cdngwc.cc"];
const JM_API_DOMAIN_SERVER_LIST: &[&str] = &[
    "https://rup4a04-c01.tos-ap-southeast-1.bytepluses.com/newsvr-2025.txt",
    "https://rup4a04-c02.tos-cn-hongkong.bytepluses.com/newsvr-2025.txt",
];
const JM_WEB_BASE_DEFAULT: &str = "https://18-comicblade.art";
const JM_APP_DATA_SECRET_DEFAULT: &str = "185Hcomic3PAPP7R";
const JM_APP_TOKEN_SECRET_DEFAULT: &str = "18comicAPP";
const JM_APP_TOKEN_SECRET_2_DEFAULT: &str = "18comicAPPContent";
const JM_API_DOMAIN_SERVER_SECRET: &str = "diosfjckwpqpdfjkvnqQjsik";
const AUTO_DOMAIN_REFRESH_COOLDOWN_MS: u64 = 5 * 60 * 1000;
const LOG_ROTATE_MAX_BYTES: u64 = 10 * 1024 * 1024;
const LOG_ROTATE_FILES: usize = 3;
const DEFAULT_READ_CACHE_MAX_MB: u64 = 1024;
const READ_PROGRESS_PREFS_FILE: &str = "jm-user-prefs.json";
const BYTES_PER_MIB: u64 = 1024 * 1024;
const COVER_CACHE_SUBDIR: &str = "cover";
const READ_CACHE_TRIM_WRITE_INTERVAL: usize = 16;
const READ_CACHE_TRIM_INTERVAL_MS: u64 = 30_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum LogLevel {
    Debug,
    Info,
    Warn,
    Error,
}

impl LogLevel {
    fn as_str(self) -> &'static str {
        match self {
            Self::Debug => "DEBUG",
            Self::Info => "INFO",
            Self::Warn => "WARN",
            Self::Error => "ERROR",
        }
    }
}

struct LogWriter {
    path: std::path::PathBuf,
    writer: std::io::BufWriter<std::fs::File>,
    rotate_enabled: bool,
}

macro_rules! logl {
    () => {
        log_line(LogLevel::Info, file!(), line!(), format_args!(""));
    };
    ($($arg:tt)+) => {
        log_line(LogLevel::Info, file!(), line!(), format_args!($($arg)+));
    };
}

macro_rules! logd {
    () => {
        log_line(LogLevel::Debug, file!(), line!(), format_args!(""));
    };
    ($($arg:tt)+) => {
        log_line(LogLevel::Debug, file!(), line!(), format_args!($($arg)+));
    };
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppConfig {
    #[serde(default)]
    socks_proxy: Option<String>,
    #[serde(default)]
    api_base_list: Vec<String>,
    #[serde(default)]
    api_base_selected: Option<String>,
    #[serde(default)]
    session_cookies: HashMap<String, String>,
    #[serde(default = "default_read_cache_max_mb")]
    read_cache_max_mb: u64,
}

fn default_read_cache_max_mb() -> u64 {
    DEFAULT_READ_CACHE_MAX_MB
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            socks_proxy: None,
            api_base_list: Vec::new(),
            api_base_selected: None,
            session_cookies: HashMap::new(),
            read_cache_max_mb: default_read_cache_max_mb(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicAppConfig {
    api_base_selected: Option<String>,
    socks_proxy: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ReadCacheStats {
    total_bytes: u64,
    total_files: u64,
    total_comics: u64,
    updated_at: i64,
    elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct UpdateAssetInfo {
    name: String,
    url: String,
    size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct UpdateCheckInfo {
    current_version: String,
    current_tag: Option<String>,
    latest_tag: Option<String>,
    release_url: Option<String>,
    notes: Option<String>,
    has_update: bool,
    asset: Option<UpdateAssetInfo>,
    is_dev: bool,
    compare_mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct UpdateDownloadInfo {
    path: String,
    name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct UpdateDownloadProgressEvent {
    url: String,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    percent: Option<u8>,
}

const UPDATE_DOWNLOAD_PROGRESS_EVENT: &str = "app-update-download-progress";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ReadCacheComicStats {
    aid: String,
    files: u64,
    bytes: u64,
    updated_at: i64,
    #[serde(default)]
    newest_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ReadOfflineCacheMeta {
    aid: String,
    #[serde(default)]
    album: Option<serde_json::Value>,
    #[serde(default)]
    chapters: HashMap<String, ReadOfflineChapterMeta>,
    #[serde(default)]
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ReadOfflineChapterMeta {
    #[serde(default)]
    chapter: Option<serde_json::Value>,
    #[serde(default)]
    scramble_id: Option<i64>,
    #[serde(default)]
    segment_nums: Vec<i64>,
    #[serde(default)]
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadProgressEntry {
    aid: String,
    #[serde(default)]
    author: Option<String>,
    updated_at: i64,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    cover_url: Option<String>,
    #[serde(default)]
    chapter_id: Option<String>,
    #[serde(default)]
    chapter_sort: Option<String>,
    #[serde(default)]
    chapter_name: Option<String>,
    #[serde(default)]
    page_index: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LatestChapterEntry {
    aid: String,
    latest_chapter_id: String,
    latest_chapter_sort: Option<String>,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ComicExtraEntry {
    id: String,
    #[serde(default)]
    page_count: u64,
    #[serde(default)]
    updated_at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportResult {
    path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportResult {
    extra_json: Option<String>,
    has_progress_db: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApiEnvelope {
    code: i64,
    #[serde(default)]
    error_msg: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    data: serde_json::Value,
}

#[derive(Debug, Deserialize, Serialize)]
struct ApiUserInfo {
    uid: serde_json::Value,
    username: String,
    #[serde(rename = "level_name")]
    level_name: String,
    #[serde(deserialize_with = "de_i64")]
    level: i64,
    #[serde(deserialize_with = "de_i64")]
    coin: i64,
    #[serde(default)]
    gender: String,
    #[serde(rename = "album_favorites")]
    #[serde(deserialize_with = "de_i64")]
    favorites: i64,
    #[serde(rename = "album_favorites_max")]
    #[serde(deserialize_with = "de_i64")]
    can_favorites: i64,
    #[serde(default, deserialize_with = "de_i64_default")]
    exp: i64,
    #[serde(rename = "nextLevelExp", default, deserialize_with = "de_i64_default")]
    next_level_exp: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LoginResult {
    user: ApiUserInfo,
    cookies: HashMap<String, String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ImagePayload {
    mime: String,
    data_b64: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ApiBaseLatency {
    base: String,
    ms: i64,
    ok: bool,
    status: Option<u16>,
}

#[derive(Clone, Default)]
struct CancelToken {
    flag: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
}

impl CancelToken {
    fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::Acquire)
    }

    fn cancel(&self) {
        self.flag.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    async fn cancelled(&self) {
        let mut notified = std::pin::pin!(self.notify.notified());
        notified.as_mut().enable();
        if !self.is_cancelled() {
            notified.await;
        }
    }
}

async fn run_with_cancel<T>(
    token: Option<&CancelToken>,
    fut: impl Future<Output = T>,
) -> Result<T, String> {
    let Some(token) = token else {
        return Ok(fut.await);
    };
    if token.is_cancelled() {
        return Err("cancelled".to_string());
    }

    let mut cancel_fut = std::pin::pin!(token.cancelled());
    let mut fut = std::pin::pin!(fut);
    std::future::poll_fn(|cx| {
        if cancel_fut.as_mut().poll(cx).is_ready() {
            return std::task::Poll::Ready(Err("cancelled".to_string()));
        }
        fut.as_mut().poll(cx).map(Ok)
    })
    .await
}

#[derive(Default)]
struct CancelRegistry {
    map: Mutex<HashMap<String, (CancelToken, i64)>>,
}

impl CancelRegistry {
    fn cleanup_locked(map: &mut HashMap<String, (CancelToken, i64)>, now: i64) {
        // Keep memory bounded: drop tokens not touched for ~10 minutes.
        const TTL_SECS: i64 = 10 * 60;
        map.retain(|_, (_, ts)| now.saturating_sub(*ts) <= TTL_SECS);

        // Hard cap as a safety net.
        const MAX: usize = 512;
        if map.len() <= MAX {
            return;
        }
        // Remove oldest entries first.
        let mut keys: Vec<(String, i64)> =
            map.iter().map(|(k, (_, ts))| (k.clone(), *ts)).collect();
        keys.sort_by_key(|(_, ts)| *ts);
        for (k, _) in keys.into_iter().take(map.len().saturating_sub(MAX)) {
            map.remove(&k);
        }
    }

    fn token_for(&self, key: &str) -> CancelToken {
        let mut map = self.map.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        Self::cleanup_locked(&mut map, now);
        map.entry(key.to_string())
            .and_modify(|(_, ts)| *ts = now)
            .or_insert_with(|| (CancelToken::default(), now))
            .0
            .clone()
    }

    fn cancel(&self, key: &str) {
        self.token_for(key).cancel();
    }
}

fn log_file_path() -> std::path::PathBuf {
    if let Ok(dir) = std::env::var("JM_LOG_DIR") {
        return std::path::PathBuf::from(dir).join("jm.log");
    }

    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|x| x.to_path_buf()));

    let primary = exe_dir
        .unwrap_or_else(|| {
            std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."))
        })
        .join("jmcomic-logs")
        .join("jm.log");

    primary
}

fn parse_log_level(raw: &str) -> Option<LogLevel> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "debug" => Some(LogLevel::Debug),
        "info" => Some(LogLevel::Info),
        "warn" | "warning" => Some(LogLevel::Warn),
        "error" => Some(LogLevel::Error),
        _ => None,
    }
}

fn current_log_level() -> LogLevel {
    *LOG_LEVEL.get_or_init(|| {
        if let Ok(v) = std::env::var("JM_LOG_LEVEL") {
            if let Some(lv) = parse_log_level(&v) {
                return lv;
            }
        }
        if cfg!(debug_assertions) {
            LogLevel::Debug
        } else {
            LogLevel::Info
        }
    })
}

fn log_rotated_path(base: &std::path::Path, idx: usize) -> std::path::PathBuf {
    std::path::PathBuf::from(format!("{}.{}", base.to_string_lossy(), idx))
}

fn rotate_log_files(base: &std::path::Path) -> std::io::Result<()> {
    for idx in (1..LOG_ROTATE_FILES).rev() {
        let src = if idx == 1 {
            base.to_path_buf()
        } else {
            log_rotated_path(base, idx - 1)
        };
        if !src.exists() {
            continue;
        }
        let dst = log_rotated_path(base, idx);
        let _ = std::fs::remove_file(&dst);
        std::fs::rename(&src, &dst)?;
    }
    Ok(())
}

fn maybe_rotate_log_writer(log: &mut LogWriter) -> std::io::Result<()> {
    if !log.rotate_enabled {
        return Ok(());
    }
    let size = log.writer.get_ref().metadata()?.len();
    if size < LOG_ROTATE_MAX_BYTES {
        return Ok(());
    }

    log.writer.flush()?;
    rotate_log_files(&log.path)?;

    let file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&log.path)?;
    log.writer = std::io::BufWriter::new(file);
    Ok(())
}

fn get_log_writer() -> Option<&'static Mutex<LogWriter>> {
    LOG_WRITER.get_or_init(|| {
        let primary = log_file_path();

        let try_open =
            |path: &std::path::Path| -> std::io::Result<std::io::BufWriter<std::fs::File>> {
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let file = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(path)?;
                Ok(std::io::BufWriter::new(file))
            };

        let opened = try_open(&primary)
            .map(|w| (primary.clone(), w))
            .or_else(|_| {
                let fallback = std::env::temp_dir().join("jmcomic-logs").join("jm.log");
                try_open(&fallback).map(|w| (fallback, w))
            });

        Mutex::new(opened.map_or_else(
            |_| {
                // Last resort: /dev/null style sink, so logging doesn't panic.
                let file = if cfg!(windows) {
                    std::fs::OpenOptions::new()
                        .write(true)
                        .open("NUL")
                        .unwrap_or_else(|_| {
                            std::fs::File::create(std::env::temp_dir().join("jm.log")).unwrap()
                        })
                } else {
                    std::fs::OpenOptions::new()
                        .write(true)
                        .open("/dev/null")
                        .unwrap_or_else(|_| {
                            std::fs::File::create(std::env::temp_dir().join("jm.log")).unwrap()
                        })
                };
                LogWriter {
                    path: std::path::PathBuf::new(),
                    writer: std::io::BufWriter::new(file),
                    rotate_enabled: false,
                }
            },
            |(path, w)| LogWriter {
                path,
                writer: w,
                rotate_enabled: true,
            },
        ))
    });
    Some(LOG_WRITER.get().expect("just initialized"))
}

fn config_path() -> Result<std::path::PathBuf, String> {
    Ok(resolve_data_dir()?.join("config.json"))
}

fn api_domain_cache_path() -> Result<std::path::PathBuf, String> {
    Ok(resolve_data_dir()?.join("api-domain-list.json"))
}

fn load_api_domain_cache() -> Vec<String> {
    let path = match api_domain_cache_path() {
        Ok(p) => p,
        Err(_) => return Vec::new(),
    };
    let bytes = match std::fs::read(&path) {
        Ok(b) => b,
        Err(_) => return Vec::new(),
    };
    let raw: Vec<String> = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let mut out = Vec::new();
    for item in raw {
        if let Some(v) = normalize_api_base_root(&item) {
            if !out.contains(&v) {
                out.push(v);
            }
        }
    }
    out
}

fn save_api_domain_cache(list: &[String]) -> Result<(), String> {
    let path = api_domain_cache_path()?;
    let tmp = path.with_extension("json.tmp");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    let bytes = serde_json::to_vec_pretty(list)
        .map_err(|e| format!("serialize api domain cache failed: {e}"))?;
    std::fs::write(&tmp, &bytes).map_err(|e| format!("write api domain cache tmp failed: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("commit api domain cache failed: {e}"))?;
    Ok(())
}

fn read_progress_db() -> Result<sled::Db, String> {
    let res = READ_PROGRESS_DB.get_or_init(|| {
        let data_dir = resolve_data_dir()?;
        let path = data_dir.join("read-progress.sled");
        let import_dir = data_dir.join("read-progress.import");
        let _backup_guard = READ_PROGRESS_BACKUP_LOCK
            .lock()
            .map_err(|e| format!("lock read progress backup failed: {e}"))?;
        if import_dir.exists() {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let backup = data_dir.join(format!("read-progress.sled.backup.{ts}"));
            if path.exists() {
                let _ = std::fs::rename(&path, &backup);
            }
            if let Err(e) = std::fs::rename(&import_dir, &path) {
                return Err(format!("apply read progress import failed: {e}"));
            }
            logl!("[tauri][read] applied imported read progress db");
        }
        match sled::open(&path) {
            Ok(db) => Ok(db),
            Err(e) => {
                let msg = e.to_string();
                let lower = msg.to_ascii_lowercase();
                let should_repair = lower.contains("corrupt")
                    || lower.contains("checksum")
                    || lower.contains("invalid")
                    || lower.contains("incompatible");
                if !should_repair {
                    return Err(format!("open read progress db failed: {e}"));
                }

                let ts = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let backup = data_dir.join(format!("read-progress.sled.broken.{ts}"));
                if let Err(rename_err) = std::fs::rename(&path, &backup) {
                    return Err(format!(
                        "open read progress db failed: {e}; rename failed: {rename_err}"
                    ));
                }
                logl!(
                    "[tauri][read] read progress db corrupted, moved to {:?}",
                    backup
                );
                sled::open(&path)
                    .map_err(|e| format!("open read progress db failed after repair: {e}"))
            }
        }
    });
    match res {
        Ok(db) => Ok(db.clone()),
        Err(e) => Err(e.clone()),
    }
}

static PROGRESS_WRITE_LOCK: Mutex<()> = Mutex::new(());

fn read_progress_tree(uid: &str) -> Result<sled::Tree, String> {
    let db = read_progress_db()?;
    let owner = db.open_tree("reader_owner").map_err(|e| e.to_string())?;
    let first = owner.update_and_fetch(b"legacy", |old| Some(old.unwrap_or(uid.as_bytes()).to_vec()))
        .map_err(|e| e.to_string())?;
    let name = if first.as_deref() == Some(uid.as_bytes()) {
        "read_progress".to_string()
    } else {
        format!("progress:{uid}")
    };
    db.open_tree(name).map_err(|e| e.to_string())
}

#[allow(dead_code)]
fn read_follow_tree() -> Result<sled::Tree, String> {
    read_progress_db()?
        .open_tree("read_follow_state")
        .map_err(|e| format!("open read follow tree failed: {e}"))
}

#[allow(dead_code)]
fn read_update_tree() -> Result<sled::Tree, String> {
    read_progress_db()?
        .open_tree("read_updates")
        .map_err(|e| format!("open read updates tree failed: {e}"))
}

fn read_latest_tree() -> Result<sled::Tree, String> {
    read_progress_db()?
        .open_tree("read_latest")
        .map_err(|e| format!("open read latest tree failed: {e}"))
}

#[allow(dead_code)]
fn read_latest_seen_tree() -> Result<sled::Tree, String> {
    read_progress_db()?
        .open_tree("read_latest_seen")
        .map_err(|e| format!("open read latest seen tree failed: {e}"))
}

fn read_comic_extra_tree() -> Result<sled::Tree, String> {
    read_progress_db()?
        .open_tree("comic_extra")
        .map_err(|e| format!("open comic extra tree failed: {e}"))
}

#[cfg(test)]
fn export_read_progress_zip(
    path: &std::path::Path,
    data_dir: &std::path::Path,
    db: Option<&sled::Db>,
    extra_json: Option<&str>,
) -> Result<(), String> {
    let db_dir = data_dir.join("read-progress.sled");
    let has_progress_db = db_dir.is_dir();
    let extra_json = extra_json.filter(|json| !json.is_empty());
    if !has_progress_db && extra_json.is_none() {
        return Err("read progress db not found".to_string());
    }

    if let Some(db) = db.filter(|_| has_progress_db) {
        db.flush()
            .map_err(|e| format!("flush read progress db failed: {e}"))?;
        // Windows locks the live sled files. Archive a closed copy of the trees.
        let staging_dir = data_dir.join("read-progress.export.tmp");
        if staging_dir.exists() {
            std::fs::remove_dir_all(&staging_dir)
                .map_err(|e| format!("remove old export staging dir failed: {e}"))?;
        }
        std::fs::create_dir(&staging_dir).map_err(|e| format!("mkdir failed: {e}"))?;
        let snapshot_dir = staging_dir.join("read-progress.sled");
        let result = copy_read_progress_db(db, &snapshot_dir)
            .and_then(|()| write_read_progress_zip(path, Some(&snapshot_dir), extra_json));
        let cleanup = std::fs::remove_dir_all(&staging_dir)
            .map_err(|e| format!("remove export staging dir failed: {e}"));
        return result.and(cleanup);
    }

    write_read_progress_zip(path, has_progress_db.then_some(db_dir.as_path()), extra_json)
}

#[cfg(test)]
fn copy_read_progress_db(source: &sled::Db, path: &std::path::Path) -> Result<(), String> {
    let snapshot = sled::open(path).map_err(|e| format!("open export database failed: {e}"))?;
    for name in source.tree_names() {
        let source_tree = source
            .open_tree(&name)
            .map_err(|e| format!("open source tree failed: {e}"))?;
        let target_tree = snapshot
            .open_tree(&name)
            .map_err(|e| format!("open export tree failed: {e}"))?;
        for entry in source_tree.iter() {
            let (key, value) = entry.map_err(|e| format!("read source tree failed: {e}"))?;
            target_tree
                .insert(key, value)
                .map_err(|e| format!("write export tree failed: {e}"))?;
        }
    }
    snapshot.flush().map_err(|e| format!("flush export database failed: {e}"))?;
    Ok(())
}

fn write_read_progress_zip(
    path: &std::path::Path,
    db_dir: Option<&std::path::Path>,
    extra_json: Option<&str>,
) -> Result<(), String> {
    let file =
        std::fs::File::create(path).map_err(|e| format!("create export file failed: {e}"))?;
    let mut zip = zip::ZipWriter::new(file);
    let options =
        zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Stored);

    let mut stack = Vec::new();
    if let Some(db_dir) = db_dir {
        stack.push((db_dir.to_path_buf(), "read-progress.sled".to_string()));
    }
    while let Some((dir, prefix)) = stack.pop() {
        for entry in std::fs::read_dir(&dir).map_err(|e| format!("read dir failed: {e}"))? {
            let entry = entry.map_err(|e| format!("read dir entry failed: {e}"))?;
            let path = entry.path();
            let name = format!("{prefix}/{}", entry.file_name().to_string_lossy());
            if path.is_dir() {
                zip.add_directory(format!("{name}/"), options)
                    .map_err(|e| format!("zip add dir failed: {e}"))?;
                stack.push((path, name));
            } else {
                zip.start_file(name, options)
                    .map_err(|e| format!("zip start file failed: {e}"))?;
                let mut f =
                    std::fs::File::open(&path).map_err(|e| format!("zip open file failed: {e}"))?;
                std::io::copy(&mut f, &mut zip)
                    .map_err(|e| format!("zip write file failed: {e}"))?;
            }
        }
    }

    if let Some(json) = extra_json {
        zip.start_file(READ_PROGRESS_PREFS_FILE, options)
            .map_err(|e| format!("zip start user prefs failed: {e}"))?;
        zip.write_all(json.as_bytes())
            .map_err(|e| format!("zip write user prefs failed: {e}"))?;
    }

    zip.finish()
        .map_err(|e| format!("zip finish failed: {e}"))?;
    Ok(())
}

#[cfg(test)]
fn import_read_progress_zip(
    path: &std::path::Path,
    data_dir: &std::path::Path,
) -> Result<ImportResult, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("open import file failed: {e}"))?;
    let archive = zip::ZipArchive::new(file).map_err(|e| format!("open zip failed: {e}"))?;
    let _backup_guard = READ_PROGRESS_BACKUP_LOCK
        .lock()
        .map_err(|e| format!("lock read progress backup failed: {e}"))?;
    let import_dir = data_dir.join("read-progress.import");
    // Startup only applies the final directory, so an interrupted extraction is safe.
    let staging_dir = data_dir.join("read-progress.import.tmp");
    if staging_dir.exists() {
        std::fs::remove_dir_all(&staging_dir)
            .map_err(|e| format!("remove old import staging dir failed: {e}"))?;
    }
    std::fs::create_dir(&staging_dir).map_err(|e| format!("mkdir failed: {e}"))?;

    let result = (|| {
        let result = extract_read_progress_zip(archive, &staging_dir)?;
        if import_dir.exists() {
            std::fs::remove_dir_all(&import_dir)
                .map_err(|e| format!("remove old import dir failed: {e}"))?;
        }
        if result.has_progress_db {
            std::fs::rename(&staging_dir, &import_dir)
                .map_err(|e| format!("stage read progress import failed: {e}"))?;
        } else {
            std::fs::remove_dir_all(&staging_dir)
                .map_err(|e| format!("remove import staging dir failed: {e}"))?;
        }
        Ok(result)
    })();
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&staging_dir);
    }
    result
}

fn extract_read_progress_zip(
    mut archive: zip::ZipArchive<std::fs::File>,
    staging_dir: &std::path::Path,
) -> Result<ImportResult, String> {
    use std::io::Read as _;
    use std::path::Path;

    let mut extra_json = None;
    let mut budget = 256u64 * 1024 * 1024;
    if archive.len() > 4096 { return Err("备份文件过多".into()); }
    for i in 0..archive.len() {
        let mut file = archive
            .by_index(i)
            .map_err(|e| format!("zip entry failed: {e}"))?;
        budget = budget.checked_sub(file.size()).ok_or("备份解压后过大")?;
        // ZIP paths can come from Windows even if this build runs on Android.
        let name = file.name().replace('\\', "/");
        let name = name.trim_start_matches("./");
        if name.starts_with('/')
            || name.split('/').any(|part| {
                part == ".."
                    || part.contains([':', '\0'])
                    || (part != "." && part.ends_with(['.', ' ']))
            })
        {
            continue;
        }
        let is_dir = name.ends_with('/');
        let rel = Path::new(name);
        if rel == Path::new(READ_PROGRESS_PREFS_FILE) {
            if !is_dir {
                if file.size() > 32 * 1024 * 1024 { return Err("备份数据过大".into()); }
                let mut json = String::new();
                file.read_to_string(&mut json)
                    .map_err(|e| format!("read user prefs failed: {e}"))?;
                extra_json = Some(json);
            }
            continue;
        }
        let rel = rel.strip_prefix("read-progress.sled").unwrap_or(rel);
        if rel.as_os_str().is_empty() {
            continue;
        }
        let out_path = staging_dir.join(rel);
        if is_dir {
            std::fs::create_dir_all(&out_path).map_err(|e| format!("mkdir failed: {e}"))?;
        } else {
            if let Some(parent) = out_path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
            }
            let mut out =
                std::fs::File::create(&out_path).map_err(|e| format!("create file failed: {e}"))?;
            std::io::copy(&mut file, &mut out).map_err(|e| format!("write file failed: {e}"))?;
        }
    }
    Ok(ImportResult {
        extra_json,
        // Sled's log file must exist at the root of the staged database.
        has_progress_db: staging_dir.join("db").is_file(),
    })
}

fn load_config_from_disk() -> AppConfig {
    let path = match config_path() {
        Ok(p) => p,
        Err(_) => return AppConfig::default(),
    };
    let bytes = match std::fs::read(&path) {
        Ok(b) => b,
        Err(_) => return AppConfig::default(),
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn config_state() -> &'static Mutex<AppConfig> {
    APP_CONFIG.get_or_init(|| Mutex::new(load_config_from_disk()))
}

fn save_config_to_disk(cfg: &AppConfig) -> Result<(), String> {
    let path = config_path()?;
    let tmp = path.with_extension("json.tmp");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    let bytes =
        serde_json::to_vec_pretty(cfg).map_err(|e| format!("serialize config failed: {e}"))?;
    std::fs::write(&tmp, &bytes).map_err(|e| format!("write config tmp failed: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("commit config failed: {e}"))?;
    Ok(())
}

fn current_socks_proxy() -> Option<String> {
    config_state()
        .lock()
        .ok()
        .and_then(|c| c.socks_proxy.clone())
}

#[allow(dead_code)]


fn http_client() -> Result<reqwest::Client, String> {
    let mut cache = HTTP_CLIENT_CACHE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .map_err(|_| "http client cache lock poisoned".to_string())?;
    let proxy = current_socks_proxy()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some((cached_proxy, client)) = cache.as_ref() {
        if cached_proxy == &proxy {
            return Ok(client.clone());
        }
    }

    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(12))
        .pool_idle_timeout(Duration::from_secs(20))
        .tcp_keepalive(Duration::from_secs(15))
        .pool_max_idle_per_host(8);
    if let Some(p) = &proxy {
        builder =
            builder.proxy(reqwest::Proxy::all(p).map_err(|e| format!("invalid proxy url: {e}"))?);
    }
    let client = builder
        .build()
        .map_err(|e| format!("create http client failed: {e}"))?;
    *cache = Some((proxy, client.clone()));
    Ok(client)
}

fn reset_http_client() {
    if let Some(lock) = HTTP_CLIENT_CACHE.get() {
        if let Ok(mut cache) = lock.lock() {
            *cache = None;
        }
    }
}

fn extract_build_tag(version: &str) -> Option<String> {
    let trimmed = version.trim();
    let (_, suffix) = trimmed.split_once('+')?;
    let suffix = suffix.trim();
    if suffix.is_empty() {
        None
    } else {
        Some(suffix.to_string())
    }
}

fn parse_base_version(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let main = trimmed
        .split(|c| c == '+' || c == '-')
        .next()
        .unwrap_or("")
        .trim();
    let parts: Vec<&str> = main.split('.').collect();
    if parts.len() < 3 {
        return None;
    }
    let major = parts[0].parse().ok()?;
    let minor = parts[1].parse().ok()?;
    let patch = parts[2].parse().ok()?;
    Some((major, minor, patch))
}

fn parse_version_from_tag(tag: &str) -> Option<(u64, u64, u64)> {
    let trimmed = tag.trim().trim_start_matches('v');
    if trimmed.is_empty() {
        return None;
    }
    let mut buf = String::new();
    let mut dots = 0usize;
    for ch in trimmed.chars() {
        if ch.is_ascii_digit() {
            buf.push(ch);
            continue;
        }
        if ch == '.' {
            buf.push(ch);
            dots += 1;
            continue;
        }
        if !buf.is_empty() {
            break;
        }
    }
    if dots < 2 {
        return None;
    }
    parse_base_version(&buf)
}

fn pick_update_asset(assets: &[UpdateAssetInfo], os: &str) -> Option<UpdateAssetInfo> {
    let normalized_os = os.to_lowercase();
    let find_by_name = |name: &str| {
        assets
            .iter()
            .find(|a| a.name.eq_ignore_ascii_case(name))
            .cloned()
    };
    match normalized_os.as_str() {
        "windows" => find_by_name("jm-windows.zip"),
        "macos" => find_by_name("jm-macos.dmg"),
        "android" => assets.iter().find(|a| {
            let name = a.name.to_ascii_lowercase();
            name.starts_with("jm-android-v") && name.ends_with("-arm64.apk") && cfg!(target_arch = "aarch64")
        }).cloned().or_else(|| find_by_name("jm.apk")),
        "linux" => find_by_name("jm-linux.AppImage").or_else(|| find_by_name("jm-linux.deb")),
        _ => None,
    }
}

fn register_cookie_jar() -> Arc<reqwest::cookie::Jar> {
    REGISTER_COOKIE_JAR
        .get_or_init(|| Arc::new(reqwest::cookie::Jar::default()))
        .clone()
}

fn register_client() -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().cookie_provider(register_cookie_jar());
    if let Some(p) = current_socks_proxy() {
        if !p.trim().is_empty() {
            builder = builder
                .proxy(reqwest::Proxy::all(&p).map_err(|e| format!("invalid proxy url: {e}"))?);
        }
    }
    builder
        .build()
        .map_err(|e| format!("create http client failed: {e}"))
}

fn web_base_from_opt(web_base: Option<String>) -> String {
    if let Some(raw) = web_base {
        let trimmed = raw.trim();
        if !trimmed.is_empty()
            && (trimmed.starts_with("http://") || trimmed.starts_with("https://"))
        {
            return trimmed.trim_end_matches('/').to_string();
        }
    }
    std::env::var("JM_WEB_BASE").unwrap_or_else(|_| JM_WEB_BASE_DEFAULT.to_string())
}

fn parse_toastr_message(html: &str) -> (bool, String) {
    let find_msg = |needle: &str| -> Option<String> {
        let start = html.find(needle)? + needle.len();
        let tail = &html[start..];
        let end = tail.find("\")")?;
        Some(tail[..end].to_string())
    };

    if let Some(msg) = find_msg("toastr['success'](\"") {
        return (true, msg);
    }
    if let Some(msg) = find_msg("toastr['error'](\"") {
        return (false, msg);
    }
    (false, String::new())
}

fn scan_dir_bytes(path: &std::path::Path) -> (u64, u64, i64) {
    let mut files = 0u64;
    let mut bytes = 0u64;
    let mut newest_ms = 0i64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(v) => v,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if let Ok(meta) = entry.metadata() {
                if meta.is_dir() {
                    stack.push(p);
                } else if meta.is_file() {
                    if matches!(p.extension().and_then(|x| x.to_str()), Some("jpg" | "png" | "webp" | "gif")) && meta.len() > 0 { files += 1; }
                    bytes += meta.len();
                    if let Ok(modified) = meta.modified() {
                        if let Ok(ms) = modified.duration_since(std::time::UNIX_EPOCH) {
                            newest_ms = newest_ms.max(ms.as_millis() as i64);
                        }
                    }
                }
            }
        }
    }
    (files, bytes, newest_ms)
}

fn enforce_read_cache_limit(
    read_dir: &std::path::Path,
    max_bytes: u64,
    protect_aid: Option<&str>,
) -> Result<usize, String> {
    if max_bytes == 0 {
        return Ok(0);
    }
    let entries = match std::fs::read_dir(read_dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => {
            return Err(format!(
                "read cache directory {} failed: {e}",
                read_dir.display()
            ));
        }
    };
    let protected = protect_aid.map(sanitize_path_component);
    let mut total_bytes = 0u64;
    let mut candidates = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| format!("read cache entry failed: {e}"))?;
        let file_type = entry
            .file_type()
            .map_err(|e| format!("read cache entry type failed: {e}"))?;
        if !file_type.is_dir() {
            continue;
        }
        let path = entry.path();
        let (_, bytes, newest_ms) = scan_dir_bytes(&path);
        total_bytes += bytes;
        let name = entry.file_name();
        if !protected.as_deref().is_some_and(|aid| name == aid) {
            candidates.push((newest_ms, name, path, bytes));
        }
    }
    if total_bytes <= max_bytes {
        return Ok(0);
    }

    candidates.sort_unstable_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut evicted = 0;
    let mut first_error = None;
    for (_, _, path, bytes) in candidates {
        if total_bytes <= max_bytes {
            break;
        }
        match std::fs::remove_dir_all(&path) {
            Ok(()) => evicted += 1,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                first_error.get_or_insert_with(|| {
                    format!("remove cache directory {} failed: {e}", path.display())
                });
                continue;
            }
        }
        total_bytes -= bytes;
    }
    first_error.map_or(Ok(evicted), Err)
}

fn schedule_read_cache_trim(
    app: tauri::AppHandle,
    read_dir: std::path::PathBuf,
    aid: Option<String>,
) {
    let writes = READ_CACHE_WRITES_SINCE_TRIM.fetch_add(1, Ordering::Relaxed) + 1;
    let now_ms = now_unix_ms() as u64;
    let last_ms = READ_CACHE_LAST_TRIM_MS.load(Ordering::Relaxed);
    if writes < READ_CACHE_TRIM_WRITE_INTERVAL
        && now_ms.saturating_sub(last_ms) < READ_CACHE_TRIM_INTERVAL_MS
    {
        return;
    }
    if READ_CACHE_TRIM_IN_PROGRESS
        .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
        .is_err()
    {
        return;
    }
    READ_CACHE_LAST_TRIM_MS.store(now_ms, Ordering::Relaxed);
    READ_CACHE_WRITES_SINCE_TRIM.swap(0, Ordering::Relaxed);

    match api_config_get_read_cache_max_mb() {
        Ok(0) | Err(_) => {
            READ_CACHE_TRIM_IN_PROGRESS.store(false, Ordering::Release);
            return;
        }
        Ok(_) => {}
    }
    tauri::async_runtime::spawn_blocking(move || {
        let trim = || -> Result<(), String> {
            let _guard = READ_CACHE_CLEANUP_LOCK
                .lock()
                .map_err(|_| "read cache cleanup lock poisoned".to_string())?;
            // The setting may have changed while the worker was waiting for the lock.
            let max_bytes = api_config_get_read_cache_max_mb()?.saturating_mul(BYTES_PER_MIB);
            let result = enforce_read_cache_limit(&read_dir, max_bytes, aid.as_deref());
            if !matches!(result, Ok(0)) {
                let _ = update_read_cache_stats(app);
            }
            result.map(|_| ())
        };
        if let Err(e) = trim() {
            logl!("[tauri][read-cache] trim failed: {e}");
        }
        READ_CACHE_TRIM_IN_PROGRESS.store(false, Ordering::Release);
    });
}

fn now_unix_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn read_offline_meta_path<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    aid: &str,
) -> Result<std::path::PathBuf, String> {
    let trimmed = aid.trim();
    if trimmed.is_empty() {
        return Err("aid is empty".to_string());
    }
    let base = resolve_read_cache_dir(app)?;
    Ok(base
        .join("read")
        .join(sanitize_path_component(trimmed))
        .join("offline-meta.json"))
}

fn load_read_offline_meta<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    aid: &str,
) -> Result<Option<ReadOfflineCacheMeta>, String> {
    let path = read_offline_meta_path(app, aid)?;
    if !path.exists() {
        return Ok(None);
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("read offline cache meta failed: {e}"))?;
    let meta = serde_json::from_slice::<ReadOfflineCacheMeta>(&bytes)
        .map_err(|e| format!("decode offline cache meta failed: {e}"))?;
    Ok(Some(meta))
}

fn save_read_offline_meta<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    aid: &str,
    meta: &ReadOfflineCacheMeta,
) -> Result<(), String> {
    let path = read_offline_meta_path(app, aid)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("mkdir offline cache meta failed: {e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    let bytes =
        serde_json::to_vec(meta).map_err(|e| format!("encode offline cache meta failed: {e}"))?;
    std::fs::write(&tmp, bytes).map_err(|e| format!("write offline cache meta failed: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("commit offline cache meta failed: {e}"))?;
    Ok(())
}

fn update_read_cache_stats(app: tauri::AppHandle) -> Result<(), String> {
    let base = resolve_read_cache_dir(&app)?;
    refresh_read_cache_stats(&base.join("read"), &resolve_data_dir()?)
}

fn refresh_read_cache_stats(
    read_dir: &std::path::Path,
    data_dir: &std::path::Path,
) -> Result<(), String> {
    let started = Instant::now();
    let _guard = READ_CACHE_STATS_LOCK
        .lock()
        .map_err(|_| "read cache stats lock poisoned".to_string())?;
    let mut total_files = 0u64;
    let mut total_bytes = 0u64;
    let mut total_comics = 0u64;
    let updated_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| format!("system time error: {e}"))?
        .as_millis() as i64;

    let mut per_comic: Vec<ReadCacheComicStats> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(read_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let aid = entry.file_name().to_string_lossy().to_string();
            let (files, bytes, newest_ms) = scan_dir_bytes(&path);
            if files == 0 {
                continue;
            }
            total_comics += 1;
            total_files += files;
            total_bytes += bytes;
            per_comic.push(ReadCacheComicStats {
                aid,
                files,
                bytes,
                updated_at,
                newest_ms,
            });
        }
    }

    let summary = ReadCacheStats {
        total_bytes,
        total_files,
        total_comics,
        updated_at,
        elapsed_ms: started.elapsed().as_millis() as u64,
    };

    let db = sled::open(data_dir.join("cache-stats.sled"))
        .map_err(|e| format!("open cache stats db failed: {e}"))?;
    let summary_tree = db
        .open_tree("read_cache_summary")
        .map_err(|e| format!("open cache summary tree failed: {e}"))?;
    let comics_tree = db
        .open_tree("read_cache_comics")
        .map_err(|e| format!("open cache comics tree failed: {e}"))?;
    comics_tree
        .clear()
        .map_err(|e| format!("clear cache comics tree failed: {e}"))?;

    summary_tree
        .insert(
            "summary",
            serde_json::to_vec(&summary).map_err(|e| format!("encode summary failed: {e}"))?,
        )
        .map_err(|e| format!("write summary failed: {e}"))?;

    for item in per_comic {
        let key = item.aid.as_bytes();
        let val =
            serde_json::to_vec(&item).map_err(|e| format!("encode comic stat failed: {e}"))?;
        comics_tree
            .insert(key, val)
            .map_err(|e| format!("write comic stat failed: {e}"))?;
    }

    db.flush()
        .map_err(|e| format!("flush cache stats db failed: {e}"))?;
    Ok(())
}

fn normalize_verify_url(input: &str, base_override: Option<String>) -> String {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let base = web_base_from_opt(base_override);
    let base_host = base
        .split("://")
        .nth(1)
        .and_then(|s| s.split('/').next())
        .unwrap_or("");
    if base_host.is_empty() {
        return trimmed.to_string();
    }

    if let Some(host) = trimmed
        .split("://")
        .nth(1)
        .and_then(|s| s.split('/').next())
    {
        if !host.is_empty() && host != base_host {
            return trimmed.replace(host, base_host);
        }
    }
    trimmed.to_string()
}

fn log_line(level: LogLevel, file: &str, line: u32, msg: std::fmt::Arguments<'_>) {
    if level < current_log_level() {
        return;
    }

    if cfg!(debug_assertions) || std::env::var("JM_LOG_STDERR").ok().as_deref() == Some("1") {
        eprintln!("{} {file}:{line} {msg}", level.as_str());
    }

    if cfg!(debug_assertions) {
        return;
    }

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);

    if let Some(m) = get_log_writer() {
        if let Ok(mut log) = m.lock() {
            let _ = writeln!(
                log.writer,
                "{now_ms} {} {file}:{line} {msg}",
                level.as_str()
            );
            // Reduce overhead: flush every 50 lines.
            let n = LOG_LINE_COUNT.fetch_add(1, Ordering::Relaxed) + 1;
            if n % 50 == 0 {
                let _ = log.writer.flush();
                let _ = maybe_rotate_log_writer(&mut log);
            }
        }
    }
}

#[tauri::command]
async fn api_config_get() -> Result<PublicAppConfig, String> {
    let cfg = config_state()
        .lock()
        .map_err(|_| "config lock poisoned".to_string())?
        .clone();
    Ok(PublicAppConfig {
        api_base_selected: cfg.api_base_selected,
        socks_proxy: cfg.socks_proxy,
    })
}

#[tauri::command]
fn api_config_get_read_cache_max_mb() -> Result<u64, String> {
    let cfg = config_state()
        .lock()
        .map_err(|_| "config lock poisoned".to_string())?;
    Ok(cfg.read_cache_max_mb)
}

#[tauri::command]
fn api_config_set_read_cache_max_mb(
    app: tauri::AppHandle,
    max_mb: u64,
) -> Result<ReadCacheStats, String> {
    let _guard = READ_CACHE_CLEANUP_LOCK
        .lock()
        .map_err(|_| "read cache cleanup lock poisoned".to_string())?;
    {
        let mut cfg = config_state()
            .lock()
            .map_err(|_| "config lock poisoned".to_string())?;
        let mut updated = cfg.clone();
        updated.read_cache_max_mb = max_mb;
        save_config_to_disk(&updated)?;
        *cfg = updated;
    }
    let eviction = if max_mb > 0 {
        let read_dir = resolve_read_cache_dir(&app)?.join("read");
        enforce_read_cache_limit(&read_dir, max_mb.saturating_mul(BYTES_PER_MIB), None)
    } else {
        Ok(0)
    };
    let stats = update_read_cache_stats(app);
    eviction?;
    stats?;
    api_read_cache_stats()
}

#[tauri::command]
async fn api_config_set_socks_proxy(proxy: Option<String>) -> Result<(), String> {
    let proxy = proxy.and_then(|s| {
        let t = s.trim().to_string();
        if t.is_empty() {
            None
        } else {
            Some(t)
        }
    });

    if let Some(p) = &proxy {
        reqwest::Proxy::all(p).map_err(|e| format!("invalid proxy url: {e}"))?;
    }

    {
        let mut cfg = config_state()
            .lock()
            .map_err(|_| "config lock poisoned".to_string())?;
        cfg.socks_proxy = proxy;
        save_config_to_disk(&cfg)?;
        route_health::reset();
    }
    reset_http_client();
    Ok(())
}

#[tauri::command]
async fn api_session_clear() -> Result<(), String> {
    let mut cfg = config_state()
        .lock()
        .map_err(|_| "config lock poisoned".to_string())?;
    cfg.session_cookies.clear();
    save_config_to_disk(&cfg)?;
    Ok(())
}

#[tauri::command]
async fn app_update_check(app: tauri::AppHandle) -> Result<UpdateCheckInfo, String> {
    let current_version = app.package_info().version.to_string();
    let current_tag = extract_build_tag(&current_version);
    let is_release = current_tag
        .as_deref()
        .map(|t| t.starts_with("jm-"))
        .unwrap_or_else(|| !current_version.contains(['+', '-']));
    let client = http_client()?;
    let resp = client
        .get("https://api.github.com/repos/xiamocanyue/JM-Android/releases/latest")
        .header(reqwest::header::USER_AGENT, "jm-tauri")
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("fetch release failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("release http status {}", status.as_u16()));
    }
    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("parse release json failed: {e}"))?;
    let latest_tag = json
        .get("tag_name")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let release_url = json
        .get("html_url")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let notes = json
        .get("body")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let assets = json
        .get("assets")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let name = item.get("name")?.as_str()?.to_string();
                    let url = item.get("browser_download_url")?.as_str()?.to_string();
                    let size = item.get("size")?.as_u64().unwrap_or(0);
                    Some(UpdateAssetInfo { name, url, size })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let asset = pick_update_asset(&assets, std::env::consts::OS);

    let mut has_update = false;
    let mut compare_mode = None;
    if let Some(latest) = latest_tag.as_deref() {
        if is_release && current_tag.is_some() {
            has_update = current_tag.as_deref().map(|t| t != latest).unwrap_or(true);
            compare_mode = Some("tag".to_string());
        } else if let (Some(cur), Some(lat)) = (
            parse_base_version(&current_version),
            parse_version_from_tag(latest),
        ) {
            has_update = lat > cur;
            compare_mode = Some("version".to_string());
        } else {
            has_update = false;
            compare_mode = Some("unknown".to_string());
        }
    }

    Ok(UpdateCheckInfo {
        current_version,
        current_tag,
        latest_tag,
        release_url,
        notes,
        has_update,
        asset,
        is_dev: !is_release,
        compare_mode,
    })
}

#[tauri::command]
async fn app_update_download(
    app: tauri::AppHandle,
    url: String,
    name: Option<String>,
) -> Result<UpdateDownloadInfo, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("download url is empty".to_string());
    }
    if !trimmed.starts_with("https://github.com/xiamocanyue/JM-Android/releases/download/") {
        return Err("unsupported download url".to_string());
    }
    let download_url = trimmed.to_string();

    let raw_name = name
        .and_then(|n| {
            let t = n.trim().to_string();
            if t.is_empty() {
                None
            } else {
                Some(t)
            }
        })
        .or_else(|| trimmed.rsplit('/').next().map(|s| s.to_string()))
        .unwrap_or_else(|| "update.bin".to_string());
    let safe_name = sanitize_path_component(&raw_name);

    let base_dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|e| format!("resolve download dir failed: {e}"))?;
    let target_dir = base_dir.join("jm-updates");
    std::fs::create_dir_all(&target_dir).map_err(|e| format!("mkdir failed: {e}"))?;
    let dest = target_dir.join(&safe_name);

    let client = http_client()?;
    let mut resp = client
        .get(trimmed)
        .header(reqwest::header::USER_AGENT, "jm-tauri")
        .send()
        .await
        .map_err(|e| format!("download failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("download http status {}", status.as_u16()));
    }
    let total_bytes = resp.content_length();

    let _ = app.emit(
        UPDATE_DOWNLOAD_PROGRESS_EVENT,
        UpdateDownloadProgressEvent {
            url: download_url.clone(),
            downloaded_bytes: 0,
            total_bytes,
            percent: Some(0),
        },
    );

    let mut file = std::fs::File::create(&dest).map_err(|e| format!("create file failed: {e}"))?;
    let mut downloaded_bytes: u64 = 0;
    let mut last_percent: Option<u8> = Some(0);
    let mut last_emit_at = Instant::now();

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("read update chunk failed: {e}"))?
    {
        file.write_all(&chunk)
            .map_err(|e| format!("write update failed: {e}"))?;
        downloaded_bytes = downloaded_bytes.saturating_add(chunk.len() as u64);

        let percent = total_bytes.and_then(|total| {
            if total > 0 {
                Some(((downloaded_bytes.saturating_mul(100) / total).min(100)) as u8)
            } else {
                None
            }
        });

        let should_emit =
            percent != last_percent || last_emit_at.elapsed() >= Duration::from_millis(150);
        if should_emit {
            let _ = app.emit(
                UPDATE_DOWNLOAD_PROGRESS_EVENT,
                UpdateDownloadProgressEvent {
                    url: download_url.clone(),
                    downloaded_bytes,
                    total_bytes,
                    percent,
                },
            );
            last_percent = percent;
            last_emit_at = Instant::now();
        }
    }

    let _ = app.emit(
        UPDATE_DOWNLOAD_PROGRESS_EVENT,
        UpdateDownloadProgressEvent {
            url: download_url,
            downloaded_bytes,
            total_bytes,
            percent: Some(100),
        },
    );

    Ok(UpdateDownloadInfo {
        path: dest.to_string_lossy().to_string(),
        name: safe_name,
    })
}

#[tauri::command]
async fn api_read_progress_upsert(uid: String, entry: ReadProgressEntry) -> Result<(), String> {
    let _guard = PROGRESS_WRITE_LOCK.lock().map_err(|e| e.to_string())?;
    let tree = read_progress_tree(&uid)?;
    let key = entry.aid.as_bytes();
    if let Some(bytes) = tree.get(key).map_err(|e| e.to_string())? {
        if let Ok(old) = serde_json::from_slice::<ReadProgressEntry>(&bytes) {
            if old.updated_at > entry.updated_at { return Ok(()); }
        }
    }
    let val =
        serde_json::to_vec(&entry).map_err(|e| format!("encode read progress failed: {e}"))?;
    tree.insert(key, val)
        .map_err(|e| format!("write read progress failed: {e}"))?;
    let _ = tree.flush();
    Ok(())
}

#[tauri::command]
async fn api_read_progress_clear(uid: String, aid: String) -> Result<(), String> {
    let _guard = PROGRESS_WRITE_LOCK.lock().map_err(|e| e.to_string())?;
    let tree = read_progress_tree(&uid)?;
    tree.remove(aid.as_bytes())
        .map_err(|e| format!("delete read progress failed: {e}"))?;
    let _ = tree.flush();
    Ok(())
}

#[tauri::command]
async fn api_read_progress_list(uid: String) -> Result<Vec<ReadProgressEntry>, String> {
    let _guard = PROGRESS_WRITE_LOCK.lock().map_err(|e| e.to_string())?;
    let tree = read_progress_tree(&uid)?;
    let mut out = Vec::new();
    for item in tree.iter() {
        let (_, val) = item.map_err(|e| format!("sled iter failed: {e}"))?;
        if let Ok(entry) = serde_json::from_slice::<ReadProgressEntry>(&val) {
            out.push(entry);
        }
    }
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(out)
}

#[tauri::command]
async fn api_read_progress_replace(uid: String, entries: Vec<ReadProgressEntry>) -> Result<(), String> {
    let _guard = PROGRESS_WRITE_LOCK.lock().map_err(|e| e.to_string())?;
    let tree = read_progress_tree(&uid)?;
    let mut batch = sled::Batch::default();
    for item in tree.iter().keys() {
        batch.remove(item.map_err(|e| e.to_string())?);
    }
    for entry in entries {
        batch.insert(entry.aid.as_bytes(), serde_json::to_vec(&entry).map_err(|e| e.to_string())?);
    }
    tree.apply_batch(batch).map_err(|e| e.to_string())?;
    tree.flush().map_err(|e| e.to_string())?;
    Ok(())
}

// Use only cached images. A missing or invalid cover must never prevent a backup.
fn backup_thumbnail(path: &std::path::Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    if bytes.len() > 6 * 1024 * 1024 { return None; }
    let (width, height) = image::ImageReader::new(std::io::Cursor::new(&bytes))
        .with_guessed_format().ok()?.into_dimensions().ok()?;
    if width.saturating_mul(height) > 8_000_000 { return None; }
    let cover = image::load_from_memory(&bytes).ok()?.thumbnail(84, 112).to_rgb8();
    let mut thumb = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut thumb, 70)
        .encode_image(&cover).ok()?;
    Some(base64::engine::general_purpose::STANDARD.encode(thumb))
}

fn append_cached_thumbnails(extra_json: String, dir: &std::path::Path) -> Result<String, String> {
    let mut data: serde_json::Value = serde_json::from_str(&extra_json).map_err(|e| e.to_string())?;
    let Some(rows) = data["progress"].as_array() else { return Ok(extra_json) };
    let mut thumbs = data["thumbnails"].as_object().cloned().unwrap_or_default();
    let mut budget = (32 * 1024 * 1024usize).saturating_sub(extra_json.len()).min(6 * 1024 * 1024);
    for row in rows.iter().take(1500) {
        if budget < 16384 { break; }
        let (Some(aid), Some(url)) = (row["aid"].as_str(), row["coverUrl"].as_str()) else { continue };
        if thumbs.contains_key(aid) { continue; }
        let path = dir.join(format!("{}.jpg", md5_hex(url)));
        if let Some(thumb) = backup_thumbnail(&path) {
            budget = budget.saturating_sub(thumb.len() + aid.len() + 16);
            thumbs.insert(aid.to_string(), serde_json::Value::String(thumb));
        }
    }
    if thumbs.is_empty() { return Ok(extra_json) }
    data["thumbnails"] = serde_json::Value::Object(thumbs);
    serde_json::to_string(&data).map_err(|e| e.to_string())
}

#[tauri::command]
async fn api_read_progress_export(app: tauri::AppHandle, extra_json: String) -> Result<ExportResult, String> {
    let extra_json = match resolve_read_cache_dir(&app) {
        Ok(base) => append_cached_thumbnails(extra_json, &base.join(COVER_CACHE_SUBDIR))?,
        Err(_) => extra_json,
    };
    let data = resolve_data_dir()?;
    let _guard = READ_PROGRESS_BACKUP_LOCK.lock().map_err(|e| e.to_string())?;
    let path = data.join(format!("read-progress-export-{}.zip", now_unix_ms()));
    if extra_json.len() > 32 * 1024 * 1024 { return Err("备份数据过大".into()); }
    // Portable account-scoped snapshot. Do not include other users' sled trees.
    write_read_progress_zip(&path, None, Some(&extra_json))?;
    let result = preview_archive(&path, &data)?;
    if result.extra_json.as_deref() != Some(extra_json.as_str()) { return Err("备份校验失败".into()); }
    Ok(ExportResult { path: path.to_string_lossy().into_owned() })
}

#[derive(Serialize)]
#[serde(rename_all="camelCase")]
struct ArchivePreview {
    extra_json: Option<String>,
    legacy_progress: Option<Vec<ReadProgressEntry>>,
}

fn preview_archive(path: &std::path::Path, data: &std::path::Path) -> Result<ArchivePreview, String> {
    let archive = zip::ZipArchive::new(std::fs::File::open(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let dir = data.join("read-progress.preview");
    if dir.exists() { std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?; }
    std::fs::create_dir(&dir).map_err(|e| e.to_string())?;
    let _cleanup = ExportGuard(Some(dir.clone()));
    let result = extract_read_progress_zip(archive, &dir)?;
    let legacy_progress = if result.has_progress_db {
        let db = sled::open(&dir).map_err(|e| e.to_string())?;
        if !db.tree_names().iter().any(|n| n.as_ref() == b"read_progress") { return Err("未找到旧版阅读进度表".into()); }
        let tree = db.open_tree("read_progress").map_err(|e| e.to_string())?;
        let mut rows = Vec::new();
        for item in tree.iter().values() {
            let bytes = item.map_err(|e| e.to_string())?;
            rows.push(serde_json::from_slice(&bytes).map_err(|e| e.to_string())?);
        }
        Some(rows)
    } else { None };
    Ok(ArchivePreview { extra_json: result.extra_json, legacy_progress })
}

#[tauri::command]
async fn api_read_progress_import(path: String) -> Result<ArchivePreview, String> {
    let _guard = READ_PROGRESS_BACKUP_LOCK.lock().map_err(|e| e.to_string())?;
    preview_archive(std::path::Path::new(path.trim()), &resolve_data_dir()?)
}

#[tauri::command]
async fn api_proxy_check(proxy: Option<String>) -> Result<String, String> {
    let proxy = proxy
        .and_then(|s| {
            let t = s.trim().to_string();
            if t.is_empty() {
                None
            } else {
                Some(t)
            }
        })
        .or_else(current_socks_proxy);

    let Some(proxy) = proxy else {
        return Err("未配置SOCKS代理".to_string());
    };

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .proxy(reqwest::Proxy::all(&proxy).map_err(|e| format!("invalid proxy url: {e}"))?)
        .build()
        .map_err(|e| format!("create http client failed: {e}"))?;

    let probe_url = current_api_base().unwrap_or_else(|| JM_API_BASE_DEFAULT.to_string());
    let resp = client
        .get(&probe_url)
        .send()
        .await
        .map_err(|e| format!("proxy request failed: {e}"))?;

    let status = resp.status();
    if status.is_success() || status.is_redirection() {
        Ok(format!("代理连接成功（HTTP {}）", status.as_u16()))
    } else {
        Err(format!("代理连接失败（HTTP {}）", status.as_u16()))
    }
}

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

fn md5_hex(input: &str) -> String {
    format!("{:x}", md5::compute(input.as_bytes()))
}

fn de_i64<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: Deserializer<'de>,
{
    let v = serde_json::Value::deserialize(deserializer)?;
    match v {
        serde_json::Value::Number(n) => n
            .as_i64()
            .ok_or_else(|| serde::de::Error::custom("number out of range for i64")),
        serde_json::Value::String(s) => s
            .parse::<i64>()
            .map_err(|_| serde::de::Error::custom("invalid i64 string")),
        serde_json::Value::Null => Err(serde::de::Error::custom("null where i64 expected")),
        other => Err(serde::de::Error::custom(format!(
            "invalid type for i64: {other}"
        ))),
    }
}

fn de_i64_default<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: Deserializer<'de>,
{
    let v = serde_json::Value::deserialize(deserializer)?;
    match v {
        serde_json::Value::Null => Ok(0),
        serde_json::Value::Number(n) => n
            .as_i64()
            .ok_or_else(|| serde::de::Error::custom("number out of range for i64")),
        serde_json::Value::String(s) => s
            .parse::<i64>()
            .map_err(|_| serde::de::Error::custom("invalid i64 string")),
        other => Err(serde::de::Error::custom(format!(
            "invalid type for i64: {other}"
        ))),
    }
}

fn unpad_like_python(mut data: Vec<u8>) -> Vec<u8> {
    if data.is_empty() {
        return data;
    }
    let pad = *data.last().unwrap() as usize;
    let new_len = data.len().saturating_sub(pad);
    data.truncate(new_len);
    data
}

fn preview_bytes_hex(bytes: &[u8], limit: usize) -> String {
    let mut out = String::new();
    let n = bytes.len().min(limit);
    for (i, b) in bytes[..n].iter().enumerate() {
        if i > 0 {
            out.push(' ');
        }
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn looks_like_json_utf8(s: &str) -> bool {
    let trimmed = s.trim_start_matches(['\u{0000}', ' ', '\n', '\r', '\t']);
    trimmed.starts_with('{') || trimmed.starts_with('[')
}

fn decode_resp_data(data_b64: &str, ts: i64) -> Result<String, String> {
    let debug = std::env::var("JM_DEBUG_LOGIN").ok().as_deref() == Some("1");

    let secret =
        std::env::var("JM_APP_DATA_SECRET").unwrap_or_else(|_| JM_APP_DATA_SECRET_DEFAULT.into());

    let key = md5_hex(&format!("{ts}{secret}")).into_bytes(); // jmcomic: md5hex(...).encode('utf-8')

    let mut ciphertext = base64::engine::general_purpose::STANDARD
        .decode(data_b64)
        .map_err(|e| format!("base64 decode failed: {e}"))?;

    type Aes256EcbDec = ecb::Decryptor<Aes256>;
    let cipher =
        Aes256EcbDec::new_from_slice(&key).map_err(|e| format!("cipher init failed: {e}"))?;

    let decrypted_padded = cipher
        .decrypt_padded_mut::<NoPadding>(&mut ciphertext)
        .map_err(|e| format!("decrypt failed: {e}"))?
        .to_vec();

    let decrypted = unpad_like_python(decrypted_padded);
    if debug {
        logl!(
            "[tauri][login][decrypt] secret={:?} key_len={} decrypted_len={} hex_preview={}",
            secret,
            key.len(),
            decrypted.len(),
            preview_bytes_hex(&decrypted, 32)
        );
    }

    let s = String::from_utf8(decrypted).map_err(|e| format!("utf8 decode failed: {e}"))?;
    if !looks_like_json_utf8(&s) {
        return Err("decoded text is not json-like".into());
    }
    Ok(s)
}

fn cookie_header(cookies: &HashMap<String, String>) -> String {
    cookies
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("; ")
}

fn normalize_api_base(input: &str) -> Option<String> {
    let raw = input.trim();
    if raw.is_empty() {
        return None;
    }
    let with_scheme = if raw.starts_with("http://") || raw.starts_with("https://") {
        raw.to_string()
    } else {
        format!("https://{raw}")
    };
    Some(with_scheme.trim_end_matches('/').to_string())
}

fn normalize_api_base_root(input: &str) -> Option<String> {
    let normalized = normalize_api_base(input)?;
    if let Some(pos) = normalized.find("://") {
        let rest = &normalized[(pos + 3)..];
        if let Some(slash) = rest.find('/') {
            let prefix = &normalized[..pos];
            let host = &rest[..slash];
            return Some(format!("{prefix}://{host}"));
        }
    }
    Some(normalized)
}

fn parse_api_domain_list(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in text.lines() {
        for token in line.split(|c: char| c == ',' || c.is_whitespace()) {
            if let Some(v) = normalize_api_base_root(token) {
                if !out.contains(&v) {
                    out.push(v);
                }
            }
        }
    }
    out
}

fn parse_api_domain_payload(payload: &str) -> Vec<String> {
    let value: serde_json::Value = match serde_json::from_str(payload) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let Some(server) = value.get("Server") else {
        return Vec::new();
    };
    if let Some(list) = server.as_array() {
        let mut out = Vec::new();
        for item in list {
            if let Some(s) = item.as_str() {
                if let Some(v) = normalize_api_base_root(s) {
                    if !out.contains(&v) {
                        out.push(v);
                    }
                }
            }
        }
        return out;
    }
    if let Some(s) = server.as_str() {
        return parse_api_domain_list(s);
    }
    Vec::new()
}

fn strip_leading_non_ascii(text: &str) -> &str {
    for (pos, ch) in text.char_indices() {
        if ch.is_ascii() {
            return &text[pos..];
        }
    }
    text
}

fn decode_domain_server_payload(data_b64: &str) -> Result<String, String> {
    let key = md5_hex(JM_API_DOMAIN_SERVER_SECRET).into_bytes();
    let mut trimmed = data_b64.trim().to_string();
    let pad = trimmed.len() % 4;
    if pad != 0 {
        trimmed.push_str(&"=".repeat(4 - pad));
    }
    let mut ciphertext = base64::engine::general_purpose::STANDARD
        .decode(trimmed.as_bytes())
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(trimmed.as_bytes()))
        .map_err(|e| format!("base64 decode failed: {e}"))?;

    type Aes256EcbDec = ecb::Decryptor<Aes256>;
    let cipher =
        Aes256EcbDec::new_from_slice(&key).map_err(|e| format!("cipher init failed: {e}"))?;

    let decrypted_padded = cipher
        .decrypt_padded_mut::<NoPadding>(&mut ciphertext)
        .map_err(|e| format!("decrypt failed: {e}"))?
        .to_vec();

    let decrypted = unpad_like_python(decrypted_padded);
    String::from_utf8(decrypted).map_err(|e| format!("utf8 decode failed: {e}"))
}

fn load_api_base_list() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let add = |out: &mut Vec<String>, s: &str| {
        if let Some(v) = normalize_api_base_root(s) {
            if !out.contains(&v) {
                out.push(v);
            }
        }
    };

    for item in load_api_domain_cache() {
        add(&mut out, &item);
    }

    if let Ok(cfg) = config_state().lock() {
        for item in &cfg.api_base_list {
            add(&mut out, item);
        }
    }

    if let Ok(list) = std::env::var("JM_API_BASE_LIST") {
        for item in list.split(|c: char| c == ',' || c.is_whitespace()) {
            add(&mut out, item);
        }
    }

    if out.is_empty() {
        if let Ok(single) = std::env::var("JM_API_BASE") {
            add(&mut out, &single);
        }
    }

    if out.is_empty() {
        for item in JM_API_BASE_LIST_DEFAULT {
            add(&mut out, item);
        }
    }

    if out.is_empty() {
        add(&mut out, JM_API_BASE_DEFAULT);
    }

    out
}

fn api_bases_state() -> &'static Mutex<Vec<String>> {
    JM_API_BASES.get_or_init(|| {
        let list = load_api_base_list();
        if let Ok(cfg) = config_state().lock() {
            if let Some(sel) = &cfg.api_base_selected {
                if let Some(idx) = list.iter().position(|b| b == sel) {
                    JM_API_BASE_INDEX.store(idx, Ordering::Relaxed);
                }
            }
        }
        Mutex::new(list)
    })
}

fn get_api_bases() -> Vec<String> {
    api_bases_state()
        .lock()
        .map(|v| v.clone())
        .unwrap_or_default()
}

fn set_api_bases(bases: &mut Vec<String>, list: Vec<String>) {
    let selected = config_state()
        .lock()
        .ok()
        .and_then(|c| c.api_base_selected.clone());
    let prev = bases.get(JM_API_BASE_INDEX.load(Ordering::Relaxed));
    let next_idx = selected
        .as_ref()
        .or(prev)
        .and_then(|target| list.iter().position(|base| base == target))
        .unwrap_or(0);
    *bases = list;
    JM_API_BASE_INDEX.store(next_idx, Ordering::Relaxed);
}

#[allow(dead_code)]
fn update_api_base_list(list: Vec<String>) -> Result<(), String> {
    if list.is_empty() {
        return Ok(());
    }
    {
        let mut cfg = config_state()
            .lock()
            .map_err(|_| "config lock poisoned".to_string())?;
        cfg.api_base_list = list.clone();
        save_config_to_disk(&cfg)?;
    }
    if let Ok(mut bases) = api_bases_state().lock() {
        set_api_bases(&mut bases, list);
    }
    Ok(())
}

fn update_api_domain_cache(list: Vec<String>) -> Result<(), String> {
    if list.is_empty() {
        return Ok(());
    }
    {
        let mut bases = api_bases_state()
            .lock()
            .map_err(|_| "api domain cache lock poisoned".to_string())?;
        save_api_domain_cache(&list)?;
        set_api_bases(&mut bases, list);
    }
    reset_http_client();
    Ok(())
}

fn api_base_candidates() -> Vec<String> {
    let mut bases = get_api_bases();
    if bases.is_empty() { return bases; }
    let start = JM_API_BASE_INDEX.load(Ordering::Relaxed) % bases.len();
    bases.rotate_left(start);
    let selected = config_state().lock().ok().and_then(|cfg| cfg.api_base_selected.clone());
    route_health::sort(&mut bases, selected.as_deref());
    bases
}

fn remember_api_base(base: &str) {
    // The domain list can change while a request is in flight.
    if let Ok(bases) = api_bases_state().lock() {
        if let Some(idx) = bases.iter().position(|candidate| candidate == base) {
            JM_API_BASE_INDEX.store(idx, Ordering::Relaxed);
        }
    }
}

fn current_api_base() -> Option<String> {
    api_base_candidates().into_iter().next()
}

fn should_retry_status(status: reqwest::StatusCode) -> bool {
    let code = status.as_u16();
    matches!(code, 403 | 500 | 502 | 503 | 504 | 520 | 524) || status.is_server_error()
}

fn should_retry_error(err: &reqwest::Error) -> bool {
    err.is_timeout() || err.is_connect() || err.is_request() || err.is_body()
}

fn format_reqwest_error(err: &reqwest::Error) -> String {
    let mut message = err.to_string();
    let mut source = err.source();
    while let Some(cause) = source {
        message.push_str(&format!(": {cause}"));
        source = cause.source();
    }
    message
}

fn should_retry_body(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("404 not found")
        || lower.contains("apache server")
        || lower.contains("cloudflare")
}

#[tauri::command]
fn api_api_base_current() -> Result<String, String> {
    current_api_base().ok_or_else(|| "api base unavailable".to_string())
}

#[tauri::command]
fn api_api_base_list() -> Result<Vec<String>, String> {
    Ok(get_api_bases())
}

#[tauri::command]
fn api_api_base_select(base: String) -> Result<String, String> {
    if base.is_empty() {
        {
            let mut cfg = config_state().lock().map_err(|_| "config lock poisoned".to_string())?;
            cfg.api_base_selected = None;
            save_config_to_disk(&cfg)?;
        }
        return api_api_base_current();
    }
    let normalized =
        normalize_api_base_root(&base).ok_or_else(|| "invalid api base".to_string())?;
    {
        let bases = api_bases_state()
            .lock()
            .map_err(|_| "api domain cache lock poisoned".to_string())?;
        let idx = bases
            .iter()
            .position(|b| b == &normalized)
            .ok_or_else(|| format!("api base not found: {normalized}"))?;
        let mut cfg = config_state()
            .lock()
            .map_err(|_| "config lock poisoned".to_string())?;
        cfg.api_base_selected = Some(normalized.clone());
        save_config_to_disk(&cfg)?;
        JM_API_BASE_INDEX.store(idx, Ordering::Relaxed);
    }

    reset_http_client();
    Ok(normalized)
}

#[tauri::command]
async fn api_api_base_latency() -> Result<Vec<ApiBaseLatency>, String> {
    let bases = get_api_bases();
    let client = http_client()?;
    let mut out = Vec::with_capacity(bases.len());
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| format!("system time error: {e}"))?
        .as_secs() as i64;
    let token_secret =
        std::env::var("JM_APP_TOKEN_SECRET").unwrap_or_else(|_| JM_APP_TOKEN_SECRET_DEFAULT.into());
    let token = md5_hex(&format!("{ts}{token_secret}"));
    let tokenparam = format!("{ts},{JM_HEADER_VER}");
    for base in bases {
        let url = format!("{}/latest/?page=0", base.trim_end_matches('/'));
        let started = Instant::now();
        let resp = tokio::time::timeout(
            Duration::from_secs(5),
            client
                .get(&url)
                .header("tokenparam", tokenparam.clone())
                .header("token", token.clone())
                .header(
                    "user-agent",
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 Edg/114.0.1823.43",
                )
                .header("accept-encoding", "identity")
                .header("version", JM_APP_VERSION)
                .send(),
        )
        .await;
        let mut ok = false;
        let mut status = None;
        match resp {
            Ok(Ok(r)) => {
                status = Some(r.status().as_u16());
                ok = r.status().is_success();
            }
            Ok(Err(_)) => {}
            Err(_) => {}
        }
        route_health::record(&base, started, ok);
        out.push(ApiBaseLatency {
            base,
            ms: started.elapsed().as_millis() as i64,
            ok,
            status,
        });
    }
    Ok(out)
}

fn parse_series_latest(series: &[serde_json::Value]) -> Option<(String, Option<String>)> {
    let mut items: Vec<(usize, Option<f64>, String, Option<String>)> = Vec::new();
    for (idx, item) in series.iter().enumerate() {
        let id = item
            .get("id")
            .map(|v| v.to_string().trim_matches('"').to_string())
            .unwrap_or_default();
        if id.is_empty() {
            continue;
        }
        let sort_raw = item.get("sort");
        let sort_str = sort_raw
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| sort_raw.and_then(|v| v.as_i64().map(|n| n.to_string())))
            .or_else(|| sort_raw.and_then(|v| v.as_f64().map(|n| n.to_string())));
        let sort_num = sort_raw
            .and_then(|v| v.as_f64())
            .or_else(|| sort_raw.and_then(|v| v.as_i64().map(|n| n as f64)))
            .or_else(|| sort_raw.and_then(|v| v.as_str().and_then(|s| s.parse::<f64>().ok())));
        items.push((idx, sort_num, id, sort_str));
    }
    if items.len() <= 1 {
        return None;
    }
    items.sort_by(|a, b| match (a.1, b.1) {
        (Some(sa), Some(sb)) => sa.partial_cmp(&sb).unwrap_or(std::cmp::Ordering::Equal),
        (Some(_), None) => std::cmp::Ordering::Greater,
        (None, Some(_)) => std::cmp::Ordering::Less,
        (None, None) => a.0.cmp(&b.0),
    });
    let last = items.pop()?;
    Some((last.2, last.3))
}

async fn fetch_api_domain_list() -> Result<Vec<String>, String> {
    let mut last_err: Option<String> = None;
    for url in JM_API_DOMAIN_SERVER_LIST {
        let client = http_client()?;
        logl!("[tauri][api] domain fetch start url={}", url);
        let resp = match client.get(*url).send().await {
            Ok(r) => r,
            Err(e) => {
                reset_http_client();
                let e = format_reqwest_error(&e);
                logl!("[tauri][api] domain fetch error url={} err={}", url, e);
                last_err = Some(format!("fetch failed: {e}"));
                continue;
            }
        };
        if !resp.status().is_success() {
            last_err = Some(format!("http status {} from {}", resp.status(), url));
            logl!(
                "[tauri][api] domain fetch status url={} status={}",
                url,
                resp.status()
            );
            continue;
        }
        let body = match resp.text().await {
            Ok(body) => body,
            Err(e) => {
                reset_http_client();
                let e = format_reqwest_error(&e);
                logl!("[tauri][api] domain fetch read error url={} err={}", url, e);
                last_err = Some(format!("read response body failed: {e}"));
                continue;
            }
        };
        let cleaned = strip_leading_non_ascii(&body);
        let mut list = Vec::new();
        match decode_domain_server_payload(cleaned) {
            Ok(decoded) => {
                list = parse_api_domain_payload(&decoded);
                if list.is_empty() {
                    let preview = decoded.chars().take(200).collect::<String>();
                    logl!("[tauri][api] domain decode payload empty: {}", preview);
                }
            }
            Err(e) => {
                let preview = cleaned.chars().take(200).collect::<String>();
                logl!(
                    "[tauri][api] domain decode failed: {} raw_preview={}",
                    e,
                    preview
                );
            }
        }
        if list.is_empty() {
            list = parse_api_domain_list(cleaned);
        }
        if !list.is_empty() {
            logl!(
                "[tauri][api] domain fetch success url={} count={}",
                url,
                list.len()
            );
            logl!("[tauri][api] domain fetch list: {}", list.join(", "));
            return Ok(list);
        }
        last_err = Some(format!("empty domain list from {}", url));
        logl!("[tauri][api] domain fetch empty url={}", url);
    }
    Err(last_err.unwrap_or_else(|| "api domain list unavailable".to_string()))
}

#[tauri::command]
async fn api_api_domain_fetch() -> Result<Vec<String>, String> {
    reset_http_client();
    let list = fetch_api_domain_list().await?;
    update_api_domain_cache(list.clone())?;
    Ok(list)
}

async fn maybe_refresh_domains_after_all_failed() -> bool {
    let now = now_unix_ms() as u64;
    let last = LAST_AUTO_DOMAIN_REFRESH_MS.load(Ordering::Relaxed);
    if now.saturating_sub(last) < AUTO_DOMAIN_REFRESH_COOLDOWN_MS
        || LAST_AUTO_DOMAIN_REFRESH_MS
            .compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_err()
    {
        return false;
    }

    reset_http_client();
    match fetch_api_domain_list().await {
        Ok(list) if !list.is_empty() => match update_api_domain_cache(list) {
            Ok(()) => true,
            Err(e) => {
                logl!("[tauri][api] auto domain cache update failed: {e}");
                false
            }
        },
        Ok(_) => false,
        Err(e) => {
            logl!("[tauri][api] auto domain refresh failed: {e}");
            false
        }
    }
}

fn is_auth_expired_api_error(api_code: i64, msg: &str) -> bool {
    if api_code == 401 {
        return true;
    }

    let lower = msg.to_ascii_lowercase();
    if lower.contains("login")
        && (lower.contains("required")
            || lower.contains("invalid")
            || lower.contains("expired")
            || lower.contains("please"))
    {
        return true;
    }
    if lower.contains("token") && (lower.contains("invalid") || lower.contains("expired")) {
        return true;
    }

    let compact = msg
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>();
    let has_login_word =
        compact.contains("登录") || compact.contains("登入") || compact.contains("登錄");
    has_login_word
        && (compact.contains("请先")
            || compact.contains("請先")
            || compact.contains("未")
            || compact.contains("无效")
            || compact.contains("無效")
            || compact.contains("失效")
            || compact.contains("过期")
            || compact.contains("過期"))
}

fn api_error(status: reqwest::StatusCode, api_code: i64, msg: impl AsRef<str>) -> String {
    let msg = msg.as_ref();
    let effective_status = if status.as_u16() == 401 || is_auth_expired_api_error(api_code, msg) {
        401
    } else {
        status.as_u16()
    };
    // The frontend treats structured 403 codes as expired sessions.
    if effective_status != 401 && (effective_status == 403 || api_code == 403) {
        return format!("HTTP {effective_status} (API {api_code}): {msg}");
    }
    format!(
        "HTTP_STATUS={};API_CODE={};{}",
        effective_status, api_code, msg
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    static HTTP_CLIENT_TEST_LOCK: Mutex<()> = Mutex::new(());

    struct TestCacheDir(std::path::PathBuf);

    impl TestCacheDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "jm-{label}-test-{}-{}",
                std::process::id(),
                now_unix_ms()
            ));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestCacheDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const TEST_USER_PREFS: &str = r#"{"followedAuthors":["作者"],"blockedTags":["标签"]}"#;

    #[test]
    fn portable_backup_preview_is_read_only_and_removes_staging() {
        let root = TestCacheDir::new("portable-preview");
        let archive = root.0.join("test.zip");
        let snapshot = r#"{"version":2,"uid":"10001","progress":[]}"#;
        write_read_progress_zip(&archive, None, Some(snapshot)).unwrap();
        let preview = preview_archive(&archive, &root.0).unwrap();
        assert_eq!(preview.extra_json.as_deref(), Some(snapshot));
        assert!(preview.legacy_progress.is_none());
        assert!(!root.0.join("read-progress.preview").exists());
        assert_eq!(std::fs::read_dir(&root.0).unwrap().count(), 1);
    }

    #[test]
    fn backup_embeds_only_existing_cached_covers() {
        let root = TestCacheDir::new("thumbnail");
        let url = "https://example.invalid/123_3x4.jpg";
        let path = root.0.join(format!("{}.jpg",md5_hex(url)));
        image::RgbImage::new(240,320).save(&path).unwrap();
        let input = serde_json::json!({"progress":[{"aid":"123","coverUrl":url},{"aid":"456","coverUrl":"missing"}]});
        let result = append_cached_thumbnails(input.to_string(), &root.0).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&result).unwrap();
        assert_eq!(parsed["progress"],input["progress"]);
        assert!(parsed["thumbnails"]["456"].is_null());
        let jpeg = base64::engine::general_purpose::STANDARD.decode(parsed["thumbnails"]["123"].as_str().unwrap()).unwrap();
        assert_eq!(image::load_from_memory(&jpeg).unwrap().width(),84);
    }

    #[test]
    fn cached_images_reject_truncated_files() {
        let root = TestCacheDir::new("truncated");
        for extension in ["jpg", "png", "gif", "webp"] {
            let file = root.0.join(format!("image.{extension}"));
            image::RgbImage::new(16, 16).save(&file).unwrap();
            let size = std::fs::metadata(&file).unwrap().len();
            assert_eq!(cached_image_size(&file), size);
            std::fs::OpenOptions::new().write(true).open(&file).unwrap().set_len(size - 2).unwrap();
            assert_eq!(cached_image_size(&file), 0, "{extension}");
        }
    }

    #[test]
    fn read_progress_zip_round_trip_restores_sled_and_user_prefs() {
        let source = TestCacheDir::new("progress-source");
        let destination = TestCacheDir::new("progress-destination");
        let db = sled::open(source.0.join("read-progress.sled")).unwrap();
        db.open_tree("read_progress")
            .unwrap()
            .insert(b"album", &b"page 7"[..])
            .unwrap();
        db.open_tree("comic_extra")
            .unwrap()
            .insert(b"album", &vec![7u8; 16_384][..])
            .unwrap();
        let zip_path = source.0.join("backup.zip");
        export_read_progress_zip(&zip_path, &source.0, Some(&db), Some(TEST_USER_PREFS)).unwrap();
        assert!(!source.0.join("read-progress.export.tmp").exists());

        let result = import_read_progress_zip(&zip_path, &destination.0).unwrap();
        assert_eq!(
            serde_json::to_value(&result).unwrap(),
            serde_json::json!({"extraJson": TEST_USER_PREFS, "hasProgressDb": true})
        );
        let imported = destination.0.join("read-progress.import");
        assert!(imported.join("db").is_file());
        assert!(!imported.join("read-progress.sled").exists());
        assert!(!imported.join(READ_PROGRESS_PREFS_FILE).exists());

        let restored_path = destination.0.join("read-progress.sled");
        std::fs::rename(imported, &restored_path).unwrap();
        let restored = sled::open(restored_path).unwrap();
        let tree = restored.open_tree("read_progress").unwrap();
        assert_eq!(tree.get(b"album").unwrap().unwrap().as_ref(), b"page 7");
        assert_eq!(restored.checksum().unwrap(), db.checksum().unwrap());
    }

    #[test]
    fn read_progress_import_accepts_legacy_archives_with_or_without_sled_prefix() {
        let root = TestCacheDir::new("progress-legacy");
        let db_dir = root.0.join("read-progress.sled");
        std::fs::create_dir(&db_dir).unwrap();
        std::fs::write(db_dir.join("db"), b"legacy db").unwrap();
        let zip_path = root.0.join("legacy.zip");
        export_read_progress_zip(&zip_path, &root.0, None, None).unwrap();

        let result = import_read_progress_zip(&zip_path, &root.0).unwrap();
        assert!(result.extra_json.is_none());
        assert!(result.has_progress_db);
        let imported_db = root.0.join("read-progress.import/db");
        assert_eq!(std::fs::read(&imported_db).unwrap(), b"legacy db");

        write_test_backup_zip(&zip_path, &[("db", b"flat legacy db")]);
        let result = import_read_progress_zip(&zip_path, &root.0).unwrap();
        assert!(result.extra_json.is_none());
        assert!(result.has_progress_db);
        assert_eq!(std::fs::read(imported_db).unwrap(), b"flat legacy db");
    }

    #[test]
    fn user_prefs_only_zip_leaves_no_pending_progress_import() {
        let source = TestCacheDir::new("prefs-source");
        let destination = TestCacheDir::new("prefs-destination");
        let zip_path = source.0.join("prefs.zip");
        assert!(export_read_progress_zip(&zip_path, &source.0, None, Some("")).is_err());
        export_read_progress_zip(&zip_path, &source.0, None, Some(TEST_USER_PREFS)).unwrap();

        let existing_db = destination.0.join("read-progress.sled");
        std::fs::create_dir(&existing_db).unwrap();
        std::fs::write(existing_db.join("db"), b"existing progress").unwrap();
        let result = import_read_progress_zip(&zip_path, &destination.0).unwrap();
        assert_eq!(result.extra_json.as_deref(), Some(TEST_USER_PREFS));
        assert!(!result.has_progress_db);
        assert!(!destination.0.join("read-progress.import").exists());
        assert!(!destination.0.join("read-progress.import.tmp").exists());
        assert_eq!(
            std::fs::read(existing_db.join("db")).unwrap(),
            b"existing progress"
        );
    }

    #[test]
    fn read_progress_import_skips_unsafe_paths_and_accepts_dot_prefixed_prefs() {
        let root = TestCacheDir::new("progress-paths");
        let zip_path = root.0.join("prefs.zip");
        write_test_backup_zip(
            &zip_path,
            &[
                ("../escaped", b"unsafe"),
                ("read-progress.sled/../db", b"unsafe"),
                ("..\\escaped", b"unsafe"),
                ("/db", b"unsafe"),
                ("read-progress.sled/C:/db", b"unsafe"),
                ("./jm-user-prefs.json", TEST_USER_PREFS.as_bytes()),
            ],
        );

        let result = import_read_progress_zip(&zip_path, &root.0).unwrap();
        assert_eq!(result.extra_json.as_deref(), Some(TEST_USER_PREFS));
        assert!(!result.has_progress_db);
        assert!(!root.0.join("escaped").exists());
        assert!(!root.0.join("read-progress.import").exists());
    }

    #[test]
    fn read_progress_import_keeps_previous_backup_if_extraction_fails() {
        let root = TestCacheDir::new("progress-failed-import");
        let pending = root.0.join("read-progress.import");
        std::fs::create_dir(&pending).unwrap();
        std::fs::write(pending.join("db"), b"previous backup").unwrap();
        let zip_path = root.0.join("invalid.zip");
        write_test_backup_zip(
            &zip_path,
            &[("db", b"new backup"), (READ_PROGRESS_PREFS_FILE, b"\xff")],
        );

        assert!(import_read_progress_zip(&zip_path, &root.0).is_err());
        assert_eq!(std::fs::read(pending.join("db")).unwrap(), b"previous backup");
        assert!(!root.0.join("read-progress.import.tmp").exists());
    }

    fn write_test_backup_zip(path: &std::path::Path, files: &[(&str, &[u8])]) {
        let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for &(name, contents) in files {
            zip.start_file(name, zip::write::FileOptions::default())
                .unwrap();
            zip.write_all(contents).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn cancelling_in_flight_future_wakes_it_and_drops_the_work() {
        let registry = CancelRegistry::default();
        let token = registry.token_for("read");
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        runtime.block_on(async {
            let (started_tx, started_rx) = tokio::sync::oneshot::channel();
            let (work_tx, work_rx) = tokio::sync::oneshot::channel::<()>();
            let task = tokio::spawn(async move {
                run_with_cancel(Some(&token), async move {
                    started_tx.send(()).unwrap();
                    work_rx.await.unwrap();
                })
                .await
            });

            tokio::time::timeout(Duration::from_secs(1), started_rx)
                .await
                .expect("work did not start")
                .unwrap();
            registry.cancel("read");
            let result = tokio::time::timeout(Duration::from_secs(1), task)
                .await
                .expect("cancellation did not wake pending work")
                .unwrap();
            assert_eq!(result, Err("cancelled".to_string()));
            assert!(work_tx.is_closed());
        });
    }

    #[test]
    fn pre_cancelled_token_returns_without_polling_work() {
        let registry = CancelRegistry::default();
        registry.cancel("read");
        let token = registry.token_for("read");
        let work = std::future::poll_fn(|_| -> std::task::Poll<()> {
            panic!("pre-cancelled work was polled");
        });
        let mut result = std::pin::pin!(run_with_cancel(Some(&token), work));
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        assert_eq!(
            result.as_mut().poll(&mut context),
            std::task::Poll::Ready(Err("cancelled".to_string()))
        );
    }

    #[test]
    fn login_cookies_use_trimmed_payload_avs_when_missing_or_blank() {
        let payload = serde_json::json!({"s": "  payload-session  "});
        let mut cookies = HashMap::new();
        enrich_login_cookies(&mut cookies, &payload).unwrap();
        assert_eq!(cookies.get("AVS").unwrap(), "payload-session");

        let mut cookies = HashMap::from([("avs".to_string(), " ".to_string())]);
        enrich_login_cookies(&mut cookies, &payload).unwrap();
        assert_eq!(
            cookies,
            HashMap::from([("AVS".into(), "payload-session".into())])
        );
    }

    #[test]
    fn login_cookies_preserve_non_empty_header_avs() {
        let mut cookies = HashMap::from([("avs".to_string(), "header-session".to_string())]);
        let original = cookies.clone();
        let payload = serde_json::json!({"s": "payload-session"});
        enrich_login_cookies(&mut cookies, &payload).unwrap();
        assert_eq!(cookies, original);
    }

    #[test]
    fn login_cookies_reject_missing_session() {
        for payload in [serde_json::json!({}), serde_json::json!({"s": "  "})] {
            let mut cookies = HashMap::new();
            assert_eq!(
                enrich_login_cookies(&mut cookies, &payload),
                Err("login succeeded without session cookies".to_string())
            );
            assert!(cookies.is_empty());
        }
    }

    #[test]
    fn chapter_requires_a_non_empty_images_array() {
        assert!(chapter_has_images(
            &serde_json::json!({"images": ["00001.jpg"]})
        ));
        assert!(!chapter_has_images(&serde_json::json!({"images": []})));
        assert!(!chapter_has_images(&serde_json::json!({})));
        assert!(!chapter_has_images(
            &serde_json::json!({"images": "00001.jpg"})
        ));
    }

    #[test]
    fn app_config_defaults_legacy_read_cache_limit_and_preserves_unlimited() {
        let legacy: AppConfig =
            serde_json::from_str(r#"{"socksProxy":"socks5://localhost:1080"}"#).unwrap();
        assert_eq!(legacy.read_cache_max_mb, 1024);
        assert_eq!(AppConfig::default().read_cache_max_mb, 1024);

        let unlimited: AppConfig = serde_json::from_str(r#"{"readCacheMaxMb":0}"#).unwrap();
        assert_eq!(unlimited.read_cache_max_mb, 0);
        assert_eq!(
            serde_json::to_value(unlimited).unwrap()["readCacheMaxMb"],
            0
        );
    }

    fn write_cache_test_page(path: &std::path::Path, bytes: &[u8], seconds: u64) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(seconds))
            .unwrap();
    }

    #[test]
    fn read_cache_limit_evicts_oldest_by_newest_file_and_breaks_ties_by_name() {
        let root = TestCacheDir::new("cache-order");
        let oldest = root.0.join("z-old");
        let first_tie = root.0.join("a-tie");
        let second_tie = root.0.join("b-tie");
        let empty = root.0.join("empty");
        std::fs::create_dir(&empty).unwrap();
        write_cache_test_page(&oldest.join("1.jpg"), b"1234", 1_700_000_010);
        write_cache_test_page(&first_tie.join("1.jpg"), b"1234", 1_700_000_020);
        write_cache_test_page(&second_tie.join("1.jpg"), b"12", 1_700_000_000);
        write_cache_test_page(&second_tie.join("2.jpg"), b"34", 1_700_000_020);

        assert_eq!(enforce_read_cache_limit(&root.0, 12, None), Ok(0));
        assert_eq!(enforce_read_cache_limit(&root.0, 8, None), Ok(2));
        assert!(!empty.exists());
        assert!(!oldest.exists());
        assert!(first_tie.exists() && second_tie.exists());
        assert_eq!(enforce_read_cache_limit(&root.0, 4, None), Ok(1));
        assert!(!first_tie.exists());
        assert!(second_tie.exists());
        assert_eq!(scan_dir_bytes(&root.0).1, 4);
    }

    #[test]
    fn read_cache_limit_skips_protected_aid_and_zero_disables_eviction() {
        let root = TestCacheDir::new("cache-protect");
        let protected = root.0.join("protected");
        let other = root.0.join("other");
        write_cache_test_page(&protected.join("1.jpg"), b"1234", 1_700_000_000);
        write_cache_test_page(&other.join("1.jpg"), b"1234", 1_700_000_010);

        assert_eq!(
            enforce_read_cache_limit(&root.0.join("missing"), 1, None),
            Ok(0)
        );
        assert_eq!(enforce_read_cache_limit(&root.0, 0, None), Ok(0));
        assert!(protected.exists() && other.exists());
        assert_eq!(
            enforce_read_cache_limit(&root.0, 1, Some("pro/tected")),
            Ok(1)
        );
        assert!(protected.exists());
        assert!(!other.exists());
    }

    #[test]
    fn read_cache_cleanup_removes_read_and_covers_and_resets_stats() {
        let root = TestCacheDir::new("cache-cleanup");
        let data_dir = root.0.join("data");
        let base = root.0.join("jmcomic-cache");
        let read_dir = base.join("read");
        let cover_dirs = [base.join("covers"), base.join(COVER_CACHE_SUBDIR)];
        let comic_dir = read_dir.join("123");
        std::fs::create_dir(&data_dir).unwrap();
        std::fs::create_dir_all(&comic_dir).unwrap();
        std::fs::write(comic_dir.join("00001.jpg"), b"image").unwrap();
        std::fs::write(read_dir.join("loose.tmp"), b"loose").unwrap();
        for cover_dir in &cover_dirs {
            std::fs::create_dir(cover_dir).unwrap();
            std::fs::write(cover_dir.join("123.jpg"), b"cover").unwrap();
        }

        let stats = || {
            let db = sled::open(data_dir.join("cache-stats.sled")).unwrap();
            let summary = db.open_tree("read_cache_summary").unwrap();
            let comics = db.open_tree("read_cache_comics").unwrap();
            let summary: ReadCacheStats =
                serde_json::from_slice(&summary.get("summary").unwrap().unwrap()).unwrap();
            (
                summary.total_files,
                summary.total_bytes,
                summary.total_comics,
                comics.len(),
            )
        };
        refresh_read_cache_stats(&read_dir, &data_dir).unwrap();
        assert_eq!(stats(), (1, 5, 1, 1));

        let refresh_stats = || refresh_read_cache_stats(&read_dir, &data_dir);
        cleanup_read_cache(&base, refresh_stats).unwrap();
        assert!(std::fs::read_dir(&read_dir).unwrap().next().is_none());
        for cover_dir in &cover_dirs {
            assert!(std::fs::read_dir(cover_dir).unwrap().next().is_none());
        }
        assert_eq!(stats(), (0, 0, 0, 0));

        std::fs::remove_dir(&read_dir).unwrap();
        cleanup_read_cache(&base, refresh_stats).unwrap();
        assert_eq!(stats(), (0, 0, 0, 0));
    }

    #[test]
    fn read_cache_cleanup_still_cleans_covers_and_refreshes_stats_on_read_error() {
        let root = TestCacheDir::new("cache-cleanup-error");
        let data_dir = root.0.join("data");
        let read_dir = root.0.join("read");
        let cover_dir = root.0.join("covers");
        std::fs::create_dir(&data_dir).unwrap();
        std::fs::create_dir_all(read_dir.join("123")).unwrap();
        std::fs::write(read_dir.join("123").join("1.jpg"), b"page").unwrap();
        refresh_read_cache_stats(&read_dir, &data_dir).unwrap();
        std::fs::remove_dir_all(&read_dir).unwrap();
        std::fs::write(&read_dir, b"blocks directory scan").unwrap();
        std::fs::create_dir(&cover_dir).unwrap();
        std::fs::write(cover_dir.join("123.jpg"), b"cover").unwrap();

        let error = cleanup_read_cache(&root.0, || refresh_read_cache_stats(&read_dir, &data_dir))
            .unwrap_err();
        assert!(error.contains(&read_dir.display().to_string()), "{error}");
        assert!(std::fs::read_dir(&cover_dir).unwrap().next().is_none());
        let db = sled::open(data_dir.join("cache-stats.sled")).unwrap();
        assert!(db.open_tree("read_cache_comics").unwrap().is_empty());
    }

    #[test]
    fn http_client_reuses_connection_for_unchanged_proxy() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let _guard = HTTP_CLIENT_TEST_LOCK.lock().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let proxy = format!("http://{}", listener.local_addr().unwrap());
            let original_proxy = config_state().lock().unwrap().socks_proxy.replace(proxy);
            let clients = [http_client(), http_client()];
            config_state().lock().unwrap().socks_proxy = original_proxy;

            let server = tokio::spawn(async move {
                // Both requests must arrive on the only connection we accept.
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                for _ in 0..2 {
                    loop {
                        line.clear();
                        assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
                        if line == "\r\n" {
                            break;
                        }
                    }
                    stream
                        .get_mut()
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                        .await
                        .unwrap();
                }
            });

            for client in clients {
                let response = client
                    .unwrap()
                    .get("http://example.invalid/cover")
                    .timeout(Duration::from_secs(5))
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status(), reqwest::StatusCode::OK);
            }
            server.await.unwrap();
        });
    }

    #[test]
    fn reset_http_client_clears_cache_until_next_request() {
        let _guard = HTTP_CLIENT_TEST_LOCK.lock().unwrap();
        http_client().unwrap();
        let cache = HTTP_CLIENT_CACHE.get().unwrap();
        assert!(cache.lock().unwrap().is_some());

        reset_http_client();
        assert!(cache.lock().unwrap().is_none());

        http_client().unwrap();
        assert!(cache.lock().unwrap().is_some());
    }

    #[test]
    fn detects_chinese_auth_expired_messages() {
        assert!(is_auth_expired_api_error(200, "请先登录"));
        assert!(is_auth_expired_api_error(200, "登录态无效"));
        assert!(is_auth_expired_api_error(200, "登入已失效"));
    }

    #[test]
    fn detects_english_auth_expired_messages() {
        assert!(is_auth_expired_api_error(200, "login required"));
        assert!(is_auth_expired_api_error(200, "token expired"));
        assert!(is_auth_expired_api_error(401, "whatever"));
    }

    #[test]
    fn api_error_normalizes_auth_expired_to_401() {
        use reqwest::StatusCode;
        assert_eq!(
            api_error(StatusCode::UNAUTHORIZED, 200, "unauthorized"),
            "HTTP_STATUS=401;API_CODE=200;unauthorized"
        );
        assert_eq!(
            api_error(StatusCode::OK, 401, "unauthorized"),
            "HTTP_STATUS=401;API_CODE=401;unauthorized"
        );
        assert_eq!(
            api_error(StatusCode::OK, 200, "请先登录"),
            "HTTP_STATUS=401;API_CODE=200;请先登录"
        );
        assert_eq!(
            api_error(StatusCode::FORBIDDEN, 403, "token expired"),
            "HTTP_STATUS=401;API_CODE=403;token expired"
        );
    }

    #[test]
    fn api_error_keeps_403_without_auth_markers() {
        use reqwest::StatusCode;
        assert_eq!(
            api_error(StatusCode::FORBIDDEN, 200, "Cloudflare"),
            "HTTP 403 (API 200): Cloudflare"
        );
        assert_eq!(
            api_error(StatusCode::OK, 403, "rate limited"),
            "HTTP 200 (API 403): rate limited"
        );
    }

    #[test]
    fn api_error_keeps_non_auth_business_errors_at_original_status() {
        let err = api_error(reqwest::StatusCode::OK, 5001, "comic not found");
        assert!(err.starts_with("HTTP_STATUS=200;API_CODE=5001;"));
    }
}

async fn request_api<T>(
    operation: &str,
    build_request: impl Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder,
    mut session_cookies: Option<&mut HashMap<String, String>>,
    handle_response: impl Fn(&str, ApiEnvelope, i64) -> Result<(T, bool), String>,
) -> Result<T, String> {
    let token_secret =
        std::env::var("JM_APP_TOKEN_SECRET").unwrap_or_else(|_| JM_APP_TOKEN_SECRET_DEFAULT.into());
    let mut last_err = None;
    let mut empty_fallback = None;
    // A write may have committed even when its response never reached us.
    let mutation = operation.starts_with("POST ");
    let mut sent = false;

    for pass in 0..2 {
        let mut client = http_client()?;
        let candidates = api_base_candidates();

        for (pos, base) in candidates.iter().enumerate() {
            if mutation && sent { break; }
            sent = true;
            let has_next = pos + 1 < candidates.len();
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| format!("system time error: {e}"))?
                .as_secs() as i64;
            let token = md5_hex(&format!("{ts}{token_secret}"));
            let started = Instant::now();
            let resp = match build_request(&client, base)
                .header("tokenparam", format!("{ts},{JM_HEADER_VER}"))
                .header("token", token)
                .header("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 Edg/114.0.1823.43")
                .header("accept-encoding", "identity")
                .header("version", JM_APP_VERSION)
                .send()
                .await
            {
                Ok(resp) => resp,
                Err(e) => {
                    route_health::record(base, started, false);
                    reset_http_client();
                    let msg = format!("request failed: {}", format_reqwest_error(&e));
                    if !should_retry_error(&e) {
                        return Err(msg);
                    }
                    logl!("[tauri][api] {operation} base={base} err={msg}");
                    last_err = Some(msg);
                    if has_next {
                        client = http_client()?;
                        continue;
                    }
                    break;
                }
            };

            let status = resp.status();
            if !status.is_success() && should_retry_status(status) {
                route_health::record(base, started, false);
                last_err = Some(format!(
                    "HTTP {}（服务暂时不可用，请稍后重试）",
                    status.as_u16()
                ));
                logl!("[tauri][api] {operation} base={base} status={status}");
                continue;
            }

            let cookies = session_cookies.is_some().then(|| {
                resp.cookies()
                    .map(|c| (c.name().to_string(), c.value().to_string()))
                    .collect()
            });
            let body_bytes = match resp.bytes().await {
                Ok(bytes) => bytes,
                Err(e) => {
                    route_health::record(base, started, false);
                    reset_http_client();
                    let msg = format!("failed reading response body: {}", format_reqwest_error(&e));
                    logl!("[tauri][api] {operation} base={base} err={msg}");
                    last_err = Some(msg);
                    if has_next {
                        client = http_client()?;
                        continue;
                    }
                    break;
                }
            };

            let parsed = match serde_json::from_slice::<ApiEnvelope>(&body_bytes) {
                Ok(env) if env.code != 200 || status == reqwest::StatusCode::UNAUTHORIZED => {
                    let msg = if !env.error_msg.is_empty() {
                        env.error_msg
                    } else if !env.message.is_empty() {
                        env.message
                    } else {
                        format!("request failed, code={}, http_status={status}", env.code)
                    };
                    logl!(
                        "[tauri][api] {operation} base={base} status={status} api_code={} msg={msg:?}",
                        env.code
                    );
                    return Err(api_error(status, env.code, msg));
                }
                parsed => parsed,
            };

            let preview = String::from_utf8_lossy(&body_bytes)
                .chars()
                .take(300)
                .collect::<String>();
            if should_retry_body(&preview) {
                route_health::record(base, started, false);
                let msg = "body indicates invalid domain";
                logl!("[tauri][api] {operation} base={base} status={status} err={msg}");
                last_err = Some(msg.to_string());
                continue;
            }

            let env = match parsed {
                Ok(env) => env,
                Err(e) => {
                    route_health::record(base, started, false);
                    let msg = if !status.is_success() {
                        format!("HTTP {}（接口响应异常）", status.as_u16())
                    } else {
                        format!("invalid json response: {e}")
                    };
                    logl!("[tauri][api] {operation} base={base} status={status} err={msg}");
                    last_err = Some(msg);
                    continue;
                }
            };

            let (response, accepted) = handle_response(base, env, ts)?;
            if accepted { route_health::record(base, started, true); }
            if !accepted {
                empty_fallback.get_or_insert(response);
                logl!("[tauri][api] {operation} base={base} returned an empty chapter");
                continue;
            }

            if let (Some(target), Some(cookies)) = (session_cookies.as_deref_mut(), cookies) {
                *target = cookies;
            }
            return Ok(response);
        }

        if mutation || pass != 0 || !maybe_refresh_domains_after_all_failed().await {
            break;
        }
    }

    if let Some(err) = last_err {
        if mutation { return Err(format!("提交结果未知，请刷新核对后再操作（{err}）")); }
        return Err(err);
    }
    empty_fallback.ok_or_else(|| "request failed".to_string())
}

async fn request_api_json(
    operation: &str,
    cookies: &HashMap<String, String>,
    build_request: impl Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder,
) -> Result<serde_json::Value, String> {
    request_api_json_with_validator(operation, cookies, build_request, None).await
}

async fn request_api_json_with_validator(
    operation: &str,
    cookies: &HashMap<String, String>,
    build_request: impl Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder,
    is_valid: Option<fn(&serde_json::Value) -> bool>,
) -> Result<serde_json::Value, String> {
    let cookie = cookie_header(cookies);
    request_api(
        operation,
        |client, base| build_request(client, base).header(reqwest::header::COOKIE, cookie.as_str()),
        None,
        |base, env, ts| {
            let encrypted = env
                .data
                .as_str()
                .ok_or_else(|| format!("unexpected data type: {}", env.data))?;
            let decrypted = decode_resp_data(encrypted, ts)?;
            if is_valid.is_none() {
                remember_api_base(base);
            }
            let json = serde_json::from_str(&decrypted)
                .map_err(|e| format!("parse decrypted json failed: {e}"))?;
            let accepted = is_valid.is_none_or(|validate| validate(&json));
            if is_valid.is_some() && accepted {
                remember_api_base(base);
            }
            Ok((json, accepted))
        },
    )
    .await
}

async fn api_get_encrypted(
    path: &str,
    page: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    api_get_encrypted_with_query(path, Some(format!("page={page}")), cookies).await
}

async fn api_get_encrypted_with_query(
    path: &str,
    query: Option<String>,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    request_api_json(path, &cookies, |client, base| {
        let mut url = format!(
            "{}/{}",
            base.trim_end_matches('/'),
            path.trim_start_matches('/')
        );
        if let Some(q) = query.as_deref().filter(|q| !q.is_empty()) {
            if !url.ends_with('/') {
                url.push('/');
            }
            url.push('?');
            url.push_str(q);
        }
        client.get(url)
    })
    .await
}

async fn api_post_encrypted(
    path: &str,
    form: &[(&str, &str)],
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    request_api_json(&format!("POST {path}"), &cookies, |client, base| {
        let url = format!(
            "{}/{}",
            base.trim_end_matches('/'),
            path.trim_start_matches('/')
        );
        client.post(url).form(form)
    })
    .await
}

fn enrich_login_cookies(
    cookies: &mut HashMap<String, String>,
    payload: &serde_json::Value,
) -> Result<(), String> {
    cookies.retain(|name, value| !name.eq_ignore_ascii_case("AVS") || !value.trim().is_empty());
    if !cookies.keys().any(|name| name.eq_ignore_ascii_case("AVS")) {
        if let Some(session) = payload
            .get("s")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            cookies.insert("AVS".to_string(), session.to_string());
        }
    }
    if !cookies.values().any(|value| !value.trim().is_empty()) {
        return Err("login succeeded without session cookies".to_string());
    }
    Ok(())
}

#[tauri::command]
async fn login(username: String, password: String) -> Result<LoginResult, String> {
    let mut cookies = HashMap::new();
    let (base, env, ts) = request_api(
        "login",
        |client, base| {
            client
                .post(format!("{}/login", base.trim_end_matches('/')))
                .form(&[
                    ("username", username.as_str()),
                    ("password", password.as_str()),
                ])
        },
        Some(&mut cookies),
        |base, env, ts| Ok(((base.to_string(), env, ts), true)),
    )
    .await?;

    let data_b64 = env
        .data
        .as_str()
        .ok_or_else(|| "missing response data".to_string())?;
    let decrypted = decode_resp_data(data_b64, ts)?;
    let payload =
        serde_json::from_str(&decrypted).map_err(|e| format!("parse user data failed: {e}"))?;
    enrich_login_cookies(&mut cookies, &payload)?;
    let user: ApiUserInfo =
        serde_json::from_value(payload).map_err(|e| format!("parse user data failed: {e}"))?;

    remember_api_base(&base);

    Ok(LoginResult { user, cookies })
}

#[tauri::command]
async fn api_latest(
    page: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    api_get_encrypted("/latest", page, cookies).await
}

#[tauri::command]
async fn api_promote(
    page: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    api_get_encrypted("/promote", page, cookies).await
}

#[tauri::command]
async fn api_history(
    page: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    api_get_encrypted("/watch_list", page, cookies).await
}

#[tauri::command]
async fn api_daily(
    user_id: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    let query = format!("user_id={}", user_id);
    api_get_encrypted_with_query("/daily", Some(query), cookies).await
}

#[tauri::command]
async fn api_daily_check(
    user_id: String,
    daily_id: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    api_post_encrypted(
        "/daily_chk",
        &[
            ("user_id", user_id.as_str()),
            ("daily_id", daily_id.as_str()),
        ],
        cookies,
    )
    .await
}

#[tauri::command]
async fn api_comments(
    aid: String,
    page: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    let aid_trim = aid.trim();
    let page_trim = page.trim();
    let page_val = if page_trim.is_empty() { "1" } else { page_trim };
    let query = format!(
        "mode=manhua&aid={}&page={}",
        urlencoding::encode(aid_trim),
        urlencoding::encode(page_val)
    );
    api_get_encrypted_with_query("/forum", Some(query), cookies).await
}

#[tauri::command]
async fn api_comment_send(
    aid: String,
    comment: String,
    comment_id: Option<String>,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    let cid = comment_id.unwrap_or_default();
    let mut form = vec![("comment", comment.as_str()), ("aid", aid.as_str())];
    if !cid.trim().is_empty() {
        form.push(("comment_id", cid.as_str()));
    }
    api_post_encrypted("/comment", &form, cookies).await
}

#[tauri::command]
async fn api_categories(cookies: HashMap<String, String>) -> Result<serde_json::Value, String> {
    api_get_encrypted_with_query("/categories", None, cookies).await
}

#[tauri::command]
fn api_read_cache_stats() -> Result<ReadCacheStats, String> {
    let data_dir = resolve_data_dir()?;
    let _guard = READ_CACHE_STATS_LOCK
        .lock()
        .map_err(|_| "read cache stats lock poisoned".to_string())?;
    let db = sled::open(data_dir.join("cache-stats.sled"))
        .map_err(|e| format!("open cache stats db failed: {e}"))?;
    let summary_tree = db
        .open_tree("read_cache_summary")
        .map_err(|e| format!("open cache summary tree failed: {e}"))?;
    if let Some(val) = summary_tree
        .get("summary")
        .map_err(|e| format!("read summary failed: {e}"))?
    {
        let stats: ReadCacheStats =
            serde_json::from_slice(&val).map_err(|e| format!("decode summary failed: {e}"))?;
        return Ok(stats);
    }
    Ok(ReadCacheStats::default())
}

#[tauri::command]
fn api_read_offline_cache_get(
    app: tauri::AppHandle,
    aid: String,
) -> Result<Option<ReadOfflineCacheMeta>, String> {
    load_read_offline_meta(&app, &aid)
}

#[tauri::command]
fn api_read_offline_cache_upsert_album(
    app: tauri::AppHandle,
    aid: String,
    album: serde_json::Value,
) -> Result<(), String> {
    let _guard = OFFLINE_META_LOCK.lock().map_err(|e| e.to_string())?;
    let mut meta = load_read_offline_meta(&app, &aid)?.unwrap_or_else(|| ReadOfflineCacheMeta {
        aid: aid.trim().to_string(),
        ..ReadOfflineCacheMeta::default()
    });
    meta.aid = aid.trim().to_string();
    meta.album = Some(album);
    meta.updated_at = now_unix_ms();
    save_read_offline_meta(&app, &aid, &meta)
}

#[tauri::command]
fn api_read_offline_cache_upsert_chapter(
    app: tauri::AppHandle,
    aid: String,
    chapter_id: String,
    chapter: serde_json::Value,
    scramble_id: Option<i64>,
    segment_nums: Vec<i64>,
) -> Result<(), String> {
    let chapter_id = chapter_id.trim().to_string();
    if chapter_id.is_empty() {
        return Err("chapter id is empty".to_string());
    }
    let _guard = OFFLINE_META_LOCK.lock().map_err(|e| e.to_string())?;
    let mut meta = load_read_offline_meta(&app, &aid)?.unwrap_or_else(|| ReadOfflineCacheMeta {
        aid: aid.trim().to_string(),
        ..ReadOfflineCacheMeta::default()
    });
    meta.aid = aid.trim().to_string();
    let now = now_unix_ms();
    meta.chapters.insert(
        chapter_id,
        ReadOfflineChapterMeta {
            chapter: Some(chapter),
            scramble_id,
            segment_nums,
            updated_at: now,
        },
    );
    meta.updated_at = now;
    save_read_offline_meta(&app, &aid, &meta)
}

#[tauri::command]
fn api_read_cache_list(app: tauri::AppHandle) -> Result<Vec<ReadCacheComicStats>, String> {
    update_read_cache_stats(app)?;
    let data_dir = resolve_data_dir()?;
    let _guard = READ_CACHE_STATS_LOCK
        .lock()
        .map_err(|_| "read cache stats lock poisoned".to_string())?;
    let db = sled::open(data_dir.join("cache-stats.sled"))
        .map_err(|e| format!("open cache stats db failed: {e}"))?;
    let comics_tree = db
        .open_tree("read_cache_comics")
        .map_err(|e| format!("open cache comics tree failed: {e}"))?;
    let mut out = Vec::new();
    for item in comics_tree.iter() {
        let (_, val) = item.map_err(|e| format!("sled iter failed: {e}"))?;
        if let Ok(entry) = serde_json::from_slice::<ReadCacheComicStats>(&val) {
            out.push(entry);
        }
    }
    out.sort_by(|a, b| b.bytes.cmp(&a.bytes));
    Ok(out)
}

#[tauri::command]
fn api_read_cache_remove(app: tauri::AppHandle, aid: String) -> Result<ReadCacheStats, String> {
    let trimmed = aid.trim();
    if trimmed.is_empty() {
        return Err("aid is empty".to_string());
    }
    let _guard = READ_CACHE_CLEANUP_LOCK
        .lock()
        .map_err(|_| "read cache cleanup lock poisoned".to_string())?;
    let base = resolve_read_cache_dir(&app)?;
    let dir = base.join("read").join(sanitize_path_component(trimmed));
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| format!("remove cache failed: {e}"))?;
    }
    update_read_cache_stats(app.clone())?;
    api_read_cache_stats()
}

#[tauri::command]
fn api_read_cache_refresh(app: tauri::AppHandle) -> Result<(), String> {
    update_read_cache_stats(app)
}

fn remove_read_cache_entries(read_dir: &std::path::Path) -> Result<(), String> {
    let entries = match std::fs::read_dir(read_dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !read_dir.exists() => return Ok(()),
        Err(e) => {
            return Err(format!(
                "read cache directory {} failed: {e}",
                read_dir.display()
            ))
        }
    };
    let mut first_error = None;
    for entry in entries {
        let removed = entry
            .map_err(|e| format!("read cache entry in {} failed: {e}", read_dir.display()))
            .and_then(|entry| {
                let path = entry.path();
                let result = entry.file_type().and_then(|kind| {
                    if kind.is_dir() {
                        std::fs::remove_dir_all(&path)
                    } else {
                        std::fs::remove_file(&path)
                    }
                });
                match result {
                    Ok(()) => Ok(()),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                    Err(e) => Err(format!("remove cache entry {} failed: {e}", path.display())),
                }
            });
        if let Err(e) = removed {
            first_error.get_or_insert(e);
        }
    }
    first_error.map_or(Ok(()), Err)
}

fn cleanup_read_cache(
    base: &std::path::Path,
    refresh_stats: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let read_cleanup = remove_read_cache_entries(&base.join("read"));
    let cover_cleanup = remove_read_cache_entries(&base.join("covers"));
    let current_cover_cleanup = remove_read_cache_entries(&base.join(COVER_CACHE_SUBDIR));
    let stats = refresh_stats();
    read_cleanup?;
    cover_cleanup?;
    current_cover_cleanup?;
    stats
}

#[tauri::command]
fn api_read_cache_cleanup(app: tauri::AppHandle) -> Result<ReadCacheStats, String> {
    let _guard = READ_CACHE_CLEANUP_LOCK
        .lock()
        .map_err(|_| "read cache cleanup lock poisoned".to_string())?;
    let base = resolve_read_cache_dir(&app)?;
    cleanup_read_cache(&base, || update_read_cache_stats(app))?;
    api_read_cache_stats()
}

#[tauri::command]
async fn api_register_captcha(web_base: Option<String>) -> Result<String, String> {
    let base = web_base_from_opt(web_base);
    let url = format!("{}/captcha", base.trim_end_matches('/'));
    let referer = format!("{}/signup", base.trim_end_matches('/'));

    let client = register_client()?;
    let resp = client
        .get(&url)
        .header("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 Edg/114.0.1823.43")
        .header("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7")
        .header("accept-language", "zh-CN,zh;q=0.9")
        .header("accept-encoding", "identity")
        .header(reqwest::header::REFERER, referer)
        .send()
        .await
        .map_err(|e| format!("captcha request failed: {e}"))?;

    let status = resp.status();
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("read captcha failed: {e}"))?;
    if !status.is_success() {
        return Err(format!("captcha http status {}", status.as_u16()));
    }
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[tauri::command]
async fn api_register(
    username: String,
    email: String,
    password: String,
    verification: String,
    gender: String,
    web_base: Option<String>,
) -> Result<serde_json::Value, String> {
    let base = web_base_from_opt(web_base);
    let url = format!("{}/signup", base.trim_end_matches('/'));

    let gender = if gender.eq_ignore_ascii_case("female") {
        "Female"
    } else {
        "Male"
    };

    let client = register_client()?;
    let resp = client
        .post(&url)
        .header("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 Edg/114.0.1823.43")
        .header("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7")
        .header("accept-language", "zh-CN,zh;q=0.9")
        .header("accept-encoding", "identity")
        .form(&[
            ("username", username.as_str()),
            ("password", password.as_str()),
            ("email", email.as_str()),
            ("verification", verification.as_str()),
            ("password_confirm", password.as_str()),
            ("gender", gender),
            ("age", "on"),
            ("terms", "on"),
            ("submit_signup", ""),
        ])
        .send()
        .await
        .map_err(|e| format!("register request failed: {e}"))?;

    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("read register response failed: {e}"))?;
    let (ok, msg) = parse_toastr_message(&text);

    if ok {
        return Ok(serde_json::json!({ "ok": true, "message": msg }));
    }

    if status.is_redirection() && msg.is_empty() {
        return Ok(serde_json::json!({ "ok": true, "message": "" }));
    }

    if status != reqwest::StatusCode::OK && msg.is_empty() {
        return Err(format!("register http status {}", status.as_u16()));
    }

    Ok(serde_json::json!({ "ok": false, "message": msg }))
}

#[tauri::command]
async fn api_register_verify(
    email: String,
    web_base: Option<String>,
) -> Result<serde_json::Value, String> {
    let base = web_base_from_opt(web_base);
    let url = format!("{}/confirm", base.trim_end_matches('/'));

    let client = register_client()?;
    let resp = client
        .post(&url)
        .header("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 Edg/114.0.1823.43")
        .header("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7")
        .header("accept-language", "zh-CN,zh;q=0.9")
        .header("accept-encoding", "identity")
        .form(&[("email", email.as_str()), ("submit_confirm", "發送EMAIL")])
        .send()
        .await
        .map_err(|e| format!("verify mail request failed: {e}"))?;

    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("read verify mail response failed: {e}"))?;
    let (ok, msg) = parse_toastr_message(&text);

    if ok {
        return Ok(serde_json::json!({ "ok": true, "message": msg }));
    }
    if status.is_redirection() && msg.is_empty() {
        return Ok(serde_json::json!({ "ok": true, "message": "" }));
    }
    if status != reqwest::StatusCode::OK && msg.is_empty() {
        return Err(format!("verify mail http status {}", status.as_u16()));
    }
    Ok(serde_json::json!({ "ok": false, "message": msg }))
}

#[tauri::command]
async fn api_reset_password(
    email: String,
    web_base: Option<String>,
) -> Result<serde_json::Value, String> {
    let base = web_base_from_opt(web_base);
    let url = format!("{}/lost", base.trim_end_matches('/'));

    let client = register_client()?;
    let resp = client
        .post(&url)
        .header("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 Edg/114.0.1823.43")
        .header("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7")
        .header("accept-language", "zh-CN,zh;q=0.9")
        .header("accept-encoding", "identity")
        .form(&[("email", email.as_str()), ("submit_lost", "恢復密碼")])
        .send()
        .await
        .map_err(|e| format!("reset password request failed: {e}"))?;

    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("read reset response failed: {e}"))?;
    let (ok, msg) = parse_toastr_message(&text);

    if ok {
        return Ok(serde_json::json!({ "ok": true, "message": msg }));
    }
    if status.is_redirection() && msg.is_empty() {
        return Ok(serde_json::json!({ "ok": true, "message": "" }));
    }
    if status != reqwest::StatusCode::OK && msg.is_empty() {
        return Err(format!("reset password http status {}", status.as_u16()));
    }
    Ok(serde_json::json!({ "ok": false, "message": msg }))
}

#[tauri::command]
async fn api_verify_mail(
    url: String,
    web_base: Option<String>,
) -> Result<serde_json::Value, String> {
    let url = normalize_verify_url(&url, web_base);
    if url.is_empty() {
        return Err("empty verify url".to_string());
    }

    let client = register_client()?;
    let resp = client
        .get(&url)
        .header("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 Edg/114.0.1823.43")
        .header("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7")
        .header("accept-language", "zh-CN,zh;q=0.9")
        .header("accept-encoding", "identity")
        .send()
        .await
        .map_err(|e| format!("verify url request failed: {e}"))?;

    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("read verify url response failed: {e}"))?;
    let (ok, msg) = parse_toastr_message(&text);

    if ok {
        return Ok(serde_json::json!({ "ok": true, "message": msg }));
    }
    if status.is_redirection() && msg.is_empty() {
        return Ok(serde_json::json!({ "ok": true, "message": "" }));
    }
    if status != reqwest::StatusCode::OK && msg.is_empty() {
        return Err(format!("verify url http status {}", status.as_u16()));
    }
    Ok(serde_json::json!({ "ok": false, "message": msg }))
}

#[tauri::command]
async fn api_category_search(
    category: String,
    page: String,
    sort: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    let mut params: Vec<(String, String)> = Vec::new();
    if let Ok(p) = page.parse::<i64>() {
        if p > 1 {
            params.push(("page".to_string(), p.to_string()));
        }
    }
    if !sort.trim().is_empty() {
        params.push(("o".to_string(), sort));
    }
    if !category.trim().is_empty() {
        params.push(("c".to_string(), category));
    }

    let query = if params.is_empty() {
        None
    } else {
        Some(
            params
                .into_iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("&"),
        )
    };

    api_get_encrypted_with_query("/categories/filter", query, cookies).await
}

#[tauri::command]
async fn api_cover_cache(url: String, app: tauri::AppHandle) -> Result<String, String> {
    let url = url.trim().to_string();
    if url.is_empty() {
        return Err("empty url".to_string());
    }

    let base = resolve_read_cache_dir(&app)?;
    let cover_dir = base.join(COVER_CACHE_SUBDIR);

    let clean_url = url.split('#').next().unwrap_or(&url);
    let clean_url = clean_url.split('?').next().unwrap_or(clean_url);
    let ext = std::path::Path::new(clean_url)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| sanitize_path_component(s))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "jpg".to_string());
    let hash = md5_hex(&url);
    let file_name = format!("{hash}.{ext}");
    let out_path = cover_dir.join(file_name);

    if cached_image_size(&out_path) > 0 {
        return Ok(out_path.to_string_lossy().to_string());
    }

    let _permit = cover_semaphore()
        .acquire()
        .await
        .map_err(|_| "cover cache queue closed".to_string())?;
    if cached_image_size(&out_path) > 0 {
        return Ok(out_path.to_string_lossy().to_string());
    }

    if out_path.is_file() { let _ = std::fs::remove_file(&out_path); }
    std::fs::create_dir_all(&cover_dir).map_err(|e| format!("mkdir failed: {e}"))?;
    let mut last_err = None::<String>;
    for attempt in 0..2 {
        let client = http_client()?;
        let resp = client
            .get(&url)
            .timeout(Duration::from_secs(8))
            .send()
            .await;
        let bytes = match resp {
            Ok(resp) if resp.status().is_success() => resp.bytes().await.map_err(|e| {
                reset_http_client();
                format!("read body failed: {}", format_reqwest_error(&e))
            }),
            Ok(resp) => Err(format!("http status {}", resp.status().as_u16())),
            Err(e) => {
                if should_retry_error(&e) {
                    reset_http_client();
                }
                Err(format!("request failed: {}", format_reqwest_error(&e)))
            }
        };
        match bytes {
            Ok(bytes) => {
                write_cached_cover(&out_path, &bytes)?;
                return Ok(out_path.to_string_lossy().to_string());
            }
            Err(e) => last_err = Some(e),
        }
        if attempt == 0 {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    Err(last_err.unwrap_or_else(|| "request failed".to_string()))
}

fn write_cached_cover(out_path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    let (temp_path, mut file) = loop {
        let nonce = COVER_TEMP_FILE_NONCE.fetch_add(1, Ordering::Relaxed);
        let temp_path =
            out_path.with_file_name(format!(".cover.{}.{nonce}.tmp", std::process::id()));
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
        {
            Ok(file) => break (temp_path, file),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("create cache temp file failed: {e}")),
        }
    };

    let write_result = file.write_all(bytes);
    drop(file);
    if let Err(e) = write_result {
        let _ = std::fs::remove_file(&temp_path);
        return Err(format!("write cache failed: {e}"));
    }

    if let Err(e) = std::fs::rename(&temp_path, out_path) {
        let _ = std::fs::remove_file(&temp_path);
        if !out_path.exists() {
            return Err(format!("commit cover cache failed: {e}"));
        }
    }
    Ok(())
}

#[tauri::command]
async fn api_search(
    search_query: String,
    sort: String,
    page: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    request_api_json("search", &cookies, |client, base| {
        let mut url = format!(
            "{}/search/?search_query={}&o={}",
            base.trim_end_matches('/'),
            urlencoding::encode(&search_query),
            urlencoding::encode(&sort)
        );
        if page.trim() != "1" && !page.trim().is_empty() {
            url.push_str(&format!("&page={}", urlencoding::encode(page.trim())));
        }
        client.get(url)
    })
    .await
}

#[tauri::command]
async fn api_album(
    id: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    let album = request_api_json("album", &cookies, |client, base| {
        client.get(format!(
            "{}/album/?comicName=&id={}",
            base.trim_end_matches('/'),
            id
        ))
    })
    .await?;
    if let Some(series) = album.get("series").and_then(|v| v.as_array()) {
        if let Ok(tree) = read_latest_tree() {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            if let Some((latest_id, latest_sort)) = parse_series_latest(series) {
                let entry = LatestChapterEntry {
                    aid: id.clone(),
                    latest_chapter_id: latest_id,
                    latest_chapter_sort: latest_sort,
                    updated_at: now,
                };
                if let Ok(val) = serde_json::to_vec(&entry) {
                    let _ = tree.insert(id.as_bytes(), val);
                    let _ = tree.flush();
                }
            } else {
                let _ = tree.remove(id.as_bytes());
                let _ = tree.flush();
            }
        }
    }
    Ok(album)
}

fn chapter_has_images(chapter: &serde_json::Value) -> bool {
    chapter
        .get("images")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|images| !images.is_empty())
}

#[tauri::command]
async fn api_chapter(
    id: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    request_api_json_with_validator(
        "chapter",
        &cookies,
        |client, base| {
            client.get(format!(
                "{}/chapter/?comicName=&skip=&id={}",
                base.trim_end_matches('/'),
                id
            ))
        },
        Some(chapter_has_images),
    )
    .await
}

#[tauri::command]
async fn api_comic_page_count(
    id: String,
    chapter_id: Option<String>,
    cookies: HashMap<String, String>,
) -> Result<u64, String> {
    let fetch_id = chapter_id.unwrap_or_else(|| id.clone());
    let chapter = api_chapter(fetch_id, cookies).await?;
    let page_count = chapter
        .get("images")
        .and_then(|v| v.as_array())
        .map(|arr| arr.len() as u64)
        .unwrap_or(0);

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| format!("system time error: {e}"))?
        .as_secs() as i64;

    let entry = ComicExtraEntry {
        id,
        page_count,
        updated_at: now,
    };
    let tree = read_comic_extra_tree()?;
    let val = serde_json::to_vec(&entry).map_err(|e| format!("encode comic extra failed: {e}"))?;
    tree.insert(entry.id.as_bytes(), val)
        .map_err(|e| format!("write comic extra failed: {e}"))?;
    let _ = tree.flush();

    Ok(page_count)
}

#[tauri::command]
async fn api_comic_extra_get(id: String) -> Result<Option<ComicExtraEntry>, String> {
    let tree = read_comic_extra_tree()?;
    let Some(bytes) = tree
        .get(id.as_bytes())
        .map_err(|e| format!("read comic extra failed: {e}"))?
    else {
        return Ok(None);
    };
    let entry: ComicExtraEntry =
        serde_json::from_slice(&bytes).map_err(|e| format!("decode comic extra failed: {e}"))?;
    Ok(Some(entry))
}

fn parse_scramble_id(text: &str) -> Option<i64> {
    let needle = "var scramble_id = ";
    let start = text.find(needle)? + needle.len();
    let tail = &text[start..];
    let mut end = 0usize;
    for (i, ch) in tail.char_indices() {
        if !ch.is_ascii_digit() {
            break;
        }
        end = i + ch.len_utf8();
    }
    if end == 0 {
        return None;
    }
    tail[..end].parse::<i64>().ok()
}

#[tauri::command]
async fn api_chapter_scramble_id(id: String) -> Result<i64, String> {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| format!("system time error: {e}"))?
        .as_secs() as i64;

    let token_secret = std::env::var("JM_APP_TOKEN_SECRET_2")
        .unwrap_or_else(|_| JM_APP_TOKEN_SECRET_2_DEFAULT.into());
    let token = md5_hex(&format!("{ts}{token_secret}"));
    let tokenparam = format!("{ts},{JM_HEADER_VER}");

    let candidates = api_base_candidates();
    let mut last_err = None;

    for base in &candidates {
        let client = http_client()?;
        let url = format!(
            "{}/chapter_view_template/?id={}&mode=vertical&page=0&app_img_shunt=NaN",
            base.trim_end_matches('/'),
            id
        );

        let resp = match client
            .get(&url)
            .header("tokenparam", tokenparam.clone())
            .header("token", token.clone())
            .header(
                "user-agent",
                "Mozilla/5.0 (Linux; Android 7.1.2; DT1901A Build/N2G47O; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/86.0.4240.198 Mobile Safari/537.36",
            )
            .header("accept-encoding", "identity")
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                reset_http_client();
                let msg = format!("request failed: {}", format_reqwest_error(&e));
                if !should_retry_error(&e) {
                    return Err(msg);
                }
                logl!("[tauri][chapter_scramble] base={base} err={msg}");
                last_err = Some(msg);
                continue;
            }
        };

        let status = resp.status();
        if !status.is_success() && should_retry_status(status) {
            last_err = Some(format!(
                "HTTP {}（服务暂时不可用，请稍后重试）",
                status.as_u16()
            ));
            logl!(
                "[tauri][chapter_scramble] retry base={} status={}",
                base,
                status
            );
            continue;
        }

        let text = match resp.text().await {
            Ok(text) => text,
            Err(e) => {
                reset_http_client();
                let msg = format!("failed reading response text: {}", format_reqwest_error(&e));
                logl!("[tauri][chapter_scramble] base={base} err={msg}");
                last_err = Some(msg);
                continue;
            }
        };

        if !status.is_success() {
            return Err(format!(
                "http error: {}, body_preview={:?}",
                status,
                &text.chars().take(200).collect::<String>()
            ));
        }

        if let Some(v) = parse_scramble_id(&text) {
            remember_api_base(base);
            return Ok(v);
        }

        logl!(
            "[tauri][chapter_scramble] failed parse scramble_id base={:?} body_preview={:?}",
            base,
            text.chars().take(300).collect::<String>()
        );
        remember_api_base(base);
        return Ok(paths::SCRAMBLE_220980);
    }

    Err(last_err.unwrap_or_else(|| "request failed".to_string()))
}

#[tauri::command]
async fn api_segmentation_nums(
    eps_id: String,
    scramble_id: i64,
    picture_names: Vec<String>,
) -> Result<Vec<i64>, String> {
    let eps = eps_id
        .parse::<i64>()
        .map_err(|_| "invalid eps_id".to_string())?;
    // `paths::segmentation_num` trims the file suffix itself: the reader sends
    // "00001", the exporter sends "00001.webp", and both must hash the same string.
    Ok(picture_names
        .iter()
        .map(|name| paths::segmentation_num(eps, scramble_id, name))
        .collect())
}

fn mime_from_format(fmt: ImageFormat) -> &'static str {
    match fmt {
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Png => "image/png",
        ImageFormat::WebP => "image/webp",
        ImageFormat::Gif => "image/gif",
        _ => "application/octet-stream",
    }
}

fn resolve_read_cache_dir<R: tauri::Runtime>(
    _app: &tauri::AppHandle<R>,
) -> Result<std::path::PathBuf, String> {
    // Always store cache alongside the executable (cross-platform, easy for user to locate).
    // Env override for debugging/testing.
    if let Ok(dir) = std::env::var("JM_CACHE_DIR") {
        let base = std::path::PathBuf::from(dir);
        let p = base.join("jmcomic-cache");
        std::fs::create_dir_all(&p).map_err(|e| format!("mkdir failed: {e}"))?;
        return Ok(p);
    }

    let exe_dir = std::env::current_exe()
        .map_err(|e| format!("current exe error: {e}"))?
        .parent()
        .ok_or_else(|| "current exe has no parent dir".to_string())?
        .to_path_buf();

    let p = exe_dir.join("jmcomic-cache");
    std::fs::create_dir_all(&p).map_err(|e| format!("mkdir failed: {e}"))?;
    Ok(p)
}

fn cover_semaphore() -> &'static tokio::sync::Semaphore {
    COVER_SEMAPHORE.get_or_init(|| tokio::sync::Semaphore::new(6))
}

fn resolve_data_dir() -> Result<std::path::PathBuf, String> {
    if let Ok(dir) = std::env::var("JM_DATA_DIR") {
        let p = std::path::PathBuf::from(dir);
        std::fs::create_dir_all(&p).map_err(|e| format!("mkdir failed: {e}"))?;
        return Ok(p);
    }

    let exe_dir = std::env::current_exe()
        .map_err(|e| format!("current exe error: {e}"))?
        .parent()
        .ok_or_else(|| "current exe has no parent dir".to_string())?
        .to_path_buf();

    let p = exe_dir.join("data");
    std::fs::create_dir_all(&p).map_err(|e| format!("mkdir failed: {e}"))?;
    Ok(p)
}

fn mime_from_path(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => "application/octet-stream",
    }
}

fn jmcache_protocol<R: tauri::Runtime>(
    ctx: tauri::UriSchemeContext<'_, R>,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    use tauri::http::{Response, StatusCode};

    let app = ctx.app_handle();
    let uri = request.uri().to_string();
    let path_part = uri
        .split("://")
        .nth(1)
        .and_then(|s| s.splitn(2, '/').nth(1))
        .unwrap_or("");
    let path_part = path_part.strip_prefix('/').unwrap_or(path_part);

    let decoded = match urlencoding::decode(path_part) {
        Ok(s) => s.into_owned(),
        Err(_) => {
            return Response::builder()
                .status(StatusCode::BAD_REQUEST)
                .body(b"bad path encoding".to_vec())
                .unwrap_or_else(|_| Response::new(Vec::new()));
        }
    };

    let requested = std::path::PathBuf::from(decoded);
    let base = match resolve_read_cache_dir(app) {
        Ok(p) => p,
        Err(e) => {
            logl!("[tauri][jmcache] resolve cache dir failed: {e}");
            return Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .body(b"cache dir error".to_vec())
                .unwrap_or_else(|_| Response::new(Vec::new()));
        }
    };

    let (requested_canon, base_canon) = match (
        std::fs::canonicalize(&requested),
        std::fs::canonicalize(&base),
    ) {
        (Ok(r), Ok(b)) => (r, b),
        _ => {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(b"not found".to_vec())
                .unwrap_or_else(|_| Response::new(Vec::new()));
        }
    };

    if !requested_canon.starts_with(&base_canon) {
        logl!(
            "[tauri][jmcache] forbidden path requested={:?} base={:?}",
            requested_canon,
            base_canon
        );
        return Response::builder()
            .status(StatusCode::FORBIDDEN)
            .body(b"forbidden".to_vec())
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    let bytes = match std::fs::read(&requested_canon) {
        Ok(b) => b,
        Err(_) => {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(b"not found".to_vec())
                .unwrap_or_else(|_| Response::new(Vec::new()));
        }
    };

    let mime = mime_from_path(&requested_canon);
    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", mime)
        .body(bytes)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[tauri::command]
async fn api_read_cancel(
    read_key: String,
    registry: tauri::State<'_, CancelRegistry>,
) -> Result<(), String> {
    logl!("[tauri][cancel] read_key={:?} set=true", read_key);
    registry.cancel(&read_key);
    Ok(())
}

#[tauri::command]
async fn api_image_descramble(url: String, num: i64) -> Result<ImagePayload, String> {
    let started = Instant::now();
    logd!("[tauri][img] start url={:?} num={}", url, num);

    let client = http_client()?;
    let resp = client
        .get(&url)
        .header("accept-encoding", "identity")
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;

    let status = resp.status();
    if !status.is_success() {
        logd!(
            "[tauri][img] http_error status={} url={:?} cost_ms={}",
            status,
            url,
            started.elapsed().as_millis()
        );
        return Err(format!("image http error: {status}"));
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("read image failed: {e}"))?;

    let (out, fmt) = descramble_image_bytes(&bytes, num)?;
    let mime = mime_from_format(fmt).to_string();
    let data_b64 = base64::engine::general_purpose::STANDARD.encode(out);

    logd!(
        "[tauri][img] ok url={:?} num={} mime={} b64_len={} cost_ms={}",
        url,
        num,
        mime,
        data_b64.len(),
        started.elapsed().as_millis()
    );
    Ok(ImagePayload { mime, data_b64 })
}

fn cached_image_size(path: &std::path::Path) -> u64 {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut file) = std::fs::File::open(path) else { return 0 };
    let Ok(meta) = file.metadata() else { return 0 };
    let mut header = [0; 16];
    let mut end = [0; 8];
    if file.read_exact(&mut header).is_err() || file.seek(SeekFrom::End(-8)).is_err() ||
        file.read_exact(&mut end).is_err() { return 0; }
    let valid = match image::guess_format(&header) {
        Ok(ImageFormat::Jpeg) => end.ends_with(&[0xff,0xd9]),
        Ok(ImageFormat::Png) => end.starts_with(b"IEND"),
        Ok(ImageFormat::Gif) => end.ends_with(&[0x3b]),
        Ok(ImageFormat::WebP) => u32::from_le_bytes(header[4..8].try_into().unwrap()) as u64 + 8 <= meta.len(),
        _ => false,
    };
    if valid { meta.len() } else { 0 }
}

#[derive(Deserialize)]
struct CachePage { url: String, num: i64 }

#[tauri::command]
async fn api_read_cache_verify(app: tauri::AppHandle, aid: String, pages: Vec<CachePage>) -> Result<Vec<u64>, String> {
    let dir = resolve_read_cache_dir(&app)?.join("read").join(sanitize_path_component(&aid));
    Ok(pages.iter().map(|page| {
        let key = md5_hex(&format!("{}|{}", page.url, page.num.max(1)));
        ["jpg","png","webp","gif"].iter().map(|ext| cached_image_size(&dir.join(format!("{key}.{ext}"))))
            .find(|size| *size > 0).unwrap_or(0)
    }).collect())
}

#[tauri::command]
async fn api_image_descramble_file(
    app: tauri::AppHandle,
    url: String,
    num: i64,
    aid: Option<String>,
    read_key: Option<String>,
    registry: tauri::State<'_, CancelRegistry>,
) -> Result<String, String> {
    let started = Instant::now();
    let num = if num <= 1 { 1 } else { num };
    logd!(
        "[tauri][imgfile] start url={:?} num={} read_key={:?}",
        url,
        num,
        read_key
    );

    let token = read_key.as_deref().map(|k| registry.token_for(k));
    if token.as_ref().is_some_and(CancelToken::is_cancelled) {
        logd!(
            "[tauri][imgfile] cancelled(before) url={:?} num={} read_key={:?} cost_ms={}",
            url,
            num,
            read_key,
            started.elapsed().as_millis()
        );
        return Err("cancelled".to_string());
    }

    let read_dir = resolve_read_cache_dir(&app)?.join("read");
    let out_dir = read_dir.join(sanitize_path_component(aid.as_deref().unwrap_or("unknown")));

    let key = md5_hex(&format!("{url}|{num}"));
    for ext in ["jpg", "png", "webp", "gif"] {
        let cached = out_dir.join(format!("{key}.{ext}"));
        if cached_image_size(&cached) > 0 {
            logd!(
                "[tauri][imgfile] hit num={} out={:?} read_key={:?} cost_ms={}",
                num,
                cached,
                read_key,
                started.elapsed().as_millis()
            );
            return Ok(cached.to_string_lossy().to_string());
        }
    }

    let client = http_client()?;
    let resp = run_with_cancel(
        token.as_ref(),
        client
            .get(&url)
            .header("accept-encoding", "identity")
            .send(),
    )
    .await?
    .map_err(|e| format!("request failed: {e}"))?;

    let status = resp.status();
    if !status.is_success() {
        logd!(
            "[tauri][imgfile] http_error status={} url={:?} cost_ms={}",
            status,
            url,
            started.elapsed().as_millis()
        );
        return Err(format!("image http error: {status}"));
    }

    let bytes = run_with_cancel(token.as_ref(), resp.bytes())
        .await?
        .map_err(|e| format!("read image failed: {e}"))?;

    if token.as_ref().is_some_and(CancelToken::is_cancelled) {
        return Err("cancelled".to_string());
    }
    let cancel_flag = token.as_ref().map(|token| token.flag.as_ref());
    let (out, fmt) = match descramble_image_bytes_with_cancel(&bytes, num, cancel_flag) {
        Ok(v) => v,
        Err(e) if e == "cancelled" => {
            logd!(
                "[tauri][imgfile] cancelled(descramble) url={:?} num={} read_key={:?} cost_ms={}",
                url,
                num,
                read_key,
                started.elapsed().as_millis()
            );
            return Err("cancelled".to_string());
        }
        Err(e) => return Err(e),
    };
    let ext = match fmt {
        ImageFormat::Jpeg => "jpg",
        ImageFormat::Png => "png",
        ImageFormat::WebP => "webp",
        ImageFormat::Gif => "gif",
        _ => "bin",
    };

    let out_path = out_dir.join(format!("{key}.{ext}"));
    if cached_image_size(&out_path) == 0 {
        std::fs::create_dir_all(&out_dir).map_err(|e| format!("mkdir failed: {e}"))?;
        if image::guess_format(&out).is_err() { return Err("图片格式无效".into()); }
        write_cached_cover(&out_path, &out)?;
        if cached_image_size(&out_path) == 0 { return Err("图片不完整".into()); }
        schedule_read_cache_trim(app, read_dir, aid);
    }

    logd!(
        "[tauri][imgfile] ok num={} out={:?} out_bytes={} read_key={:?} cost_ms={}",
        num,
        out_path,
        out.len(),
        read_key,
        started.elapsed().as_millis()
    );

    Ok(out_path.to_string_lossy().to_string())
}

#[tauri::command]
async fn api_favorites(
    page: String,
    sort: String,
    folder_id: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    request_api_json("fav", &cookies, |client, base| {
        client.get(format!(
            "{}/favorite/?page={}&folder_id={}&o={}",
            base.trim_end_matches('/'),
            page,
            folder_id,
            sort
        ))
    })
    .await
}

#[tauri::command]
async fn api_favorite_toggle(
    aid: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    api_post_encrypted("/favorite", &[("aid", aid.as_str())], cookies).await
}

#[tauri::command]
async fn api_favorite_folder_add(
    name: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    api_post_encrypted(
        "/favorite_folder",
        &[("folder_name", name.as_str()), ("type", "add")],
        cookies,
    )
    .await
}

#[tauri::command]
async fn api_favorite_folder_del(
    folder_id: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    api_post_encrypted(
        "/favorite_folder",
        &[("folder_id", folder_id.as_str()), ("type", "del")],
        cookies,
    )
    .await
}

#[tauri::command]
async fn api_favorite_folder_move(
    aid: String,
    folder_id: String,
    cookies: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    api_post_encrypted(
        "/favorite_folder",
        &[
            ("folder_id", folder_id.as_str()),
            ("type", "move"),
            ("aid", aid.as_str()),
        ],
        cookies,
    )
    .await
}

// ===========================================================================
// Album export: decrypted images into a directory, plus PDF bundling
// ===========================================================================

const EXPORT_PROGRESS_EVENT: &str = "export-progress";

/// Chapter identifier/title as received from the web layer. Kept as raw JSON so
/// a numeric id or a missing title cannot make the whole export fail argument
/// deserialization.
#[derive(Deserialize)]
struct ExportChapterIn {
    id: serde_json::Value,
    #[serde(default)]
    title: Option<serde_json::Value>,
}

fn json_to_string(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Number(n) => n.to_string(),
        serde_json::Value::Bool(b) => b.to_string(),
        serde_json::Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Logs a failure with its step and returns it to the web layer with the step
/// and the offending path, so the message is actionable instead of bare.
fn export_failure(step: &str, detail: String) -> String {
    logl!("[tauri][export] {} failed: {}", step, detail);
    format!("{step}失败：{detail}")
}

#[derive(Serialize, Clone)]
struct ExportProgressEvent {
    export_key: String,
    /// prepare | images | done
    phase: String,
    chapter_index: usize,
    chapter_total: usize,
    chapter_title: String,
    page: usize,
    page_total: usize,
    done: usize,
    total: usize,
    failed: usize,
    message: String,
}

#[derive(Serialize, Clone)]
struct ExportFileRef {
    /// Absolute path on disk.
    path: String,
    /// Path relative to the export root, i.e. what the Android bridge needs to
    /// recreate the same layout inside a SAF folder.
    rel: String,
}

#[derive(Serialize, Clone)]
struct ExportPdfFileInfo {
    path: String,
    rel: String,
    pages: usize,
}

#[derive(Serialize)]
struct ExportAlbumResult {
    dir: String,
    images: usize,
    failed: usize,
    /// Chapters that could not be planned (with the reason), if any.
    skipped: Vec<String>,
    /// Every file written, so a SAF destination can be filled by streaming
    /// these into the user-picked folder.
    files: Vec<ExportFileRef>,
    pdfs: Vec<ExportPdfFileInfo>,
    merged: Option<ExportPdfFileInfo>,
}

/// One chapter's download plan, built before any image is fetched so progress
/// can be reported against a known total.
struct ExportJob {
    dir_name: String,
    pdf_name: String,
    images: Vec<String>,
    nums: Vec<i64>,
}

fn emit_export_progress(app: &tauri::AppHandle, ev: ExportProgressEvent) {
    let _ = app.emit(EXPORT_PROGRESS_EVENT, ev);
}

/// Downloads one image and undoes the album's scrambling.
async fn fetch_descrambled_image(url: &str, num: i64) -> Result<(Vec<u8>, ImageFormat), String> {
    let client = http_client()?;
    let resp = client
        .get(url)
        .header("accept-encoding", "identity")
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("image http error: {status}"));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("read image failed: {e}"))?;
    let num = if num <= 1 { 1 } else { num };
    descramble_image_bytes(&bytes, num)
}

fn image_extension(format: ImageFormat) -> &'static str {
    match format {
        ImageFormat::Jpeg => "jpg",
        ImageFormat::Png => "png",
        ImageFormat::WebP => "webp",
        ImageFormat::Gif => "gif",
        ImageFormat::Bmp => "bmp",
        ImageFormat::Tiff => "tiff",
        _ => "img",
    }
}

/// Directory used when the caller has no writable destination of its own: a SAF
/// tree can only be written through Android's document API, so the frontend
/// stages the export here and copies it across afterwards.
struct ExportGuard(Option<std::path::PathBuf>);
impl Drop for ExportGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() { let _ = std::fs::remove_dir_all(path); }
    }
}

fn export_stage(app: &tauri::AppHandle, key: &str) -> Result<std::path::PathBuf, String> {
    Ok(resolve_read_cache_dir(app)?.join("export-staging").join(md5_hex(key)))
}

#[tauri::command]
async fn api_export_release(app: tauri::AppHandle, export_key: String) -> Result<(), String> {
    let path = export_stage(&app, &export_key)?;
    if path.is_dir() { std::fs::remove_dir_all(path).map_err(|e| e.to_string())?; }
    Ok(())
}

/// Where exports go when the user has not picked a directory: a `JM` folder in
/// the platform's download directory. Android overrides this through the native
/// bridge (`getExternalFilesDir`), which needs no permission.
#[tauri::command]
async fn api_export_default_dir(app: tauri::AppHandle) -> Result<String, String> {
    let base = app
        .path()
        .download_dir()
        .or_else(|_| app.path().document_dir())
        .or_else(|_| app.path().app_data_dir())
        .map_err(|e| format!("resolve download dir failed: {e}"))?
        .join("JM");
    std::fs::create_dir_all(&base).map_err(|e| format!("mkdir failed: {e}"))?;
    Ok(base.to_string_lossy().to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn api_export_album(
    app: tauri::AppHandle,
    aid: String,
    album_name: String,
    chapters: Vec<ExportChapterIn>,
    cookies: HashMap<String, String>,
    img_base: String,
    dest: String,
    want_images: bool,
    want_pdf_chapter: bool,
    want_pdf_merged: bool,
    export_key: String,
    registry: tauri::State<'_, CancelRegistry>,
) -> Result<ExportAlbumResult, String> {
    if chapters.is_empty() {
        return Err("没有可导出的章节".to_string());
    }
    if !want_images && !want_pdf_chapter && !want_pdf_merged {
        return Err("请至少选择一种导出内容".to_string());
    }

    let token = registry.token_for(&export_key);
    let cancelled = || token.is_cancelled();

    let root = if dest.trim().is_empty() {
        export_stage(&app, &export_key)?
    } else {
        let p = std::path::PathBuf::from(dest.trim());
        std::fs::create_dir_all(&p)
            .map_err(|e| export_failure("创建导出目录", format!("{}：{e}", p.display())))?;
        p
    };
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let mut guard = ExportGuard(dest.trim().is_empty().then(|| root.clone()));
    let base_name = format!("{}-JM{}", sanitize_path_component(&album_name), sanitize_path_component(&aid));
    let mut suffix = 0usize;
    let album_dir = loop {
        let path = root.join(if suffix == 0 { base_name.clone() } else { format!("{base_name} ({suffix})") });
        match std::fs::create_dir(&path) {
            Ok(()) => break path,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => suffix += 1,
            Err(e) => return Err(export_failure("创建漫画目录", e.to_string())),
        }
    };
    if guard.0.is_none() { guard.0 = Some(album_dir.clone()); }

    let chapter_total = chapters.len();
    let mut progress = ExportProgressEvent {
        export_key: export_key.clone(),
        phase: "prepare".into(),
        chapter_index: 0,
        chapter_total,
        chapter_title: String::new(),
        page: 0,
        page_total: 0,
        done: 0,
        total: 0,
        failed: 0,
        message: "正在准备章节…".into(),
    };
    emit_export_progress(&app, progress.clone());

    // ---- Plan: resolve every chapter's page list and split parameters -------
    let mut jobs: Vec<ExportJob> = Vec::new();
    let mut total_pages = 0usize;
    let mut skipped: Vec<String> = Vec::new();
    let mut first_error = String::new();
    for (index, chapter) in chapters.iter().enumerate() {
        if cancelled() {
            return Err("cancelled".to_string());
        }
        let chapter_id = json_to_string(&chapter.id).trim().to_string();
        if chapter_id.is_empty() {
            skipped.push(format!("第{}章（缺少章节 ID）", index + 1));
            continue;
        }
        let chapter_title = chapter
            .title
            .as_ref()
            .map(json_to_string)
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| format!("第{}话", index + 1));
        let prefix = format!("{:03}", index + 1);

        // One unreachable chapter must not sink the whole export.
        let raw = match api_chapter(chapter_id.clone(), cookies.clone()).await {
            Ok(v) => v,
            Err(e) => {
                logl!("[tauri][export] chapter {} fetch failed: {}", chapter_id, e);
                if first_error.is_empty() {
                    first_error = e;
                }
                skipped.push(format!("{chapter_title}（{first_error}）"));
                continue;
            }
        };
        let mut images: Vec<String> = raw
            .get("images")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        // Reading order comes from the numeric filename prefix.
        images.sort_by_key(|p| picture_page_key(p));
        if images.is_empty() {
            logl!("[tauri][export] chapter {} has no images, skipped", chapter_id);
            skipped.push(format!("{chapter_title}（没有图片）"));
            continue;
        }
        // The split parameters are keyed by the bare file name.
        let names: Vec<String> = images.iter().map(|p| picture_name_of(p)).collect();
        let urls: Vec<String> = images
            .iter()
            .map(|p| normalize_image_url(&img_base, &chapter_id, p))
            .collect();
        if urls.iter().any(|u| !u.starts_with("http")) {
            return Err(export_failure(
                "准备章节",
                format!("图片地址无效（图片域名：{:?}）", img_base),
            ));
        }
        let scramble_id = api_chapter_scramble_id(chapter_id.clone())
            .await
            .unwrap_or(220980);
        let nums = api_segmentation_nums(chapter_id.clone(), scramble_id, names)
            .await
            .unwrap_or_else(|_| vec![1; urls.len()]);

        total_pages += urls.len();
        jobs.push(ExportJob {
            dir_name: format!("{prefix}-{}", sanitize_path_component(&chapter_title)),
            pdf_name: format!("{prefix}-{}.pdf", sanitize_path_component(&chapter_title)),
            images: urls,
            nums,
        });
        progress.chapter_index = index + 1;
        progress.chapter_title = chapter_title;
        progress.total = total_pages;
        progress.message = format!("已准备 {}/{} 章", index + 1, chapter_total);
        emit_export_progress(&app, progress.clone());
    }

    if jobs.is_empty() {
        let detail = if first_error.is_empty() {
            "所选章节没有可导出的图片".to_string()
        } else {
            format!("所有章节都获取失败（{}）", first_error)
        };
        return Err(export_failure("准备章节", detail));
    }

    // ---- Export -------------------------------------------------------------
    let merged_name = format!("{}.pdf", sanitize_path_component(&album_name));
    let mut merged_writer = if want_pdf_merged {
        let path = album_dir.join(&merged_name);
        Some(pdf::PdfWriter::create(&path).map_err(|e| {
            export_failure("创建 PDF", format!("{}：{e}", path.display()))
        })?)
    } else {
        None
    };

    let mut written_images = 0usize;
    let mut failed = 0usize;
    let mut files: Vec<ExportFileRef> = Vec::new();
    let mut pdfs: Vec<ExportPdfFileInfo> = Vec::new();
    let rel_of = |path: &std::path::Path| {
        path.strip_prefix(&root)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/")
    };
    progress.phase = "images".into();
    progress.done = 0;
    progress.total = total_pages;
    progress.message = String::new();

    for (chapter_index, job) in jobs.iter().enumerate() {
        let image_dir = album_dir.join(&job.dir_name);
        if want_images {
            std::fs::create_dir_all(&image_dir)
                .map_err(|e| export_failure("创建章节目录", format!("{}：{e}", image_dir.display())))?;
        }
        let mut chapter_writer = if want_pdf_chapter {
            let path = album_dir.join(&job.pdf_name);
            Some(
                pdf::PdfWriter::create(&path)
                    .map_err(|e| export_failure("创建 PDF", format!("{}：{e}", path.display())))?,
            )
        } else {
            None
        };

        for (page_index, url) in job.images.iter().enumerate() {
            if cancelled() {
                return Err("cancelled".to_string());
            }
            let num = job.nums.get(page_index).copied().unwrap_or(1);
            progress.chapter_index = chapter_index + 1;
            progress.page = page_index + 1;
            progress.page_total = job.images.len();
            match fetch_descrambled_image(url, num).await {
                Ok((bytes, format)) => {
                    if want_images {
                        let path = image_dir
                            .join(format!("{:04}.{}", page_index + 1, image_extension(format)));
                        match std::fs::write(&path, &bytes) {
                            Ok(()) => {
                                written_images += 1;
                                files.push(ExportFileRef {
                                    rel: rel_of(&path),
                                    path: path.to_string_lossy().to_string(),
                                });
                            }
                            Err(e) => {
                                failed += 1;
                                logl!("[tauri][export] write image failed: {e}");
                            }
                        }
                    }
                    if chapter_writer.is_some() || merged_writer.is_some() {
                        // PDF pages need JPEG; anything else is transcoded once.
                        match pdf::to_jpeg(bytes, Some(format)) {
                            Ok((jpeg, w, h)) => {
                                let components =
                                    pdf::jpeg_size(&jpeg).map(|(_, _, c)| c).unwrap_or(3);
                                let mut page_ok = true;
                                if let Some(writer) = chapter_writer.as_mut() {
                                    if let Err(e) = writer.add_jpeg(&jpeg, w, h, components) {
                                        page_ok = false;
                                        logl!("[tauri][export] chapter pdf page failed: {e}");
                                    }
                                }
                                if let Some(writer) = merged_writer.as_mut() {
                                    if let Err(e) = writer.add_jpeg(&jpeg, w, h, components) {
                                        page_ok = false;
                                        logl!("[tauri][export] merged pdf page failed: {e}");
                                    }
                                }
                                if !page_ok {
                                    failed += 1;
                                }
                            }
                            Err(e) => {
                                failed += 1;
                                logl!("[tauri][export] pdf page failed: {e}");
                            }
                        }
                    }
                }
                Err(e) => {
                    failed += 1;
                    logl!("[tauri][export] image failed url={:?} err={}", url, e);
                }
            }
            progress.done += 1;
            progress.failed = failed;
            emit_export_progress(&app, progress.clone());
        }

        if let Some(writer) = chapter_writer {
            let path = album_dir.join(&job.pdf_name);
            match writer.finish() {
                Ok(0) => {
                    // Every page failed: don't leave an unreadable stub behind.
                    let _ = std::fs::remove_file(&path);
                    failed += 1;
                    logl!("[tauri][export] chapter pdf had no pages: {}", path.display());
                }
                Ok(pages) => {
                    files.push(ExportFileRef {
                        rel: rel_of(&path),
                        path: path.to_string_lossy().to_string(),
                    });
                    pdfs.push(ExportPdfFileInfo {
                        rel: rel_of(&path),
                        path: path.to_string_lossy().to_string(),
                        pages,
                    });
                }
                Err(e) => return Err(export_failure("写出 PDF", format!("{}：{e}", path.display()))),
            }
        }
    }

    let merged = match merged_writer {
        Some(writer) => {
            let path = album_dir.join(&merged_name);
            match writer.finish() {
                Ok(0) => {
                    let _ = std::fs::remove_file(&path);
                    failed += 1;
                    logl!("[tauri][export] merged pdf had no pages: {}", path.display());
                    None
                }
                Ok(pages) => {
                    files.push(ExportFileRef {
                        rel: rel_of(&path),
                        path: path.to_string_lossy().to_string(),
                    });
                    Some(ExportPdfFileInfo {
                        rel: rel_of(&path),
                        path: path.to_string_lossy().to_string(),
                        pages,
                    })
                }
                Err(e) => return Err(export_failure("写出 PDF", format!("{}：{e}", path.display()))),
            }
        }
        None => None,
    };

    progress.phase = "done".into();
    progress.message = format!(
        "完成：{} 个图片目录 / {} 个 PDF{}{}",
        jobs.len(),
        pdfs.len() + usize::from(merged.is_some()),
        if failed > 0 {
            format!("，失败 {failed} 张")
        } else {
            String::new()
        },
        if skipped.is_empty() {
            String::new()
        } else {
            format!("，跳过 {} 章", skipped.len())
        }
    );
    emit_export_progress(&app, progress.clone());

    logl!(
        "[tauri][export] done dir={} images={} failed={} pdfs={} merged={} skipped={:?}",
        album_dir.display(),
        written_images,
        failed,
        pdfs.len(),
        merged.is_some(),
        skipped
    );

    guard.0 = None;
    Ok(ExportAlbumResult {
        dir: album_dir.to_string_lossy().to_string(),
        images: written_images,
        failed,
        skipped,
        files,
        pdfs,
        merged,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(CancelRegistry::default())
        .plugin(tauri_plugin_edge_to_edge::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            if cfg!(target_os = "android") {
                if let Ok(base) = app.path().app_data_dir() {
                    let _ = std::fs::create_dir_all(&base);
                    let _ = std::fs::create_dir_all(base.join("jmcomic-logs"));
                    let _ = std::fs::create_dir_all(base.join("data"));
                    std::env::set_var("JM_CACHE_DIR", base.to_string_lossy().as_ref());
                    std::env::set_var(
                        "JM_LOG_DIR",
                        base.join("jmcomic-logs").to_string_lossy().as_ref(),
                    );
                    std::env::set_var("JM_DATA_DIR", base.join("data").to_string_lossy().as_ref());
                }
            }
            if let Ok(base) = resolve_read_cache_dir(app.handle()) {
                // No export can be running before the webview has started.
                let _ = std::fs::remove_dir_all(base.join("export-staging"));
            }
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                if let Err(e) = update_read_cache_stats(handle.clone()) {
                    logl!("[tauri][cache] scan failed: {e}");
                }
                std::thread::sleep(Duration::from_secs(600));
            });
            tauri::async_runtime::spawn(async {
                match fetch_api_domain_list().await {
                    Ok(list) => {
                        let count = list.len();
                        if let Err(e) = update_api_domain_cache(list) {
                            logl!("[tauri][api] update api domain cache failed: {e}");
                        } else {
                            logl!("[tauri][api] api domain cache updated: {count}");
                        }
                    }
                    Err(e) => {
                        logl!("[tauri][api] fetch api domain list failed: {e}");
                    }
                }
            });
            Ok(())
        })
        .register_uri_scheme_protocol("jmcache", |ctx, request| jmcache_protocol(ctx, request))
        .invoke_handler(tauri::generate_handler![
            greet,
            api_config_get,
            api_config_get_read_cache_max_mb,
            api_config_set_read_cache_max_mb,
            api_config_set_socks_proxy,
            api_session_clear,
            app_update_check,
            app_update_download,
            api_read_progress_upsert,
            api_read_progress_clear,
            api_read_progress_list,
            api_read_progress_replace,
            api_read_progress_export,
            api_read_progress_import,
            api_proxy_check,
            login,
            api_latest,
            api_promote,
            api_history,
            api_daily,
            api_daily_check,
            api_comments,
            api_comment_send,
            api_categories,
            api_read_cache_stats,
            api_read_offline_cache_get,
            api_read_offline_cache_upsert_album,
            api_read_offline_cache_upsert_chapter,
            api_read_cache_list,
            api_read_cache_remove,
            api_read_cache_refresh,
            api_read_cache_cleanup,
            api_register_captcha,
            api_register,
            api_register_verify,
            api_reset_password,
            api_verify_mail,
            api_api_base_current,
            api_api_base_list,
            api_api_base_select,
            api_api_base_latency,
            api_api_domain_fetch,
            api_category_search,
            api_cover_cache,
            api_search,
            api_album,
            api_chapter,
            api_comic_page_count,
            api_comic_extra_get,
            api_chapter_scramble_id,
            api_segmentation_nums,
            api_image_descramble,
            api_image_descramble_file,
            api_read_cache_verify,
            api_read_cancel,
            api_export_default_dir,
            api_export_album,
            api_export_release,
            api_favorites,
            api_favorite_toggle,
            api_favorite_folder_add,
            api_favorite_folder_del,
            api_favorite_folder_move,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
