//! 媒体层：封面解密 + HLS 代理。
//!
//! 站点封面是 AES-128-CBC 密文，m3u8 内部分片/key 又可能被 WebView 的 CORS 拦住，
//! 所以图片与视频统一走本地自定义协议（Windows/Android 为 `http://guoplay.localhost`，
//! macOS 为 `guoplay://localhost`，见 [`LOCAL_ORIGIN`]）。

use crate::net::{
    fetch_bytes, fetch_bytes_lane, fetch_bytes_with_url_lane, get_media_stream, MediaLane,
    MediaNetError,
};
use aes::cipher::{BlockDecrypt, KeyInit};
use aes::Aes128;
use bytes::Bytes;
use futures_util::{stream, Stream, StreamExt};
use http::{header, HeaderValue, StatusCode as HttpStatusCode};
use http_body::Frame;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Empty, Full, StreamBody};
use once_cell::sync::Lazy;
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::task::{Context, Poll};
use std::time::SystemTime;
use tauri::http::{Response, StatusCode};
use tokio::sync::watch;

pub type ProxyBody = UnsyncBoxBody<Bytes, std::io::Error>;

const MAX_PLAYLIST_BYTES: usize = 2 * 1024 * 1024;

struct PermitStream {
    inner: Pin<Box<dyn Stream<Item = Result<Frame<Bytes>, std::io::Error>> + Send>>,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl Stream for PermitStream {
    type Item = Result<Frame<Bytes>, std::io::Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.inner.as_mut().poll_next(cx)
    }
}

struct SharedBytes(Arc<Vec<u8>>);

impl AsRef<[u8]> for SharedBytes {
    fn as_ref(&self) -> &[u8] {
        self.0.as_slice()
    }
}

fn bytes_from_arc(arc: Arc<Vec<u8>>) -> Bytes {
    Bytes::from_owner(SharedBytes(arc))
}

fn empty_body() -> ProxyBody {
    BodyExt::boxed_unsync(Empty::new().map_err(|never| match never {}))
}

fn full_body(bytes: Bytes) -> ProxyBody {
    BodyExt::boxed_unsync(Full::new(bytes).map_err(|never| match never {}))
}

fn boxed_stream(guarded: PermitStream) -> ProxyBody {
    BodyExt::boxed_unsync(StreamBody::new(guarded))
}

/// 本平台自定义协议的完整基址。
///
/// Tauri 的自定义协议地址随平台不同：Windows / Android 是 `http://<scheme>.localhost`，
/// macOS / iOS / Linux 是 `<scheme>://localhost`。m3u8 里的分片与 key 地址按它改写。
/// 前端 `src/api.ts` 的 `LOCAL` 必须与此一致，否则封面与视频全部加载失败。
#[cfg(any(target_os = "windows", target_os = "android"))]
pub const LOCAL_ORIGIN: &str = "http://guoplay.localhost";
#[cfg(not(any(target_os = "windows", target_os = "android")))]
pub const LOCAL_ORIGIN: &str = "guoplay://localhost";

static CACHE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
struct CacheEntry<V> {
    access: u64,
    bytes: usize,
    val: V,
}

struct CachePool<V> {
    max_entries: usize,
    max_bytes: usize,
    total_bytes: usize,
    entries: HashMap<String, CacheEntry<V>>,
}

impl<V: Clone> CachePool<V> {
    fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            max_entries,
            max_bytes,
            total_bytes: 0,
            entries: HashMap::new(),
        }
    }

    fn get(&mut self, key: &str) -> Option<V> {
        let seq = CACHE_SEQ.fetch_add(1, Ordering::Relaxed);
        if let Some(entry) = self.entries.get_mut(key) {
            entry.access = seq;
            return Some(entry.val.clone());
        }
        None
    }

    fn put(&mut self, key: String, val: V, bytes: usize) {
        if let Some(prev) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.bytes);
        }
        if self.max_entries == 0 || bytes > self.max_bytes {
            return;
        }
        while self.entries.len() >= self.max_entries
            || self.total_bytes.saturating_add(bytes) > self.max_bytes
        {
            let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.access)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest_key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            }
        }
        let seq = CACHE_SEQ.fetch_add(1, Ordering::Relaxed);
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.entries.insert(key, CacheEntry { access: seq, bytes, val });
    }

    #[cfg(test)]
    fn remove(&mut self, key: &str) {
        if let Some(prev) = self.entries.remove(key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.bytes);
        }
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.entries.shrink_to_fit();
        self.total_bytes = 0;
    }

    fn stats(&self) -> (usize, usize) {
        (self.entries.len(), self.total_bytes)
    }
}

type BytesCache = Lazy<Mutex<CachePool<Arc<Vec<u8>>>>>;
type TypedBytesCache = Lazy<Mutex<CachePool<(String, Arc<Vec<u8>>)>>>;

#[cfg(target_os = "android")]
const IMG_CACHE_MAX: usize = 48;
#[cfg(not(target_os = "android"))]
const IMG_CACHE_MAX: usize = 120;
#[cfg(target_os = "android")]
const IMG_CACHE_MAX_BYTES: usize = 24 * 1024 * 1024;
#[cfg(not(target_os = "android"))]
const IMG_CACHE_MAX_BYTES: usize = 64 * 1024 * 1024;
const IMG_DISK_MAX_BYTES: u64 = 96 * 1024 * 1024;
const IMG_DISK_MAX_ENTRY_BYTES: usize = 8 * 1024 * 1024;

#[cfg(target_os = "android")]
const PL_CACHE_MAX: usize = 20;
#[cfg(not(target_os = "android"))]
const PL_CACHE_MAX: usize = 60;
#[cfg(target_os = "android")]
const PL_CACHE_MAX_BYTES: usize = 4 * 1024 * 1024;
#[cfg(not(target_os = "android"))]
const PL_CACHE_MAX_BYTES: usize = 8 * 1024 * 1024;

#[cfg(target_os = "android")]
const KEY_CACHE_MAX: usize = 64;
#[cfg(not(target_os = "android"))]
const KEY_CACHE_MAX: usize = 120;
#[cfg(target_os = "android")]
const KEY_CACHE_MAX_BYTES: usize = 1024 * 1024;
#[cfg(not(target_os = "android"))]
const KEY_CACHE_MAX_BYTES: usize = 2 * 1024 * 1024;

#[cfg(target_os = "android")]
const SEG_CACHE_MAX: usize = 8;
#[cfg(not(target_os = "android"))]
const SEG_CACHE_MAX: usize = 16;
#[cfg(target_os = "android")]
const SEG_CACHE_POOL_MAX_BYTES: usize = 12 * 1024 * 1024;
#[cfg(not(target_os = "android"))]
const SEG_CACHE_POOL_MAX_BYTES: usize = 32 * 1024 * 1024;

#[cfg(target_os = "android")]
const SEG_CACHE_MAX_BYTES: usize = 2 * 1024 * 1024;
#[cfg(not(target_os = "android"))]
const SEG_CACHE_MAX_BYTES: usize = 4 * 1024 * 1024;

static IMG_CACHE: BytesCache =
    Lazy::new(|| Mutex::new(CachePool::new(IMG_CACHE_MAX, IMG_CACHE_MAX_BYTES)));
static IMG_DISK_DIR: Lazy<RwLock<Option<PathBuf>>> = Lazy::new(|| RwLock::new(None));
static IMG_DISK_TMP_SEQ: AtomicU64 = AtomicU64::new(1);
static IMG_DISK_EST_BYTES: AtomicU64 = AtomicU64::new(0);
static IMG_DISK_WRITES: AtomicUsize = AtomicUsize::new(0);

/// 绑定封面 L2 磁盘缓存目录（通常为 `app_cache_dir/cover_cache`）。
pub fn bind_cover_cache_dir(base_dir: &Path) {
    let dir = base_dir.join("cover_cache");
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let (_, existing_bytes) = disk_cache_stats_sync(&dir);
    IMG_DISK_EST_BYTES.store(existing_bytes, Ordering::Relaxed);
    if let Ok(mut g) = IMG_DISK_DIR.write() {
        *g = Some(dir);
    }
}

fn cover_disk_dir() -> Option<PathBuf> {
    IMG_DISK_DIR.read().ok().and_then(|g| g.clone())
}

fn cover_disk_enabled_for_current_space() -> bool {
    matches!(crate::space::current_space(), Some(space) if !space.locked)
}

fn cover_cache_key_hex(
    space_id: &str,
    decrypt_cfg: Option<&DecryptKeyIv>,
    url: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update((space_id.len() as u64).to_le_bytes());
    hasher.update(space_id.as_bytes());
    match decrypt_cfg {
        Some((key, iv)) => {
            hasher.update([1u8]);
            hasher.update(key);
            hasher.update(iv);
        }
        None => {
            hasher.update([0u8]);
        }
    }
    hasher.update((url.len() as u64).to_le_bytes());
    hasher.update(url.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn is_disk_cache_img(path: &Path) -> bool {
    path.extension().and_then(|s| s.to_str()) == Some("img")
}

fn disk_cache_stats_sync(dir: &Path) -> (usize, u64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (0, 0);
    };
    let mut count = 0usize;
    let mut bytes = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if !is_disk_cache_img(&path) {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                count += 1;
                bytes = bytes.saturating_add(meta.len());
            }
        }
    }
    (count, bytes)
}

fn disk_cover_read(dir: &Path, key_hex: &str) -> Option<Vec<u8>> {
    let path = dir.join(format!("{key_hex}.img"));
    let bytes = std::fs::read(&path).ok()?;
    if image_kind(&bytes).is_none() {
        let _ = std::fs::remove_file(&path);
        return None;
    }
    if let Ok(file) = std::fs::OpenOptions::new().write(true).open(&path) {
        let _ = file.set_modified(SystemTime::now());
    }
    Some(bytes)
}

fn evict_disk_cache_in(dir: &Path, max_bytes: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<(SystemTime, PathBuf, u64)> = Vec::new();
    let mut total = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.contains(".tmp.") {
            // 清理遗留超过 60s 的临时写文件
            if let Ok(meta) = entry.metadata() {
                let stale = meta
                    .modified()
                    .ok()
                    .and_then(|m| SystemTime::now().duration_since(m).ok())
                    .is_some_and(|age| age.as_secs() > 60);
                if stale {
                    let _ = std::fs::remove_file(&path);
                }
            }
            continue;
        }
        if !is_disk_cache_img(&path) {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                let len = meta.len();
                let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                total = total.saturating_add(len);
                items.push((mtime, path, len));
            }
        }
    }
    if total <= max_bytes {
        IMG_DISK_EST_BYTES.store(total, Ordering::Relaxed);
        return;
    }
    let target = (max_bytes.saturating_mul(8)) / 10;
    items.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    for (_, path, len) in items {
        if total <= target {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(len);
        }
    }
    IMG_DISK_EST_BYTES.store(total, Ordering::Relaxed);
}

fn disk_cover_write_atomic(dir: &Path, key_hex: &str, bytes: &[u8], max_bytes: u64) {
    if bytes.is_empty() || bytes.len() > IMG_DISK_MAX_ENTRY_BYTES || (bytes.len() as u64) > max_bytes {
        return;
    }
    let seq = IMG_DISK_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = dir.join(format!("{key_hex}.tmp.{seq}"));
    let final_path = dir.join(format!("{key_hex}.img"));
    if std::fs::write(&tmp_path, bytes).is_err() {
        let _ = std::fs::remove_file(&tmp_path);
        return;
    }
    if std::fs::rename(&tmp_path, &final_path).is_err() {
        let _ = std::fs::remove_file(&tmp_path);
        return;
    }
    let est = IMG_DISK_EST_BYTES
        .fetch_add(bytes.len() as u64, Ordering::Relaxed)
        .saturating_add(bytes.len() as u64);
    let writes = IMG_DISK_WRITES.fetch_add(1, Ordering::Relaxed);
    if est > max_bytes || writes.is_multiple_of(32) {
        evict_disk_cache_in(dir, max_bytes);
    }
}
static PL_CACHE: BytesCache =
    Lazy::new(|| Mutex::new(CachePool::new(PL_CACHE_MAX, PL_CACHE_MAX_BYTES)));
static KEY_CACHE: TypedBytesCache =
    Lazy::new(|| Mutex::new(CachePool::new(KEY_CACHE_MAX, KEY_CACHE_MAX_BYTES)));
static SEG_CACHE: TypedBytesCache =
    Lazy::new(|| Mutex::new(CachePool::new(SEG_CACHE_MAX, SEG_CACHE_POOL_MAX_BYTES)));

fn cache_get<V: Clone>(pool: &Mutex<CachePool<V>>, key: &str) -> Option<V> {
    pool.lock().ok()?.get(key)
}

fn cache_put<V: Clone>(pool: &Mutex<CachePool<V>>, key: String, val: V, bytes: usize) {
    if let Ok(mut p) = pool.lock() {
        p.put(key, val, bytes);
    }
}

type FlightMap<V> = HashMap<String, watch::Receiver<Option<Result<V, MediaNetError>>>>;

struct SingleFlight<V> {
    in_flight: Arc<Mutex<FlightMap<V>>>,
}

struct FlightCleanupGuard<V: Clone + Send + Sync + 'static> {
    in_flight: Arc<Mutex<FlightMap<V>>>,
    key: String,
    tx: Option<watch::Sender<Option<Result<V, MediaNetError>>>>,
}

impl<V: Clone + Send + Sync + 'static> FlightCleanupGuard<V> {
    fn finish(&mut self, res: Result<V, MediaNetError>) {
        if let Ok(mut map) = self.in_flight.lock() {
            map.remove(&self.key);
        }
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(Some(res));
        }
    }
}

