//! 网络层：与上游站点对话。
//!
//! 站点全部 `/api/**` 接口直连对应 HTTP 方法（`GET` / `POST` / `DELETE` 等）到 `{origin}{path}`。
//!
//! # 代理（用户反馈「浏览器能开、客户端打不开」的根因就在这里）
//!
//! 客户端的流量**全部**走本文件的 reqwest，跟 WebView2 无关，所以它既不共享
//! 浏览器的代理设置，也不共享浏览器的证书库：
//!
//! * reqwest 只有开了 `system-proxy` feature 才会读 Windows 系统代理
//!   （`HKCU\...\Internet Settings` 的 `ProxyEnable`/`ProxyServer`/`ProxyOverride`）。
//!   本 crate 用 `default-features = false`，早先漏了这个 feature ⇒ 永远直连，
//!   只有 TUN/虚拟网卡这种网络层接管才「看起来能用」。
//! * 即使开了 `system-proxy`，PAC（`AutoConfigURL`）也不被支持，只认固定代理。
//! * Android 没有注册表可读，系统「Wi-Fi 代理」同样不被 reqwest 采用；
//!   安卓上只有 VPN/TUN 模式（VpnService 抓全流量）才有效。
//!
//! 排查手段：环境变量 `GUOPLAY_PROXY=http://127.0.0.1:7897` 可强制指定代理，
//! `net_diag` 命令会输出 DNS/HTTP/环境变量快照。

use crate::line_health::{self, FailureCategory, FailureOutcome, HealthStore, LineStatus, SelectionMode};
use crate::network_policy;
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

/// 当前上游基址（不带结尾斜杠）。未导入数据源时为空，由设置里的当前空间线路更新。
static BASE: Lazy<RwLock<String>> = Lazy::new(|| RwLock::new(String::new()));
/// 线路配置落盘位置（应用数据目录/line.json），由 [`bind_base`] 在启动时绑定。
static BASE_FILE: Lazy<RwLock<Option<PathBuf>>> = Lazy::new(|| RwLock::new(None));
/// 线路变更通知回调（由 `lib.rs::setup` 注入 Tauri `line:changed` 事件广播，保持网络层与 Tauri 运行时解耦）。
type LineChangedHook = Arc<dyn Fn(&str, &str, &str, bool) + Send + Sync>;
static LINE_CHANGED_HOOK: Lazy<RwLock<Option<LineChangedHook>>> = Lazy::new(|| RwLock::new(None));

pub fn set_line_changed_hook(hook: impl Fn(&str, &str, &str, bool) + Send + Sync + 'static) {
    let mut slot = LINE_CHANGED_HOOK.write().unwrap_or_else(|e| e.into_inner());
    *slot = Some(Arc::new(hook));
}

pub fn emit_line_changed(previous: &str, base: &str, reason: &str, session_cleared: bool) {
    let hook = LINE_CHANGED_HOOK
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some(cb) = hook {
        cb(previous, base, reason, session_cleared);
    }
}

/// 当前上游基址。
pub fn base() -> String {
    BASE.read()
        .map(|b| b.clone())
        .unwrap_or_else(|_| String::new())
}

/// 线路必须是纯 HTTPS origin，不允许路径、认证、查询串或片段。
pub fn normalize_base(raw: &str) -> Option<String> {
    let parsed = network_policy::parse_target(raw.trim()).ok()?;
    if parsed.scheme() != "https"
        || parsed.path() != "/"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    Some(parsed.origin().ascii_serialization())
}

/// 账号密码只发往当前空间显式配置的信任来源；未配置时一律拒绝。
pub fn trusted_auth_origin(origin: &str) -> bool {
    crate::space::trusted_auth_origins()
        .map(|origins| origins.iter().any(|trusted| trusted == origin))
        .unwrap_or(false)
}

pub fn normalize_profile_base(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.path() != "/"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    Some(parsed.origin().ascii_serialization())
}

/// 启动时读回上次选择的线路（文件不存在 / 内容坏了时保持当前空间配置）。
pub fn bind_base(dir: &std::path::Path) {
    network_policy::bind_security(dir);
    let path = dir.join("line.json");
    if let Ok(text) = std::fs::read_to_string(&path) {
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            if let Some(next) = v
                .get("base")
                .and_then(|x| x.as_str())
                .and_then(normalize_base)
            {
                if let Ok(mut cur) = BASE.write() {
                    *cur = next;
                }
            }
        }
    }
    if let Ok(mut f) = BASE_FILE.write() {
        *f = Some(path);
    }
}

/// 绑定当前空间独立目录中的线路状态。
pub fn bind_space(dir: &std::path::Path) {
    let path = dir.join("line_base.txt");
    let stored = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.get("base").and_then(Value::as_str).map(str::to_string))
        .and_then(|raw| normalize_profile_base(&raw))
        .filter(|raw| {
            crate::source_profile::configured()
                && (crate::space::line_bases().iter().any(|allowed| allowed == raw)
                    || crate::line_health::cached_mirrors(u64::MAX)
                        .is_some_and(|mirrors| mirrors.iter().any(|allowed| allowed == raw)))
        });
    let next = stored.or_else(crate::space::active_base).unwrap_or_default();
    if let Ok(mut current) = BASE.write() {
        *current = next;
    }
    if let Ok(mut file) = BASE_FILE.write() {
        *file = Some(path);
    }
}

/// 导入新数据源配置时清理磁盘上旧空间残留的 `line_base.txt` 并复位内存 `BASE`。
pub fn reset_space_bases_for_profile_import(app_data_dir: &std::path::Path) {
    if let Ok(mut current) = BASE.write() {
        current.clear();
    }
    let spaces_root = app_data_dir.join("spaces");
    if let Ok(entries) = std::fs::read_dir(&spaces_root) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if dir.is_dir() {
                let _ = std::fs::remove_file(dir.join("line_base.txt"));
                let _ = std::fs::remove_file(dir.join("line_base.json.tmp"));
                if let Ok(files) = std::fs::read_dir(&dir) {
                    for f in files.flatten() {
                        if f.file_name()
                            .to_str()
                            .is_some_and(|n| n.starts_with("line_base.txt.tmp"))
                        {
                            let _ = std::fs::remove_file(f.path());
                        }
                    }
                }
            }
        }
    }
}

/// 切换线路并原子落盘（`.tmp` + `rename`），返回 `(previous, next)`，不自动广播事件。
pub fn set_base_silent(url: &str) -> Result<(String, String), String> {
    let next = normalize_base(url)
        .ok_or_else(|| "线路地址无效（需要纯 HTTPS 站点地址，禁止内网）".to_string())?;
    set_normalized_base(next)
}

fn set_normalized_base(next: String) -> Result<(String, String), String> {
    let previous = base();
    {
        let mut cur = BASE.write().unwrap_or_else(|e| e.into_inner());
        *cur = next.clone();
    }
    if let Some(path) = BASE_FILE
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
    {
        let payload = json!({ "base": next }).to_string();
        let _ = crate::session::write_file_atomic_secure(&path, payload.as_bytes());
    }
    if previous != next {
        crate::playback_log::record(
            "line.changed",
            json!({
                "previous_host": url::Url::parse(&previous).ok().and_then(|u| u.host_str().map(str::to_owned)),
                "line_host": url::Url::parse(&next).ok().and_then(|u| u.host_str().map(str::to_owned)),
            }),
        );
    }
    Ok((previous, next))
}

pub const UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/// 手动指定代理（排查 / 公司内网用）：`GUOPLAY_PROXY=http://127.0.0.1:7897`。
/// 不设时交给 reqwest 的 `system-proxy` 探测（注册表 + 环境变量）。
fn proxy_override() -> Option<String> {
    std::env::var("GUOPLAY_PROXY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MediaLane {
    Stream,
    Image,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum ClientKind {
    Api,
    ApiStandard,
    Media,
    MediaStream,
}

impl ClientKind {
    fn tag(self) -> &'static str {
        match self {
            Self::Api => "api",
            Self::ApiStandard => "api_configured",
            Self::Media => "media",
            Self::MediaStream => "media_stream",
        }
    }
}

#[cfg(target_os = "android")]
pub const MEDIA_MAX_CONCURRENT_PER_HOST: usize = 4;
#[cfg(not(target_os = "android"))]
pub const MEDIA_MAX_CONCURRENT_PER_HOST: usize = 6;

const MEDIA_QUEUE_TIMEOUT: Duration = Duration::from_secs(15);
const MEDIA_TTFB_TIMEOUT: Duration = Duration::from_secs(15);
const MEDIA_READ_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Debug)]
pub enum MediaNetError {
    Busy,
    Upstream(String),
}

impl MediaNetError {
    pub fn into_message(self) -> String {
        match self {
            Self::Busy => "媒体连接繁忙，请稍后重试".to_string(),
            Self::Upstream(e) => e,
        }
    }
}

struct SafeDnsResolver {
    strict: bool,
    target: (String, u16),
    configured_api: bool,
}

impl reqwest::dns::Resolve for SafeDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        let strict = self.strict;
        let matches_target = self.target.0.eq_ignore_ascii_case(&host);
        let port = if matches_target { self.target.1 } else { 0 };
        let configured_api = self.configured_api && matches_target;
        Box::pin(async move {
            let addrs = resolve_dns_cached(&host, port, strict, configured_api)
                .await
                .map_err(|msg| {
                    Box::new(std::io::Error::new(std::io::ErrorKind::PermissionDenied, msg))
                        as Box<dyn std::error::Error + Send + Sync>
                })?;
            let iter: reqwest::dns::Addrs = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }
}