impl<V: Clone + Send + Sync + 'static> Drop for FlightCleanupGuard<V> {
    fn drop(&mut self) {
        if let Some(tx) = self.tx.take() {
            if let Ok(mut map) = self.in_flight.lock() {
                map.remove(&self.key);
            }
            let _ = tx.send(Some(Err(MediaNetError::Upstream(
                "并发请求意外中止".to_string(),
            ))));
        }
    }
}

impl<V: Clone + Send + Sync + 'static> SingleFlight<V> {
    fn new() -> Self {
        Self {
            in_flight: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    async fn run<F, Fut>(&self, key: String, work: F) -> Result<V, MediaNetError>
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = Result<V, MediaNetError>> + Send + 'static,
    {
        let mut rx = {
            let mut map = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(rx) = map.get(&key) {
                rx.clone()
            } else {
                let (tx, rx) = watch::channel(None);
                map.insert(key.clone(), rx.clone());
                let guard_in_flight = self.in_flight.clone();
                tokio::spawn(async move {
                    let mut guard = FlightCleanupGuard {
                        in_flight: guard_in_flight,
                        key,
                        tx: Some(tx),
                    };
                    let res = work().await;
                    guard.finish(res);
                });
                rx
            }
        };

        let outcome = match rx.wait_for(|v| v.is_some()).await {
            Ok(guard) => guard
                .as_ref()
                .cloned()
                .unwrap_or_else(|| Err(MediaNetError::Upstream("并发请求状态为空".to_string()))),
            Err(_) => Err(MediaNetError::Upstream("并发请求已中止".to_string())),
        };
        outcome
    }
}

#[derive(Clone)]
enum SegFlightOutcome {
    Cached { mime: String, data: Arc<Vec<u8>> },
    StreamSeparately,
}

static IMG_FLIGHT: Lazy<SingleFlight<(String, Arc<Vec<u8>>)>> = Lazy::new(SingleFlight::new);
static PL_FLIGHT: Lazy<SingleFlight<Arc<Vec<u8>>>> = Lazy::new(SingleFlight::new);
static SEG_FLIGHT: Lazy<SingleFlight<SegFlightOutcome>> = Lazy::new(SingleFlight::new);

/* ───────────────────────── AES ───────────────────────── */

type DecryptKeyIv = ([u8; 16], [u8; 16]);
static IMAGE_DECRYPT_CONFIG: Lazy<RwLock<Option<DecryptKeyIv>>> = Lazy::new(|| RwLock::new(None));

pub fn set_image_decryption_config(config: Option<DecryptKeyIv>) {
    if let Ok(mut guard) = IMAGE_DECRYPT_CONFIG.write() {
        *guard = config;
    }
}

fn image_decryption_config() -> Option<DecryptKeyIv> {
    IMAGE_DECRYPT_CONFIG.read().ok().and_then(|guard| *guard)
}

fn aes_cbc_decrypt(data: &[u8], key: &[u8; 16], iv: &[u8; 16]) -> Option<Vec<u8>> {
    if data.is_empty() || !data.len().is_multiple_of(16) {
        return None;
    }
    let cipher = Aes128::new_from_slice(key).ok()?;
    let mut prev = *iv;
    let mut out = Vec::with_capacity(data.len());
    for chunk in data.chunks(16) {
        let mut ct = [0u8; 16];
        ct.copy_from_slice(chunk);
        let mut block = ct;
        cipher.decrypt_block((&mut block).into());
        for i in 0..16 {
            out.push(block[i] ^ prev[i]);
        }
        prev = ct;
    }
    Some(out)
}

fn strip_padding(mut buf: Vec<u8>) -> Option<Vec<u8>> {
    let pad = *buf.last()? as usize;
    if pad == 0 || pad > 16 || buf.len() < pad {
        return None;
    }
    if !buf[buf.len() - pad..].iter().all(|b| *b as usize == pad) {
        return None;
    }
    buf.truncate(buf.len() - pad);
    Some(buf)
}

fn image_kind(buf: &[u8]) -> Option<&'static str> {
    if buf.len() < 12 {
        return None;
    }
    if buf[0] == 0xFF && buf[1] == 0xD8 {
        return Some("image/jpeg");
    }
    if buf.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        return Some("image/png");
    }
    if buf.starts_with(b"GIF8") {
        return Some("image/gif");
    }
    if buf.starts_with(b"RIFF") && &buf[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if &buf[4..8] == b"ftyp"
        && matches!(
            &buf[8..12],
            b"avif" | b"avis" | b"heic" | b"heix" | b"mif1" | b"msf1"
        )
    {
        return Some("image/avif");
    }
    if buf.starts_with(b"BM") {
        return Some("image/bmp");
    }
    if buf.starts_with(&[0x00, 0x00, 0x01, 0x00]) {
        return Some("image/x-icon");
    }
    if buf.starts_with(b"II*\0") || buf.starts_with(b"MM\0*") {
        return Some("image/tiff");
    }
    None
}

fn strip_decrypted_image(dec: Vec<u8>) -> Option<(&'static str, Vec<u8>)> {
    if let Some(stripped) = strip_padding(dec.clone()) {
        if let Some(kind) = image_kind(&stripped) {
            return Some((kind, stripped));
        }
    }
    // 兼容少量上游使用 Zero-Padding / 无填充加密封面：仅在结果匹配已知栅格图魔数时放行。
    if let Some(last_nz) = dec.iter().rposition(|&b| b != 0) {
        if last_nz + 1 < dec.len() {
            let trimmed = dec[..=last_nz].to_vec();
            if let Some(kind) = image_kind(&trimmed) {
                return Some((kind, trimmed));
            }
        }
    }
    if let Some(kind) = image_kind(&dec) {
        return Some((kind, dec));
    }
    None
}

/// 取封面：命中缓存直接返回，否则经 Single-Flight 去重后走 Image 并发通道下载并按需解密。
pub async fn load_image_lane(url: &str) -> Result<(String, Arc<Vec<u8>>), MediaNetError> {
    let space_id = crate::space::active_space_id();
    let captured_epoch = crate::api::current_space_epoch();
    let allow_disk = cover_disk_enabled_for_current_space();
    let decrypt_cfg = image_decryption_config();
    let cache_key = cover_cache_key_hex(&space_id, decrypt_cfg.as_ref(), url);
    if let Some(hit) = cache_get(&IMG_CACHE, &cache_key) {
        let kind = image_kind(&hit).unwrap_or("image/jpeg");
        return Ok((kind.to_string(), hit));
    }
    let url_owned = url.to_string();
    IMG_FLIGHT
        .run(cache_key.clone(), move || async move {
            if let Some(hit) = cache_get(&IMG_CACHE, &cache_key) {
                let kind = image_kind(&hit).unwrap_or("image/jpeg");
                return Ok((kind.to_string(), hit));
            }
            let disk_dir = allow_disk.then(cover_disk_dir).flatten();
            if let Some(dir) = disk_dir.clone() {
                let hex = cache_key.clone();
                if let Ok(Some(disk_bytes)) =
                    tokio::task::spawn_blocking(move || disk_cover_read(&dir, &hex)).await
                {
                    let kind = image_kind(&disk_bytes).unwrap_or("image/jpeg").to_string();
                    let byte_len = disk_bytes.len();
                    let arc = Arc::new(disk_bytes);
                    if crate::api::current_space_epoch() == captured_epoch {
                        cache_put(&IMG_CACHE, cache_key, arc.clone(), byte_len);
                    }
                    return Ok((kind, arc));
                }
            }
            let (_, bytes) = fetch_bytes_lane(&url_owned, MediaLane::Image).await?;
            let (sniffed, plain) = if let Some(kind) = image_kind(&bytes) {
                (kind, bytes)
            } else if let Some((key, iv)) = decrypt_cfg {
                let dec = aes_cbc_decrypt(&bytes, &key, &iv)
                    .ok_or_else(|| MediaNetError::Upstream("封面解密失败".to_string()))?;
                strip_decrypted_image(dec)
                    .ok_or_else(|| MediaNetError::Upstream("封面解密后不是有效图片".to_string()))?
            } else {
                return Err(MediaNetError::Upstream("封面不是有效图片".to_string()));
            };
            let kind = sniffed.to_string();
            let byte_len = plain.len();
            let arc = Arc::new(plain);
            if crate::api::current_space_epoch() == captured_epoch {
                cache_put(&IMG_CACHE, cache_key.clone(), arc.clone(), byte_len);
                if allow_disk {
                    if let Some(dir) = disk_dir {
                        let arc_disk = arc.clone();
                        // 后台异步落盘，避免磁盘 I/O 或 LRU 扫描阻塞首屏封面返回。
                        drop(tokio::task::spawn_blocking(move || {
                            disk_cover_write_atomic(
                                &dir,
                                &cache_key,
                                &arc_disk,
                                IMG_DISK_MAX_BYTES,
                            );
                        }));
                    }
                }
            }
            Ok((kind, arc))
        })
        .await
}

/// 取封面（兼容旧签名与单测）。
pub async fn load_image(url: &str) -> Result<(String, Arc<Vec<u8>>), String> {
    load_image_lane(url)
        .await
        .map_err(MediaNetError::into_message)
}

/* ───────────────────────── HLS ───────────────────────── */

fn enc(s: &str) -> String {
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}

fn dec(s: &str) -> String {
    percent_decode_str(s).decode_utf8_lossy().to_string()
}

fn absolutize_with_base(base_parsed: Option<&url::Url>, base_raw: &str, target: &str) -> String {
    if target.starts_with("http://") || target.starts_with("https://") {
        return target.to_string();
    }
    if let Some(b) = base_parsed {
        if let Ok(j) = b.join(target) {
            return j.to_string();
        }
    } else if let Ok(b) = url::Url::parse(base_raw) {
        if let Ok(j) = b.join(target) {
            return j.to_string();
        }
    }
    target.to_string()
}

#[cfg(test)]
fn absolutize(base: &str, target: &str) -> String {
    let parsed = url::Url::parse(base).ok();
    absolutize_with_base(parsed.as_ref(), base, target)
}

/// 属性列表中的引号内可含逗号，不能直接 split(',')。
fn hls_attributes(line: &str) -> Option<(&str, Vec<&str>)> {
    let (tag, rest) = line.split_once(':')?;
    let mut attributes = Vec::new();
    let mut quoted = false;
    let mut start = 0;
    for (i, ch) in rest.char_indices() {
        if ch == '"' {
            quoted = !quoted;
        }
        if ch == ',' && !quoted {
            attributes.push(&rest[start..i]);
            start = i + 1;
        }
    }
    attributes.push(&rest[start..]);
    Some((tag, attributes))
}

fn rewrite_uri_attributes_into(
    base_parsed: Option<&url::Url>,
    base_raw: &str,
    line: &str,
    prefix: &str,
    out: &mut String,
) {
    let Some((tag, attributes)) = hls_attributes(line) else {
        out.push_str(line);
        return;
    };
    out.push_str(tag);
    out.push(':');
    for (idx, attribute) in attributes.into_iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        if let Some((key, value)) = attribute.split_once('=') {
            if key.trim().eq_ignore_ascii_case("URI") {
                if let Some(uri) = value
                    .trim()
                    .strip_prefix('"')
                    .and_then(|v| v.strip_suffix('"'))
                {
                    let abs_uri = absolutize_with_base(base_parsed, base_raw, uri);
                    out.push_str(key);
                    out.push_str("=\"");
                    out.push_str(prefix);
                    out.push_str("/seg?u=");
                    out.push_str(&enc(&abs_uri));
                    out.push('"');
                    continue;
                }
            }
        }
        out.push_str(attribute);
    }
}

#[cfg(test)]
fn map_uri_attributes(line: &str, mut rewrite: impl FnMut(&str) -> String) -> String {
    let Some((tag, attributes)) = hls_attributes(line) else {
        return line.to_string();
    };
    let mapped: Vec<String> = attributes
        .into_iter()
        .map(|attribute| {
            if let Some((key, value)) = attribute.split_once('=') {
                if key.trim() == "URI" {
                    if let Some(uri) = value
                        .trim()
                        .strip_prefix('"')
                        .and_then(|v| v.strip_suffix('"'))
                    {
                        return format!("{key}=\"{}\"", rewrite(uri));
                    }
                }
            }
            attribute.to_string()
        })
        .collect();
    format!("{tag}:{}", mapped.join(","))
}

#[cfg(test)]
fn rewrite_uri_attr(line: &str, prefix: &str) -> String {
    map_uri_attributes(line, |uri| format!("{prefix}/seg?u={}", enc(uri)))
}

#[cfg(test)]
fn absolutize_uri_in_attr(base: &str, line: &str) -> String {
    map_uri_attributes(line, |uri| absolutize(base, uri))
}

/// 取 m3u8 并把 key / 子列表 / 分片地址改写到本地代理前缀（带缓存与 Single-Flight 去重）。
pub async fn load_playlist_lane(url: &str, prefix: &str) -> Result<Arc<Vec<u8>>, MediaNetError> {
    let cache_key = format!("{prefix}|{url}");
    if let Some(hit) = cache_get(&PL_CACHE, &cache_key) {
        return Ok(hit);
    }
    let space_id = crate::space::active_space_id();
    let captured_epoch = crate::api::current_space_epoch();
    let url_owned = url.to_string();
    let prefix_owned = prefix.to_string();
    let flight_key = format!("{space_id}|{captured_epoch}|{cache_key}");
    PL_FLIGHT
        .run(flight_key, move || async move {
            if let Some(hit) = cache_get(&PL_CACHE, &cache_key) {
                return Ok(hit);
            }
            let (_, final_url, bytes) = fetch_bytes_with_url_lane(&url_owned, MediaLane::Stream).await?;
            let text = std::str::from_utf8(&bytes)
                .map_err(|_| MediaNetError::Upstream("播放列表不是 UTF-8 文本".to_string()))?;
            let stripped_text = text.trim_start_matches(|c: char| c == '\u{feff}' || c.is_ascii_whitespace());
            if !stripped_text.starts_with("#EXTM3U") {
                return Err(MediaNetError::Upstream("响应不是 HLS 播放列表".to_string()));
            }
            // 使用重定向后的最终地址作为相对分片/子清单的基址，防止 302 跨目录/跨 CDN 404。
            let rewritten = rewrite_playlist(&final_url, stripped_text, &prefix_owned).into_bytes();
            let byte_len = rewritten.len();
            let arc = Arc::new(rewritten);
            if crate::api::current_space_epoch() == captured_epoch {
                cache_put(&PL_CACHE, cache_key, arc.clone(), byte_len);
            }
            Ok(arc)
        })
        .await
}

/// 取 m3u8（兼容旧签名）。
pub async fn load_playlist(url: &str, prefix: &str) -> Result<Arc<Vec<u8>>, String> {
    load_playlist_lane(url, prefix)
        .await
        .map_err(MediaNetError::into_message)
}

fn rewrite_playlist(url: &str, text: &str, prefix: &str) -> String {
    let base_parsed = url::Url::parse(url).ok();
    let mut out = String::with_capacity(text.len() + 512);
    for raw in text.trim_start_matches(|c: char| c == '\u{feff}' || c.is_ascii_whitespace()).lines() {
        let line = raw.trim();
        if line.is_empty() {
            out.push('\n');
            continue;
        }
        if line.starts_with('#') {
            let upper = line.to_ascii_uppercase();
            // 禁用可派生 URL 的内容引导；DATERANGE 保留时间线/SCTE-35 元数据。
            if upper.starts_with("#EXT-X-CONTENT-STEERING:") {
                continue;
            }
            if upper.starts_with("#EXT-X-DATERANGE:") {
                if let Some((tag, attributes)) = hls_attributes(line) {
                    let safe: Vec<&str> = attributes
                        .into_iter()
                        .filter(|attribute| {
                            let key = attribute
                                .split('=')
                                .next()
                                .unwrap_or("")
                                .trim()
                                .to_ascii_uppercase();
                            !key.contains("URI") && key != "X-ASSET-LIST"
                        })
                        .collect();
                    out.push_str(&format!("{tag}:{}\n", safe.join(",")));
                }
                continue;
            }
            if line.contains('=') && upper.contains("URI") {
                // KEY/MAP/MEDIA/SESSION-KEY/PART/PRELOAD-HINT 等 URI 都必须经过目标检查（单遍扫描改写）。
                rewrite_uri_attributes_into(base_parsed.as_ref(), url, line, prefix, &mut out);
            } else {
                out.push_str(line);
            }
        } else {
            let absolute = absolutize_with_base(base_parsed.as_ref(), url, line);
            out.push_str(prefix);
            out.push_str("/seg?u=");
            out.push_str(&enc(&absolute));
        }
        out.push('\n');
    }

    out
}

/// 加载分片或 AES Key（带内存缓存，避免拖动进度条时重复拉取同一 Key 或分片导致卡顿）。
pub async fn load_segment(url: &str) -> Result<(Option<String>, Arc<Vec<u8>>), String> {
    if let Some((ctype, hit)) = cache_get(&KEY_CACHE, url) {
        return Ok((Some(ctype), hit));
    }
    if let Some((ctype, hit)) = cache_get(&SEG_CACHE, url) {
        return Ok((Some(ctype), hit));
    }
    let captured_epoch = crate::api::current_space_epoch();
    let (ctype, bytes) = fetch_bytes(url).await?;
    let mime = infer_segment_mime(url, ctype.as_deref());
    let len = bytes.len();
    let arc = Arc::new(bytes);
    if crate::api::current_space_epoch() == captured_epoch {
        if len <= 65536 {
            cache_put(&KEY_CACHE, url.to_string(), (mime.clone(), arc.clone()), len);
        } else if len <= SEG_CACHE_MAX_BYTES {
            cache_put(&SEG_CACHE, url.to_string(), (mime.clone(), arc.clone()), len);
        }
    }
    Ok((Some(mime), arc))
}

/// 汇总封面与媒体（m3u8 / Key / 分片）内存与磁盘缓存占用统计。
pub fn cache_stats() -> serde_json::Value {
    let (img_count, img_bytes) = IMG_CACHE.lock().map(|p| p.stats()).unwrap_or((0, 0));
    let (disk_count, disk_bytes) = cover_disk_dir()
        .as_deref()
        .map(disk_cache_stats_sync)
        .unwrap_or((0, 0));
    let (pl_count, pl_bytes) = PL_CACHE.lock().map(|p| p.stats()).unwrap_or((0, 0));
    let (key_count, key_bytes) = KEY_CACHE.lock().map(|p| p.stats()).unwrap_or((0, 0));
    let (seg_count, seg_bytes) = SEG_CACHE.lock().map(|p| p.stats()).unwrap_or((0, 0));
    let media_count = pl_count + key_count + seg_count;
    let media_bytes = pl_bytes + key_bytes + seg_bytes;
    let img_total_bytes = (img_bytes as u64).saturating_add(disk_bytes);
    serde_json::json!({
        "images": {
            "count": img_count + disk_count,
            "bytes": img_total_bytes,
            "disk_count": disk_count,
            "disk_bytes": disk_bytes,
        },
        "media": { "count": media_count, "bytes": media_bytes },
        "total_bytes": img_total_bytes.saturating_add(media_bytes as u64),
    })
}

/// 仅清空封面内存与磁盘 L2 缓存。
pub fn clear_image_caches() {
    if let Ok(mut g) = IMG_CACHE.lock() {
        g.clear();
    }
    if let Some(dir) = cover_disk_dir() {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let name = entry.file_name();
                if is_disk_cache_img(&path) || name.to_string_lossy().contains(".tmp.") {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
        IMG_DISK_EST_BYTES.store(0, Ordering::Relaxed);
    }
}

/// 仅清空播放列表 / Key / 分片内存缓存。
pub fn clear_stream_caches() {
    if let Ok(mut g) = PL_CACHE.lock() {
        g.clear();
    }
    if let Ok(mut g) = KEY_CACHE.lock() {
        g.clear();
    }
    if let Ok(mut g) = SEG_CACHE.lock() {
        g.clear();
    }
}

/// 仅清空全部内存缓存（保留非锁定空间的磁盘封面缓存，供跨空间切换使用）。
pub fn clear_memory_caches() {
    if let Ok(mut g) = IMG_CACHE.lock() {
        g.clear();
    }
    clear_stream_caches();
}

/// 清空封面 / 播放列表 / 分片内存缓存并回收虚拟内存
pub fn clear_caches() {
    clear_image_caches();
    clear_stream_caches();
}

fn extract_seg_target(fragment: &str) -> Option<String> {
    let (_, encoded) = fragment.split_once("/seg?u=")?;
    let raw = encoded
        .split(['"', '\'', ' ', '\r', '\n'])
        .next()
        .unwrap_or("");
    let decoded = dec(raw);
    if decoded.is_empty() {
        None
    } else {
        Some(decoded)
    }
}

fn extract_prewarm_targets(rewritten_playlist: &str) -> (Option<String>, Option<String>) {
    let mut key_url: Option<String> = None;
    let mut seg_url: Option<String> = None;
    for raw in rewritten_playlist.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if key_url.is_none() && line.to_ascii_uppercase().starts_with("#EXT-X-KEY:") {
            key_url = extract_seg_target(line);
        } else if seg_url.is_none() && !line.starts_with('#') {
            seg_url = extract_seg_target(line);
        }
        if key_url.is_some() && seg_url.is_some() {
            break;
        }
    }
    (key_url, seg_url)
}

async fn prewarm_bounded_resource(target: &str, origin: &str, captured_epoch: u64) {
    if crate::api::current_space_epoch() != captured_epoch {
        return;
    }
    let Ok(parsed) = crate::network_policy::parse_target(target) else {
        return;
    };
    let Some(host) = parsed.host_str() else {
        return;
    };
    if crate::net::available_media_permits(MediaLane::Stream, host) < 2 {
        return;
    }
    let pl_key = format!("{origin}|{target}");
    if cache_get(&KEY_CACHE, target).is_some()
        || cache_get(&SEG_CACHE, target).is_some()
        || cache_get(&PL_CACHE, &pl_key).is_some()
    {
        return;
    }

    let Ok((resp, _permit)) = get_media_stream(target, None, MediaLane::Stream, true).await else {
        return;
    };
    if !resp.status().is_success() {
        return;
    }
    let final_url = resp.url().to_string();
    let upstream_ctype = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let declared_playlist = upstream_ctype
        .as_deref()
        .is_some_and(|t| t.to_ascii_lowercase().contains("mpegurl"));
    let max_bytes = if declared_playlist {
        MAX_PLAYLIST_BYTES
    } else {
        SEG_CACHE_MAX_BYTES
    };
    if resp
        .content_length()
        .is_some_and(|len| len > max_bytes as u64)
    {
        return;
    }
    let cap = resp
        .content_length()
        .and_then(|n| usize::try_from(n).ok())
        .map_or(0, |n| n.min(max_bytes).min(64 * 1024));
    let mut buf = Vec::with_capacity(cap);
    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let Ok(chunk) = chunk_res else {
            return;
        };
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return;
        }
        buf.extend_from_slice(&chunk);
    }

    if crate::api::current_space_epoch() != captured_epoch {
        return;
    }
    if declared_playlist || is_extm3u_prefix(&buf) {
        if let Ok(text) = std::str::from_utf8(&buf) {
            let rewritten = rewrite_playlist(&final_url, text, origin).into_bytes();
            let byte_len = rewritten.len();
            cache_put(&PL_CACHE, pl_key, Arc::new(rewritten), byte_len);
        }
        return;
    }

    let mut mime = infer_segment_mime(target, upstream_ctype.as_deref());
    if let Some(ts_off) = detect_mpegts_offset(&buf) {
        if ts_off > 0 {
            buf.drain(..ts_off);
        }
        mime = "video/mp2t".to_string();
    }
    let len = buf.len();
    let arc = Arc::new(buf);
    if len <= 65536 {
        cache_put(&KEY_CACHE, target.to_string(), (mime, arc), len);
    } else if len <= SEG_CACHE_MAX_BYTES {
        cache_put(&SEG_CACHE, target.to_string(), (mime, arc), len);
    }
}

/// 静默预热下一集 m3u8 及首条 Key / 首片分片（严格受限于并发余量 >= 2 与 8s 超时，绝不抢占前景带宽）。
pub async fn prewarm_playlist_and_head(url: &str, prefix: &str) {
    let captured_epoch = crate::api::current_space_epoch();
    let Ok(parsed) = crate::network_policy::parse_target(url) else {
        return;
    };
    let Some(host) = parsed.host_str() else {
        return;
    };
    if crate::net::available_media_permits(MediaLane::Stream, host) < 2 {
        return;
    }

    let _ = tokio::time::timeout(std::time::Duration::from_secs(8), async {
        let Ok(rewritten) = load_playlist_lane(url, prefix).await else {
            return;
        };
        if crate::api::current_space_epoch() != captured_epoch {
            return;
        }
        let Ok(text) = std::str::from_utf8(rewritten.as_slice()) else {
            return;
        };
        let (key_url, seg_url) = extract_prewarm_targets(text);
        if let Some(k) = key_url.as_deref() {
            prewarm_bounded_resource(k, prefix, captured_epoch).await;
        }
        if crate::api::current_space_epoch() != captured_epoch {
            return;
        }
        if let Some(s) = seg_url.as_deref() {
            prewarm_bounded_resource(s, prefix, captured_epoch).await;
        }
    })
    .await;
}

/* ───────────────────────── 协议响应 ───────────────────────── */

fn parse_byte_range(range_header: &str, total: usize) -> Result<Option<std::ops::RangeInclusive<usize>>, ()> {
    if total == 0 {
        return Ok(None);
    }
    let s = range_header.trim();
    let Some(spec) = s.strip_prefix("bytes=") else {
        return Ok(None);
    };
    let first = spec.split(',').next().unwrap_or("").trim();
    let Some((start_str, end_str)) = first.split_once('-') else {
        return Ok(None);
    };
    let start_str = start_str.trim();
    let end_str = end_str.trim();

    if start_str.is_empty() {
        let Ok(suffix_len) = end_str.parse::<usize>() else {
            return Ok(None);
        };
        if suffix_len == 0 {
            return Err(());
        }
        let start = total.saturating_sub(suffix_len);
        let end = total.saturating_sub(1);
        Ok(Some(start..=end))
    } else {
        let Ok(start) = start_str.parse::<usize>() else {
            return Ok(None);
        };
        if start >= total {
            return Err(());
        }
        let end = if end_str.is_empty() {
            total.saturating_sub(1)
        } else {
            let Ok(parsed_end) = end_str.parse::<usize>() else {
                return Ok(None);
            };
            std::cmp::min(parsed_end, total.saturating_sub(1))
        };
        if start > end {
            return Err(());
        }
        Ok(Some(start..=end))
    }
}