/// 按**当前**系统代理设置新建一个客户端。
///
/// 区分 API 短请求客户端与媒体长流客户端：
/// * `Api`：保留 20s 全局总超时、60s 空闲池、每 Host 最多 4 条空闲连接；
/// * `Media` / `MediaStream`：移除全局 `timeout`（避免大 MP4 / 长流在第 20 秒被强断），
///   仅保留 `connect_timeout(10s)` + `read_timeout(15s)` + `pool_idle_timeout(45s)`
///   + `pool_max_idle_per_host` + `tcp_keepalive(30s)`；其中 `MediaStream` 关闭自动解压，
///     确保上游字节流与 `Content-Length`/`Content-Range` 完全一致。
/// * 当 `proxy_override().is_none()` 时在严格与兼容模式下均注入动态 `SafeDnsResolver`，
///   保持 10 分钟连接池寿命的同时按 30 秒 TTL 刷新 DNS 与 SSRF/本地代理端口校验。
fn build_client(
    kind: ClientKind,
    strict: bool,
    target: (String, u16),
    configured_api: bool,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .user_agent(UA)
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .tcp_keepalive(Duration::from_secs(30));

    builder = match kind {
        ClientKind::Api | ClientKind::ApiStandard => builder
            .timeout(Duration::from_secs(20))
            .gzip(true)
            .brotli(true)
            .deflate(true)
            .pool_idle_timeout(Duration::from_secs(60))
            .pool_max_idle_per_host(4),
        ClientKind::Media => builder
            .read_timeout(MEDIA_READ_TIMEOUT)
            .gzip(true)
            .brotli(true)
            .deflate(true)
            .pool_idle_timeout(Duration::from_secs(45))
            .pool_max_idle_per_host(MEDIA_MAX_CONCURRENT_PER_HOST),
        ClientKind::MediaStream => builder
            .read_timeout(MEDIA_READ_TIMEOUT)
            .gzip(false)
            .brotli(false)
            .deflate(false)
            .pool_idle_timeout(Duration::from_secs(45))
            .pool_max_idle_per_host(MEDIA_MAX_CONCURRENT_PER_HOST),
    };

    if let Some(p) = proxy_override() {
        // 错误信息不能含原始代理 URL（其中可能有用户名/密码）。
        let proxy = reqwest::Proxy::all(&p).map_err(|_| "GUOPLAY_PROXY 配置无效（已隐藏原始值）")?;
        builder = builder.proxy(proxy);
    } else {
        builder = builder.dns_resolver(Arc::new(SafeDnsResolver {
            strict,
            target,
            configured_api,
        }));
    }
    builder
        .build()
        .map_err(|_| "无法创建 HTTP 客户端".to_string())
}

const CLIENT_TTL: Duration = Duration::from_secs(600);
const DNS_TTL: Duration = Duration::from_secs(30);
type ClientCache = HashMap<String, (Instant, Arc<reqwest::Client>)>;
type DnsCache = HashMap<String, (Instant, Vec<SocketAddr>)>;
static CLIENTS: Lazy<Mutex<ClientCache>> = Lazy::new(|| Mutex::new(HashMap::new()));
static DNS_CACHE: Lazy<Mutex<DnsCache>> = Lazy::new(|| Mutex::new(HashMap::new()));

type HostLimiters = HashMap<(MediaLane, String), Arc<tokio::sync::Semaphore>>;
static HOST_LIMITERS: Lazy<Mutex<HostLimiters>> = Lazy::new(|| Mutex::new(HashMap::new()));

fn limiter_for(lane: MediaLane, host: &str) -> Arc<tokio::sync::Semaphore> {
    let key = (lane, host.to_ascii_lowercase());
    let mut map = HOST_LIMITERS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(sem) = map.get(&key) {
        return sem.clone();
    }
    if map.len() >= 128 {
        map.retain(|_, sem| sem.available_permits() < MEDIA_MAX_CONCURRENT_PER_HOST);
    }
    let sem = Arc::new(tokio::sync::Semaphore::new(MEDIA_MAX_CONCURRENT_PER_HOST));
    map.insert(key, sem.clone());
    sem
}

pub fn available_media_permits(lane: MediaLane, host: &str) -> usize {
    limiter_for(lane, host).available_permits()
}

fn cached_client(cache: &ClientCache, key: &str, now: Instant) -> Option<Arc<reqwest::Client>> {
    cache
        .get(key)
        .filter(|(expires, _)| now < *expires)
        .map(|(_, http)| http.clone())
}

fn cached_dns(cache: &DnsCache, key: &str, now: Instant) -> Option<Vec<SocketAddr>> {
    cache
        .get(key)
        .filter(|(expires, _)| now < *expires)
        .map(|(_, addrs)| addrs.clone())
}

async fn resolve_dns_cached(
    host: &str,
    port: u16,
    strict: bool,
    configured_api: bool,
) -> Result<Vec<SocketAddr>, String> {
    let key = format!("{strict}:{configured_api}:{port}:{}", host.to_ascii_lowercase());
    {
        let cache = DNS_CACHE.lock().map_err(|_| "DNS 缓存锁失败")?;
        if let Some(addrs) = cached_dns(&cache, &key, Instant::now()) {
            return Ok(addrs);
        }
    }
    let addrs = if configured_api {
        network_policy::resolve_configured_api_host(host, port, strict).await?
    } else {
        network_policy::resolve_host(host, port, strict).await?
    };
    let now = Instant::now();
    let mut cache = DNS_CACHE.lock().map_err(|_| "DNS 缓存锁失败")?;
    if let Some(existing) = cached_dns(&cache, &key, now) {
        return Ok(existing);
    }
    cache.retain(|_, (expires, _)| now < *expires);
    if cache.len() >= 128 {
        cache.clear();
    }
    cache.insert(key, (now + DNS_TTL, addrs.clone()));
    Ok(addrs)
}

/// 缓存按用途、模式、主机和端口隔离；有效期内复用长连接池，底层动态 DNS 每 30 秒重新校验全部解析答案。
async fn client_for_kind(
    kind: ClientKind,
    raw: &str,
    configured_base: Option<&str>,
) -> Result<(url::Url, Arc<reqwest::Client>), String> {
    let strict = network_policy::strict_security();
    let (target, configured_api) = if let Some(base_raw) = configured_base {
        let base = url::Url::parse(base_raw).map_err(|_| "内容服务地址无效")?;
        let target = network_policy::parse_configured_api_target(raw, &base, strict)?;
        (target, true)
    } else {
        (network_policy::parse_target_with_mode(raw, strict)?, false)
    };
    let host = target.host_str().ok_or("目标缺少主机名")?;
    let port = target.port_or_known_default().ok_or("目标端口无效")?;
    let key = format!("{}:{strict}:{host}:{port}", kind.tag());
    {
        let cache = CLIENTS.lock().map_err(|_| "HTTP 客户端锁失败")?;
        if let Some(http) = cached_client(&cache, &key, Instant::now()) {
            return Ok((target, http));
        }
    }
    let http = Arc::new(build_client(
        kind,
        strict,
        (host.to_string(), port),
        configured_api,
    )?);
    let now = Instant::now();
    let mut cache = CLIENTS.lock().map_err(|_| "HTTP 客户端锁失败")?;
    let http = cached_client(&cache, &key, now).unwrap_or(http);
    if !cache.get(&key).is_some_and(|(expires, _)| now < *expires) {
        cache.retain(|_, (expires, _)| now < *expires);
        if cache.len() >= 96 {
            cache.clear();
        }
        cache.insert(key, (now + CLIENT_TTL, http.clone()));
    }
    Ok((target, http))
}

async fn client_for(raw: &str) -> Result<(url::Url, Arc<reqwest::Client>), String> {
    client_for_kind(ClientKind::Api, raw, None).await
}

fn clear_dns_cache() {
    if let Ok(mut dns) = DNS_CACHE.lock() {
        dns.clear();
    }
}

/// 默认仅刷新 API 客户端与 DNS 缓存，不粗暴打断正在播放的视频流连接。
pub fn refresh_client() {
    if let Ok(mut cache) = CLIENTS.lock() {
        cache.retain(|k, _| !k.starts_with("api:") && !k.starts_with("api_configured:"));
    }
    clear_dns_cache();
}

/// 仅在媒体流自身遭遇代理/连接错误时按需重建媒体客户端与 DNS 缓存。
pub fn refresh_media_clients() {
    if let Ok(mut cache) = CLIENTS.lock() {
        cache.retain(|k, _| k.starts_with("api:") || k.starts_with("api_configured:"));
    }
    clear_dns_cache();
}

/// 清空全部 HTTP 客户端连接池与动态 DNS 缓存（用于 Android Wi-Fi/蜂窝网络切换等网络环境突变场景）。
#[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
pub fn refresh_all_clients() {
    if let Ok(mut cache) = CLIENTS.lock() {
        cache.clear();
    }
    clear_dns_cache();
}

/// 不可信 GET 的统一入口；自动重定向被关闭，每一跳重新检查 URL、DNS 并固定解析地址。
pub async fn get(
    raw: &str,
    timeout: Duration,
    accept: Option<&str>,
    referer: Option<&str>,
) -> Result<reqwest::Response, String> {
    get_inner(raw, timeout, accept, referer, None, None).await
}

/// 标准内容请求只允许当前空间显式配置的精确 origin，并保留逐跳 SSRF 校验。
pub async fn standard_get(
    raw: &str,
    base_url: &str,
    auth_header: Option<&str>,
) -> Result<reqwest::Response, String> {
    get_inner(
        raw,
        Duration::from_secs(20),
        Some("application/json"),
        Some(base_url),
        Some(base_url),
        auth_header,
    )
    .await
}