pub fn respond_slice(
    status: u16,
    ctype: &str,
    body: &[u8],
    cache: &str,
    range_header: Option<&str>,
) -> Response<Vec<u8>> {
    let total = body.len();
    if let Some(range_raw) = range_header {
        match parse_byte_range(range_raw, total) {
            Ok(Some(range)) => {
                let start = *range.start();
                let end = *range.end();
                let slice = body[start..=end].to_vec();
                let slice_len = slice.len().to_string();
                let content_range = format!("bytes {start}-{end}/{total}");
                return Response::builder()
                    .status(StatusCode::PARTIAL_CONTENT)
                    .header("Content-Type", ctype)
                    .header("Content-Length", slice_len)
                    .header("Content-Range", content_range)
                    .header("Accept-Ranges", "bytes")
                    .header("X-Content-Type-Options", "nosniff")
                    .header("Access-Control-Expose-Headers", "Content-Length, Content-Type, Accept-Ranges, Content-Range")
                    .header("Cache-Control", cache)
                    .body(slice)
                    .unwrap_or_else(|_| Response::new(Vec::new()));
            }
            Err(()) => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header("Content-Type", "text/plain")
                    .header("Content-Range", format!("bytes */{total}"))
                    .header("Content-Length", "0")
                    .header("Accept-Ranges", "bytes")
                    .header("Cache-Control", "no-store")
                    .body(Vec::new())
                    .unwrap_or_else(|_| Response::new(Vec::new()));
            }
            Ok(None) => {}
        }
    }

    let len = total.to_string();
    Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
        .header("Content-Type", ctype)
        .header("Content-Length", len)
        .header("Accept-Ranges", "bytes")
        .header("X-Content-Type-Options", "nosniff")
        .header("Access-Control-Expose-Headers", "Content-Length, Content-Type, Accept-Ranges, Content-Range")
        .header("Cache-Control", cache)
        .body(body.to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn respond(status: u16, ctype: &str, body: Vec<u8>, cache: &str) -> Response<Vec<u8>> {
    respond_slice(status, ctype, &body, cache, None)
}

/// 主清单的子清单也经 /seg 返回：必须继续改写，不能把内层 URL 原样交给播放器。
fn segment_response(
    target: &str,
    ctype: Option<&str>,
    bytes: &[u8],
    origin: &str,
    range: Option<&str>,
) -> Response<Vec<u8>> {
    let playlist = ctype.is_some_and(|t| t.to_ascii_lowercase().contains("mpegurl"))
        || is_extm3u_prefix(bytes);
    if playlist {
        return match std::str::from_utf8(bytes) {
            Ok(text) => respond(
                200,
                "application/vnd.apple.mpegurl",
                rewrite_playlist(target, text, origin).into_bytes(),
                // Rewriting nested URIs does not require disabling the upstream cache policy.
                "public, max-age=3600",
            ),
            Err(_) => respond(
                502,
                "text/plain",
                b"invalid playlist encoding".to_vec(),
                "no-store",
            ),
        };
    }
    if let Some(ts_off) = detect_mpegts_offset(bytes) {
        return respond_slice(
            200,
            "video/mp2t",
            &bytes[ts_off..],
            "public, max-age=3600",
            range,
        );
    }
    respond_slice(
        200,
        ctype.unwrap_or("application/octet-stream"),
        bytes,
        "public, max-age=3600",
        range,
    )
}

fn has_ts_sync_run(buf: &[u8], offset: usize, count: usize) -> bool {
    if count == 0 {
        return false;
    }
    let Some(last) = offset.checked_add(188 * (count - 1)) else {
        return false;
    };
    if last >= buf.len() {
        return false;
    }
    (0..count).all(|i| buf[offset + i * 188] == 0x47)
}

fn has_fake_image_prefix(buf: &[u8]) -> bool {
    buf.starts_with(b"\x89PNG\r\n\x1a\n")
        || buf.starts_with(b"GIF87a")
        || buf.starts_with(b"GIF89a")
        || buf.starts_with(b"BM")
        || buf.starts_with(&[0xFF, 0xD8, 0xFF])
}

/// 识别伪装为图片的 MPEG-TS 分片（或 MIME 错误的原样 TS 流），返回 TS 同步字节起始偏移。
fn detect_mpegts_offset(buf: &[u8]) -> Option<usize> {
    if has_ts_sync_run(buf, 0, 3) {
        return Some(0);
    }
    if !has_fake_image_prefix(buf) || buf.len() < 188 * 2 + 2 {
        return None;
    }
    let max_scan = buf.len().saturating_sub(188 * 2 + 1).min(16384);
    for offset in 1..=max_scan {
        if buf[offset] != 0x47 {
            continue;
        }
        let needed = if offset + 188 * 3 < buf.len() { 4 } else { 3 };
        if has_ts_sync_run(buf, offset, needed) {
            return Some(offset);
        }
    }
    None
}

fn infer_segment_mime(url: &str, ctype: Option<&str>) -> String {
    if let Some(t) = ctype {
        if !t.trim().is_empty() {
            return t.to_string();
        }
    }
    let p = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
    if p.ends_with(".ts") {
        "video/mp2t".to_string()
    } else if p.ends_with(".m4s") || p.ends_with(".mp4") {
        "video/mp4".to_string()
    } else if p.ends_with(".m4a") {
        "audio/mp4".to_string()
    } else if p.ends_with(".aac") {
        "audio/aac".to_string()
    } else if p.ends_with(".mp3") {
        "audio/mpeg".to_string()
    } else if p.ends_with(".vtt") {
        "text/vtt; charset=utf-8".to_string()
    } else if p.ends_with(".webm") {
        "video/webm".to_string()
    } else if p.ends_with(".mkv") {
        "video/x-matroska".to_string()
    } else if p.ends_with(".mov") {
        "video/quicktime".to_string()
    } else {
        "application/octet-stream".to_string()
    }
}

fn is_extm3u_prefix(mut buf: &[u8]) -> bool {
    loop {
        if let Some(rest) = buf.strip_prefix(b"\xef\xbb\xbf") {
            buf = rest;
        } else if let Some((&b, rest)) = buf.split_first() {
            if b.is_ascii_whitespace() {
                buf = rest;
            } else {
                break;
            }
        } else {
            break;
        }
    }
    buf.starts_with(b"#EXTM3U")
}

fn http_plain(status: HttpStatusCode, body: Vec<u8>, cache: &str) -> http::Response<ProxyBody> {
    let len = body.len().to_string();
    http::Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CONTENT_LENGTH, len)
        .header(header::CACHE_CONTROL, cache)
        .body(full_body(Bytes::from(body)))
        .unwrap_or_else(|_| http::Response::new(empty_body()))
}

fn http_busy() -> http::Response<ProxyBody> {
    let msg = b"media proxy busy";
    http::Response::builder()
        .status(HttpStatusCode::SERVICE_UNAVAILABLE)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CONTENT_LENGTH, msg.len().to_string())
        .header(header::RETRY_AFTER, "1")
        .header(header::CACHE_CONTROL, "no-store")
        .body(full_body(Bytes::from_static(msg)))
        .unwrap_or_else(|_| http::Response::new(empty_body()))
}

fn http_error(err: MediaNetError) -> http::Response<ProxyBody> {
    match err {
        MediaNetError::Busy => http_busy(),
        MediaNetError::Upstream(msg) => {
            http_plain(HttpStatusCode::BAD_GATEWAY, msg.into_bytes(), "no-store")
        }
    }
}

/// 零拷贝响应（基于 `Bytes::from_owner(Arc<Vec<u8>>)` + `Bytes::slice`），支持 Range 206/416 与 HEAD。
fn respond_bytes_slice_http(
    ctype: &str,
    data: Bytes,
    cache: &str,
    range_header: Option<&str>,
    is_head: bool,
) -> http::Response<ProxyBody> {
    let total = data.len();
    if let Some(range_raw) = range_header {
        match parse_byte_range(range_raw, total) {
            Ok(Some(range)) => {
                let start = *range.start();
                let end = *range.end();
                let slice = data.slice(start..=end);
                let slice_len = slice.len().to_string();
                let content_range = format!("bytes {start}-{end}/{total}");
                let body = if is_head { empty_body() } else { full_body(slice) };
                return http::Response::builder()
                    .status(HttpStatusCode::PARTIAL_CONTENT)
                    .header(header::CONTENT_TYPE, ctype)
                    .header(header::CONTENT_LENGTH, slice_len)
                    .header(header::CONTENT_RANGE, content_range)
                    .header(header::ACCEPT_RANGES, "bytes")
                    .header(header::CACHE_CONTROL, cache)
                    .body(body)
                    .unwrap_or_else(|_| http::Response::new(empty_body()));
            }
            Err(()) => {
                return http::Response::builder()
                    .status(HttpStatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_TYPE, "text/plain")
                    .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                    .header(header::CONTENT_LENGTH, "0")
                    .header(header::ACCEPT_RANGES, "bytes")
                    .header(header::CACHE_CONTROL, "no-store")
                    .body(empty_body())
                    .unwrap_or_else(|_| http::Response::new(empty_body()));
            }
            Ok(None) => {}
        }
    }

    let len = total.to_string();
    let body = if is_head { empty_body() } else { full_body(data) };
    http::Response::builder()
        .status(HttpStatusCode::OK)
        .header(header::CONTENT_TYPE, ctype)
        .header(header::CONTENT_LENGTH, len)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, cache)
        .body(body)
        .unwrap_or_else(|_| http::Response::new(empty_body()))
}

fn build_streaming_response(
    status: HttpStatusCode,
    mime: &str,
    content_length: Option<u64>,
    content_range: Option<&str>,
    accept_ranges: Option<&str>,
    body: ProxyBody,
) -> http::Response<ProxyBody> {
    let mut builder = http::Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "public, max-age=3600");
    if let Some(ar) = accept_ranges.or((status == HttpStatusCode::PARTIAL_CONTENT).then_some("bytes")) {
        if let Ok(val) = HeaderValue::from_str(ar) {
            builder = builder.header(header::ACCEPT_RANGES, val);
        }
    }
    if let Some(len) = content_length {
        builder = builder.header(header::CONTENT_LENGTH, len.to_string());
    }
    if let Some(cr) = content_range {
        if let Ok(val) = HeaderValue::from_str(cr) {
            builder = builder.header(header::CONTENT_RANGE, val);
        }
    }
    builder
        .body(body)
        .unwrap_or_else(|_| http::Response::new(empty_body()))
}

fn finish_seg_flight(
    guard: &mut Option<FlightCleanupGuard<SegFlightOutcome>>,
    outcome: Result<SegFlightOutcome, MediaNetError>,
) {
    if let Some(mut g) = guard.take() {
        g.finish(outcome);
    }
}

struct PlaylistFinishCtx<'a> {
    target: &'a str,
    rewrite_base: &'a str,
    origin: &'a str,
    range_header: Option<&'a str>,
    is_partial: bool,
    upstream_content_range: Option<&'a str>,
    is_head: bool,
    captured_epoch: u64,
}

async fn finish_bounded_playlist_http(
    ctx: PlaylistFinishCtx<'_>,
    mut buf: Vec<u8>,
    mut s: impl Stream<Item = Result<Bytes, reqwest::Error>> + Unpin,
    flight_guard: &mut Option<FlightCleanupGuard<SegFlightOutcome>>,
) -> http::Response<ProxyBody> {
    let PlaylistFinishCtx {
        target,
        rewrite_base,
        origin,
        range_header,
        is_partial,
        upstream_content_range,
        is_head,
        captured_epoch,
    } = ctx;
    while let Some(chunk_res) = s.next().await {
        let chunk = match chunk_res {
            Ok(c) => c,
            Err(e) => {
                let msg = crate::net::err_text(&e);
                finish_seg_flight(flight_guard, Err(MediaNetError::Upstream(msg.clone())));
                return http_plain(HttpStatusCode::BAD_GATEWAY, msg.into_bytes(), "no-store");
            }
        };
        if buf.len().saturating_add(chunk.len()) > MAX_PLAYLIST_BYTES {
            let err = MediaNetError::Upstream("playlist too large".to_string());
            finish_seg_flight(flight_guard, Err(err));
            return http_plain(
                HttpStatusCode::BAD_GATEWAY,
                b"playlist too large".to_vec(),
                "no-store",
            );
        }
        buf.extend_from_slice(&chunk);
    }
    match std::str::from_utf8(&buf) {
        Ok(text) => {
            let rewritten = rewrite_playlist(rewrite_base, text, origin).into_bytes();
            let byte_len = rewritten.len();
            let arc = Arc::new(rewritten);
            let cacheable = !is_partial && is_extm3u_prefix(&buf);
            if cacheable {
                if crate::api::current_space_epoch() == captured_epoch {
                    cache_put(
                        &PL_CACHE,
                        format!("{origin}|{target}"),
                        arc.clone(),
                        byte_len,
                    );
                }
                finish_seg_flight(
                    flight_guard,
                    Ok(SegFlightOutcome::Cached {
                        mime: "application/vnd.apple.mpegurl".to_string(),
                        data: arc.clone(),
                    }),
                );
                return respond_bytes_slice_http(
                    "application/vnd.apple.mpegurl",
                    bytes_from_arc(arc),
                    "public, max-age=3600",
                    range_header,
                    is_head,
                );
            }
            // Partial (206) or non-EXTM3U playlist probes must never poison PL_CACHE or coalesced followers.
            finish_seg_flight(flight_guard, Ok(SegFlightOutcome::StreamSeparately));
            if is_partial {
                let body_bytes = bytes_from_arc(arc);
                let mut builder = http::Response::builder()
                    .status(HttpStatusCode::PARTIAL_CONTENT)
                    .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
                    .header(header::CONTENT_LENGTH, byte_len.to_string())
                    .header(header::CACHE_CONTROL, "no-store");
                if byte_len == buf.len() {
                    if let Some(cr) = upstream_content_range {
                        if let Ok(val) = HeaderValue::from_str(cr) {
                            builder = builder.header(header::CONTENT_RANGE, val);
                        }
                    }
                }
                return builder
                    .body(if is_head { empty_body() } else { full_body(body_bytes) })
                    .unwrap_or_else(|_| http::Response::new(empty_body()));
            }
            respond_bytes_slice_http(
                "application/vnd.apple.mpegurl",
                bytes_from_arc(arc),
                "no-store",
                range_header,
                is_head,
            )
        }
        Err(_) => {
            finish_seg_flight(
                flight_guard,
                Err(MediaNetError::Upstream("invalid playlist encoding".to_string())),
            );
            http_plain(
                HttpStatusCode::BAD_GATEWAY,
                b"invalid playlist encoding".to_vec(),
                "no-store",
            )
        }
    }
}

async fn fetch_seg_http_uncached(
    target: &str,
    origin: &str,
    range_header: Option<&str>,
    is_head: bool,
    mut flight_guard: Option<FlightCleanupGuard<SegFlightOutcome>>,
) -> http::Response<ProxyBody> {
    let captured_epoch = crate::api::current_space_epoch();
    let (resp, permit) = match get_media_stream(target, range_header, MediaLane::Stream, true).await
    {
        Ok(pair) => pair,
        Err(err) => {
            finish_seg_flight(&mut flight_guard, Err(err.clone()));
            return http_error(err);
        }
    };

    let status = HttpStatusCode::from_u16(resp.status().as_u16()).unwrap_or(HttpStatusCode::BAD_GATEWAY);
    if status == HttpStatusCode::RANGE_NOT_SATISFIABLE {
        finish_seg_flight(&mut flight_guard, Ok(SegFlightOutcome::StreamSeparately));
        let content_range = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let mut builder = http::Response::builder()
            .status(HttpStatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_TYPE, "text/plain")
            .header(header::CONTENT_LENGTH, "0")
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CACHE_CONTROL, "no-store");
        if let Some(cr) = content_range.as_deref() {
            if let Ok(val) = HeaderValue::from_str(cr) {
                builder = builder.header(header::CONTENT_RANGE, val);
            }
        }
        return builder
            .body(empty_body())
            .unwrap_or_else(|_| http::Response::new(empty_body()));
    }
    if !status.is_success() {
        let msg = format!("HTTP {}", resp.status());
        finish_seg_flight(&mut flight_guard, Err(MediaNetError::Upstream(msg.clone())));
        return http_plain(HttpStatusCode::BAD_GATEWAY, msg.into_bytes(), "no-store");
    }

    let final_url = resp.url().to_string();
    let upstream_ctype = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let content_length = resp.content_length();
    let content_range = resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let accept_ranges = resp
        .headers()
        .get(reqwest::header::ACCEPT_RANGES)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let mut mime = infer_segment_mime(target, upstream_ctype.as_deref());
    let declared_playlist = upstream_ctype
        .as_deref()
        .is_some_and(|t| t.to_ascii_lowercase().contains("mpegurl"));

    // 1) 明确声明 mpegurl 的子清单（含带 Range 请求）：必须先有界改写内层 URI，防止绕过代理改写。
    if declared_playlist {
        return finish_bounded_playlist_http(
            PlaylistFinishCtx {
                target,
                rewrite_base: &final_url,
                origin,
                range_header,
                is_partial: status == HttpStatusCode::PARTIAL_CONTENT,
                upstream_content_range: content_range.as_deref(),
                is_head,
                captured_epoch,
            },
            Vec::new(),
            resp.bytes_stream(),
            &mut flight_guard,
        )
        .await;
    }

    // 2) 带 Range 或上游返回 206：直接真流式透传（不缓冲进内存），permit 随 Body Drop 自动归还。
    if range_header.is_some() || status == HttpStatusCode::PARTIAL_CONTENT {
        finish_seg_flight(&mut flight_guard, Ok(SegFlightOutcome::StreamSeparately));
        let body = if is_head {
            drop(resp);
            drop(permit);
            empty_body()
        } else {
            let upstream_stream = resp.bytes_stream().map(|res| {
                res.map(Frame::data)
                    .map_err(|e| std::io::Error::other(crate::net::err_text(&e)))
            });
            let guarded = PermitStream {
                inner: Box::pin(upstream_stream),
                _permit: permit,
            };
            boxed_stream(guarded)
        };
        return build_streaming_response(
            status,
            &mime,
            content_length,
            content_range.as_deref(),
            accept_ranges.as_deref(),
            body,
        );
    }

    // 3) 已知大于缓存阈值的大文件（例如直链 MP4）：立即释放同行等待者并真流式透传，内存恒定 O(chunk)。
    if content_length.is_some_and(|len| len > SEG_CACHE_MAX_BYTES as u64) {
        finish_seg_flight(&mut flight_guard, Ok(SegFlightOutcome::StreamSeparately));
        let body = if is_head {
            drop(resp);
            drop(permit);
            empty_body()
        } else {
            let upstream_stream = resp.bytes_stream().map(|res| {
                res.map(Frame::data)
                    .map_err(|e| std::io::Error::other(crate::net::err_text(&e)))
            });
            let guarded = PermitStream {
                inner: Box::pin(upstream_stream),
                _permit: permit,
            };
            boxed_stream(guarded)
        };
        return build_streaming_response(
            status,
            &mime,
            content_length,
            content_range.as_deref(),
            accept_ranges.as_deref(),
            body,
        );
    }

    // 4) 小文件或未知长度响应：Peek 首块（至少 64 字节或 EOF）判断是否为隐藏子 m3u8（兼容前导 BOM 与空白行）。
    let mut raw_stream = resp.bytes_stream();
    let mut peek_buf = Vec::new();
    let mut eof = false;
    while peek_buf.len() < 64 {
        match raw_stream.next().await {
            Some(Ok(chunk)) => {
                if !chunk.is_empty() {
                    peek_buf.extend_from_slice(&chunk);
                }
            }
            Some(Err(e)) => {
                let msg = crate::net::err_text(&e);
                finish_seg_flight(&mut flight_guard, Err(MediaNetError::Upstream(msg.clone())));
                return http_plain(HttpStatusCode::BAD_GATEWAY, msg.into_bytes(), "no-store");
            }
            None => {
                eof = true;
                break;
            }
        }
    }

    // 4a) 检测到 #EXTM3U（含 BOM 与前导空白）：有界读完（上限 2MB），递归重写并写入 PL_CACHE，绝不泄露内层 URL。
    if is_extm3u_prefix(&peek_buf) {
        let ctx = PlaylistFinishCtx {
            target,
            rewrite_base: &final_url,
            origin,
            range_header: None,
            is_partial: false,
            upstream_content_range: None,
            is_head,
            captured_epoch,
        };
        if eof {
            return finish_bounded_playlist_http(
                ctx,
                peek_buf,
                stream::empty(),
                &mut flight_guard,
            )
            .await;
        }
        return finish_bounded_playlist_http(ctx, peek_buf, raw_stream, &mut flight_guard).await;
    }

    // 4b) 已知长度 <= SEG_CACHE_MAX_BYTES（或首块即读完）：收全后入缓存并返回零拷贝 Bytes。
    if eof || content_length.is_some() {
        if !eof {
            while let Some(chunk_res) = raw_stream.next().await {
                let chunk = match chunk_res {
                    Ok(c) => c,
                    Err(e) => {
                        let msg = crate::net::err_text(&e);
                        finish_seg_flight(&mut flight_guard, Err(MediaNetError::Upstream(msg.clone())));
                        return http_plain(HttpStatusCode::BAD_GATEWAY, msg.into_bytes(), "no-store");
                    }
                };
                if peek_buf.len() + chunk.len() > SEG_CACHE_MAX_BYTES {
                    // 实际体积超过声明长度或阈值：通知等待者各自流式拉取，自身转为无缝流式透传。
                    finish_seg_flight(&mut flight_guard, Ok(SegFlightOutcome::StreamSeparately));
                    let first = Bytes::from(peek_buf);
                    let second = chunk;
                    let body = if is_head {
                        drop(permit);
                        empty_body()
                    } else {
                        let rest = raw_stream.map(|res| {
                            res.map(Frame::data)
                                .map_err(|e| std::io::Error::other(crate::net::err_text(&e)))
                        });
                        let chained = stream::iter([Ok(Frame::data(first)), Ok(Frame::data(second))])
                            .chain(rest);
                        let guarded = PermitStream {
                            inner: Box::pin(chained),
                            _permit: permit,
                        };
                        boxed_stream(guarded)
                    };
                    return build_streaming_response(
                        status,
                        &mime,
                        None,
                        content_range.as_deref(),
                        accept_ranges.as_deref(),
                        body,
                    );
                }
                peek_buf.extend_from_slice(&chunk);
            }
        }
        if let Some(ts_off) = detect_mpegts_offset(&peek_buf) {
            if ts_off > 0 {
                peek_buf.drain(..ts_off);
            }
            mime = "video/mp2t".to_string();
        }
        let len = peek_buf.len();
        let arc = Arc::new(peek_buf);
        if crate::api::current_space_epoch() == captured_epoch {
            if len <= 65536 {
                cache_put(&KEY_CACHE, target.to_string(), (mime.clone(), arc.clone()), len);
            } else if len <= SEG_CACHE_MAX_BYTES {
                cache_put(&SEG_CACHE, target.to_string(), (mime.clone(), arc.clone()), len);
            }
        }
        finish_seg_flight(
            &mut flight_guard,
            Ok(SegFlightOutcome::Cached {
                mime: mime.clone(),
                data: arc.clone(),
            }),
        );
        return respond_bytes_slice_http(
            &mime,
            bytes_from_arc(arc),
            "public, max-age=3600",
            None,
            is_head,
        );
    }

    // 4c) 未知长度非清单二进制流：若疑似 TS 或伪装图片头，多 peek 至多 4KB 以可靠识别并剥离伪装头。
    if !eof && (peek_buf.first() == Some(&0x47) || has_fake_image_prefix(&peek_buf)) {
        while peek_buf.len() < 4096 {
            match raw_stream.next().await {
                Some(Ok(chunk)) => {
                    if !chunk.is_empty() {
                        peek_buf.extend_from_slice(&chunk);
                    }
                }
                Some(Err(e)) => {
                    let msg = crate::net::err_text(&e);
                    finish_seg_flight(&mut flight_guard, Err(MediaNetError::Upstream(msg.clone())));
                    return http_plain(HttpStatusCode::BAD_GATEWAY, msg.into_bytes(), "no-store");
                }
                None => {
                    eof = true;
                    break;
                }
            }
        }
    }
    if let Some(ts_off) = detect_mpegts_offset(&peek_buf) {
        if ts_off > 0 {
            peek_buf.drain(..ts_off);
        }
        mime = "video/mp2t".to_string();
    }
    let _ = eof;
    finish_seg_flight(&mut flight_guard, Ok(SegFlightOutcome::StreamSeparately));
    let body = if is_head {
        drop(permit);
        empty_body()
    } else {
        let first = Bytes::from(peek_buf);
        let rest = raw_stream.map(|res| {
            res.map(Frame::data)
                .map_err(|e| std::io::Error::other(crate::net::err_text(&e)))
        });
        let chained = stream::once(async move { Ok(Frame::data(first)) }).chain(rest);
        let guarded = PermitStream {
            inner: Box::pin(chained),
            _permit: permit,
        };
        boxed_stream(guarded)
    };
    build_streaming_response(
        status,
        &mime,
        None,
        content_range.as_deref(),
        accept_ranges.as_deref(),
        body,
    )
}

fn check_seg_caches(
    target: &str,
    origin: &str,
    range_header: Option<&str>,
    is_head: bool,
) -> Option<http::Response<ProxyBody>> {
    if let Some((ctype, hit)) = cache_get(&KEY_CACHE, target) {
        return Some(respond_bytes_slice_http(
            &ctype,
            bytes_from_arc(hit),
            "public, max-age=3600",
            range_header,
            is_head,
        ));
    }
    if let Some((ctype, hit)) = cache_get(&SEG_CACHE, target) {
        return Some(respond_bytes_slice_http(
            &ctype,
            bytes_from_arc(hit),
            "public, max-age=3600",
            range_header,
            is_head,
        ));
    }
    if range_header.is_none() {
        let pl_key = format!("{origin}|{target}");
        if let Some(hit) = cache_get(&PL_CACHE, &pl_key) {
            return Some(respond_bytes_slice_http(
                "application/vnd.apple.mpegurl",
                bytes_from_arc(hit),
                "public, max-age=3600",
                None,
                is_head,
            ));
        }
    }
    None
}

async fn handle_seg_http(
    target: &str,
    origin: &str,
    range_header: Option<&str>,
    is_head: bool,
) -> http::Response<ProxyBody> {
    if let Some(hit_resp) = check_seg_caches(target, origin, range_header, is_head) {
        return hit_resp;
    }

    if range_header.is_some() || is_head {
        return fetch_seg_http_uncached(target, origin, range_header, is_head, None).await;
    }

    let space_id = crate::space::active_space_id();
    let captured_epoch = crate::api::current_space_epoch();
    let flight_key = format!("{space_id}|{captured_epoch}|{origin}|{target}");
    enum LeaderOrWaiter {
        Waiter(watch::Receiver<Option<Result<SegFlightOutcome, MediaNetError>>>),
        Leader(tokio::task::JoinHandle<http::Response<ProxyBody>>),
    }

    let role = {
        let mut map = SEG_FLIGHT
            .in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(rx) = map.get(&flight_key) {
            LeaderOrWaiter::Waiter(rx.clone())
        } else {
            let (tx, rx) = watch::channel(None);
            map.insert(flight_key.clone(), rx);
            let target_owned = target.to_string();
            let origin_owned = origin.to_string();
            let handle = tokio::spawn(async move {
                let guard = FlightCleanupGuard {
                    in_flight: SEG_FLIGHT.in_flight.clone(),
                    key: flight_key,
                    tx: Some(tx),
                };
                fetch_seg_http_uncached(&target_owned, &origin_owned, None, false, Some(guard))
                    .await
            });
            LeaderOrWaiter::Leader(handle)
        }
    };

    match role {
        LeaderOrWaiter::Leader(handle) => match handle.await {
            Ok(resp) => resp,
            Err(_) => http_plain(
                HttpStatusCode::BAD_GATEWAY,
                b"segment proxy task aborted".to_vec(),
                "no-store",
            ),
        },
        LeaderOrWaiter::Waiter(mut rx) => {
            let outcome = match rx.wait_for(|v| v.is_some()).await {
                Ok(guard) => guard.as_ref().cloned(),
                Err(_) => None,
            };
            match outcome {
                Some(Ok(SegFlightOutcome::Cached { mime, data })) => respond_bytes_slice_http(
                    &mime,
                    bytes_from_arc(data),
                    "public, max-age=3600",
                    None,
                    false,
                ),
                Some(Ok(SegFlightOutcome::StreamSeparately)) | None => {
                    fetch_seg_http_uncached(target, origin, None, false, None).await
                }
                Some(Err(err)) => http_error(err),
            }
        }
    }
}