async fn get_inner(
    raw: &str,
    timeout: Duration,
    accept: Option<&str>,
    referer: Option<&str>,
    configured_base: Option<&str>,
    auth_header: Option<&str>,
) -> Result<reqwest::Response, String> {
    tokio::time::timeout(timeout, async {
        let policy_error = |phase: &str, error: String| {
            crate::playback_log::record("network.target_failed", json!({"resource": crate::playback_log::resource_id(raw), "phase": phase, "error_kind": crate::playback_log::error_kind(&error)}));
            error
        };
        let base = configured_base
            .map(|value| url::Url::parse(value).map_err(|_| "内容服务地址无效".to_string()))
            .transpose()?;
        let mut next = if let Some(base) = base.as_ref() {
            network_policy::parse_configured_api_target(raw, base, network_policy::strict_security())
                .map_err(|e| policy_error("parse", e))?
        } else {
            network_policy::parse_target(raw).map_err(|e| policy_error("parse", e))?
        };
        for hop in 0..=5 {
            let resolving = Instant::now();
            let (target, http) = if let Some(base) = base.as_ref().map(url::Url::as_str) {
                client_for_kind(ClientKind::ApiStandard, next.as_str(), Some(base)).await
            } else {
                client_for(next.as_str()).await
            }
            .map_err(|e| policy_error("dns_or_client", e))?;
            crate::playback_log::record("network.target_ready", json!({"resource": crate::playback_log::resource_id(raw), "target_resource": crate::playback_log::resource_id(target.as_str()), "dns_or_client_ms": resolving.elapsed().as_millis() as u64, "hop": hop}));
            let mut request = http.get(target.clone()).timeout(timeout);
            if let Some(value) = accept {
                request = request.header("Accept", value);
            }
            if let Some(value) = referer {
                request = request.header("Referer", value);
            }
            if let Some(value) = auth_header {
                request = request.header(reqwest::header::AUTHORIZATION, value);
            }
            let response = request.send().await.map_err(|e| err_text(&e))?;
            if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                return Ok(response);
            }
            if auth_header.is_some() {
                return Err("携带认证信息的请求不允许跟随重定向".into());
            }
            if hop == 5 {
                return Err("重定向次数超过限制".into());
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|h| h.to_str().ok())
                .ok_or("重定向缺少有效 Location")?;
            next = if let Some(base) = base.as_ref() {
                network_policy::redirect_configured_api_target(
                    &target,
                    base,
                    location,
                    network_policy::strict_security(),
                )
            } else {
                network_policy::redirect_target(&target, location)
            }
            .map_err(|e| policy_error("redirect", e))?;
            crate::playback_log::record("network.redirect", json!({"resource": crate::playback_log::resource_id(raw), "from": crate::playback_log::resource_id(target.as_str()), "to": crate::playback_log::resource_id(next.as_str()), "status": response.status().as_u16(), "hop": hop + 1}));
        }
        Err("重定向次数超过限制".into())
    })
    .await
    .map_err(|_| "请求超时".to_string())?
}

/// 只返回代理的协议/主机/端口；解析失败时隐藏整个值，绝不回传认证或查询参数。
pub fn redact_proxy(raw: &str) -> String {
    let parsed = url::Url::parse(raw.trim()).ok();
    match parsed
        .as_ref()
        .and_then(|u| Some((u.scheme(), u.host_str()?, u.port())))
    {
        Some((scheme, host, port)) => {
            let mut safe = format!("{scheme}://{host}");
            if let Some(port) = port {
                safe.push_str(&format!(":{port}"));
            }
            safe
        }
        None => "[已配置，原始值已隐藏]".into(),
    }
}

/// 看起来像代理 / 隧道问题（而不是目标站点本身不可达）。
pub fn is_proxy_error(e: &str) -> bool {
    let e = e.to_ascii_lowercase();
    e.contains("tunnel") || e.contains("proxy")
}

static LAST_HEAL: Lazy<std::sync::Mutex<Option<Instant>>> =
    Lazy::new(|| std::sync::Mutex::new(None));
static LAST_MEDIA_HEAL: Lazy<std::sync::Mutex<Option<Instant>>> =
    Lazy::new(|| std::sync::Mutex::new(None));

pub(crate) fn should_heal_for_reason(reason: &str) -> bool {
    if is_proxy_error(reason) {
        return true;
    }
    let lower = reason.to_ascii_lowercase();
    lower.contains("connect")
        || lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("refused")
        || lower.contains("reset")
        || lower.contains("broken pipe")
        || lower.contains("eof")
        || lower.contains("dns")
        || lower.contains("connection closed")
        || reason.contains("请求超时")
        || reason.contains("超时")
        || reason.contains("连接")
        || reason.contains("解析")
}

fn heal_with_debounce(last_heal: &Mutex<Option<Instant>>, reason: &str, refresh: fn()) {
    if !should_heal_for_reason(reason) {
        return;
    }
    let mut last = match last_heal.lock() {
        Ok(l) => l,
        Err(_) => return,
    };
    if let Some(t) = *last {
        if t.elapsed() < Duration::from_secs(3) {
            return;
        }
    }
    *last = Some(Instant::now());
    drop(last);
    refresh();
}

/// 请求失败后按需重建客户端：代理隧道错误、中英文超时与连接/DNS 异常都算「网络环境可能变了」。
/// 3 秒内只重建一次，批量探测不会反复重建。
pub fn heal_client(reason: &str) {
    heal_with_debounce(&LAST_HEAL, reason, refresh_client);
}

fn heal_media_client(reason: &str) {
    heal_with_debounce(&LAST_MEDIA_HEAL, reason, refresh_media_clients);
}

fn decode_http_text_bytes(buf: Vec<u8>, content_type: Option<&str>) -> String {
    if let Some(ct) = content_type {
        for part in ct.split(';').skip(1) {
            let trimmed = part.trim();
            if let Some((k, v)) = trimmed.split_once('=') {
                if k.trim().eq_ignore_ascii_case("charset") {
                    let label = v.trim().trim_matches(|c| c == '"' || c == '\'');
                    if let Some(enc) = encoding_rs::Encoding::for_label(label.as_bytes()) {
                        if enc != encoding_rs::UTF_8 {
                            let (cow, _, _) = enc.decode(&buf);
                            return cow.into_owned();
                        }
                    }
                    break;
                }
            }
        }
    }
    match String::from_utf8(buf) {
        Ok(s) => s,
        Err(e) => {
            let raw = e.into_bytes();
            let (cow, _, had_errors) = encoding_rs::GB18030.decode(&raw);
            if !had_errors {
                cow.into_owned()
            } else {
                String::from_utf8_lossy(&raw).into_owned()
            }
        }
    }
}

/// reqwest 的 `Display` 只有「error sending request for url (...)」，
/// 真正的原因（dns error / connection refused / invalid peer certificate）
/// 藏在 `source()` 链里。展开成一行，界面和 debug.log 才有排查价值。
/// 有界读取 HTTP 响应文本，防止超大响应导致内存溢出，并支持常见中文 charset 解码。
pub async fn read_bounded_text(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<String, String> {
    if resp
        .content_length()
        .is_some_and(|n| n > max_bytes as u64)
    {
        return Err("响应体积超出上限".to_string());
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let cap = resp
        .content_length()
        .and_then(|n| usize::try_from(n).ok())
        .map_or(0, |n| n.min(max_bytes).min(64 * 1024));
    let mut buf = Vec::with_capacity(cap);
    while let Some(chunk) = resp.chunk().await.map_err(|e| err_text(&e))? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err("响应体积超出上限".to_string());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(decode_http_text_bytes(buf, content_type.as_deref()))
}

pub fn err_text(e: &reqwest::Error) -> String {
    let mut out = e.to_string();
    let mut src = std::error::Error::source(e);
    while let Some(s) = src {
        let t = s.to_string();
        if !t.is_empty() && !out.contains(&t) {
            out.push_str(" ← ");
            out.push_str(&t);
        }
        src = s.source();
    }
    out
}

fn dns_summary(addrs: impl IntoIterator<Item = SocketAddr>) -> Value {
    let mut ips: Vec<_> = addrs.into_iter().map(|addr| addr.ip()).collect();
    ips.sort_unstable();
    ips.dedup();
    let has_fake_ip = ips.iter().any(|ip| {
        let v4 = match ip {
            std::net::IpAddr::V4(v4) => Some(*v4),
            std::net::IpAddr::V6(v6) => v6.to_ipv4_mapped(),
        };
        v4.is_some_and(|ip| {
            let [a, b, _, _] = ip.octets();
            a == 198 && (b == 18 || b == 19)
        })
    });
    json!({ "count": ips.len(), "has_fake_ip": has_fake_ip })
}

/// 网络自检：DNS / HTTP / 代理相关环境变量，用于远程定位「打不开」。
pub async fn diagnose() -> Value {
    let cur = base();
    let host = url::Url::parse(&cur)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_string()))
        .unwrap_or_default();

    // fake-ip（198.18.0.0/15）说明 DNS 被 TUN 接管：关掉 TUN 后这个地址根本不可路由。
    let dns = {
        let host = host.clone();
        tokio::task::spawn_blocking(move || {
            use std::net::ToSocketAddrs;
            match (host.as_str(), 443u16).to_socket_addrs() {
                Ok(iter) => dns_summary(iter),
                Err(_) => json!({ "error": "DNS 解析失败" }),
            }
        })
        .await
        .unwrap_or(Value::Null)
    };

    let started = Instant::now();
    let http = match get(&format!("{cur}/"), Duration::from_secs(20), None, None).await {
        Ok(r) => json!({
            "status": r.status().as_u16(),
            "ms": started.elapsed().as_millis() as u64,
        }),
        Err(e) => json!({
            "error": e,
            "ms": started.elapsed().as_millis() as u64,
        }),
    };

    json!({
        "base": cur,
        "host": host,
        "dns": dns,
        "http": http,
        "env": {
            "HTTP_PROXY": std::env::var("HTTP_PROXY").ok().map(|p| redact_proxy(&p)),
            "HTTPS_PROXY": std::env::var("HTTPS_PROXY").ok().map(|p| redact_proxy(&p)),
            "ALL_PROXY": std::env::var("ALL_PROXY").ok().map(|p| redact_proxy(&p)),
            "NO_PROXY": std::env::var("NO_PROXY").ok().map(|_| "[已配置，列表已隐藏]"),
            "GUOPLAY_PROXY": proxy_override().map(|p| redact_proxy(&p)),
        },
    })
}

fn retryable_error(error: &str) -> bool {
    if error == "401"
        || error.contains("目标地址无效")
        || error.contains("目标缺少主机名")
        || error.contains("内容服务地址无效")
        || error.contains("响应体积超出上限")
    {
        return false;
    }
    if let Some(status) = error
        .strip_prefix("HTTP ")
        .and_then(|s| s.split_whitespace().next())
        .and_then(|s| s.parse::<u16>().ok())
    {
        return matches!(status, 408 | 425 | 429 | 500..=599);
    }
    !matches!(
        crate::playback_log::error_kind(error),
        "https_downgrade_denied"
            | "private_address_denied"
            | "target_policy_denied"
            | "redirect_error"
    )
}

/// 只重试可能恢复的错误；404/权限错误/安全拒绝直接结束，避免无效等待。
/// 站点偶发 TLS 抖动；碰上代理隧道错误就先重建客户端再试
/// （代理软件开关后旧客户端会一直卡在 tunnel error 上）。
#[cfg(test)]
async fn with_retry<F, Fut, T>(retry: bool, mut f: F) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let mut last = String::from("network error");
    let attempts = if retry { 3 } else { 1 };
    for attempt in 0..attempts {
        match f().await {
            Ok(v) => return Ok(v),
            Err(e) => {
                last = e;
                if !retryable_error(&last) {
                    return Err(last);
                }
                heal_client(&last);
                if attempt + 1 < attempts {
                    tokio::time::sleep(Duration::from_millis(350 * (attempt as u64 + 1))).await;
                }
            }
        }
    }
    Err(last)
}

#[derive(Clone, Debug)]
pub(crate) struct EdgeAttemptError {
    pub message: String,
    pub category: FailureCategory,
}

impl EdgeAttemptError {
    fn new(message: impl Into<String>, category: FailureCategory) -> Self {
        Self {
            message: message.into(),
            category,
        }
    }
}

/// 识别 Cloudflare / WAF / 防刷挑战页特征。
pub(crate) fn is_challenge_html(body: &str) -> bool {
    let sample: String = body.chars().take(2048).collect();
    let lower = sample.to_ascii_lowercase();
    lower.contains("cf-browser-verification")
        || lower.contains("cf-challenge")
        || lower.contains("challenge-platform")
        || lower.contains("just a moment")
        || lower.contains("attention required")
        || lower.contains("checking your browser")
        || lower.contains("turnstile")
}

/// 判定响应是否为 HTML（而非 `/api/edge/request` 契约要求的 JSON）。
pub(crate) fn is_html_like(content_type: &str, body: &str) -> bool {
    let ct = content_type.to_ascii_lowercase();
    if ct.contains("text/html") || ct.contains("application/xhtml") {
        return true;
    }
    let trimmed = body.trim_start();
    trimmed.starts_with("<!DOCTYPE")
        || trimmed.starts_with("<!doctype")
        || trimmed.starts_with("<html")
        || trimmed.starts_with("<HTML")
        || is_challenge_html(body)
}

/// 精确拆分 HTTP 状态码与防刷挑战页：
/// - 401 与 JSON 403 → `BusinessOrAuth`（不计入熔断）
/// - WAF/HTML 403 或含 `cf-mitigated` 头 → `ChallengeOrWaf`（计入熔断）
/// - 408 / 425 / 429 / 5xx → `UpstreamStatus`（计入熔断）
/// - 其他业务 4xx（如 404/400/422）→ `BusinessOrAuth`（不计入熔断）
pub(crate) fn classify_http_status(
    status: u16,
    content_type: &str,
    cf_mitigated: bool,
    body: &str,
) -> Option<(String, FailureCategory)> {
    if (200..300).contains(&status) {
        return None;
    }
    if status == 401 {
        return Some(("401".to_string(), FailureCategory::BusinessOrAuth));
    }
    if status == 403 {
        if cf_mitigated || is_html_like(content_type, body) {
            return Some((
                "HTTP 403: 上游防刷/WAF 拦截".to_string(),
                FailureCategory::ChallengeOrWaf,
            ));
        }
        return Some(("401".to_string(), FailureCategory::BusinessOrAuth));
    }
    let snippet: String = body.chars().take(160).collect();
    if matches!(status, 408 | 425 | 429 | 500..=599) {
        return Some((
            format!("HTTP {status}: {snippet}"),
            FailureCategory::UpstreamStatus,
        ));
    }
    Some((
        format!("HTTP {status}: {snippet}"),
        FailureCategory::BusinessOrAuth,
    ))
}

/// 对底层错误文本做归因分类。
pub(crate) fn classify_error_message(error: &str) -> FailureCategory {
    if is_proxy_error(error) || error.contains("GUOPLAY_PROXY") {
        return FailureCategory::LocalProxy;
    }
    if error == "401" {
        return FailureCategory::BusinessOrAuth;
    }
    if error.contains("镜像线路仅供游客浏览") {
        return FailureCategory::PolicyDenied;
    }
    match crate::playback_log::error_kind(error) {
        "https_downgrade_denied" | "private_address_denied" | "target_policy_denied" => {
            FailureCategory::PolicyDenied
        }
        "timeout" => FailureCategory::Timeout,
        "redirect_error" => FailureCategory::BadRedirect,
        "http_error" => {
            if let Some(status) = error
                .strip_prefix("HTTP ")
                .and_then(|s| s.split(|c: char| !c.is_ascii_digit()).next())
                .and_then(|s| s.parse::<u16>().ok())
            {
                if matches!(status, 408 | 425 | 429 | 500..=599) {
                    FailureCategory::UpstreamStatus
                } else {
                    FailureCategory::BusinessOrAuth
                }
            } else {
                FailureCategory::UpstreamStatus
            }
        }
        _ => FailureCategory::Transport,
    }
}

/// 跨线路容灾凭据与全局 `BASE` 变更策略：
/// - 原线路：沿用原始 `token`，无需改写 `BASE`；
/// - 已登录用户的跨线路只读兜底：**强制剥离 `token`（`None`）**，且**不修改全局 `BASE`、不清 `SessionStore`**；
/// - 游客模式（`token.is_none()`）跨线路容灾：无 `token`，成功后自动持久化切换 `BASE`。
pub(crate) fn plan_edge_failover_token<'a>(
    original_origin: &str,
    target_origin: &str,
    token: Option<&'a str>,
) -> (Option<&'a str>, bool) {
    if target_origin == original_origin {
        (token, false)
    } else if token.is_some() {
        (None, false)
    } else {
        (None, true)
    }
}

// 只记录固定的操作类型，不写搜索词、账号、内容 ID 或查询参数。
fn edge_operation(path: &str) -> &'static str {
    let path = path.split('?').next().unwrap_or("");
    if path.starts_with("/api/videos/category/") {
        "category"
    } else if path.starts_with("/api/videos/") && (path.ends_with("/play") || path.ends_with("/playback")) {
        "play"
    } else if path == "/api/videos" {
        "feed"
    } else if path.starts_with("/api/videos/") {
        "video"
    } else if path == "/api/posts" {
        "posts"
    } else if path.starts_with("/api/posts/") {
        "post"
    } else if path.starts_with("/api/ranks/") {
        "rank"
    } else if path == "/api/search" {
        "search"
    } else if path.starts_with("/api/account/") {
        "account"
    } else {
        "other"
    }
}

/// 仅无请求体、无凭据的逻辑 GET 可以迁移网关；信封本身仍使用 POST。
fn edge_redirect_target(
    current: &url::Url,
    status: u16,
    location: &str,
    guest_get: bool,
) -> Result<url::Url, String> {
    if !guest_get || !matches!(status, 301..=303) {
        return Err("业务接口重定向已拒绝".into());
    }
    network_policy::redirect_target(current, location)
}