/// 内嵌 HTTP 代理统一路由入口（支持零拷贝缓存与真流式透传）。
pub async fn handle_http(
    path: &str,
    query: &str,
    origin: &str,
    range: Option<&str>,
    is_head: bool,
) -> http::Response<ProxyBody> {
    let target = query
        .split('&')
        .find_map(|kv| kv.strip_prefix("u="))
        .map(dec)
        .unwrap_or_default();

    if target.is_empty() {
        return http_plain(HttpStatusCode::BAD_REQUEST, b"missing u".to_vec(), "no-store");
    }

    let started = std::time::Instant::now();
    let route = match path {
        "/img" => "image",
        "/hls" => "playlist",
        "/seg" => "segment_or_key",
        _ => "unknown",
    };
    crate::playback_log::record(
        "proxy.begin",
        serde_json::json!({"route": route, "resource": crate::playback_log::resource_id(&target)}),
    );

    let response = match path {
        "/img" => match load_image_lane(&target).await {
            Ok((kind, bytes)) => respond_bytes_slice_http(
                &kind,
                bytes_from_arc(bytes),
                "public, max-age=86400",
                range,
                is_head,
            ),
            Err(e) => http_error(e),
        },
        "/hls" => match load_playlist_lane(&target, origin).await {
            Ok(bytes) => respond_bytes_slice_http(
                "application/vnd.apple.mpegurl",
                bytes_from_arc(bytes),
                "no-store",
                None,
                is_head,
            ),
            Err(e) => http_error(e),
        },
        "/seg" => handle_seg_http(&target, origin, range, is_head).await,
        _ => http_plain(HttpStatusCode::NOT_FOUND, b"not found".to_vec(), "no-store"),
    };

    let logged_bytes = response
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok());
    crate::playback_log::record(
        "proxy.end",
        serde_json::json!({
            "route": route,
            "resource": crate::playback_log::resource_id(&target),
            "status": response.status().as_u16(),
            "bytes": logged_bytes,
            "elapsed_ms": started.elapsed().as_millis() as u64,
        }),
    );
    response
}