#[allow(clippy::too_many_arguments)]
async fn send_edge_attempt(
    request_id: u64,
    attempt: usize,
    operation: &str,
    method: &str,
    line_url: &str,
    line_origin: &str,
    line_referer: &str,
    line_host: &str,
    body: Option<&Value>,
    token: Option<&str>,
    guest_get: bool,
    can_retry: bool,
) -> Result<Value, EdgeAttemptError> {
    let started = Instant::now();
    crate::playback_log::record(
        "api.begin",
        json!({"request": request_id, "attempt": attempt, "operation": operation, "method": method, "line_host": line_host}),
    );
    let mut status_code = None;
    let mut headers_ms = None;
    let mut target_host = line_host.to_string();
    let mut response_kind = "unknown";
    let mut gateway = "other";
    let result: Result<Value, EdgeAttemptError> = async {
        let http_method = reqwest::Method::from_bytes(method.trim().as_bytes()).map_err(|e| {
            EdgeAttemptError::new(
                format!("不支持的 HTTP 方法 {method}: {e}"),
                FailureCategory::BusinessOrAuth,
            )
        })?;
        let mut next = network_policy::parse_target(line_url)
            .map_err(|e| EdgeAttemptError::new(e.clone(), classify_error_message(&e)))?;
        for hop in 0..=5 {
            let (target, client) = client_for(next.as_str())
                .await
                .map_err(|e| EdgeAttemptError::new(e.clone(), classify_error_message(&e)))?;
            target_host = target.host_str().unwrap_or("").to_string();
            let mut req = client
                .request(http_method.clone(), target.clone())
                .header("Accept", "application/json")
                .header("Origin", line_origin)
                .header("Referer", line_referer);
            if let Some(payload) = body {
                req = req.json(payload);
            }
            if let Some(t) = token {
                if !t.is_empty()
                    && trusted_auth_origin(&target.origin().ascii_serialization())
                {
                    req = req.header("Authorization", format!("Bearer {t}"));
                }
            }
            let resp = req.send().await.map_err(|e| {
                let msg = err_text(&e);
                let cat = if e.is_timeout() {
                    FailureCategory::Timeout
                } else {
                    classify_error_message(&msg)
                };
                EdgeAttemptError::new(msg, cat)
            })?;
            let status = resp.status();
            status_code = Some(status.as_u16());
            headers_ms = Some(started.elapsed().as_millis() as u64);
            let cf_mitigated = resp.headers().get("cf-mitigated").is_some();
            let ctype = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            response_kind = if ctype.contains("json") {
                "json"
            } else if ctype.contains("html") {
                "html"
            } else {
                "other"
            };
            gateway = if resp.headers().contains_key("x-amz-cf-id") {
                "cloudfront"
            } else if resp.headers().contains_key("cf-ray") {
                "cloudflare"
            } else {
                "other"
            };
            // 逐跳重建并检查客户端；不自动把信封 POST 改成无信封 GET。
            if status.is_redirection() {
                if hop == 5 {
                    return Err(EdgeAttemptError::new(
                        "重定向次数超过限制",
                        FailureCategory::BadRedirect,
                    ));
                }
                let location = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|h| h.to_str().ok())
                    .ok_or_else(|| {
                        EdgeAttemptError::new("重定向缺少有效 Location", FailureCategory::BadRedirect)
                    })?;
                next = edge_redirect_target(&target, status.as_u16(), location, guest_get)
                    .map_err(|e| EdgeAttemptError::new(e.clone(), classify_error_message(&e)))?;
                continue;
            }
            let text = read_bounded_text(resp, 8 * 1024 * 1024)
                .await
                .map_err(|msg| {
                    let cat = classify_error_message(&msg);
                    EdgeAttemptError::new(msg, cat)
                })?;
            if let Some((err_msg, category)) =
                classify_http_status(status.as_u16(), &ctype, cf_mitigated, &text)
            {
                return Err(EdgeAttemptError::new(err_msg, category));
            }
            let clean_text = text.trim_start_matches('\u{feff}');
            if clean_text.trim().is_empty() {
                return Ok(Value::Null);
            }
            if ctype.to_ascii_lowercase().contains("json") {
                if let Ok(parsed) = serde_json::from_str::<Value>(clean_text) {
                    return Ok(parsed);
                }
            }
            if is_html_like(&ctype, clean_text) {
                return Err(EdgeAttemptError::new(
                    format!(
                        "线路返回非预期 HTML 页面: {}",
                        clean_text.chars().take(160).collect::<String>()
                    ),
                    FailureCategory::UnexpectedHtml,
                ));
            }
            return serde_json::from_str::<Value>(clean_text).map_err(|e| {
                EdgeAttemptError::new(
                    format!("{e}: {}", clean_text.chars().take(160).collect::<String>()),
                    FailureCategory::UnexpectedHtml,
                )
            });
        }
        Err(EdgeAttemptError::new(
            "重定向次数超过限制",
            FailureCategory::BadRedirect,
        ))
    }
    .await;
    crate::playback_log::record(
        "api.end",
        json!({
            "request": request_id, "attempt": attempt, "operation": operation, "method": method,
            "line_host": line_host, "target_host": target_host, "status": status_code,
            "headers_ms": headers_ms, "elapsed_ms": started.elapsed().as_millis() as u64,
            "response_kind": response_kind, "gateway": gateway,
            "business_status": result.as_ref().ok().and_then(|v: &Value| v.get("status")).and_then(Value::as_i64),
            "error_kind": result.as_ref().err().map(|e| e.category.as_str()),
            "retryable": can_retry && result.as_ref().err().is_some_and(|e| e.category.counts_toward_breaker() || e.category == FailureCategory::LocalProxy),
        }),
    );
    result
}

const MAX_FAILOVER_LINES: usize = 3;

/// 可离线单测的阶梯熔断容灾执行核：
/// - 自动跳过 `Cooling`/`Disabled` 死线；
/// - 单线瞬断重试收敛为最多 2 次，整条线路结果折叠为 1 次成功/失败上报；
/// - 最多跨 3 条线路容灾，接入 `ProbePermit` 单飞门控、Offline Guard 与全熔断兜底；
/// - 严格遵循登录态边界：带 `token` 跨线只读容灾强制剥离 `token` 且返回 `should_persist_base = false`。
pub(crate) async fn execute_edge_with_failover<F, Fut>(
    store: &HealthStore,
    original_origin: &str,
    token: Option<&str>,
    allow_failover: bool,
    can_retry: bool,
    now_fn: impl Fn() -> u64,
    mut send_fn: F,
) -> Result<(Value, String, bool), String>
where
    F: FnMut(String, Option<String>, usize) -> Fut,
    Fut: std::future::Future<Output = Result<Value, EdgeAttemptError>>,
{
    let plan: Vec<(String, LineStatus, bool)> = if !allow_failover {
        let now = now_fn();
        let st = store
            .snapshot_for_at(original_origin, now)
            .map(|s| s.status)
            .unwrap_or(LineStatus::Healthy);
        vec![(original_origin.to_string(), st, false)]
    } else {
        let now = now_fn();
        let cur_status = store
            .snapshot_for_at(original_origin, now)
            .map(|s| s.status)
            .unwrap_or(LineStatus::Healthy);
        let mut out: Vec<(String, LineStatus, bool)> = Vec::new();
        if !matches!(cur_status, LineStatus::Cooling | LineStatus::Disabled) {
            out.push((original_origin.to_string(), cur_status, false));
            for c in store.select_candidates_at(
                Some(original_origin),
                SelectionMode::All,
                &[original_origin],
                false,
                now,
            ) {
                if out.len() >= MAX_FAILOVER_LINES {
                    break;
                }
                if !c.is_fallback {
                    out.push((c.origin, c.status, false));
                }
            }
        } else {
            // 当前线已处于冷却或熔断状态：直接跳过死线，优先走健康/半开线；若全线熔断则走 1 条兜底线。
            for c in store.select_candidates_at(
                Some(original_origin),
                SelectionMode::All,
                &[],
                false,
                now,
            ) {
                if out.len() >= MAX_FAILOVER_LINES {
                    break;
                }
                out.push((c.origin, c.status, c.is_fallback));
            }
            if out.is_empty() {
                out.push((original_origin.to_string(), cur_status, true));
            }
        }
        out
    };

    let mut last_error = String::from("network error");
    let mut attempted_any = false;
    let total_candidates = plan.len();

    for (idx, (target_origin, planned_status, is_fallback)) in plan.into_iter().enumerate() {
        let now = now_fn();
        let _permit = if planned_status == LineStatus::HalfOpen && !is_fallback {
            match store.acquire_half_open_at(&target_origin, now) {
                Some(p) => Some(p),
                None if idx + 1 < total_candidates => continue,
                None => None,
            }
        } else {
            None
        };

        attempted_any = true;
        let (eff_token, should_persist_base) =
            plan_edge_failover_token(original_origin, &target_origin, token);
        let eff_token_owned = eff_token.map(str::to_string);
        let attempt_started_ms = now_fn();
        let started = Instant::now();
        let local_attempts = if can_retry { 2 } else { 1 };
        let mut local_err: Option<EdgeAttemptError> = None;

        for local_idx in 0..local_attempts {
            match send_fn(target_origin.clone(), eff_token_owned.clone(), local_idx).await {
                Ok(v) => {
                    store.record_success_at(
                        &target_origin,
                        started.elapsed().as_millis().max(1) as f64,
                        now_fn(),
                    );
                    return Ok((v, target_origin, should_persist_base));
                }
                Err(err) => {
                    let should_retry_local = err.category.counts_toward_breaker()
                        || err.category == FailureCategory::LocalProxy;
                    if err.category == FailureCategory::LocalProxy
                        || matches!(
                            err.category,
                            FailureCategory::Timeout | FailureCategory::Transport
                        )
                    {
                        heal_client(&err.message);
                    }
                    local_err = Some(err);
                    if !should_retry_local || local_idx + 1 >= local_attempts {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
            }
        }

        if let Some(err) = local_err {
            let outcome = store.record_failure_at(
                &target_origin,
                err.category,
                attempt_started_ms,
                now_fn(),
            );
            last_error = err.message;
            if outcome == FailureOutcome::OfflineGuarded {
                return Err("网络似乎已断开，请检查网络连接或代理设置".to_string());
            }
            if !err.category.counts_toward_breaker() {
                return Err(last_error);
            }
        }
    }

    if !attempted_any {
        return Err("暂无可用线路，请稍后重试或在设置中重置熔断".to_string());
    }
    Err(last_error)
}

static MIRROR_REFRESH_IN_FLIGHT: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn spawn_mirror_refresh_if_needed() {
    if MIRROR_REFRESH_IN_FLIGHT
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Acquire,
        )
        .is_ok()
    {
        tokio::spawn(async {
            struct ResetOnDrop;
            impl Drop for ResetOnDrop {
                fn drop(&mut self) {
                    MIRROR_REFRESH_IN_FLIGHT.store(false, std::sync::atomic::Ordering::Release);
                }
            }
            let _guard = ResetOnDrop;
            let _ = crate::lines::ensure_mirrors_cached().await;
        });
    }
}

/// 业务请求：直连上游 `/api/**` REST 接口，接入多线路阶梯熔断与安全边界。
pub async fn edge(
    origin: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
    token: Option<&str>,
) -> Result<Value, String> {
    let cur = normalize_base(origin).ok_or("业务请求必须使用安全 HTTPS 线路")?;
    if !path.starts_with('/') {
        return Err("业务请求路径无效".into());
    }
    let is_auth_endpoint = path.starts_with("/api/account/");
    if (token.is_some() || is_auth_endpoint) && !trusted_auth_origin(&cur) {
        return Err("镜像线路仅供游客浏览；登录/注册请切换到固定线路".into());
    }

    static NEXT_EDGE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let request = NEXT_EDGE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let operation = edge_operation(path);
    // 取播放地址的 POST 没有副作用，和 GET 一样允许重试与只读容灾
    let can_retry = (method.eq_ignore_ascii_case("GET") && body.is_none())
        || (method.eq_ignore_ascii_case("POST") && operation == "play");
    // 账号相关接口与写请求绝不跨线路自动容灾
    let allow_failover = can_retry && !is_auth_endpoint;

    let request_space = crate::space::active_space_id();
    let request_epoch = crate::api::current_space_epoch();
    let health_store = line_health::active();
    // 若允许容灾且当前可用池已无健康/半开线，非阻塞后台单飞补拉镜像缓存，不阻塞当前兜底请求
    if allow_failover {
        let pre = health_store.select_candidates_at(
            Some(&cur),
            SelectionMode::All,
            &[],
            true,
            line_health::now_ms(),
        );
        if !pre.iter().any(|c| c.tier <= 1 && !c.is_fallback) {
            spawn_mirror_refresh_if_needed();
        }
    }

    let mut attempt_seq = 0usize;
    let body_ref = body.as_ref();
    let (value, used_origin, should_persist_base) = execute_edge_with_failover(
        &health_store,
        &cur,
        token,
        allow_failover,
        can_retry,
        line_health::now_ms,
        |target_origin, eff_token, _local_idx| {
            attempt_seq += 1;
            let attempt = attempt_seq;
            let body_cloned = body_ref.cloned();
            let url = format!("{target_origin}{path}");
            let referer = format!("{target_origin}/");
            let line_origin = target_origin.clone();
            let line_host = url::Url::parse(&target_origin)
                .ok()
                .and_then(|u| u.host_str().map(str::to_owned))
                .unwrap_or_default();
            let guest_get =
                method.eq_ignore_ascii_case("GET") && body_cloned.is_none() && eff_token.is_none();
            async move {
                send_edge_attempt(
                    request,
                    attempt,
                    operation,
                    method,
                    &url,
                    &line_origin,
                    &referer,
                    &line_host,
                    body_cloned.as_ref(),
                    eff_token.as_deref(),
                    guest_get,
                    can_retry,
                )
                .await
            }
        },
    )
    .await?;

    if used_origin != cur
        && crate::api::current_space_epoch() == request_epoch
        && crate::space::active_space_id() == request_space
        && base() == cur
    {
        let from_host = url::Url::parse(&cur)
            .ok()
            .and_then(|u| u.host_str().map(str::to_owned));
        let to_host = url::Url::parse(&used_origin)
            .ok()
            .and_then(|u| u.host_str().map(str::to_owned));
        if should_persist_base {
            let _ = set_base_silent(&used_origin);
            emit_line_changed(&cur, &used_origin, "auto_failover", false);
            crate::playback_log::record(
                "line.auto_failover",
                json!({ "from_host": from_host, "to_host": to_host }),
            );
        } else {
            // 已登录用户只读降级：未修改 BASE 也未清 SessionStore
            crate::playback_log::record(
                "line.read_fallback",
                json!({ "from_host": from_host, "to_host": to_host }),
            );
        }
    }

    if value.is_null() {
        return Ok(Value::Null);
    }

    if value.get("status").and_then(|v| v.as_i64()) == Some(1) {
        Ok(value.get("data").cloned().unwrap_or(Value::Null))
    } else {
        Err(value
            .get("msg")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("接口返回失败")
            .to_string())
    }
}

/// 媒体流式 GET 入口：
/// * 按 `(MediaLane, host)` 获取并发信号量许可（超时 15s 返回 `MediaNetError::Busy`）；
/// * 使用无全局总超时的媒体 Client（仅 `connect_timeout` + `read_timeout` + TTFB 超时）；
/// * 可选透传 `Range` 头与关闭自动解压（`Accept-Encoding: identity`）；
/// * 仅在建连/首包响应头（TTFB）阶段最多重试 2 次，返回 `(Response, OwnedSemaphorePermit)`，
///   由调用方把 permit 绑定到流式 `Body` 生命周期中。
pub async fn get_media_stream(
    raw: &str,
    range: Option<&str>,
    lane: MediaLane,
    identity_encoding: bool,
) -> Result<(reqwest::Response, tokio::sync::OwnedSemaphorePermit), MediaNetError> {
    let initial = network_policy::parse_target(raw).map_err(|e| {
        crate::playback_log::record(
            "network.target_failed",
            json!({
                "resource": crate::playback_log::resource_id(raw),
                "phase": "parse",
                "error_kind": crate::playback_log::error_kind(&e),
            }),
        );
        MediaNetError::Upstream(e)
    })?;
    let host = initial
        .host_str()
        .ok_or_else(|| MediaNetError::Upstream("目标缺少主机名".to_string()))?;
    let sem = limiter_for(lane, host);
    let permit = tokio::time::timeout(MEDIA_QUEUE_TIMEOUT, sem.acquire_owned())
        .await
        .map_err(|_| MediaNetError::Busy)?
        .map_err(|_| MediaNetError::Busy)?;

    let referer = matches!(
        crate::space::current_provider(),
        Some(crate::source_profile::ProviderConfig::RestPool { .. })
    )
    .then(base)
    .filter(|origin| origin.starts_with("https://"))
    .map(|origin| format!("{origin}/"));
    let kind = if identity_encoding {
        ClientKind::MediaStream
    } else {
        ClientKind::Media
    };

    let mut last_err = String::from("network error");
    let mut omit_referer = false;
    for attempt in 0..2 {
        let attempt_res = tokio::time::timeout(MEDIA_TTFB_TIMEOUT, async {
            let mut next = initial.clone();
            for hop in 0..=5 {
                let resolving = Instant::now();
                let (target, http) = client_for_kind(kind, next.as_str(), None).await.inspect_err(|e| {
                    crate::playback_log::record(
                        "network.target_failed",
                        json!({
                            "resource": crate::playback_log::resource_id(raw),
                            "phase": "dns_or_client",
                            "error_kind": crate::playback_log::error_kind(e),
                        }),
                    );
                })?;
                crate::playback_log::record(
                    "network.target_ready",
                    json!({
                        "resource": crate::playback_log::resource_id(raw),
                        "target_resource": crate::playback_log::resource_id(target.as_str()),
                        "dns_or_client_ms": resolving.elapsed().as_millis() as u64,
                        "hop": hop,
                    }),
                );
                let mut request = http.get(target.clone());
                if !omit_referer {
                    if let Some(ref r) = referer {
                        request = request.header("Referer", r);
                    }
                }
                if let Some(r) = range {
                    request = request.header("Range", r);
                }
                if identity_encoding {
                    request = request.header("Accept-Encoding", "identity");
                }
                let response = request.send().await.map_err(|e| err_text(&e))?;
                if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                    return Ok(response);
                }
                if hop == 5 {
                    return Err("重定向次数超过限制".into());
                }
                let location = response
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|h| h.to_str().ok())
                    .ok_or("重定向缺少有效 Location")?;
                next = network_policy::redirect_target(&target, location).inspect_err(|e| {
                    crate::playback_log::record(
                        "network.target_failed",
                        json!({
                            "resource": crate::playback_log::resource_id(raw),
                            "phase": "redirect",
                            "error_kind": crate::playback_log::error_kind(e),
                        }),
                    );
                })?;
                crate::playback_log::record(
                    "network.redirect",
                    json!({
                        "resource": crate::playback_log::resource_id(raw),
                        "from": crate::playback_log::resource_id(target.as_str()),
                        "to": crate::playback_log::resource_id(next.as_str()),
                        "status": response.status().as_u16(),
                        "hop": hop + 1,
                    }),
                );
            }
            Err("重定向次数超过限制".into())
        })
        .await
        .map_err(|_| "请求超时".to_string())
        .and_then(|r| r);

        match attempt_res {
            Ok(resp) => {
                // 部分第三方媒体 CDN 会对异源 Referer 返回 403；首次遇 403 且带 Referer 时自动剥离重试一次。
                if attempt == 0 && !omit_referer && referer.is_some() && resp.status().as_u16() == 403 {
                    omit_referer = true;
                    continue;
                }
                return Ok((resp, permit));
            }
            Err(e) => {
                last_err = e;
                if !retryable_error(&last_err) {
                    return Err(MediaNetError::Upstream(last_err));
                }
                heal_media_client(&last_err);
                if attempt == 0 {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
            }
        }
    }
    Err(MediaNetError::Upstream(last_err))
}

const MAX_BUFFERED_MEDIA_BYTES: usize = 16 * 1024 * 1024;

/// 按指定并发通道拉原始字节（图片 / m3u8 / 降级分片），受 per-Host 信号量与最大字节上限约束。
pub async fn fetch_bytes_lane(
    url: &str,
    lane: MediaLane,
) -> Result<(Option<String>, Vec<u8>), MediaNetError> {
    let (ctype, _final_url, bytes) = fetch_bytes_with_url_lane(url, lane).await?;
    Ok((ctype, bytes))
}

pub async fn fetch_bytes_with_url_lane(
    url: &str,
    lane: MediaLane,
) -> Result<(Option<String>, String, Vec<u8>), MediaNetError> {
    static NEXT_REQUEST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let request = NEXT_REQUEST.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let resource = crate::playback_log::resource_id(url);
    let started = Instant::now();
    crate::playback_log::record(
        "network.begin",
        json!({"request": request, "resource": resource, "attempt": 1}),
    );
    let mut status = None;
    let mut headers_ms = None;
    let result = async {
        let (mut resp, _permit) = get_media_stream(url, None, lane, false).await?;
        let final_url = resp.url().to_string();
        status = Some(resp.status().as_u16());
        headers_ms = Some(started.elapsed().as_millis() as u64);
        if !resp.status().is_success() {
            return Err(MediaNetError::Upstream(format!("HTTP {}", resp.status())));
        }
        let ctype = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());
        if resp
            .content_length()
            .is_some_and(|n| n > MAX_BUFFERED_MEDIA_BYTES as u64)
        {
            return Err(MediaNetError::Upstream("响应体积超出缓冲上限".to_string()));
        }
        let cap = resp
            .content_length()
            .and_then(|n| usize::try_from(n).ok())
            .map_or(0, |n| n.min(MAX_BUFFERED_MEDIA_BYTES).min(64 * 1024));
        let mut out = Vec::with_capacity(cap);
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| MediaNetError::Upstream(err_text(&e)))?
        {
            if out.len().saturating_add(chunk.len()) > MAX_BUFFERED_MEDIA_BYTES {
                return Err(MediaNetError::Upstream("响应体积超出缓冲上限".to_string()));
            }
            out.extend_from_slice(&chunk);
        }
        Ok((ctype, final_url, out))
    }
    .await;
    crate::playback_log::record(
        "network.end",
        json!({
            "request": request,
            "resource": resource,
            "attempt": 1,
            "status": status,
            "headers_ms": headers_ms,
            "elapsed_ms": started.elapsed().as_millis() as u64,
            "bytes": result.as_ref().ok().map(|(_, _, bytes)| bytes.len()),
            "error_kind": result.as_ref().err().map(|e| match e {
                MediaNetError::Busy => "busy",
                MediaNetError::Upstream(msg) => crate::playback_log::error_kind(msg),
            }),
        }),
    );
    result
}