/// 统一入口（旧 `guoplay://` 降级通道）：`<LOCAL_ORIGIN>/img?u=` / `hls?u=` / `seg?u=`
///
/// `origin` 是本平台自定义协议的完整基址，见 [`LOCAL_ORIGIN`]；用于改写 m3u8 里的
/// 分片与 key 地址。正常情况下调用方直接传 [`LOCAL_ORIGIN`]。
pub async fn handle(
    path: &str,
    query: &str,
    origin: &str,
    range: Option<&str>,
) -> Response<Vec<u8>> {
    let target = query
        .split('&')
        .find_map(|kv| kv.strip_prefix("u="))
        .map(dec)
        .unwrap_or_default();

    if target.is_empty() {
        return respond(400, "text/plain", b"missing u".to_vec(), "no-store");
    }

    let started = std::time::Instant::now();
    let route = match path {
        "/img" => "image",
        "/hls" => "playlist",
        "/seg" => "segment_or_key",
        _ => "unknown",
    };
    crate::playback_log::record(
        "proxy.begin",
        serde_json::json!({"route": route, "resource": crate::playback_log::resource_id(&target)}),
    );
    let response = match path {
        "/img" => match load_image(&target).await {
            Ok((kind, bytes)) => {
                respond_slice(200, &kind, bytes.as_slice(), "public, max-age=86400", range)
            }
            Err(e) => respond(502, "text/plain", e.into_bytes(), "no-store"),
        },
        "/hls" => match load_playlist(&target, origin).await {
            Ok(bytes) => respond(
                200,
                "application/vnd.apple.mpegurl",
                bytes.as_slice().to_vec(),
                "no-store",
            ),
            Err(e) => respond(502, "text/plain", e.into_bytes(), "no-store"),
        },
        "/seg" => match load_segment(&target).await {
            Ok((ctype, bytes)) => {
                segment_response(&target, ctype.as_deref(), bytes.as_slice(), origin, range)
            }
            Err(e) => respond(502, "text/plain", e.into_bytes(), "no-store"),
        },
        _ => respond(404, "text/plain", b"not found".to_vec(), "no-store"),
    };
    crate::playback_log::record(
        "proxy.end",
        serde_json::json!({"route": route, "resource": crate::playback_log::resource_id(&target), "status": response.status().as_u16(), "bytes": response.body().len(), "elapsed_ms": started.elapsed().as_millis() as u64}),
    );
    response
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn dateranges_keep_timing_and_scte_metadata_but_drop_external_resources() {
        let line = "#EXTM3U\n#EXT-X-DATERANGE:ID=\"event\",START-DATE=\"2026-11-07T00:00:00Z\",DURATION=4,SCTE35-OUT=0xFC,X-TEXT=\"a,b\",X-ASSET-URI=\"https://evil.example/ad\",X-ASSET-LIST=\"https://evil.example/list.json\"\n";
        let out = rewrite_playlist("https://cdn.example/master.m3u8", line, LOCAL_ORIGIN);
        assert!(out.contains("DURATION=4,SCTE35-OUT=0xFC,X-TEXT=\"a,b\""));
        assert!(out.contains("START-DATE="));
        assert!(!out.contains("evil.example") && !out.contains("X-ASSET"));
    }

    #[test]
    fn every_uri_attribute_is_rewritten_without_splitting_quoted_commas() {
        let line = "#EXT-X-MEDIA:NAME=\"audio,main\",URI=\"first.m3u8\",URI=\"second.m3u8\"";
        let absolute = absolutize_uri_in_attr("https://cdn.example/master.m3u8", line);
        let rewritten = rewrite_uri_attr(&absolute, LOCAL_ORIGIN);
        assert_eq!(
            rewritten.matches(&format!("{LOCAL_ORIGIN}/seg?u=")).count(),
            2
        );
        assert!(rewritten.contains("NAME=\"audio,main\""));
        assert!(!rewritten.contains("URI=\"https://"));
    }

    #[test]
    fn nested_playlists_and_alternate_uris_stay_behind_proxy() {
        let text = "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI=\"audio/list.m3u8\"\n#EXT-X-SESSION-KEY:METHOD=AES-128,URI=\"http://127.0.0.1/key\"\n#EXT-X-PART:DURATION=1,URI=\"part.ts\"\nvariant/list.m3u8\n";
        let response = segment_response(
            "https://cdn.example/master.m3u8",
            Some("application/octet-stream"),
            text.as_bytes(),
            LOCAL_ORIGIN,
            None,
        );
        let body = std::str::from_utf8(response.body()).unwrap();
        assert_eq!(body.matches(&format!("{LOCAL_ORIGIN}/seg?u=")).count(), 4);
        assert!(!body.contains("URI=\"http://127.0.0.1"));
        assert!(body.contains("https%3A%2F%2Fcdn%2Eexample%2Faudio%2Flist%2Em3u8"));
        assert_eq!(
            response.headers()["Content-Type"],
            "application/vnd.apple.mpegurl"
        );
        assert_eq!(response.headers()["X-Content-Type-Options"], "nosniff");
        assert!(!response
            .headers()
            .contains_key("Access-Control-Allow-Origin"));
        let optional = rewrite_playlist("https://cdn.example/list.m3u8",
            "#EXTM3U\n#EXT-X-CONTENT-STEERING:SERVER-URI=\"https://other.example/list.json\"\n#EXT-X-DATERANGE:ID=\"ad\",X-ASSET-LIST=\"http://127.0.0.1/assets\"\nsegment.ts\n", LOCAL_ORIGIN);
        assert!(!optional.contains("CONTENT-STEERING") && !optional.contains("X-ASSET-LIST"));
        assert!(optional.contains("#EXT-X-DATERANGE:ID=\"ad\""));
        let bom = segment_response(
            "https://cdn.example/list.m3u8",
            None,
            b"\xef\xbb\xbf#EXTM3U\nsegment.ts\n",
            LOCAL_ORIGIN,
            None,
        );
        assert!(bom.body().starts_with(b"#EXTM3U\n"));
    }

    /// 联网测试：默认跳过，手动跑 `cargo test --lib -- --ignored`。
    /// 从首页流动态获取首个可用剧目并走新版 `playback` 接口验证全链路拉流。
    #[tokio::test]
    #[ignore = "联网测试：依赖上游实时播放地址，手动用 --ignored 运行"]
    async fn live_play_chain() {
        use crate::net::edge;
        let feed = edge(
            &crate::net::base(),
            "GET",
            "/api/videos?page=1&size=1",
            None,
            None,
        )
        .await
        .expect("feed api");
        let vid = feed["items"]
            .as_array()
            .and_then(|arr| arr.first())
            .and_then(|v| v.get("id"))
            .and_then(|v| v.as_i64())
            .expect("video id");
        let play = edge(
            &crate::net::base(),
            "POST",
            &format!("/api/videos/{vid}/episodes/1/playback"),
            Some(serde_json::json!({})),
            None,
        )
        .await
        .expect("playback api");
        let url = play["streams"]["main"]
            .as_str()
            .or_else(|| play["video_url"].as_str())
            .expect("stream url")
            .to_string();
        println!("play url: {}", &url[..url.len().min(90)]);
        let (_, bytes) = fetch_bytes(&url).await.expect("fetch playlist");
        let text = String::from_utf8_lossy(&bytes);
        println!(
            "raw playlist len={} head={}",
            text.len(),
            &text[..text.len().min(160)]
        );
        let q = format!("u={}", enc(&url));
        let resp = handle("/hls", &q, LOCAL_ORIGIN, None).await;
        let body = String::from_utf8_lossy(resp.body()).to_string();
        println!("proxied status={} len={}", resp.status(), body.len());
        assert!(body.contains("#EXTM3U"));
        // 取一个分片验证
        let seg_line = body
            .lines()
            .find(|l| !l.starts_with('#') && l.contains("/seg?u="))
            .expect("seg line")
            .to_string();
        println!("seg line: {}", &seg_line[..seg_line.len().min(120)]);
        let seg_q = seg_line.split("?u=").nth(1).unwrap();
        let seg = handle("/seg", &format!("u={seg_q}"), LOCAL_ORIGIN, None).await;
        println!("segment status={} len={}", seg.status(), seg.body().len());
        assert_eq!(seg.status(), 200);
        assert!(seg.body().len() > 1000);
    }

    /// 离线回归：不再依赖带 auth_key 时效的真实上游地址（旧地址已过期，会 403）。
    /// 与真实播放列表同构：带签名的分片地址 + 加密 KEY + 相对路径分片。
    #[test]
    fn playlist_rewrite_works() {
        let base = "https://cdn.example/videos5/abc/abc.m3u8?auth_key=9999999999-0-0-deadbeef&v=3&via=demo";
        let text = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin?auth_key=9999999999-0-0-deadbeef\"\n#EXTINF:4,\nseg-1.ts?auth_key=9999999999-0-0-deadbeef\n";
        let body = rewrite_playlist(base, text, LOCAL_ORIGIN);

        assert!(body.contains("#EXTM3U"), "not a playlist: {body}");
        assert!(
            body.contains(&format!("{LOCAL_ORIGIN}/seg?u=")),
            "segments not rewritten: {body}"
        );
        // 分片必须绝对化到源站，并保留签名查询串。
        assert!(
            body.contains("https%3A%2F%2Fcdn%2Eexample%2Fvideos5%2Fabc%2Fseg%2D1%2Ets%3Fauth%5Fkey%3D"),
            "segment not absolutized with query: {body}"
        );
        // 加密 KEY 也要走本地代理，否则 hls.js 会直接打源站被 CORS 拦住。
        assert!(
            body.contains("URI=\"") && body.contains("%2Fkey%2Ebin%3Fauth%5Fkey%3D"),
            "key uri not rewritten: {body}"
        );
        assert!(!body.contains("URI=\"key.bin"), "key uri left relative");
    }

    /// 离线回归：用已知明文 + 外部传入 key/IV 构造密文，验证解密、去填充与类型识别。
    /// 真实封面抓取那条仍保留为 `#[ignore]` 联网测试。
    #[test]
    fn cover_decrypt_roundtrip() {
        use aes::cipher::BlockEncrypt;

        let test_key: &[u8; 16] = b"0123456789abcdef";
        let test_iv: &[u8; 16] = b"fedcba9876543210";

        let plain = b"\xFF\xD8\xFF\xE0cover-payload-for-test".to_vec();
        let mut buf = plain.clone();
        let pad = 16 - plain.len() % 16;
        buf.extend(std::iter::repeat_n(pad as u8, pad));

        let cipher = Aes128::new_from_slice(test_key).expect("key");
        let mut prev = *test_iv;
        let mut encrypted = Vec::with_capacity(buf.len());
        for chunk in buf.chunks(16) {
            let mut block = [0u8; 16];
            block.copy_from_slice(chunk);
            for i in 0..16 {
                block[i] ^= prev[i];
            }
            let mut out_block = block;
            cipher.encrypt_block((&mut out_block).into());
            encrypted.extend_from_slice(&out_block);
            prev = out_block;
        }

        let decrypted = aes_cbc_decrypt(&encrypted, test_key, test_iv).expect("decrypt");
        let stripped = strip_padding(decrypted).expect("valid pkcs7 padding");
        assert_eq!(stripped, plain);
        assert_eq!(image_kind(&stripped), Some("image/jpeg"));
        assert!(strip_padding(vec![0u8; 16]).is_none());
        assert!(strip_padding(vec![1, 2, 3, 2]).is_none());
        // 验证新增栅格图魔数与零填充解密兼容（SVG 仍严格拒绝）
        assert_eq!(image_kind(b"\x00\x00\x00\x18ftypavif\x00\x00\x00\x00"), Some("image/avif"));
        assert_eq!(image_kind(b"BM\x36\x00\x00\x00\x00\x00\x00\x00\x36\x00"), Some("image/bmp"));
        assert_eq!(image_kind(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>"), None);
        let mut zero_padded = b"\xFF\xD8\xFF\xE0jpg-bytes-123".to_vec();
        zero_padded.resize(32, 0);
        let (zk, zdata) = strip_decrypted_image(zero_padded).expect("zero-padded jpeg");
        assert_eq!(zk, "image/jpeg");
        assert_eq!(zdata, b"\xFF\xD8\xFF\xE0jpg-bytes-123");
        assert!(is_extm3u_prefix(b"\xef\xbb\xbf\r\n  #EXTM3U\n"));
    }

    #[test]
    fn disguised_png_ts_segment_is_stripped_and_typed_as_mp2t() {
        let mut fake = b"\x89PNG\r\n\x1a\nfake-header-padding".to_vec();
        let ts_start = fake.len();
        for pkt_idx in 0..4u8 {
            let mut pkt = vec![0u8; 188];
            pkt[0] = 0x47;
            pkt[1] = pkt_idx;
            fake.extend_from_slice(&pkt);
        }
        assert_eq!(detect_mpegts_offset(&fake), Some(ts_start));
        let resp = segment_response(
            "https://cdn.example/seg0.png",
            Some("image/png"),
            &fake,
            "http://127.0.0.1:51234/tok",
            None,
        );
        assert_eq!(resp.status(), 200);
        assert_eq!(
            resp.headers().get("Content-Type").and_then(|v| v.to_str().ok()),
            Some("video/mp2t")
        );
        assert_eq!(resp.body().len(), 188 * 4);
        assert_eq!(resp.body()[0], 0x47);

        let real_png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR\x00\x00\x00\x01".to_vec();
        assert_eq!(detect_mpegts_offset(&real_png), None);
    }

    /// 联网测试：默认跳过。封面地址带时效签名，不能硬编码进仓库，
    /// 需要用当次上游返回的地址显式传入：
    /// `GUOPLAY_TEST_COVER_URL='https://…?auth_key=…' cargo test --lib -- --ignored`
    #[tokio::test]
    #[ignore = "联网测试：需要 GUOPLAY_TEST_COVER_URL，手动用 --ignored 运行"]
    async fn cover_decrypt_works() {
        let url = std::env::var("GUOPLAY_TEST_COVER_URL")
            .expect("需要设置 GUOPLAY_TEST_COVER_URL 为当前有效的封面地址");
        match load_image(&url).await {
            Ok((kind, bytes)) => {
                println!("kind={kind} len={}", bytes.len());
                assert!(kind.starts_with("image/"));
            }
            Err(e) => panic!("image failed: {e}"),
        }
    }

    #[test]
    fn range_request_parsing_and_slicing() {
        let total = 1000;
        assert_eq!(parse_byte_range("bytes=0-499", total), Ok(Some(0..=499)));
        assert_eq!(parse_byte_range("bytes=500-", total), Ok(Some(500..=999)));
        assert_eq!(parse_byte_range("bytes=-200", total), Ok(Some(800..=999)));
        assert_eq!(parse_byte_range("bytes=0-", total), Ok(Some(0..=999)));
        assert_eq!(parse_byte_range("bytes=1500-2000", total), Err(()));
        assert_eq!(parse_byte_range("bytes=600-500", total), Err(()));
        assert_eq!(parse_byte_range("invalid-header", total), Ok(None));

        let data = (0..100u8).collect::<Vec<u8>>();
        let full_resp = respond_slice(200, "video/mp2t", &data, "no-store", None);
        assert_eq!(full_resp.status(), 200);
        assert_eq!(full_resp.body().len(), 100);

        let partial_resp = respond_slice(200, "video/mp2t", &data, "no-store", Some("bytes=10-19"));
        assert_eq!(partial_resp.status(), 206);
        assert_eq!(partial_resp.body().len(), 10);
        assert_eq!(partial_resp.body()[0], 10);
        assert_eq!(partial_resp.body()[9], 19);
        assert_eq!(
            partial_resp.headers().get("Content-Range").unwrap().to_str().unwrap(),
            "bytes 10-19/100"
        );

        let err_resp = respond_slice(200, "video/mp2t", &data, "no-store", Some("bytes=500-600"));
        assert_eq!(err_resp.status(), 416);
        assert_eq!(
            err_resp.headers().get("Content-Range").unwrap().to_str().unwrap(),
            "bytes */100"
        );
    }

    #[test]
    fn cache_pool_evicts_by_total_bytes_and_entries() {
        let mut pool: CachePool<Arc<Vec<u8>>> = CachePool::new(4, 100);
        // 超过总字节上限的单条内容不应入池，也不能破坏池内已有内容
        pool.put("a".into(), Arc::new(vec![1u8; 40]), 40);
        pool.put("b".into(), Arc::new(vec![2u8; 40]), 40);
        assert_eq!(pool.total_bytes, 80);

        pool.put("oversized".into(), Arc::new(vec![9u8; 101]), 101);
        assert!(pool.get("oversized").is_none());
        assert_eq!(pool.total_bytes, 80);

        // 刷新 "a" 的访问序，使 "b" 成为最久未用
        assert!(pool.get("a").is_some());

        // 写入 30 字节（80+30=110 > 100），应淘汰最久未用的 "b" 保留 "a"
        pool.put("c".into(), Arc::new(vec![3u8; 30]), 30);
        assert!(pool.get("b").is_none());
        assert!(pool.get("a").is_some());
        assert!(pool.get("c").is_some());
        assert_eq!(pool.total_bytes, 70);

        // 覆盖同键 "a" 应先扣减旧字节再按新字节计算
        pool.put("a".into(), Arc::new(vec![4u8; 60]), 60);
        assert_eq!(pool.total_bytes, 90);

        // 条数上限淘汰（max_entries = 4）
        pool.put("d".into(), Arc::new(vec![5u8; 5]), 5);
        pool.put("e".into(), Arc::new(vec![6u8; 5]), 5);
        assert_eq!(pool.total_bytes, 100);
        assert_eq!(pool.entries.len(), 4);
        pool.put("f".into(), Arc::new(vec![7u8; 5]), 5);
        assert!(pool.entries.len() <= 4);
        assert!(pool.total_bytes <= 100);
    }

    #[tokio::test]
    async fn single_flight_deduplicates_concurrent_success_and_releases_on_error() {
        use std::sync::atomic::AtomicUsize;

        let flight: Arc<SingleFlight<Arc<Vec<u8>>>> = Arc::new(SingleFlight::new());
        let calls = Arc::new(AtomicUsize::new(0));

        // 1) 8 个并发请求命中同一 key，只执行 1 次真实异步任务
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let f = flight.clone();
            let c = calls.clone();
            tasks.push(tokio::spawn(async move {
                f.run("k-ok".to_string(), move || async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(40)).await;
                    Ok(Arc::new(b"shared-payload".to_vec()))
                })
                .await
            }));
        }
        let mut results = Vec::new();
        for t in tasks {
            results.push(t.await.unwrap().unwrap());
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        for item in &results[1..] {
            assert!(Arc::ptr_eq(&results[0], item));
        }
        assert!(flight.in_flight.lock().unwrap().is_empty());

        // 2) 失败时释放飞行表，允许后续请求重试恢复
        let err_calls = Arc::new(AtomicUsize::new(0));
        let mut err_tasks = Vec::new();
        for _ in 0..4 {
            let f = flight.clone();
            let c = err_calls.clone();
            err_tasks.push(tokio::spawn(async move {
                f.run("k-err".to_string(), move || async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    Err(MediaNetError::Upstream("temporary fail".to_string()))
                })
                .await
            }));
        }
        for t in err_tasks {
            assert!(t.await.unwrap().is_err());
        }
        assert_eq!(err_calls.load(Ordering::SeqCst), 1);
        assert!(flight.in_flight.lock().unwrap().is_empty());

        let recovered = flight
            .run("k-err".to_string(), || async {
                Ok(Arc::new(b"recovered".to_vec()))
            })
            .await
            .unwrap();
        assert_eq!(recovered.as_slice(), b"recovered");
        assert!(flight.in_flight.lock().unwrap().is_empty());
    }

    pub(crate) static GLOBAL_CACHE_TEST_LOCK: Lazy<tokio::sync::Mutex<()>> =
        Lazy::new(|| tokio::sync::Mutex::new(()));

    #[tokio::test]
    async fn hls_zero_copy_shares_arc_and_nested_seg_playlist_populates_pl_cache() {
        let _cache_guard = GLOBAL_CACHE_TEST_LOCK.lock().await;
        use hyper::body::Incoming;
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper_util::rt::TokioIo;
        use std::convert::Infallible;
        use std::sync::atomic::AtomicUsize;

        let master_hits = Arc::new(AtomicUsize::new(0));
        let nested_hits = Arc::new(AtomicUsize::new(0));
        let m_hits = master_hits.clone();
        let n_hits = nested_hits.clone();

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let _port_guard = crate::network_policy::guard_test_upstream_port(port);

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let m_hits = m_hits.clone();
                let n_hits = n_hits.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: http::Request<Incoming>| {
                        let m_hits = m_hits.clone();
                        let n_hits = n_hits.clone();
                        async move {
                            let path = req.uri().path();
                            let resp = if path == "/master.m3u8" {
                                m_hits.fetch_add(1, Ordering::SeqCst);
                                let body = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nsub/list.m3u8\n";
                                http::Response::builder()
                                    .status(200)
                                    .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
                                    .body(full_body(Bytes::from_static(body.as_bytes())))
                                    .unwrap()
                            } else if path == "/sub/list.m3u8" {
                                n_hits.fetch_add(1, Ordering::SeqCst);
                                let body = "#EXTM3U\n#EXTINF:4,\nseg0.ts\n";
                                http::Response::builder()
                                    .status(200)
                                    .header(header::CONTENT_TYPE, "application/octet-stream")
                                    .body(full_body(Bytes::from_static(body.as_bytes())))
                                    .unwrap()
                            } else {
                                http::Response::builder()
                                    .status(404)
                                    .body(empty_body())
                                    .unwrap()
                            };
                            Ok::<_, Infallible>(resp)
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let origin = "http://127.0.0.1:59999/testtok";
        let master_url = format!("http://127.0.0.1:{port}/master.m3u8");
        let nested_url = format!("http://127.0.0.1:{port}/sub/list.m3u8");

        // 1) /hls 首次拉取与第二次命中：验证 Arc 零拷贝指针一致且只命中 1 次上游
        let r1 = handle_http("/hls", &format!("u={}", enc(&master_url)), origin, None, false).await;
        assert_eq!(r1.status(), 200);
        let b1 = r1.into_body().collect().await.unwrap().to_bytes();
        let cached_arc = cache_get(&PL_CACHE, &format!("{origin}|{master_url}")).unwrap();
        assert_eq!(b1.as_ptr(), cached_arc.as_ptr());

        let r2 = handle_http("/hls", &format!("u={}", enc(&master_url)), origin, None, false).await;
        assert_eq!(r2.status(), 200);
        let b2 = r2.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(b2.as_ptr(), cached_arc.as_ptr());
        assert_eq!(master_hits.load(Ordering::SeqCst), 1);

        // 2) /seg 拉取未知 Content-Type 的嵌套 #EXTM3U 子清单，应写入 PL_CACHE，二次请求直接命中缓存
        let s1 = handle_http("/seg", &format!("u={}", enc(&nested_url)), origin, None, false).await;
        assert_eq!(s1.status(), 200);
        let sb1 = s1.into_body().collect().await.unwrap().to_bytes();
        let nested_text = std::str::from_utf8(&sb1).unwrap();
        assert!(nested_text.contains(&format!("{origin}/seg?u=")));
        assert!(nested_text.contains("seg0%2Ets"));

        let nested_cached = cache_get(&PL_CACHE, &format!("{origin}|{nested_url}")).unwrap();
        assert_eq!(sb1.as_ptr(), nested_cached.as_ptr());

        let s2 = handle_http("/seg", &format!("u={}", enc(&nested_url)), origin, None, false).await;
        assert_eq!(s2.status(), 200);
        let sb2 = s2.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(sb2.as_ptr(), nested_cached.as_ptr());
        assert_eq!(nested_hits.load(Ordering::SeqCst), 1);

        server.abort();
    }

    #[tokio::test]
    async fn cache_stats_granular_clear_and_prewarm_head_work() {
        let _cache_guard = GLOBAL_CACHE_TEST_LOCK.lock().await;
        use hyper::body::Incoming;
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper_util::rt::TokioIo;
        use std::convert::Infallible;
        use std::sync::atomic::AtomicUsize;

        // 1) CachePool::stats() 精确计数
        let mut pool: CachePool<Arc<Vec<u8>>> = CachePool::new(4, 1024);
        assert_eq!(pool.stats(), (0, 0));
        pool.put("x".into(), Arc::new(vec![1u8; 12]), 12);
        pool.put("y".into(), Arc::new(vec![2u8; 8]), 8);
        assert_eq!(pool.stats(), (2, 20));
        pool.clear();
        assert_eq!(pool.stats(), (0, 0));

        // 2) Mock 上游验证 prewarm_playlist_and_head 仅预取 m3u8 + 首条 Key + 首片分片，不拉后续分片
        let seg2_hits = Arc::new(AtomicUsize::new(0));
        let seg2_hits_clone = seg2_hits.clone();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let _port_guard = crate::network_policy::guard_test_upstream_port(port);

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let seg2_hits = seg2_hits_clone.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: http::Request<Incoming>| {
                        let seg2_hits = seg2_hits.clone();
                        async move {
                            let resp = match req.uri().path() {
                                "/ep2/index.m3u8" => {
                                    let body = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"crypt.key\"\n#EXTINF:4,\nseg0.ts\n#EXTINF:4,\nseg1.ts\n";
                                    http::Response::builder()
                                        .status(200)
                                        .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
                                        .body(full_body(Bytes::from_static(body.as_bytes())))
                                        .unwrap()
                                }
                                "/ep2/crypt.key" => http::Response::builder()
                                    .status(200)
                                    .body(full_body(Bytes::from_static(b"0123456789abcdef")))
                                    .unwrap(),
                                "/ep2/seg0.ts" => http::Response::builder()
                                    .status(200)
                                    .header(header::CONTENT_TYPE, "video/mp2t")
                                    .body(full_body(Bytes::from(vec![7u8; 70_000])))
                                    .unwrap(),
                                "/ep2/seg1.ts" => {
                                    seg2_hits.fetch_add(1, Ordering::SeqCst);
                                    http::Response::builder()
                                        .status(200)
                                        .body(full_body(Bytes::from(vec![8u8; 70_000])))
                                        .unwrap()
                                }
                                _ => http::Response::builder().status(404).body(empty_body()).unwrap(),
                            };
                            Ok::<_, Infallible>(resp)
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let origin = "http://127.0.0.1:59998/prewarmtok";
        let m3u8_url = format!("http://127.0.0.1:{port}/ep2/index.m3u8");
        let key_url = format!("http://127.0.0.1:{port}/ep2/crypt.key");
        let seg0_url = format!("http://127.0.0.1:{port}/ep2/seg0.ts");

        cache_put(&IMG_CACHE, "img-prewarm-test".into(), Arc::new(vec![1u8; 64]), 64);
        prewarm_playlist_and_head(&m3u8_url, origin).await;

        assert!(cache_get(&PL_CACHE, &format!("{origin}|{m3u8_url}")).is_some());
        assert!(cache_get(&KEY_CACHE, &key_url).is_some());
        assert!(cache_get(&SEG_CACHE, &seg0_url).is_some());
        assert_eq!(seg2_hits.load(Ordering::SeqCst), 0);

        let stats_before = cache_stats();
        assert!(stats_before["images"]["bytes"].as_u64().unwrap() >= 64);
        assert!(stats_before["media"]["bytes"].as_u64().unwrap() >= 70_016);

        // 分级清理：只清媒体流缓存应保留封面，再清封面应清零图片缓存
        clear_stream_caches();
        assert!(cache_get(&PL_CACHE, &format!("{origin}|{m3u8_url}")).is_none());
        assert!(cache_get(&KEY_CACHE, &key_url).is_none());
        assert!(cache_get(&SEG_CACHE, &seg0_url).is_none());
        assert!(cache_get(&IMG_CACHE, "img-prewarm-test").is_some());

        clear_image_caches();
        assert!(cache_get(&IMG_CACHE, "img-prewarm-test").is_none());

        server.abort();
    }

    #[tokio::test]
    async fn l2_disk_cover_cache_hits_after_l1_eviction_and_evicts_lru() {
        use hyper::body::Incoming;
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper_util::rt::TokioIo;
        use std::convert::Infallible;
        use std::sync::atomic::AtomicUsize;

        let _cache_guard = GLOBAL_CACHE_TEST_LOCK.lock().await;
        clear_image_caches();

        struct DiskDirGuard {
            prev: Option<PathBuf>,
            root: PathBuf,
        }
        impl Drop for DiskDirGuard {
            fn drop(&mut self) {
                if let Ok(mut g) = IMG_DISK_DIR.write() {
                    *g = self.prev.take();
                }
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }

        let unique = format!(
            "guoplay_cover_l2_test_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        );
        let temp_root = std::env::temp_dir().join(unique);
        struct ProfileGuard(Option<crate::source_profile::SourceProfile>);
        impl Drop for ProfileGuard {
            fn drop(&mut self) {
                let _ = crate::source_profile::swap_profile_for_test(self.0.take());
            }
        }
        let public_profile: crate::source_profile::SourceProfile =
            serde_json::from_str(include_str!("../../source-profile.example.json")).unwrap();
        let _profile_guard = ProfileGuard(crate::source_profile::swap_profile_for_test(Some(
            public_profile,
        )));
        let prev = IMG_DISK_DIR.read().ok().and_then(|g| g.clone());
        bind_cover_cache_dir(&temp_root);
        let _disk_guard = DiskDirGuard {
            prev,
            root: temp_root.clone(),
        };

        // 构造合法 PNG 头部数据
        let png_bytes = vec![
            0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8,
        ];
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let png_srv = png_bytes.clone();

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let _port_guard = crate::network_policy::guard_test_upstream_port(port);

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let hits = hits_srv.clone();
                let body_bytes = png_srv.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |_req: http::Request<Incoming>| {
                        let hits = hits.clone();
                        let body_bytes = body_bytes.clone();
                        async move {
                            hits.fetch_add(1, Ordering::SeqCst);
                            Ok::<_, Infallible>(
                                http::Response::builder()
                                    .status(200)
                                    .body(full_body(Bytes::from(body_bytes)))
                                    .unwrap(),
                            )
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let cover_url = format!("http://127.0.0.1:{port}/cover/1.png");
        let (mime1, data1) = load_image_lane(&cover_url).await.unwrap();
        assert_eq!(mime1, "image/png");
        assert_eq!(data1.as_slice(), png_bytes.as_slice());
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // 验证后台异步原子落盘（存在 .img 且无残留 .tmp）
        let disk_dir = cover_disk_dir().unwrap();
        let hex = cover_cache_key_hex(
            &crate::space::active_space_id(),
            image_decryption_config().as_ref(),
            &cover_url,
        );
        let disk_file = disk_dir.join(format!("{hex}.img"));
        for _ in 0..200 {
            if disk_file.is_file() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(disk_file.is_file());

        // 清空 L1 内存缓存后，二次请求应直接命中 L2 磁盘且不触发网络请求
        IMG_CACHE.lock().unwrap().clear();
        let (mime2, data2) = load_image_lane(&cover_url).await.unwrap();
        assert_eq!(mime2, "image/png");
        assert_eq!(data2.as_slice(), png_bytes.as_slice());
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        let stats = cache_stats();
        assert_eq!(stats["images"]["disk_count"].as_u64().unwrap(), 1);
        assert_eq!(
            stats["images"]["disk_bytes"].as_u64().unwrap(),
            png_bytes.len() as u64
        );

        // 测试 clear_image_caches() 会同步清理磁盘缓存
        clear_image_caches();
        assert!(!disk_dir.join(format!("{hex}.img")).exists());
        assert_eq!(disk_cache_stats_sync(&disk_dir), (0, 0));

        // 测试 LRU 淘汰（按 mtime 从旧到新清理至上限 80% 以下）
        let old_p = disk_dir.join("aaa_old.img");
        let mid_p = disk_dir.join("bbb_mid.img");
        let new_p = disk_dir.join("ccc_new.img");
        std::fs::write(&old_p, vec![1u8; 60]).unwrap();
        std::fs::write(&mid_p, vec![2u8; 60]).unwrap();
        std::fs::write(&new_p, vec![3u8; 60]).unwrap();
        let base_time = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&old_p)
            .unwrap()
            .set_modified(base_time)
            .unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&mid_p)
            .unwrap()
            .set_modified(base_time + std::time::Duration::from_secs(10))
            .unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&new_p)
            .unwrap()
            .set_modified(base_time + std::time::Duration::from_secs(20))
            .unwrap();
        evict_disk_cache_in(&disk_dir, 140);
        assert!(!old_p.exists());
        assert!(!mid_p.exists());
        assert!(new_p.exists());

        server.abort();
    }

    #[test]
    fn cover_cache_key_hex_isolates_spaces_and_decrypt_keys() {
        let url = "https://cdn.example/cover.jpg";
        let key_a: DecryptKeyIv = (*b"0123456789abcdef", *b"fedcba9876543210");
        let key_b: DecryptKeyIv = (*b"abcdef0123456789", *b"fedcba9876543210");

        let default_plain = cover_cache_key_hex("default", None, url);
        let private_plain = cover_cache_key_hex("private", None, url);
        let private_key_a = cover_cache_key_hex("private", Some(&key_a), url);
        let private_key_b = cover_cache_key_hex("private", Some(&key_b), url);

        assert_eq!(default_plain, cover_cache_key_hex("default", None, url));
        assert_ne!(default_plain, private_plain);
        assert_ne!(private_plain, private_key_a);
        assert_ne!(private_key_a, private_key_b);
    }

    #[test]
    fn cover_disk_cache_fails_closed_when_profile_missing_or_locked() {
        let prev = crate::source_profile::swap_profile_for_test(None);
        assert!(!cover_disk_enabled_for_current_space());

        let mut locked_default: crate::source_profile::SourceProfile =
            serde_json::from_str(include_str!("../../source-profile.example.json")).unwrap();
        locked_default.spaces[0].locked = true;
        let _ = crate::source_profile::swap_profile_for_test(Some(locked_default));
        assert!(!cover_disk_enabled_for_current_space());

        let unlocked_default: crate::source_profile::SourceProfile =
            serde_json::from_str(include_str!("../../source-profile.example.json")).unwrap();
        let _ = crate::source_profile::swap_profile_for_test(Some(unlocked_default));
        assert!(cover_disk_enabled_for_current_space());

        let _ = crate::source_profile::swap_profile_for_test(prev);
    }

    #[tokio::test]
    async fn partial_playlist_probe_does_not_poison_pl_cache() {
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper_util::rt::TokioIo;
        use std::convert::Infallible;

        let full_manifest = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n";
        let partial_slice = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.0,\n";
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let _port_guard = crate::network_policy::guard_test_upstream_port(port);

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: http::Request<hyper::body::Incoming>| async move {
                        let has_range = req.headers().contains_key(http::header::RANGE);
                        let (status, body, content_range) = if has_range {
                            (
                                HttpStatusCode::PARTIAL_CONTENT,
                                partial_slice,
                                Some(format!("bytes 0-{}/{}", partial_slice.len() - 1, full_manifest.len())),
                            )
                        } else {
                            (HttpStatusCode::OK, full_manifest, None)
                        };
                        let mut builder = http::Response::builder()
                            .status(status)
                            .header(http::header::CONTENT_TYPE, "application/vnd.apple.mpegurl");
                        if let Some(cr) = content_range {
                            builder = builder.header(http::header::CONTENT_RANGE, cr);
                        }
                        Ok::<_, Infallible>(
                            builder.body(full_body(Bytes::from_static(body.as_bytes()))).unwrap(),
                        )
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let origin = "http://127.0.0.1:54399";
        let target = format!("http://127.0.0.1:{port}/stream/no-ext-id");
        let pl_key = format!("{origin}|{target}");
        PL_CACHE.lock().unwrap().remove(&pl_key);

        let partial_resp = fetch_seg_http_uncached(&target, origin, Some("bytes=0-39"), false, None).await;
        assert_eq!(partial_resp.status(), HttpStatusCode::PARTIAL_CONTENT);
        assert_eq!(
            partial_resp.headers().get(header::CACHE_CONTROL).and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert!(cache_get(&PL_CACHE, &pl_key).is_none());

        let full_resp = fetch_seg_http_uncached(&target, origin, None, false, None).await;
        assert_eq!(full_resp.status(), HttpStatusCode::OK);
        let cached = cache_get(&PL_CACHE, &pl_key).expect("full manifest cached");
        let cached_text = std::str::from_utf8(&cached).unwrap();
        assert!(cached_text.contains("#EXT-X-ENDLIST"));

        PL_CACHE.lock().unwrap().remove(&pl_key);
        server.abort();
    }

    #[tokio::test]
    async fn prewarm_rewrites_relative_playlist_against_redirected_final_url() {
        use hyper::server::conn::http1;
        use hyper::service::service_fn;
        use hyper_util::rt::TokioIo;
        use std::convert::Infallible;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let _port_guard = crate::network_policy::guard_test_upstream_port(port);

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: http::Request<hyper::body::Incoming>| async move {
                        if req.uri().path() == "/entry/master.m3u8" {
                            Ok::<_, Infallible>(
                                http::Response::builder()
                                    .status(HttpStatusCode::FOUND)
                                    .header(http::header::LOCATION, "/cdn/v2/index.m3u8")
                                    .body(empty_body())
                                    .unwrap(),
                            )
                        } else {
                            let body = "#EXTM3U\n#EXTINF:4.0,\nchunk-0.ts\n#EXT-X-ENDLIST\n";
                            Ok::<_, Infallible>(
                                http::Response::builder()
                                    .status(HttpStatusCode::OK)
                                    .header(http::header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
                                    .body(full_body(Bytes::from_static(body.as_bytes())))
                                    .unwrap(),
                            )
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        let origin = "http://127.0.0.1:54398";
        let target = format!("http://127.0.0.1:{port}/entry/master.m3u8");
        let pl_key = format!("{origin}|{target}");
        PL_CACHE.lock().unwrap().remove(&pl_key);

        prewarm_bounded_resource(&target, origin, crate::api::current_space_epoch()).await;
        let cached = cache_get(&PL_CACHE, &pl_key).expect("redirected playlist cached");
        let cached_text = std::str::from_utf8(&cached).unwrap();
        let expected_seg = enc(&format!("http://127.0.0.1:{port}/cdn/v2/chunk-0.ts"));
        assert!(cached_text.contains(&expected_seg), "got: {cached_text}");

        PL_CACHE.lock().unwrap().remove(&pl_key);
        server.abort();
    }
}