/// 拉原始字节（兼容降级通道与既有单测入口）。
pub async fn fetch_bytes(url: &str) -> Result<(Option<String>, Vec<u8>), String> {
    fetch_bytes_lane(url, MediaLane::Stream)
        .await
        .map_err(MediaNetError::into_message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn terminal_errors_do_not_retry_but_transient_failures_can_recover() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        for error in [
            "HTTP 404 Not Found: <html>nginx</html>",
            "HTTP 403 Forbidden",
            "401",
            "禁止访问内网",
            "重定向次数超过限制",
        ] {
            let calls = AtomicUsize::new(0);
            assert!(with_retry(true, || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Err::<(), _>(error.to_string())
            })
            .await
            .is_err());
            assert_eq!(calls.load(Ordering::SeqCst), 1, "{error}");
        }
        for error in ["HTTP 503 Service Unavailable", "请求超时"] {
            let calls = AtomicUsize::new(0);
            let value = with_retry(true, || {
                let attempt = calls.fetch_add(1, Ordering::SeqCst);
                async move {
                    if attempt == 0 {
                        Err(error.to_string())
                    } else {
                        Ok(42)
                    }
                }
            })
            .await
            .unwrap();
            assert_eq!(value, 42);
            assert_eq!(calls.load(Ordering::SeqCst), 2);
        }
    }

    #[test]
    fn api_operation_labels_exclude_user_input() {
        for (path, expected) in [
            ("/api/videos?page=1&size=10", "feed"),
            ("/api/videos/category/private?x=secret", "category"),
            ("/api/videos/42/play?ep=1", "play"),
            ("/api/videos/42/episodes/1/playback", "play"),
            ("/api/search?q=private-search", "search"),
            ("/api/account/loginByPassword", "account"),
            ("/unknown/private", "other"),
        ] {
            assert_eq!(edge_operation(path), expected);
        }
    }

    #[tokio::test]
    async fn non_idempotent_operations_are_attempted_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        for (retry, expected) in [(false, 1), (true, 3)] {
            let calls = AtomicUsize::new(0);
            let result = with_retry(retry, || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Err::<(), _>("rejected".to_string())
            })
            .await;
            assert!(result.is_err());
            assert_eq!(calls.load(Ordering::SeqCst), expected);
        }
    }

    #[test]
    fn dns_diagnostics_only_expose_counts_and_fake_ip_presence() {
        let addrs: Vec<SocketAddr> = ["10.0.0.1:443", "198.18.0.2:443", "[::ffff:198.18.0.3]:443"]
            .into_iter()
            .map(|raw| raw.parse().unwrap())
            .collect();
        let summary = dns_summary(addrs);
        assert_eq!(summary, json!({"count": 3, "has_fake_ip": true}));
        assert!(!summary.to_string().contains("10.0.0.1"));
        assert!(!summary.to_string().contains("198.18"));
        assert_eq!(
            dns_summary(Vec::<SocketAddr>::new()),
            json!({"count":0,"has_fake_ip":false})
        );
    }

    #[test]
    fn pinned_clients_expire_without_extending_the_dns_ttl() {
        let now = Instant::now();
        let client = Arc::new(reqwest::Client::new());
        let mut cache = ClientCache::new();
        cache.insert(
            "api:true:example.com:443".into(),
            (now + CLIENT_TTL, client.clone()),
        );
        assert!(Arc::ptr_eq(
            &cached_client(
                &cache,
                "api:true:example.com:443",
                now + Duration::from_secs(29)
            )
            .unwrap(),
            &client
        ));
        assert!(Arc::ptr_eq(
            &cached_client(
                &cache,
                "api:true:example.com:443",
                now + Duration::from_secs(599)
            )
            .unwrap(),
            &client
        ));
        assert!(cached_client(&cache, "api:true:example.com:443", now + CLIENT_TTL).is_none());
        assert!(cached_client(&cache, "api:false:example.com:443", now).is_none());
        assert!(cached_client(&cache, "api:true:example.com:8443", now).is_none());

        let mut dns_cache = DnsCache::new();
        let addrs: Vec<SocketAddr> = vec!["1.1.1.1:0".parse().unwrap()];
        dns_cache.insert("true:example.com".into(), (now + DNS_TTL, addrs.clone()));
        assert_eq!(
            cached_dns(&dns_cache, "true:example.com", now + Duration::from_secs(29)),
            Some(addrs)
        );
        assert_eq!(cached_dns(&dns_cache, "true:example.com", now + DNS_TTL), None);
    }

    #[test]
    fn heal_recognizes_chinese_timeout_and_rebuilds_clients() {
        for reason in [
            "请求超时",
            "DNS 解析超时",
            "连接被拒绝",
            "connection closed before message completed",
            "HTTP/2 stream reset",
            "broken pipe",
            "unexpected eof",
            "Connect error",
            "proxy tunnel error",
        ] {
            assert!(should_heal_for_reason(reason), "expected heal for: {reason}");
        }
        assert!(!should_heal_for_reason("HTTP 404 Not Found"));
        assert!(!should_heal_for_reason("401"));

        // 重置节流状态并插入模拟缓存，验证中文 "请求超时" 能分别清掉 API 与媒体池及 DNS 缓存
        {
            *LAST_HEAL.lock().unwrap() = None;
            *LAST_MEDIA_HEAL.lock().unwrap() = None;
            let mut clients = CLIENTS.lock().unwrap();
            let exp = Instant::now() + CLIENT_TTL;
            clients.insert("api:true:heal.example:443".into(), (exp, Arc::new(reqwest::Client::new())));
            clients.insert("media:true:heal.example:443".into(), (exp, Arc::new(reqwest::Client::new())));
            clients.insert("media_stream:true:heal.example:443".into(), (exp, Arc::new(reqwest::Client::new())));
            DNS_CACHE.lock().unwrap().insert(
                "true:heal.example".into(),
                (Instant::now() + DNS_TTL, vec!["1.1.1.1:0".parse().unwrap()]),
            );
        }

        heal_client("请求超时");
        {
            let clients = CLIENTS.lock().unwrap();
            assert!(!clients.contains_key("api:true:heal.example:443"));
            assert!(clients.contains_key("media:true:heal.example:443"));
            assert!(!DNS_CACHE.lock().unwrap().contains_key("true:heal.example"));
        }

        DNS_CACHE.lock().unwrap().insert(
            "true:heal.example".into(),
            (Instant::now() + DNS_TTL, vec!["1.1.1.1:0".parse().unwrap()]),
        );
        heal_media_client("请求超时");
        {
            let clients = CLIENTS.lock().unwrap();
            assert!(!clients.contains_key("media:true:heal.example:443"));
            assert!(!clients.contains_key("media_stream:true:heal.example:443"));
            assert!(!DNS_CACHE.lock().unwrap().contains_key("true:heal.example"));
        }

        refresh_all_clients();
    }

    #[test]
    fn edge_redirects_only_replay_anonymous_reads() {
        let current = url::Url::parse("https://origin-b.example/api/edge/request").unwrap();
        assert_eq!(
            edge_redirect_target(
                &current,
                301,
                "https://origin-a.example/api/edge/request",
                true
            )
            .unwrap()
            .host_str(),
            Some("origin-a.example")
        );
        assert!(edge_redirect_target(&current, 302, "/next", true).is_ok());
        for status in [301, 302, 303, 307, 308] {
            assert!(edge_redirect_target(&current, status, "/next", false).is_err());
        }
        for status in [307, 308] {
            assert!(edge_redirect_target(&current, status, "/next", true).is_err());
        }
        assert!(edge_redirect_target(&current, 301, "http://example.com/", true).is_err());
        assert!(edge_redirect_target(&current, 301, "https://127.0.0.1/", true).is_err());
    }

    #[test]
    fn proxy_credentials_and_query_are_redacted() {
        assert_eq!(
            redact_proxy("http://alice:p%40ss@127.0.0.1:7897/path?token=secret#hidden"),
            "http://127.0.0.1:7897"
        );
        assert_eq!(
            redact_proxy("socks5://alice:secret@[::1]:1080"),
            "socks5://[::1]:1080"
        );
        for raw in ["alice:secret@127.0.0.1:7897", "not a url secret", ""] {
            assert_eq!(redact_proxy(raw), "[已配置，原始值已隐藏]");
        }
    }

    #[test]
    fn base_requires_https_origin_and_unconfigured_auth_is_denied() {
        assert_eq!(
            normalize_base("https://LINE.EXAMPLE:443/"),
            Some("https://line.example".into())
        );
        for raw in [
            "http://line.example",
            "https://user:pass@line.example",
            "https://line.example/path",
            "https://line.example/?secret=1",
            "https://line.example/#fragment",
            "https://192.168.1.1",
        ] {
            assert_eq!(normalize_base(raw), None, "{raw}");
        }
        assert!(!trusted_auth_origin("https://not-configured.invalid"));
        assert!(!trusted_auth_origin("https://line.example.evil.invalid"));
    }

    #[tokio::test]
    async fn untrusted_origins_reject_credentials_before_network() {
        for (path, body, token) in [
            (
                "/api/account/loginByPassword",
                Some(json!({"password":"secret"})),
                None,
            ),
            (
                "/api/account/registerByPassword",
                Some(json!({"password":"secret"})),
                None,
            ),
            ("/api/account/me", None, None),
            ("/api/videos", None, Some("secret-token")),
        ] {
            let err = edge("https://mirror.invalid", "POST", path, body, token)
                .await
                .unwrap_err();
            assert!(err.contains("镜像线路仅供游客浏览"));
        }
    }

    #[test]
    fn classifies_waf_html_403_and_200_html_as_trippable_but_json_401_403_404_as_non_trippable() {
        let (_, cat_waf_hdr) =
            classify_http_status(403, "application/json", true, r#"{"msg":"blocked"}"#).unwrap();
        assert_eq!(cat_waf_hdr, FailureCategory::ChallengeOrWaf);
        assert!(cat_waf_hdr.counts_toward_breaker());

        let (_, cat_waf_html) = classify_http_status(
            403,
            "text/html; charset=utf-8",
            false,
            "<!DOCTYPE html><html><title>Just a moment...</title></html>",
        )
        .unwrap();
        assert_eq!(cat_waf_html, FailureCategory::ChallengeOrWaf);
        assert!(cat_waf_html.counts_toward_breaker());

        let (msg_json_403, cat_json_403) =
            classify_http_status(403, "application/json", false, r#"{"msg":"forbidden"}"#).unwrap();
        assert_eq!(msg_json_403, "401");
        assert_eq!(cat_json_403, FailureCategory::BusinessOrAuth);
        assert!(!cat_json_403.counts_toward_breaker());

        let (_, cat_401) =
            classify_http_status(401, "application/json", false, r#"{"msg":"unauthorized"}"#)
                .unwrap();
        assert_eq!(cat_401, FailureCategory::BusinessOrAuth);
        assert!(!cat_401.counts_toward_breaker());

        let (_, cat_404) =
            classify_http_status(404, "text/html", false, "<html>404</html>").unwrap();
        assert_eq!(cat_404, FailureCategory::BusinessOrAuth);
        assert!(!cat_404.counts_toward_breaker());

        let (_, cat_502) =
            classify_http_status(502, "text/html", false, "<html>502 Bad Gateway</html>").unwrap();
        assert_eq!(cat_502, FailureCategory::UpstreamStatus);
        assert!(cat_502.counts_toward_breaker());

        assert!(is_html_like(
            "text/html",
            "<!DOCTYPE html><html>challenge</html>"
        ));
        assert!(is_html_like(
            "application/octet-stream",
            "<!doctype html><html><body>Just a moment...</body></html>"
        ));
        assert!(!is_html_like("application/json", r#"{"status":1,"data":{}}"#));
    }

    #[tokio::test]
    async fn logged_in_read_failover_strips_token_and_preserves_session() {
        use std::sync::Mutex as StdMutex;

        type SeenCalls = Arc<StdMutex<Vec<(String, Option<String>)>>>;
        let store = HealthStore::new();
        store.register_mirrors_at(&["https://line-b.example".to_string()], 10_000_000);
        let clock = std::sync::atomic::AtomicU64::new(10_000_000);
        let seen: SeenCalls = Arc::new(StdMutex::new(Vec::new()));
        let seen_clone = seen.clone();

        let (val, used_origin, should_persist_base) = execute_edge_with_failover(
            &store,
            "https://line-a.example",
            Some("secret-bearer-token"),
            true,
            true,
            || clock.fetch_add(100, std::sync::atomic::Ordering::SeqCst),
            move |origin, tok, _idx| {
                let seen_clone = seen_clone.clone();
                async move {
                    seen_clone.lock().unwrap().push((origin.clone(), tok));
                    if origin == "https://line-a.example" {
                        Err(EdgeAttemptError::new(
                            "HTTP 503 Service Unavailable",
                            FailureCategory::UpstreamStatus,
                        ))
                    } else {
                        Ok(json!({ "status": 1, "data": { "ok": true } }))
                    }
                }
            },
        )
        .await
        .unwrap();

        assert_eq!(val["data"]["ok"], true);
        assert_eq!(used_origin, "https://line-b.example");
        // 已登录只读容灾严禁修改全局 BASE 或清空 SessionStore
        assert!(!should_persist_base);

        let log = seen.lock().unwrap().clone();
        // 原线路本地重试 2 次且均携带 token
        let primary_calls: Vec<_> = log
            .iter()
            .filter(|(o, _)| o == "https://line-a.example")
            .collect();
        assert_eq!(primary_calls.len(), 2);
        assert!(primary_calls
            .iter()
            .all(|(_, t)| t.as_deref() == Some("secret-bearer-token")));

        // 容灾到备选线路时必须剥离 token（绝不跨源发凭据）
        let fallback_calls: Vec<_> = log
            .iter()
            .filter(|(o, _)| o == "https://line-b.example")
            .collect();
        assert_eq!(fallback_calls.len(), 1);
        assert_eq!(fallback_calls[0].1, None);

        // 单线本地 2 次失败折叠为 1 次连续失败（不会直接升 L1）
        let snap = store
            .snapshot_for_at("https://line-a.example", clock.load(std::sync::atomic::Ordering::SeqCst))
            .unwrap();
        assert_eq!(snap.consecutive_failures, 1);
        assert_eq!(snap.penalty_level, 0);

        // 对比：游客模式跨线容灾成功后应允许持久化切换 BASE
        let (_, guest_used, guest_persist) = execute_edge_with_failover(
            &store,
            "https://line-a.example",
            None,
            true,
            true,
            || clock.fetch_add(3_000, std::sync::atomic::Ordering::SeqCst),
            |origin, _tok, _idx| async move {
                if origin == "https://line-a.example" {
                    Err(EdgeAttemptError::new(
                        "HTTP 502 Bad Gateway",
                        FailureCategory::UpstreamStatus,
                    ))
                } else {
                    Ok(json!({ "status": 1, "data": {} }))
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(guest_used, "https://line-b.example");
        assert!(guest_persist);
        // 两次独立请求失败后，line-a.example 升档至 L1 冷却
        let snap2 = store
            .snapshot_for_at("https://line-a.example", clock.load(std::sync::atomic::Ordering::SeqCst))
            .unwrap();
        assert_eq!(snap2.penalty_level, 1);
        assert_eq!(snap2.status, LineStatus::Cooling);
    }

    #[tokio::test]
    async fn private_get_is_rejected_before_network() {
        let err = get(
            "http://127.0.0.1:1/private",
            Duration::from_secs(1),
            None,
            None,
        )
        .await
        .unwrap_err();
        assert!(err.contains("禁止访问"));
    }

    #[tokio::test]
    async fn read_bounded_text_rejects_oversized_responses() {
        use tokio::io::AsyncWriteExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let _port_guard = crate::network_policy::guard_test_upstream_port(port);

        let server = tokio::spawn(async move {
            for i in 0..3 {
                let (mut stream, _) = listener.accept().await.expect("accept");
                let mut buf = [0u8; 1024];
                let _ = tokio::io::AsyncReadExt::read(&mut stream, &mut buf).await;
                let resp = match i {
                    0 => b"HTTP/1.1 200 OK\r\nContent-Length: 1024\r\nConnection: close\r\n\r\n"
                        .to_vec(),
                    1 => {
                        let body = "a".repeat(40);
                        format!(
                            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
                            body.len(),
                            body
                        )
                        .into_bytes()
                    }
                    _ => b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello"
                        .to_vec(),
                };
                let _ = stream.write_all(&resp).await;
                let _ = stream.shutdown().await;
            }
        });

        let url = format!("http://127.0.0.1:{port}/test");
        let resp0 = get(&url, Duration::from_secs(2), None, None)
            .await
            .expect("get0");
        let err0 = read_bounded_text(resp0, 16).await.unwrap_err();
        assert_eq!(err0, "响应体积超出上限");

        let resp1 = get(&url, Duration::from_secs(2), None, None)
            .await
            .expect("get1");
        let err1 = read_bounded_text(resp1, 16).await.unwrap_err();
        assert_eq!(err1, "响应体积超出上限");

        let resp2 = get(&url, Duration::from_secs(2), None, None)
            .await
            .expect("get2");
        let ok2 = read_bounded_text(resp2, 16).await.expect("ok2");
        assert_eq!(ok2, "hello");

        let _ = server.await;
    }

    #[tokio::test]
    async fn safe_dns_resolver_blocks_self_port_in_compatible_mode() {
        use reqwest::dns::Resolve;
        use std::str::FromStr;

        let _self_guard = crate::media_proxy::guard_test_self_port(54325);
        let resolver = SafeDnsResolver {
            strict: false,
            target: ("localhost".to_string(), 54325),
            configured_api: false,
        };
        let name = reqwest::dns::Name::from_str("localhost").unwrap();
        assert!(resolver.resolve(name).await.is_err());

        let allowed_resolver = SafeDnsResolver {
            strict: false,
            target: ("localhost".to_string(), 54326),
            configured_api: false,
        };
        let name_ok = reqwest::dns::Name::from_str("localhost").unwrap();
        assert!(allowed_resolver.resolve(name_ok).await.is_ok());
    }

    #[test]
    fn decodes_gbk_and_utf8_http_text_accurately() {
        let (gbk_bytes, _, _) = encoding_rs::GBK.encode("短剧发布页");
        assert_eq!(
            decode_http_text_bytes(gbk_bytes.to_vec(), Some("text/html; charset=gbk")),
            "短剧发布页"
        );
        assert_eq!(
            decode_http_text_bytes(gbk_bytes.to_vec(), Some("text/plain")),
            "短剧发布页"
        );
        assert_eq!(
            decode_http_text_bytes("正常 UTF-8".as_bytes().to_vec(), Some("application/json; charset=utf-8")),
            "正常 UTF-8"
        );
    }

    /// 手动跑：`cargo test --lib -- --ignored net::tests::diag -- --nocapture`
    /// 关掉 TUN、只留系统代理时跑一遍，能直接看出客户端有没有走代理。
    #[tokio::test]
    #[ignore = "联网测试：请求上游做网络自检，手动用 --ignored 运行"]
    async fn diag() {
        println!(
            "{}",
            serde_json::to_string_pretty(&diagnose().await).expect("json")
        );
    }
}
