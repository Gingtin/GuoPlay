//! 多线路阶梯熔断与健康度管理（参考 LibreTV 阶梯冷却模型）。
//!
//! # 状态机
//! - 惩罚等级：`0`（健康）→ `1`（冷却 30 分钟）→ `2`（冷却 24 小时）→ `3`（停用/永久熔断）。
//! - 升档条件：连续可归因失败达到 `FAILURES_TO_ESCALATE`（2 次）后升一级惩罚并清零连续失败计数。
//! - 降档条件：单次成功将 `penalty_level` 降一级（`saturating_sub(1)`），立即清空 `cooldown_until_ms`
//!   与 `consecutive_failures`，进入立即可用的 `Healthy` / `Recovering` 状态（绝不因成功而继续冷却）。
//! - 并发保护：
//!   - RAII `ProbePermit` 保证每条 `HalfOpen` 线路同一时刻仅放行 1 个试探请求；
//!   - 基于 `attempt_started_ms` 与 2 秒合并窗口抑制并发抖动重复计数，并丢弃滞后返回的陈旧失败；
//!   - 离线防误杀（Offline Blackout Guard）：10 秒内多条不同主机纯传输/DNS 失败且无成功时，
//!     回滚本轮升档并冻结短期惩罚，避免断网/飞行模式瞬间熔断全池。
//! - 持久化：`app_data_dir/line_health.json`，单后台 writer 线程串行 `.tmp` + `rename` 原子落盘，
//!   关键状态变更 300ms 合并写，常规 EWMA 成功更新 30s 节流写；启动读盘执行时钟回拨钳制与损坏容错。

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, RwLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// 持久化 Schema 版本号。
pub const SCHEMA_VERSION: u32 = 1;
/// 连续失败达到此次数触发升档。
pub const FAILURES_TO_ESCALATE: u32 = 2;
/// 半开态连续失败达到此次数触发升档（防移动网单包丢包误打入 24h）。
pub const HALF_OPEN_FAIL_THRESHOLD: u32 = 2;
/// Level 1 冷却时长：30 分钟。
pub const COOLDOWN_L1_MS: u64 = 30 * 60 * 1000;
/// Level 2 冷却时长：24 小时。
pub const COOLDOWN_L2_MS: u64 = 24 * 60 * 60 * 1000;
/// 半开态第 1 次试探失败后的短暂微退避：10 秒。
pub const HALF_OPEN_RETRY_BACKOFF_MS: u64 = 10 * 1000;
/// 最高惩罚等级：3（停用/永久熔断）。
pub const MAX_PENALTY_LEVEL: u8 = 3;
/// EWMA 响应延迟平滑因子。
pub const EWMA_ALPHA: f64 = 0.3;
/// 未测速线路的 EWMA 中性先验（毫秒）：已验证快线优先，未测新线优于明显卡顿线。
pub const DEFAULT_EWMA_PRIOR_MS: f64 = 800.0;
/// EWMA 下界（毫秒）。
pub const EWMA_MIN_MS: f64 = 1.0;
/// EWMA 上界（毫秒）。
pub const EWMA_MAX_MS: f64 = 60_000.0;
/// 并发故障合并窗口（毫秒）：同一瞬时抖动下的多路并发失败只计 1 次连续失败。
pub const FAILURE_COALESCE_WINDOW_MS: u64 = 2_000;
/// 离线防误杀时间窗口（毫秒）。
pub const OFFLINE_GUARD_WINDOW_MS: u64 = 10_000;
/// 镜像缓存默认有效期：24 小时。
pub const MIRRORS_CACHE_TTL_MS: u64 = 24 * 60 * 60 * 1000;
/// 镜像列表自动刷新节流间隔：10 分钟。
pub const MIRRORS_REFRESH_THROTTLE_MS: u64 = 10 * 60 * 1000;
/// 健康记录最大容量（超出时淘汰最久未用的镜像记录，固定线路永不淘汰）。
pub const MAX_RECORDS: usize = 128;
/// 时钟回拨容忍余量（毫秒）。
pub const CLOCK_SKEW_TOLERANCE_MS: u64 = 60_000;
/// 关键状态变更落盘合并延迟（毫秒）。
pub const FLUSH_URGENT_DEBOUNCE_MS: u64 = 300;
/// 常规成功/EWMA 更新落盘节流间隔（毫秒）。
pub const FLUSH_ROUTINE_THROTTLE_MS: u64 = 30_000;

fn lock_unpoisoned<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 当前系统 Unix 纪元毫秒时间戳。
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn default_schema_version() -> u32 {
    SCHEMA_VERSION
}

fn is_fixed_origin(origin: &str) -> bool {
    crate::space::line_bases().iter().any(|base| base == origin)
}

fn host_of(origin: &str) -> String {
    url::Url::parse(origin)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .unwrap_or_else(|| origin.to_ascii_lowercase())
}

fn expected_cooldown_ms(level: u8) -> Option<u64> {
    match level {
        1 => Some(COOLDOWN_L1_MS),
        2 => Some(COOLDOWN_L2_MS),
        _ => None,
    }
}

/// 线路来源分类。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LineKind {
    Fixed,
    Mirror,
}

impl LineKind {
    fn sort_rank(self) -> u8 {
        match self {
            Self::Fixed => 0,
            Self::Mirror => 1,
        }
    }
}

/// 线路在给定时刻的派生运行状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LineStatus {
    /// 惩罚等级 0，正常可用。
    Healthy,
    /// 惩罚等级 1..=2 且无冷却（刚从试探/兜底成功降级，立即可用，再成功继续降级）。
    Recovering,
    /// 惩罚等级 1..=2 且冷却期满，等待单飞试探。
    HalfOpen,
    /// 惩罚等级 1..=2 且处于冷却中（或半开试探正被另一请求占用）。
    Cooling,
    /// 惩罚等级 3，永久熔断直到手动重置或全线耗尽兜底。
    Disabled,
}

/// 失败归因分类：决定是否计入熔断器及是否参与离线防误杀判定。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureCategory {
    /// 网络/连接/DNS 超时（计入熔断，属纯传输失败）。
    Timeout,
    /// DNS 失败、连接拒绝、重置、TLS 握手错误（计入熔断，属纯传输失败）。
    Transport,
    /// HTTP 5xx / 408 / 425 / 429（计入熔断，已收到 HTTP 响应）。
    UpstreamStatus,
    /// 防刷挑战页 / WAF HTML 403（计入熔断，已收到 HTTP 响应）。
    ChallengeOrWaf,
    /// HTTP 200 返回 HTML 或 JSON 解析失败（计入熔断，已收到 HTTP 响应）。
    UnexpectedHtml,
    /// 异常重定向超限或缺少 Location（计入熔断，已收到 HTTP 响应）。
    BadRedirect,
    /// 业务 401 / JSON 403 / 404 / 业务 status != 1（不计入熔断）。
    BusinessOrAuth,
    /// 客户端本地安全策略拒绝（不计入熔断）。
    PolicyDenied,
    /// 本机代理/隧道断开错误（不计入熔断，应先触发客户端重建）。
    LocalProxy,
    /// 用户或上层主动取消（不计入熔断）。
    Cancelled,
}

impl FailureCategory {
    /// 是否计入阶梯熔断状态机。
    pub fn counts_toward_breaker(self) -> bool {
        matches!(
            self,
            Self::Timeout
                | Self::Transport
                | Self::UpstreamStatus
                | Self::ChallengeOrWaf
                | Self::UnexpectedHtml
                | Self::BadRedirect
        )
    }

    /// 是否为未收到任何上游 HTTP 响应的纯传输/DNS 失败（用于离线防误杀判定）。
    pub fn is_transport_only(self) -> bool {
        matches!(self, Self::Timeout | Self::Transport)
    }

    /// 脱敏错误分类码（写入持久化与诊断日志，绝不含 URL/凭据）。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Timeout => "timeout",
            Self::Transport => "transport",
            Self::UpstreamStatus => "upstream_status",
            Self::ChallengeOrWaf => "challenge_or_waf",
            Self::UnexpectedHtml => "unexpected_html",
            Self::BadRedirect => "bad_redirect",
            Self::BusinessOrAuth => "business_or_auth",
            Self::PolicyDenied => "policy_denied",
            Self::LocalProxy => "local_proxy",
            Self::Cancelled => "cancelled",
        }
    }
}

/// 单条线路的健康记录。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LineHealthRecord {
    pub origin: String,
    pub kind: LineKind,
    #[serde(default)]
    pub ewma_latency_ms: Option<f64>,
    #[serde(default)]
    pub consecutive_failures: u32,
    #[serde(default)]
    pub penalty_level: u8,
    #[serde(default)]
    pub cooldown_until_ms: Option<u64>,
    #[serde(default)]
    pub total_success: u64,
    #[serde(default)]
    pub total_failure: u64,
    #[serde(default)]
    pub last_success_at_ms: Option<u64>,
    #[serde(default)]
    pub last_failure_at_ms: Option<u64>,
    #[serde(default)]
    pub last_error_kind: Option<String>,
    /// 内存态：最近一次计入 `consecutive_failures` 的时间戳（并发故障合并）。
    #[serde(skip)]
    pub last_failure_counted_ms: Option<u64>,
    /// 内存态：当前持有半开试探许可的唯一编号（`Some` 表示单飞试探中）。
    #[serde(skip)]
    half_open_permit_id: Option<u64>,
}

impl LineHealthRecord {
    pub fn new(origin: String, kind: LineKind) -> Self {
        Self {
            origin,
            kind,
            ewma_latency_ms: None,
            consecutive_failures: 0,
            penalty_level: 0,
            cooldown_until_ms: None,
            total_success: 0,
            total_failure: 0,
            last_success_at_ms: None,
            last_failure_at_ms: None,
            last_error_kind: None,
            last_failure_counted_ms: None,
            half_open_permit_id: None,
        }
    }

    /// 派生在 `now_ms` 时刻的健康状态。
    pub fn status(&self, now_ms: u64) -> LineStatus {
        if self.penalty_level >= MAX_PENALTY_LEVEL {
            return LineStatus::Disabled;
        }
        if self.penalty_level == 0 {
            return LineStatus::Healthy;
        }
        match self.cooldown_until_ms {
            None => LineStatus::Recovering,
            Some(until) if now_ms < until => LineStatus::Cooling,
            Some(_) => {
                if self.half_open_permit_id.is_some() {
                    LineStatus::Cooling
                } else {
                    LineStatus::HalfOpen
                }
            }
        }
    }

    /// 剩余冷却毫秒数（未冷却或已到期则为 0）。
    pub fn cooldown_remaining_ms(&self, now_ms: u64) -> u64 {
        if self.penalty_level == 0 || self.penalty_level >= MAX_PENALTY_LEVEL {
            return 0;
        }
        self.cooldown_until_ms
            .map(|until| until.saturating_sub(now_ms))
            .unwrap_or(0)
    }

    /// 用于排序的有效 EWMA 延迟（未测速时返回中性先验 800ms）。
    pub fn effective_ewma_ms(&self) -> f64 {
        self.ewma_latency_ms.unwrap_or(DEFAULT_EWMA_PRIOR_MS)
    }

    /// 最近一次活动时间（用于 128 条上限淘汰）。
    fn last_activity_ms(&self) -> u64 {
        match (self.last_success_at_ms, self.last_failure_at_ms) {
            (Some(a), Some(b)) => a.max(b),
            (Some(a), None) => a,
            (None, Some(b)) => b,
            (None, None) => 0,
        }
    }

    /// 转换为前端展示快照。
    pub fn snapshot(&self, now_ms: u64) -> LineHealthSnapshot {
        let remaining_ms = self.cooldown_remaining_ms(now_ms);
        LineHealthSnapshot {
            origin: self.origin.clone(),
            kind: self.kind,
            status: self.status(now_ms),
            penalty_level: self.penalty_level,
            consecutive_failures: self.consecutive_failures,
            ewma_latency_ms: self.ewma_latency_ms.map(|v| v.round().max(1.0) as u64),
            cooldown_until_ms: self.cooldown_until_ms,
            cooldown_remaining_sec: remaining_ms.div_ceil(1000),
            total_success: self.total_success,
            total_failure: self.total_failure,
            last_success_at_ms: self.last_success_at_ms,
            last_failure_at_ms: self.last_failure_at_ms,
            last_error_kind: self.last_error_kind.clone(),
        }
    }
}

/// 面向前端与诊断命令的健康快照 DTO。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LineHealthSnapshot {
    pub origin: String,
    pub kind: LineKind,
    pub status: LineStatus,
    pub penalty_level: u8,
    pub consecutive_failures: u32,
    pub ewma_latency_ms: Option<u64>,
    pub cooldown_until_ms: Option<u64>,
    pub cooldown_remaining_sec: u64,
    pub total_success: u64,
    pub total_failure: u64,
    pub last_success_at_ms: Option<u64>,
    pub last_failure_at_ms: Option<u64>,
    pub last_error_kind: Option<String>,
}

/// 候选筛选范围。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SelectionMode {
    /// 全部线路（固定线路 + 镜像线路，适用于游客请求或剥离 Token 的匿名只读兜底）。
    All,
    /// 仅受信任认证源（固定线路）。
    TrustedAuthOnly,
}

/// 排序后的候选线路项。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CandidateLine {
    pub origin: String,
    pub kind: LineKind,
    pub status: LineStatus,
    /// 健康分层：`0` 可用，`1` 半开待试探，`2` 冷却中，`3` 停用。
    pub tier: u8,
    /// 是否由「全熔断降级兜底策略」放行。
    pub is_fallback: bool,
}

/// 上报失败后的状态机转移结果。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailureOutcome {
    /// 错误类型不计入熔断（如 401/404/本地代理/策略拒绝）。
    IgnoredCategory,
    /// 陈旧飞行中错误（请求发起早于最近一次成功），已丢弃。
    IgnoredStale,
    /// 命中并发故障合并窗口，仅记 `total_failure`，未重复递增 `consecutive_failures`。
    Coalesced,
    /// 触发离线防误杀保护，已冻结并回滚本轮升档。
    OfflineGuarded,
    /// 已递增连续失败次数，尚未达到升档阈值。
    Recorded {
        consecutive_failures: u32,
        penalty_level: u8,
    },
    /// 连续失败达到阈值，惩罚等级已升档。
    Escalated {
        previous_level: u8,
        new_level: u8,
        cooldown_until_ms: Option<u64>,
    },
}

/// 镜像线路持久化缓存。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MirrorsCache {
    #[serde(default)]
    pub fetched_at_ms: Option<u64>,
    #[serde(default)]
    pub items: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PersistedHealthFile {
    #[serde(default = "default_schema_version")]
    schema_version: u32,
    #[serde(default)]
    updated_at_ms: u64,
    #[serde(default)]
    lines: BTreeMap<String, LineHealthRecord>,
    #[serde(default)]
    mirrors_cache: MirrorsCache,
}

#[derive(Clone, Debug)]
struct RollbackSnapshot {
    consecutive_failures: u32,
    penalty_level: u8,
    cooldown_until_ms: Option<u64>,
    last_failure_counted_ms: Option<u64>,
    last_error_kind: Option<String>,
}

#[derive(Clone, Debug)]
struct TransportFailureEvent {
    origin: String,
    host: String,
    at_ms: u64,
    before: RollbackSnapshot,
}

struct StoreState {
    records: BTreeMap<String, LineHealthRecord>,
    mirrors_cache: MirrorsCache,
    last_mirror_refresh_attempt_ms: Option<u64>,
    recent_transport_failures: Vec<TransportFailureEvent>,
    offline_guard_until_ms: Option<u64>,
    last_any_success_at_ms: Option<u64>,
    file_path: Option<PathBuf>,
}

impl StoreState {
    fn new() -> Self {
        Self {
            records: BTreeMap::new(),
            mirrors_cache: MirrorsCache::default(),
            last_mirror_refresh_attempt_ms: None,
            recent_transport_failures: Vec::new(),
            offline_guard_until_ms: None,
            last_any_success_at_ms: None,
            file_path: None,
        }
    }

    fn ensure_fixed_present(&mut self) {
        for url in crate::space::line_bases() {
            let entry = self
                .records
                .entry(url.clone())
                .or_insert_with(|| LineHealthRecord::new(url.clone(), LineKind::Fixed));
            entry.kind = LineKind::Fixed;
        }
    }

    fn ensure_record_mut(&mut self, origin: &str) -> &mut LineHealthRecord {
        let kind = if is_fixed_origin(origin) {
            LineKind::Fixed
        } else {
            LineKind::Mirror
        };
        self.records
            .entry(origin.to_string())
            .or_insert_with(|| LineHealthRecord::new(origin.to_string(), kind))
    }

    fn prune_records(&mut self) {
        while self.records.len() > MAX_RECORDS {
            // 优先淘汰最久未用且处于 L0 的镜像线路；若全有惩罚，则淘汰最久未用的镜像线路；绝不淘汰固定线路。
            let victim = self
                .records
                .iter()
                .filter(|(_, r)| r.kind == LineKind::Mirror && r.penalty_level == 0)
                .min_by_key(|(k, r)| (r.last_activity_ms(), k.as_str()))
                .or_else(|| {
                    self.records
                        .iter()
                        .filter(|(_, r)| r.kind == LineKind::Mirror)
                        .min_by_key(|(k, r)| (r.last_activity_ms(), k.as_str()))
                })
                .map(|(k, _)| k.clone());
            match victim {
                Some(key) => {
                    self.records.remove(&key);
                }
                None => break,
            }
        }
    }

    fn distinct_known_hosts(&self) -> usize {
        self.records
            .keys()
            .map(|origin| host_of(origin))
            .collect::<HashSet<_>>()
            .len()
    }

    fn to_persisted(&self, now_ms: u64) -> PersistedHealthFile {
        PersistedHealthFile {
            schema_version: SCHEMA_VERSION,
            updated_at_ms: now_ms,
            lines: self.records.clone(),
            mirrors_cache: self.mirrors_cache.clone(),
        }
    }
}

#[derive(Default)]
struct PersistControl {
    pending_urgent: bool,
    pending_routine: bool,
    urgent_deadline: Option<Instant>,
    last_flush: Option<Instant>,
    shutdown: bool,
}

struct PersistSignal {
    control: Mutex<PersistControl>,
    cvar: Condvar,
}

impl PersistSignal {
    fn new() -> Self {
        Self {
            control: Mutex::new(PersistControl::default()),
            cvar: Condvar::new(),
        }
    }

    fn notify_urgent(&self) {
        let mut ctrl = lock_unpoisoned(&self.control);
        ctrl.pending_urgent = true;
        if ctrl.urgent_deadline.is_none() {
            ctrl.urgent_deadline =
                Some(Instant::now() + Duration::from_millis(FLUSH_URGENT_DEBOUNCE_MS));
        }
        self.cvar.notify_one();
    }

    fn notify_routine(&self) {
        let mut ctrl = lock_unpoisoned(&self.control);
        ctrl.pending_routine = true;
        self.cvar.notify_one();
    }

    fn shutdown(&self) {
        let mut ctrl = lock_unpoisoned(&self.control);
        ctrl.shutdown = true;
        self.cvar.notify_one();
    }

    fn discard_and_shutdown(&self) {
        let mut ctrl = lock_unpoisoned(&self.control);
        ctrl.pending_urgent = false;
        ctrl.pending_routine = false;
        ctrl.urgent_deadline = None;
        ctrl.shutdown = true;
        self.cvar.notify_one();
    }
}

struct HealthStoreInner {
    state: Mutex<StoreState>,
    permit_seq: AtomicU64,
    persist_signal: Arc<PersistSignal>,
}

/// 半开单飞试探许可（RAII）：`Drop` 时按 permit_id 精确复位，防止取消/异常导致永久卡死。
pub struct ProbePermit {
    inner: Arc<HealthStoreInner>,
    origin: String,
    permit_id: u64,
    released: bool,
}

impl ProbePermit {
    fn release_inner(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        let mut st = lock_unpoisoned(&self.inner.state);
        if let Some(rec) = st.records.get_mut(&self.origin) {
            if rec.half_open_permit_id == Some(self.permit_id) {
                rec.half_open_permit_id = None;
            }
        }
    }
}

impl Drop for ProbePermit {
    fn drop(&mut self) {
        self.release_inner();
    }
}

/// 多线路健康度与阶梯熔断状态存储。
pub struct HealthStore {
    inner: Arc<HealthStoreInner>,
    writer: Mutex<Option<JoinHandle<()>>>,
}

impl Default for HealthStore {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for HealthStore {
    fn drop(&mut self) {
        self.inner.persist_signal.shutdown();
        let handle = lock_unpoisoned(&self.writer).take();
        if let Some(h) = handle {
            let _ = h.join();
        }
    }
}

fn clamp_loaded_record(mut rec: LineHealthRecord, now_ms: u64) -> Option<LineHealthRecord> {
    let origin = crate::net::normalize_base(&rec.origin)?;
    rec.origin = origin.clone();
    rec.kind = if is_fixed_origin(&origin) {
        LineKind::Fixed
    } else {
        LineKind::Mirror
    };
    rec.penalty_level = rec.penalty_level.min(MAX_PENALTY_LEVEL);
    rec.ewma_latency_ms = rec
        .ewma_latency_ms
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| v.clamp(EWMA_MIN_MS, EWMA_MAX_MS));

    rec.cooldown_until_ms = match expected_cooldown_ms(rec.penalty_level) {
        Some(expected) => rec.cooldown_until_ms.map(|until| {
            let max_allowed = now_ms
                .saturating_add(expected)
                .saturating_add(CLOCK_SKEW_TOLERANCE_MS);
            if until > max_allowed {
                now_ms.saturating_add(expected)
            } else {
                until
            }
        }),
        None => None,
    };

    rec.last_failure_counted_ms = None;
    rec.half_open_permit_id = None;
    Some(rec)
}

fn atomic_write_persisted(path: &Path, payload: &PersistedHealthFile) -> Result<(), String> {
    let text = serde_json::to_string_pretty(payload).map_err(|e| e.to_string())?;
    crate::session::write_file_atomic_secure(path, text.as_bytes())
        .map_err(|_| "无法写入线路健康状态文件".to_string())
}

fn flush_inner(inner: &HealthStoreInner, now_ms: u64) -> Result<(), String> {
    let (path, payload) = {
        let st = lock_unpoisoned(&inner.state);
        let Some(path) = st.file_path.clone() else {
            return Ok(());
        };
        (path, st.to_persisted(now_ms))
    };
    atomic_write_persisted(&path, &payload)
}

fn spawn_writer_thread(inner: Arc<HealthStoreInner>) -> Option<JoinHandle<()>> {
    let signal = inner.persist_signal.clone();
    std::thread::Builder::new()
        .name("guoplay-line-health".to_string())
        .spawn(move || {
            loop {
                let should_flush = {
                    let mut ctrl = lock_unpoisoned(&signal.control);
                    loop {
                        if ctrl.shutdown {
                            let dirty = ctrl.pending_urgent || ctrl.pending_routine;
                            ctrl.pending_urgent = false;
                            ctrl.pending_routine = false;
                            ctrl.urgent_deadline = None;
                            if dirty {
                                break true;
                            }
                            return;
                        }
                        if ctrl.pending_urgent {
                            let now = Instant::now();
                            let deadline = ctrl.urgent_deadline.unwrap_or(now);
                            if now >= deadline {
                                ctrl.pending_urgent = false;
                                ctrl.pending_routine = false;
                                ctrl.urgent_deadline = None;
                                ctrl.last_flush = Some(now);
                                break true;
                            }
                            let wait = deadline.saturating_duration_since(now);
                            let (next, _) = signal
                                .cvar
                                .wait_timeout(ctrl, wait)
                                .unwrap_or_else(|e| e.into_inner());
                            ctrl = next;
                            continue;
                        }
                        if ctrl.pending_routine {
                            let now = Instant::now();
                            let throttle = Duration::from_millis(FLUSH_ROUTINE_THROTTLE_MS);
                            let ready_at = ctrl
                                .last_flush
                                .map(|last| last + throttle)
                                .unwrap_or(now);
                            if now >= ready_at {
                                ctrl.pending_routine = false;
                                ctrl.last_flush = Some(now);
                                break true;
                            }
                            let wait = ready_at.saturating_duration_since(now);
                            let (next, _) = signal
                                .cvar
                                .wait_timeout(ctrl, wait)
                                .unwrap_or_else(|e| e.into_inner());
                            ctrl = next;
                            continue;
                        }
                        ctrl = signal.cvar.wait(ctrl).unwrap_or_else(|e| e.into_inner());
                    }
                };
                if should_flush {
                    let _ = flush_inner(&inner, now_ms());
                }
            }
        })
        .ok()
}

impl HealthStore {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(HealthStoreInner {
                state: Mutex::new(StoreState::new()),
                permit_seq: AtomicU64::new(1),
                persist_signal: Arc::new(PersistSignal::new()),
            }),
            writer: Mutex::new(None),
        }
    }

    /// 将当前空间配置中的固定线路同步到已有健康库。
    pub fn refresh_configured_lines(&self) {
        let mut st = lock_unpoisoned(&self.inner.state);
        st.ensure_fixed_present();
        st.prune_records();
        self.inner.persist_signal.notify_urgent();
    }

    /// 丢弃尚未落盘的脏标记并通知后台写入线程立即退出（避免导入清理时无效落盘）。
    pub fn shutdown_discarding(&self) {
        self.inner.persist_signal.discard_and_shutdown();
    }

    /// 绑定持久化目录，加载 `line_health.json`（损坏静默回退，时钟回拨自动钳制），并启动后台单 writer 线程。
    pub fn bind_at(&self, dir: &Path, now_ms: u64) {
        let path = dir.join("line_health.json");
        let loaded = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<PersistedHealthFile>(&text).ok());

        {
            let mut st = lock_unpoisoned(&self.inner.state);
            st.file_path = Some(path);
            if let Some(file) = loaded {
                if file.schema_version == SCHEMA_VERSION {
                    let mut clean_lines = BTreeMap::new();
                    for (_, rec) in file.lines {
                        if let Some(clamped) = clamp_loaded_record(rec, now_ms) {
                            clean_lines.insert(clamped.origin.clone(), clamped);
                        }
                    }
                    st.records = clean_lines;
                    let mut clean_mirrors = Vec::new();
                    let mut seen = HashSet::new();
                    for raw in file.mirrors_cache.items {
                        if let Some(norm) = crate::net::normalize_base(&raw) {
                            if !is_fixed_origin(&norm) && seen.insert(norm.clone()) {
                                clean_mirrors.push(norm.clone());
                                st.ensure_record_mut(&norm);
                            }
                        }
                    }
                    st.mirrors_cache = MirrorsCache {
                        fetched_at_ms: file
                            .mirrors_cache
                            .fetched_at_ms
                            .filter(|t| *t <= now_ms.saturating_add(CLOCK_SKEW_TOLERANCE_MS)),
                        items: clean_mirrors,
                    };
                }
            }
            st.ensure_fixed_present();
            st.prune_records();
        }

        let mut w = lock_unpoisoned(&self.writer);
        if w.is_none() {
            *w = spawn_writer_thread(self.inner.clone());
        }
    }

    /// 立即同步原子落盘（用于测试与显式刷盘）。
    #[cfg(test)]
    pub fn flush_now_at(&self, now_ms: u64) -> Result<(), String> {
        flush_inner(&self.inner, now_ms)
    }

    /// 注册/刷新镜像候选列表（自动 `normalize_base` 校验、去重、过滤固定线路并同步缓存）。
    pub fn register_mirrors_at(&self, raw_origins: &[String], now_ms: u64) -> Vec<String> {
        let mut normalized = Vec::new();
        let mut seen = HashSet::new();
        for raw in raw_origins {
            if normalized.len() >= MAX_RECORDS {
                break;
            }
            if let Some(norm) = crate::net::normalize_base(raw) {
                if !is_fixed_origin(&norm) && seen.insert(norm.clone()) {
                    normalized.push(norm);
                }
            }
        }
        {
            let mut st = lock_unpoisoned(&self.inner.state);
            for origin in &normalized {
                st.ensure_record_mut(origin);
            }
            st.mirrors_cache = MirrorsCache {
                fetched_at_ms: Some(now_ms),
                items: normalized.clone(),
            };
            st.last_mirror_refresh_attempt_ms = Some(now_ms);
            st.ensure_fixed_present();
            st.prune_records();
        }
        self.inner.persist_signal.notify_urgent();
        normalized
    }

    /// 读取仍在有效期内的缓存镜像列表。
    pub fn cached_mirrors_at(&self, max_age_ms: u64, now_ms: u64) -> Option<Vec<String>> {
        let st = lock_unpoisoned(&self.inner.state);
        let fetched = st.mirrors_cache.fetched_at_ms?;
        if now_ms.saturating_sub(fetched) <= max_age_ms && !st.mirrors_cache.items.is_empty() {
            Some(st.mirrors_cache.items.clone())
        } else {
            None
        }
    }

    /// 判断是否允许触发自动拉取镜像（10 分钟节流，防止发布页故障时反复阻塞）。
    pub fn should_refresh_mirrors_at(&self, now_ms: u64) -> bool {
        let mut st = lock_unpoisoned(&self.inner.state);
        if let Some(last) = st.last_mirror_refresh_attempt_ms {
            if now_ms.saturating_sub(last) < MIRRORS_REFRESH_THROTTLE_MS {
                return false;
            }
        }
        if let Some(fetched) = st.mirrors_cache.fetched_at_ms {
            if now_ms.saturating_sub(fetched) < MIRRORS_CACHE_TTL_MS
                && !st.mirrors_cache.items.is_empty()
            {
                return false;
            }
        }
        st.last_mirror_refresh_attempt_ms = Some(now_ms);
        true
    }

    /// 记录一次成功请求：清零连续失败、惩罚降一级、立即解除冷却、更新 EWMA 延迟、清除离线防误杀态。
    pub fn record_success_at(&self, origin: &str, latency_ms: f64, now_ms: u64) {
        let Some(norm) = crate::net::normalize_base(origin) else {
            return;
        };
        let sample = if latency_ms.is_finite() {
            latency_ms.clamp(EWMA_MIN_MS, EWMA_MAX_MS)
        } else {
            DEFAULT_EWMA_PRIOR_MS
        };
        let penalty_changed = {
            let mut st = lock_unpoisoned(&self.inner.state);
            st.recent_transport_failures.clear();
            st.offline_guard_until_ms = None;
            st.last_any_success_at_ms = Some(now_ms);

            let rec = st.ensure_record_mut(&norm);
            let prev_level = rec.penalty_level;
            let prev_cooldown = rec.cooldown_until_ms;

            rec.consecutive_failures = 0;
            rec.penalty_level = rec.penalty_level.saturating_sub(1);
            // 成功即解除冷却，进入立即可用的 Healthy / Recovering 状态，避免「因成功而再被冷却」。
            rec.cooldown_until_ms = None;
            rec.half_open_permit_id = None;
            rec.last_error_kind = None;
            rec.total_success = rec.total_success.saturating_add(1);
            rec.last_success_at_ms = Some(now_ms);
            rec.ewma_latency_ms = Some(match rec.ewma_latency_ms {
                Some(prev) => (EWMA_ALPHA * sample + (1.0 - EWMA_ALPHA) * prev)
                    .clamp(EWMA_MIN_MS, EWMA_MAX_MS),
                None => sample,
            });
            let changed = prev_level != rec.penalty_level || prev_cooldown.is_some();
            st.prune_records();
            changed
        };

        if penalty_changed {
            self.inner.persist_signal.notify_urgent();
        } else {
            self.inner.persist_signal.notify_routine();
        }
    }

    /// 记录一次请求失败（含失败归因、陈旧请求丢弃、并发故障合并、离线防误杀与阶梯升档）。
    pub fn record_failure_at(
        &self,
        origin: &str,
        category: FailureCategory,
        attempt_started_ms: u64,
        now_ms: u64,
    ) -> FailureOutcome {
        if !category.counts_toward_breaker() {
            return FailureOutcome::IgnoredCategory;
        }
        let Some(norm) = crate::net::normalize_base(origin) else {
            return FailureOutcome::IgnoredCategory;
        };

        let (outcome, urgent_flush) = {
            let mut st = lock_unpoisoned(&self.inner.state);

            // 清理过期传输失败事件。
            st.recent_transport_failures
                .retain(|ev| now_ms.saturating_sub(ev.at_ms) <= OFFLINE_GUARD_WINDOW_MS);
            if st
                .offline_guard_until_ms
                .is_some_and(|until| now_ms >= until)
            {
                st.offline_guard_until_ms = None;
            }

            // 提前计算已知不同主机数，用于离线防误杀阈值。
            let known_hosts = st.distinct_known_hosts().max(2);
            let offline_threshold = known_hosts.min(3);
            let already_offline_guarded = st
                .offline_guard_until_ms
                .is_some_and(|until| now_ms < until);
            let last_any_success = st.last_any_success_at_ms;

            // 先检查陈旧请求与并发合并。
            let (is_stale, is_coalesced, was_half_open, before_snapshot) = {
                let rec = st.ensure_record_mut(&norm);
                if rec
                    .last_success_at_ms
                    .is_some_and(|last_ok| attempt_started_ms < last_ok)
                {
                    (true, false, false, None)
                } else {
                    let half_open = rec.penalty_level > 0
                        && rec.penalty_level < MAX_PENALTY_LEVEL
                        && rec
                            .cooldown_until_ms
                            .is_some_and(|until| now_ms >= until);
                    let coalesced = !half_open
                        && rec.last_failure_counted_ms.is_some_and(|prev| {
                            attempt_started_ms < prev
                                || now_ms.saturating_sub(prev) < FAILURE_COALESCE_WINDOW_MS
                        });
                    let snap = RollbackSnapshot {
                        consecutive_failures: rec.consecutive_failures,
                        penalty_level: rec.penalty_level,
                        cooldown_until_ms: rec.cooldown_until_ms,
                        last_failure_counted_ms: rec.last_failure_counted_ms,
                        last_error_kind: rec.last_error_kind.clone(),
                    };
                    (false, coalesced, half_open, Some(snap))
                }
            };

            if is_stale {
                return FailureOutcome::IgnoredStale;
            }

            // 离线防误杀：纯传输/DNS 失败且已处于离线保护窗口内，仅计入观测总数，不升档。
            if category.is_transport_only() && already_offline_guarded {
                let rec = st.ensure_record_mut(&norm);
                rec.total_failure = rec.total_failure.saturating_add(1);
                rec.last_failure_at_ms = Some(now_ms);
                rec.last_error_kind = Some(category.as_str().to_string());
                rec.half_open_permit_id = None;
                return FailureOutcome::OfflineGuarded;
            }

            // 检查本次纯传输失败是否使窗口内多主机同时断联（无近期成功）。
            if category.is_transport_only() {
                let host = host_of(&norm);
                let mut hosts: HashSet<String> = st
                    .recent_transport_failures
                    .iter()
                    .map(|e| e.host.clone())
                    .collect();
                hosts.insert(host.clone());
                let earliest_ev = st
                    .recent_transport_failures
                    .iter()
                    .map(|e| e.at_ms)
                    .min()
                    .unwrap_or(now_ms);
                let had_success_during_window =
                    last_any_success.is_some_and(|ok_at| ok_at >= earliest_ev);

                if hosts.len() >= offline_threshold && !had_success_during_window {
                    // 回滚窗口内先前所有传输失败的升档与连续失败递增（倒序回滚保证首次快照生效）。
                    let events = std::mem::take(&mut st.recent_transport_failures);
                    for ev in events.into_iter().rev() {
                        if let Some(r) = st.records.get_mut(&ev.origin) {
                            r.consecutive_failures = ev.before.consecutive_failures;
                            r.penalty_level = ev.before.penalty_level;
                            r.cooldown_until_ms = ev.before.cooldown_until_ms;
                            r.last_failure_counted_ms = ev.before.last_failure_counted_ms;
                            r.last_error_kind = ev.before.last_error_kind;
                            r.half_open_permit_id = None;
                        }
                    }
                    st.offline_guard_until_ms =
                        Some(now_ms.saturating_add(OFFLINE_GUARD_WINDOW_MS));
                    let rec = st.ensure_record_mut(&norm);
                    rec.total_failure = rec.total_failure.saturating_add(1);
                    rec.last_failure_at_ms = Some(now_ms);
                    rec.last_error_kind = Some(category.as_str().to_string());
                    rec.half_open_permit_id = None;
                    return FailureOutcome::OfflineGuarded;
                }
                if let Some(snap) = before_snapshot {
                    st.recent_transport_failures.push(TransportFailureEvent {
                        origin: norm.clone(),
                        host,
                        at_ms: now_ms,
                        before: snap,
                    });
                }
            }

            let rec = st.ensure_record_mut(&norm);
            rec.total_failure = rec.total_failure.saturating_add(1);
            rec.last_failure_at_ms = Some(now_ms);
            rec.last_error_kind = Some(category.as_str().to_string());
            rec.half_open_permit_id = None;

            if is_coalesced {
                (FailureOutcome::Coalesced, false)
            } else if rec.penalty_level >= MAX_PENALTY_LEVEL {
                rec.consecutive_failures = rec.consecutive_failures.saturating_add(1);
                rec.last_failure_counted_ms = Some(now_ms);
                (
                    FailureOutcome::Recorded {
                        consecutive_failures: rec.consecutive_failures,
                        penalty_level: rec.penalty_level,
                    },
                    false,
                )
            } else {
                rec.consecutive_failures = rec.consecutive_failures.saturating_add(1);
                rec.last_failure_counted_ms = Some(now_ms);
                let threshold = if was_half_open {
                    HALF_OPEN_FAIL_THRESHOLD
                } else {
                    FAILURES_TO_ESCALATE
                };
                if rec.consecutive_failures >= threshold {
                    let prev = rec.penalty_level;
                    let next = (prev + 1).min(MAX_PENALTY_LEVEL);
                    rec.penalty_level = next;
                    rec.consecutive_failures = 0;
                    rec.cooldown_until_ms =
                        expected_cooldown_ms(next).map(|d| now_ms.saturating_add(d));
                    let cooldown = rec.cooldown_until_ms;
                    st.prune_records();
                    (
                        FailureOutcome::Escalated {
                            previous_level: prev,
                            new_level: next,
                            cooldown_until_ms: cooldown,
                        },
                        true,
                    )
                } else {
                    if was_half_open {
                        // 半开态第 1 次失败：施加短暂微退避后允许第 2 次确认试探。
                        rec.cooldown_until_ms =
                            Some(now_ms.saturating_add(HALF_OPEN_RETRY_BACKOFF_MS));
                    }
                    let outcome = FailureOutcome::Recorded {
                        consecutive_failures: rec.consecutive_failures,
                        penalty_level: rec.penalty_level,
                    };
                    st.prune_records();
                    (outcome, false)
                }
            }
        };

        if urgent_flush {
            self.inner.persist_signal.notify_urgent();
        } else if matches!(outcome, FailureOutcome::Recorded { .. }) {
            self.inner.persist_signal.notify_routine();
        }
        outcome
    }

    /// 尝试原子获取某条 `HalfOpen` 线路的唯一试探许可（单飞门控）。
    pub fn acquire_half_open_at(&self, origin: &str, now_ms: u64) -> Option<ProbePermit> {
        let norm = crate::net::normalize_base(origin)?;
        let mut st = lock_unpoisoned(&self.inner.state);
        let rec = st.records.get_mut(&norm)?;
        if rec.status(now_ms) != LineStatus::HalfOpen {
            return None;
        }
        let permit_id = self.inner.permit_seq.fetch_add(1, Ordering::Relaxed);
        rec.half_open_permit_id = Some(permit_id);
        Some(ProbePermit {
            inner: self.inner.clone(),
            origin: norm,
            permit_id,
            released: false,
        })
    }

    /// 按健康度 4 层分层 + EWMA 延迟选出候选线路列表；全线熔断时返回 1 条降级兜底线路。
    pub fn select_candidates_at(
        &self,
        current_origin: Option<&str>,
        mode: SelectionMode,
        exclude: &[&str],
        prefer_sticky: bool,
        now_ms: u64,
    ) -> Vec<CandidateLine> {
        let st = lock_unpoisoned(&self.inner.state);
        let current_norm = current_origin.and_then(crate::net::normalize_base);
        let excluded: HashSet<String> = exclude
            .iter()
            .filter_map(|u| crate::net::normalize_base(u))
            .collect();

        let mut tier0: Vec<&LineHealthRecord> = Vec::new();
        let mut tier1: Vec<&LineHealthRecord> = Vec::new();
        let mut tier2: Vec<&LineHealthRecord> = Vec::new();
        let mut tier3: Vec<&LineHealthRecord> = Vec::new();

        for rec in st.records.values() {
            if mode == SelectionMode::TrustedAuthOnly
                && !crate::net::trusted_auth_origin(&rec.origin)
            {
                continue;
            }
            if excluded.contains(&rec.origin) {
                continue;
            }
            match rec.status(now_ms) {
                LineStatus::Healthy | LineStatus::Recovering => tier0.push(rec),
                LineStatus::HalfOpen => tier1.push(rec),
                LineStatus::Cooling => tier2.push(rec),
                LineStatus::Disabled => tier3.push(rec),
            }
        }

        // Tier 0：penalty_level 升序 → 粘滞防抖（仅 Healthy 且 prefer_sticky）→ EWMA 升序 → Fixed 优先 → origin。
        tier0.sort_by(|a, b| {
            let sticky_a = u8::from(
                !(prefer_sticky
                    && a.penalty_level == 0
                    && current_norm.as_deref() == Some(a.origin.as_str())),
            );
            let sticky_b = u8::from(
                !(prefer_sticky
                    && b.penalty_level == 0
                    && current_norm.as_deref() == Some(b.origin.as_str())),
            );
            a.penalty_level
                .cmp(&b.penalty_level)
                .then_with(|| sticky_a.cmp(&sticky_b))
                .then_with(|| a.effective_ewma_ms().total_cmp(&b.effective_ewma_ms()))
                .then_with(|| a.kind.sort_rank().cmp(&b.kind.sort_rank()))
                .then_with(|| a.origin.cmp(&b.origin))
        });

        // Tier 1（HalfOpen）：penalty_level 升序 → 最早到期 → EWMA → Fixed 优先 → origin。
        tier1.sort_by(|a, b| {
            a.penalty_level
                .cmp(&b.penalty_level)
                .then_with(|| {
                    a.cooldown_until_ms
                        .unwrap_or(0)
                        .cmp(&b.cooldown_until_ms.unwrap_or(0))
                })
                .then_with(|| a.effective_ewma_ms().total_cmp(&b.effective_ewma_ms()))
                .then_with(|| a.kind.sort_rank().cmp(&b.kind.sort_rank()))
                .then_with(|| a.origin.cmp(&b.origin))
        });

        let mut out: Vec<CandidateLine> = Vec::new();
        for rec in tier0 {
            out.push(CandidateLine {
                origin: rec.origin.clone(),
                kind: rec.kind,
                status: rec.status(now_ms),
                tier: 0,
                is_fallback: false,
            });
        }
        for rec in tier1 {
            out.push(CandidateLine {
                origin: rec.origin.clone(),
                kind: rec.kind,
                status: LineStatus::HalfOpen,
                tier: 1,
                is_fallback: false,
            });
        }
        if !out.is_empty() {
            return out;
        }

        // 全熔断降级兜底：优先从 Tier 2（冷却中）挑最早到期者；否则从 Tier 3（停用）挑 Fixed 优先且最久未失败者。
        if !tier2.is_empty() {
            tier2.sort_by(|a, b| {
                a.cooldown_until_ms
                    .unwrap_or(u64::MAX)
                    .cmp(&b.cooldown_until_ms.unwrap_or(u64::MAX))
                    .then_with(|| a.penalty_level.cmp(&b.penalty_level))
                    .then_with(|| a.effective_ewma_ms().total_cmp(&b.effective_ewma_ms()))
                    .then_with(|| a.kind.sort_rank().cmp(&b.kind.sort_rank()))
                    .then_with(|| a.origin.cmp(&b.origin))
            });
            if let Some(best) = tier2.first() {
                out.push(CandidateLine {
                    origin: best.origin.clone(),
                    kind: best.kind,
                    status: LineStatus::Cooling,
                    tier: 2,
                    is_fallback: true,
                });
            }
            return out;
        }

        if !tier3.is_empty() {
            tier3.sort_by(|a, b| {
                a.kind
                    .sort_rank()
                    .cmp(&b.kind.sort_rank())
                    .then_with(|| {
                        a.last_failure_at_ms
                            .unwrap_or(0)
                            .cmp(&b.last_failure_at_ms.unwrap_or(0))
                    })
                    .then_with(|| a.origin.cmp(&b.origin))
            });
            if let Some(best) = tier3.first() {
                out.push(CandidateLine {
                    origin: best.origin.clone(),
                    kind: best.kind,
                    status: LineStatus::Disabled,
                    tier: 3,
                    is_fallback: true,
                });
            }
        }
        out
    }

    /// 冷启动线路优选：仅当当前落盘线路已处于 `Cooling` / `Disabled` 且无绑定登录态时，
    /// 返回本地健康表中的最优可用线（无需网络探测即可秒级避开死线）。
    pub fn preferred_cold_start_base_at(
        &self,
        current_base: &str,
        has_active_session: bool,
        now_ms: u64,
    ) -> Option<String> {
        if has_active_session {
            return None;
        }
        let current_norm = crate::net::normalize_base(current_base)?;
        let current_status = {
            let st = lock_unpoisoned(&self.inner.state);
            st.records
                .get(&current_norm)
                .map(|r| r.status(now_ms))
                .unwrap_or(LineStatus::Healthy)
        };
        if !matches!(current_status, LineStatus::Cooling | LineStatus::Disabled) {
            return None;
        }
        let candidates = self.select_candidates_at(
            Some(&current_norm),
            SelectionMode::All,
            &[current_norm.as_str()],
            false,
            now_ms,
        );
        candidates
            .into_iter()
            .find(|c| c.tier <= 1 && !c.is_fallback)
            .map(|c| c.origin)
    }

    /// 重置单条线路的熔断与延迟统计。
    pub fn reset_line(&self, origin: &str) -> bool {
        let Some(norm) = crate::net::normalize_base(origin) else {
            return false;
        };
        let changed = {
            let mut st = lock_unpoisoned(&self.inner.state);
            if let Some(rec) = st.records.get_mut(&norm) {
                rec.penalty_level = 0;
                rec.consecutive_failures = 0;
                rec.cooldown_until_ms = None;
                rec.ewma_latency_ms = None;
                rec.last_error_kind = None;
                rec.last_failure_counted_ms = None;
                rec.half_open_permit_id = None;
                true
            } else {
                false
            }
        };
        if changed {
            self.inner.persist_signal.notify_urgent();
        }
        changed
    }

    /// 重置全部线路的熔断状态与离线保护窗口。
    pub fn reset_all(&self) {
        {
            let mut st = lock_unpoisoned(&self.inner.state);
            st.recent_transport_failures.clear();
            st.offline_guard_until_ms = None;
            for rec in st.records.values_mut() {
                rec.penalty_level = 0;
                rec.consecutive_failures = 0;
                rec.cooldown_until_ms = None;
                rec.ewma_latency_ms = None;
                rec.last_error_kind = None;
                rec.last_failure_counted_ms = None;
                rec.half_open_permit_id = None;
            }
        }
        self.inner.persist_signal.notify_urgent();
    }

    /// 是否处于离线防误杀保护窗口内。
    pub fn is_offline_guarded_at(&self, now_ms: u64) -> bool {
        let st = lock_unpoisoned(&self.inner.state);
        st.offline_guard_until_ms
            .is_some_and(|until| now_ms < until)
    }

    /// 获取单条线路的展示快照。
    pub fn snapshot_for_at(&self, origin: &str, now_ms: u64) -> Option<LineHealthSnapshot> {
        let norm = crate::net::normalize_base(origin)?;
        let st = lock_unpoisoned(&self.inner.state);
        st.records.get(&norm).map(|r| r.snapshot(now_ms))
    }

    /// 获取全部线路的展示快照（按健康分层 + EWMA 排序）。
    pub fn snapshot_all_at(&self, now_ms: u64) -> Vec<LineHealthSnapshot> {
        let st = lock_unpoisoned(&self.inner.state);
        let mut records: Vec<&LineHealthRecord> = st.records.values().collect();
        records.sort_by(|a, b| {
            let tier_of = |r: &LineHealthRecord| match r.status(now_ms) {
                LineStatus::Healthy | LineStatus::Recovering => 0u8,
                LineStatus::HalfOpen => 1u8,
                LineStatus::Cooling => 2u8,
                LineStatus::Disabled => 3u8,
            };
            tier_of(a)
                .cmp(&tier_of(b))
                .then_with(|| a.penalty_level.cmp(&b.penalty_level))
                .then_with(|| a.cooldown_remaining_ms(now_ms).cmp(&b.cooldown_remaining_ms(now_ms)))
                .then_with(|| a.effective_ewma_ms().total_cmp(&b.effective_ewma_ms()))
                .then_with(|| a.kind.sort_rank().cmp(&b.kind.sort_rank()))
                .then_with(|| a.origin.cmp(&b.origin))
        });
        records.into_iter().map(|r| r.snapshot(now_ms)).collect()
    }
}

static DEFAULT_STORE: Lazy<Arc<HealthStore>> = Lazy::new(|| Arc::new(HealthStore::new()));
static SPACE_STORES: Lazy<RwLock<HashMap<String, Arc<HealthStore>>>> =
    Lazy::new(|| RwLock::new(HashMap::new()));
static ACTIVE_STORE: Lazy<RwLock<Arc<HealthStore>>> =
    Lazy::new(|| RwLock::new(DEFAULT_STORE.clone()));

pub fn active() -> Arc<HealthStore> {
    ACTIVE_STORE
        .read()
        .unwrap_or_else(|err| err.into_inner())
        .clone()
}

pub fn bind_space(space_id: &str, dir: &Path) {
    let store = {
        let mut stores = SPACE_STORES.write().unwrap_or_else(|err| err.into_inner());
        if let Some(store) = stores.get(space_id) {
            store.refresh_configured_lines();
            store.clone()
        } else {
            let store = Arc::new(HealthStore::new());
            store.bind_at(dir, now_ms());
            stores.insert(space_id.to_string(), store.clone());
            store
        }
    };
    if let Ok(mut active) = ACTIVE_STORE.write() {
        *active = store;
    }
}

/// 导入新数据源配置时清空内存中的全部空间健康表，并移除磁盘上旧配置遗留的 `line_health.json`（保留 `pin.json`）。
pub fn reset_spaces_for_profile_import(app_data_dir: &Path) {
    let old_active = ACTIVE_STORE
        .write()
        .ok()
        .map(|mut active| std::mem::replace(&mut *active, Arc::new(HealthStore::new())));
    let drained: Vec<Arc<HealthStore>> = SPACE_STORES
        .write()
        .ok()
        .map(|mut stores| stores.drain().map(|(_, s)| s).collect())
        .unwrap_or_default();
    // 在释放全局锁后再丢弃脏标记并停止后台线程，避免持锁 join 和无效落盘。
    if let Some(store) = old_active {
        store.shutdown_discarding();
        drop(store);
    }
    for store in drained {
        store.shutdown_discarding();
        drop(store);
    }
    let spaces_root = app_data_dir.join("spaces");
    if let Ok(entries) = std::fs::read_dir(&spaces_root) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if dir.is_dir() {
                let _ = std::fs::remove_file(dir.join("line_health.json"));
                if let Ok(files) = std::fs::read_dir(&dir) {
                    for file in files.flatten() {
                        if file
                            .file_name()
                            .to_str()
                            .is_some_and(|name| name.starts_with("line_health.json.tmp"))
                        {
                            let _ = std::fs::remove_file(file.path());
                        }
                    }
                }
            }
        }
    }
}

pub fn register_mirrors(raw_origins: &[String]) -> Vec<String> {
    active().register_mirrors_at(raw_origins, now_ms())
}

pub fn cached_mirrors(max_age_ms: u64) -> Option<Vec<String>> {
    active().cached_mirrors_at(max_age_ms, now_ms())
}

pub fn should_refresh_mirrors() -> bool {
    active().should_refresh_mirrors_at(now_ms())
}

pub fn record_success(origin: &str, latency_ms: f64) {
    active().record_success_at(origin, latency_ms, now_ms());
}

pub fn record_failure(
    origin: &str,
    category: FailureCategory,
    attempt_started_ms: u64,
) -> FailureOutcome {
    active().record_failure_at(origin, category, attempt_started_ms, now_ms())
}

pub fn select_candidates(
    current_origin: Option<&str>,
    mode: SelectionMode,
    exclude: &[&str],
    prefer_sticky: bool,
) -> Vec<CandidateLine> {
    active().select_candidates_at(current_origin, mode, exclude, prefer_sticky, now_ms())
}

pub fn preferred_cold_start_base(current_base: &str, has_active_session: bool) -> Option<String> {
    active().preferred_cold_start_base_at(current_base, has_active_session, now_ms())
}

pub fn reset_line(origin: &str) -> bool {
    active().reset_line(origin)
}

pub fn reset_all() {
    active().reset_all();
}

pub fn is_offline_guarded() -> bool {
    active().is_offline_guarded_at(now_ms())
}

pub fn snapshot_for(origin: &str) -> Option<LineHealthSnapshot> {
    active().snapshot_for_at(origin, now_ms())
}

pub fn snapshot_all() -> Vec<LineHealthSnapshot> {
    active().snapshot_all_at(now_ms())
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINE_A: &str = "https://line-a.example";
    const LINE_B: &str = "https://line-b.example";
    const MIRROR_1: &str = "https://m1.example.com";
    const MIRROR_2: &str = "https://m2.example.com";
    const MIRROR_3: &str = "https://m3.example.com";

    fn unique_temp_dir(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(1);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "guoplay-line-health-{tag}-{}-{id}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn escalates_0_to_1_to_2_to_3_on_consecutive_failures() {
        let store = HealthStore::new();
        let mut t = 1_000_000u64;

        // L0 -> 第 1 次失败：仅累加不升档
        let r1 = store.record_failure_at(LINE_A, FailureCategory::UpstreamStatus, t - 100, t);
        assert_eq!(
            r1,
            FailureOutcome::Recorded {
                consecutive_failures: 1,
                penalty_level: 0
            }
        );
        assert_eq!(
            store.snapshot_for_at(LINE_A, t).unwrap().status,
            LineStatus::Healthy
        );

        // L0 -> 第 2 次失败（超过 2s 合并窗口）：升至 L1（冷却 30 分钟）
        t += 5_000;
        let r2 = store.record_failure_at(LINE_A, FailureCategory::ChallengeOrWaf, t - 100, t);
        let l1_until = t + COOLDOWN_L1_MS;
        assert_eq!(
            r2,
            FailureOutcome::Escalated {
                previous_level: 0,
                new_level: 1,
                cooldown_until_ms: Some(l1_until)
            }
        );
        let s_l1 = store.snapshot_for_at(LINE_A, t + 1000).unwrap();
        assert_eq!(s_l1.status, LineStatus::Cooling);
        assert_eq!(s_l1.penalty_level, 1);
        assert_eq!(s_l1.consecutive_failures, 0);

        // 冷却期满进入 HalfOpen；连续失败 2 次升至 L2（冷却 24 小时）
        t = l1_until;
        assert_eq!(
            store.snapshot_for_at(LINE_A, t).unwrap().status,
            LineStatus::HalfOpen
        );
        let r3 = store.record_failure_at(LINE_A, FailureCategory::UnexpectedHtml, t, t);
        assert_eq!(
            r3,
            FailureOutcome::Recorded {
                consecutive_failures: 1,
                penalty_level: 1
            }
        );
        t += HALF_OPEN_RETRY_BACKOFF_MS;
        assert_eq!(
            store.snapshot_for_at(LINE_A, t).unwrap().status,
            LineStatus::HalfOpen
        );
        let r4 = store.record_failure_at(LINE_A, FailureCategory::UnexpectedHtml, t, t);
        let l2_until = t + COOLDOWN_L2_MS;
        assert_eq!(
            r4,
            FailureOutcome::Escalated {
                previous_level: 1,
                new_level: 2,
                cooldown_until_ms: Some(l2_until)
            }
        );
        assert_eq!(
            store.snapshot_for_at(LINE_A, t + 1000).unwrap().status,
            LineStatus::Cooling
        );

        // 24h 期满进入 HalfOpen；再次连续失败 2 次升至 L3（Disabled）
        t = l2_until;
        assert_eq!(
            store.snapshot_for_at(LINE_A, t).unwrap().status,
            LineStatus::HalfOpen
        );
        assert!(matches!(
            store.record_failure_at(LINE_A, FailureCategory::BadRedirect, t, t),
            FailureOutcome::Recorded {
                consecutive_failures: 1,
                penalty_level: 2
            }
        ));
        t += HALF_OPEN_RETRY_BACKOFF_MS;
        let r6 = store.record_failure_at(LINE_A, FailureCategory::BadRedirect, t, t);
        assert_eq!(
            r6,
            FailureOutcome::Escalated {
                previous_level: 2,
                new_level: 3,
                cooldown_until_ms: None
            }
        );
        let s_l3 = store.snapshot_for_at(LINE_A, t + COOLDOWN_L2_MS * 7).unwrap();
        assert_eq!(s_l3.status, LineStatus::Disabled);
        assert_eq!(s_l3.penalty_level, 3);
        assert_eq!(s_l3.cooldown_remaining_sec, 0);
    }

    #[test]
    fn single_success_demotes_one_level_and_clears_cooldown() {
        let store = HealthStore::new();
        let mut t = 2_000_000u64;

        // 将 LINE_A 推到 L3
        for _ in 0..3 {
            let _ = store.record_failure_at(LINE_A, FailureCategory::UpstreamStatus, t, t);
            t += HALF_OPEN_RETRY_BACKOFF_MS + 3_000;
            let _ = store.record_failure_at(LINE_A, FailureCategory::UpstreamStatus, t, t);
            let snap = store.snapshot_for_at(LINE_A, t).unwrap();
            if let Some(until) = snap.cooldown_until_ms {
                t = until;
            }
        }
        assert_eq!(store.snapshot_for_at(LINE_A, t).unwrap().penalty_level, 3);

        // 成功 1 次：L3 -> L2，立即清零冷却进入 Recovering 可用态
        t += 1_000;
        store.record_success_at(LINE_A, 120.0, t);
        let s2 = store.snapshot_for_at(LINE_A, t).unwrap();
        assert_eq!(s2.penalty_level, 2);
        assert_eq!(s2.consecutive_failures, 0);
        assert_eq!(s2.cooldown_until_ms, None);
        assert_eq!(s2.status, LineStatus::Recovering);

        // 成功 2 次：L2 -> L1（仍立即可用）
        t += 1_000;
        store.record_success_at(LINE_A, 100.0, t);
        let s1 = store.snapshot_for_at(LINE_A, t).unwrap();
        assert_eq!(s1.penalty_level, 1);
        assert_eq!(s1.status, LineStatus::Recovering);

        // 成功 3 次：L1 -> L0（Healthy）
        t += 1_000;
        store.record_success_at(LINE_A, 90.0, t);
        let s0 = store.snapshot_for_at(LINE_A, t).unwrap();
        assert_eq!(s0.penalty_level, 0);
        assert_eq!(s0.status, LineStatus::Healthy);
    }

    #[test]
    fn ewma_latency_updates_and_ranks_correctly() {
        let store = HealthStore::new();
        let t = 3_000_000u64;
        store.register_mirrors_at(
            &[
                MIRROR_1.to_string(),
                MIRROR_2.to_string(),
                MIRROR_3.to_string(),
                LINE_B.to_string(),
            ],
            t,
        );

        // 验证 EWMA 递推：首次 200.0，二次 100.0 => 0.3 * 100 + 0.7 * 200 = 170.0
        store.record_success_at(MIRROR_1, 200.0, t);
        store.record_success_at(MIRROR_1, 100.0, t + 100);
        assert_eq!(
            store.snapshot_for_at(MIRROR_1, t + 100).unwrap().ewma_latency_ms,
            Some(170)
        );

        // LINE_A 很慢（1200ms > 800ms 先验）；LINE_B 未测（800ms 先验）；MIRROR_1 很快（170ms）
        store.record_success_at(LINE_A, 1200.0, t + 100);

        // MIRROR_2 设为冷却中（Tier 2），MIRROR_3 设为 HalfOpen（Tier 1）
        store.record_failure_at(MIRROR_2, FailureCategory::UpstreamStatus, t, t);
        store.record_failure_at(MIRROR_2, FailureCategory::UpstreamStatus, t + 3000, t + 3000);
        store.record_failure_at(MIRROR_3, FailureCategory::UpstreamStatus, t, t);
        store.record_failure_at(MIRROR_3, FailureCategory::UpstreamStatus, t + 3000, t + 3000);
        // 让 MIRROR_3 冷却到期进入 HalfOpen，将 MIRROR_2 在半开期再连败 2 次推入 L2 冷却
        let t_check = t + 3000 + COOLDOWN_L1_MS;
        store.record_failure_at(MIRROR_2, FailureCategory::UpstreamStatus, t_check, t_check);
        store.record_failure_at(
            MIRROR_2,
            FailureCategory::UpstreamStatus,
            t_check + HALF_OPEN_RETRY_BACKOFF_MS,
            t_check + HALF_OPEN_RETRY_BACKOFF_MS,
        );
        let t_final = t_check + HALF_OPEN_RETRY_BACKOFF_MS + 1000;

        let ranked = store.select_candidates_at(None, SelectionMode::All, &[], false, t_final);
        let origins: Vec<&str> = ranked.iter().map(|c| c.origin.as_str()).collect();
        // Tier 0：MIRROR_1 (170ms) < LINE_B (未测 800ms 先验) < LINE_A (1200ms)；Tier 1：MIRROR_3 (HalfOpen)；Tier 2 MIRROR_2 被排除在非兜底结果之外
        assert_eq!(origins, vec![MIRROR_1, LINE_B, LINE_A, MIRROR_3]);
        assert_eq!(ranked[3].tier, 1);
        assert_eq!(ranked[3].status, LineStatus::HalfOpen);

        // 未配置账号信任来源时，受信任模式必须拒绝所有候选。
        let trusted =
            store.select_candidates_at(None, SelectionMode::TrustedAuthOnly, &[], false, t_final);
        assert!(trusted.is_empty());

        // 粘滞防抖：prefer_sticky=true 时当前健康的 LINE_A 保持首位不抖动切换
        let sticky =
            store.select_candidates_at(Some(LINE_A), SelectionMode::All, &[], true, t_final);
        assert_eq!(sticky[0].origin, LINE_A);
    }

    #[test]
    fn concurrent_failures_coalesce_and_stale_errors_ignored() {
        let store = HealthStore::new();
        let t0 = 4_000_000u64;
        store.register_mirrors_at(&[LINE_A.to_string()], t0);

        // 不应计入熔断的错误类型全部忽略
        for cat in [
            FailureCategory::BusinessOrAuth,
            FailureCategory::PolicyDenied,
            FailureCategory::LocalProxy,
            FailureCategory::Cancelled,
        ] {
            assert_eq!(
                store.record_failure_at(LINE_A, cat, t0, t0 + 100),
                FailureOutcome::IgnoredCategory
            );
        }
        assert_eq!(store.snapshot_for_at(LINE_A, t0 + 100).unwrap().total_failure, 0);

        // 模拟首页并发发出 5 个请求（都在 t0 发起），于 t0+200..t0+600 集体失败：只计 1 次连续失败
        assert_eq!(
            store.record_failure_at(LINE_A, FailureCategory::UpstreamStatus, t0, t0 + 200),
            FailureOutcome::Recorded {
                consecutive_failures: 1,
                penalty_level: 0
            }
        );
        for i in 1..5u64 {
            assert_eq!(
                store.record_failure_at(
                    LINE_A,
                    FailureCategory::UpstreamStatus,
                    t0,
                    t0 + 200 + i * 100
                ),
                FailureOutcome::Coalesced
            );
        }
        let snap = store.snapshot_for_at(LINE_A, t0 + 1000).unwrap();
        assert_eq!(snap.consecutive_failures, 1);
        assert_eq!(snap.penalty_level, 0);
        assert_eq!(snap.total_failure, 5);

        // 陈旧错误丢弃：t0+2000 时成功一次，随后 t0+1500 发起的旧请求滞后失败，必须忽略
        store.record_success_at(LINE_A, 150.0, t0 + 2000);
        assert_eq!(
            store.record_failure_at(LINE_A, FailureCategory::Timeout, t0 + 1500, t0 + 2500),
            FailureOutcome::IgnoredStale
        );
        assert_eq!(
            store.snapshot_for_at(LINE_A, t0 + 2500).unwrap().consecutive_failures,
            0
        );
    }

    #[test]
    fn half_open_single_flight_permit_releases_on_drop() {
        let store = HealthStore::new();
        let t0 = 5_000_000u64;
        store.record_failure_at(LINE_A, FailureCategory::UpstreamStatus, t0, t0);
        store.record_failure_at(LINE_A, FailureCategory::UpstreamStatus, t0 + 3000, t0 + 3000);
        let t_half = t0 + 3000 + COOLDOWN_L1_MS;

        // 第 1 个请求获取半开单飞许可
        let permit = store.acquire_half_open_at(LINE_A, t_half);
        assert!(permit.is_some());

        // 持有期间，第 2 个并发请求无法获取许可，且状态表现为 Cooling 避免雪崩
        assert!(store.acquire_half_open_at(LINE_A, t_half + 100).is_none());
        assert_eq!(
            store.snapshot_for_at(LINE_A, t_half + 100).unwrap().status,
            LineStatus::Cooling
        );

        // Drop 自动释放许可（模拟任务取消或 panic 安全退出）
        drop(permit);
        assert_eq!(
            store.snapshot_for_at(LINE_A, t_half + 200).unwrap().status,
            LineStatus::HalfOpen
        );
        let permit2 = store.acquire_half_open_at(LINE_A, t_half + 200);
        assert!(permit2.is_some());
    }

    #[test]
    fn offline_guard_prevents_mass_tripping() {
        let store = HealthStore::new();
        let t0 = 6_000_000u64;

        // 先让 LINE_A 有 1 次历史失败（早于断网窗口）
        store.record_failure_at(LINE_A, FailureCategory::UpstreamStatus, t0 - 60_000, t0 - 60_000);
        assert_eq!(store.snapshot_for_at(LINE_A, t0).unwrap().consecutive_failures, 1);

        // 模拟突然断网：LINE_A 在 t0 纯传输失败（此时先升到 L1），500ms 后 LINE_B 也纯传输失败
        let r_a = store.record_failure_at(LINE_A, FailureCategory::Transport, t0, t0);
        assert!(matches!(r_a, FailureOutcome::Escalated { new_level: 1, .. }));

        let r_b = store.record_failure_at(LINE_B, FailureCategory::Timeout, t0 + 500, t0 + 500);
        assert_eq!(r_b, FailureOutcome::OfflineGuarded);
        assert!(store.is_offline_guarded_at(t0 + 1000));

        // 关键验证：LINE_A 的本轮升档必须已被回滚回断网前的状态（L0, consecutive=1），LINE_B 未升档
        let snap_a = store.snapshot_for_at(LINE_A, t0 + 1000).unwrap();
        assert_eq!(snap_a.penalty_level, 0);
        assert_eq!(snap_a.consecutive_failures, 1);
        assert_eq!(snap_a.cooldown_until_ms, None);
        let snap_b = store.snapshot_for_at(LINE_B, t0 + 1000).unwrap();
        assert_eq!(snap_b.penalty_level, 0);
        assert_eq!(snap_b.consecutive_failures, 0);

        // 网络恢复后任一线路成功立即解除离线保护窗口
        store.record_success_at(LINE_B, 110.0, t0 + 2000);
        assert!(!store.is_offline_guarded_at(t0 + 2000));
    }

    #[test]
    fn all_tripped_fallback_picks_earliest_expiring_or_oldest_failed() {
        let store = HealthStore::new();
        let t0 = 7_000_000u64;

        // 让 LINE_A 先进入 L1 冷却，LINE_B 稍晚进入 L1 冷却
        store.record_failure_at(LINE_A, FailureCategory::UpstreamStatus, t0, t0);
        store.record_failure_at(LINE_A, FailureCategory::UpstreamStatus, t0 + 3_000, t0 + 3_000);
        store.record_failure_at(LINE_B, FailureCategory::UpstreamStatus, t0 + 10_000, t0 + 10_000);
        store.record_failure_at(LINE_B, FailureCategory::UpstreamStatus, t0 + 15_000, t0 + 15_000);

        // 全冷却时：兜底必须选最早到期的 LINE_A 且标记 is_fallback = true
        let fb = store.select_candidates_at(None, SelectionMode::All, &[], false, t0 + 20_000);
        assert_eq!(fb.len(), 1);
        assert_eq!(fb[0].origin, LINE_A);
        assert!(fb[0].is_fallback);
        assert_eq!(fb[0].tier, 2);

        // 将两条线都推入 L3（Disabled）
        let mut t = t0 + 15_000 + COOLDOWN_L1_MS;
        for line in [LINE_A, LINE_B] {
            for _ in 0..2 {
                store.record_failure_at(line, FailureCategory::ChallengeOrWaf, t, t);
                t += HALF_OPEN_RETRY_BACKOFF_MS;
                store.record_failure_at(line, FailureCategory::ChallengeOrWaf, t, t);
                if let Some(until) = store.snapshot_for_at(line, t).unwrap().cooldown_until_ms {
                    t = until;
                } else {
                    t += 5_000;
                }
            }
        }
        assert_eq!(
            store.snapshot_for_at(LINE_A, t).unwrap().status,
            LineStatus::Disabled
        );
        assert_eq!(
            store.snapshot_for_at(LINE_B, t).unwrap().status,
            LineStatus::Disabled
        );

        // 全停用时：选最久未失败的 LINE_A 兜底，成功后立刻复活为 Tier 0 Recovering
        let fb_disabled = store.select_candidates_at(None, SelectionMode::All, &[], false, t);
        assert_eq!(fb_disabled.len(), 1);
        assert_eq!(fb_disabled[0].origin, LINE_A);
        assert!(fb_disabled[0].is_fallback);
        assert_eq!(fb_disabled[0].tier, 3);

        store.record_success_at(LINE_A, 180.0, t + 100);
        let recovered =
            store.select_candidates_at(None, SelectionMode::All, &[], false, t + 200);
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].origin, LINE_A);
        assert!(!recovered[0].is_fallback);
        assert_eq!(recovered[0].tier, 0);
        assert_eq!(recovered[0].status, LineStatus::Recovering);
    }

    #[test]
    fn persist_roundtrip_clock_rollback_eviction_and_corrupt_file_recovery() {
        let dir = unique_temp_dir("persist");
        let _guard = crate::space::test_runtime_guard(dir.clone());
        let t0 = 8_000_000u64;

        // 1. 写入 140 条镜像 + 1 条 L1 冷却记录，验证上限 128 淘汰、落盘后可完整恢复
        {
            let store = HealthStore::new();
            store.bind_at(&dir, t0);
            let many: Vec<String> = (0..140)
                .map(|i| format!("https://m{i}.example.com"))
                .collect();
            store.register_mirrors_at(&many, t0);
            store.record_failure_at(LINE_A, FailureCategory::UpstreamStatus, t0, t0);
            store.record_failure_at(LINE_A, FailureCategory::UpstreamStatus, t0 + 3000, t0 + 3000);
            store.record_success_at(LINE_B, 145.0, t0 + 4000);
            store.flush_now_at(t0 + 4000).unwrap();
        }

        // 重启后加载：确认数量 <= 128、LINE_A 保留 L1 冷却、LINE_B 保留 EWMA
        {
            let reloaded = HealthStore::new();
            reloaded.bind_at(&dir, t0 + 10_000);
            let all = reloaded.snapshot_all_at(t0 + 10_000);
            assert!(all.len() <= MAX_RECORDS);
            let sa = reloaded.snapshot_for_at(LINE_A, t0 + 10_000).unwrap();
            assert_eq!(sa.penalty_level, 1);
            assert_eq!(sa.status, LineStatus::Cooling);
            let sb = reloaded.snapshot_for_at(LINE_B, t0 + 10_000).unwrap();
            assert_eq!(sb.ewma_latency_ms, Some(145));

            // 冷启动无登录态时，若当前落盘是冷却中的 LINE_A，应本地秒切到健康线
            let cold = reloaded.preferred_cold_start_base_at(LINE_A, false, t0 + 10_000);
            assert_eq!(cold.as_deref(), Some(LINE_B));
            // 若存在登录态绑定到 LINE_A，冷启动不得静默切走
            assert_eq!(
                reloaded.preferred_cold_start_base_at(LINE_A, true, t0 + 10_000),
                None
            );
        }

        // 2. 时钟大幅回拨保护：如果文件中 cooldown_until_ms 远超 now + L1 + 容差，必须钳制
        {
            let rollback_now = 1_000_000u64; // 比落盘时的 8_000_000 回拨了 7000 秒
            let reloaded = HealthStore::new();
            reloaded.bind_at(&dir, rollback_now);
            let sa = reloaded.snapshot_for_at(LINE_A, rollback_now).unwrap();
            assert_eq!(sa.cooldown_until_ms, Some(rollback_now + COOLDOWN_L1_MS));
        }

        // 3. 损坏 JSON 容错：静默回退到空线路状态，不内置上游、不崩溃
        std::fs::write(dir.join("line_health.json"), b"{corrupt json!!!").unwrap();
        {
            let recovered = HealthStore::new();
            recovered.bind_at(&dir, t0 + 20_000);
            let all = recovered.snapshot_all_at(t0 + 20_000);
            assert!(all.is_empty());
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reset_spaces_for_profile_import_clears_old_lines_and_mirrors() {
        let dir = unique_temp_dir("profile-import-reset");
        let _guard = crate::space::test_runtime_guard(dir.clone());

        let profile_a = r#"{
            "schemaVersion": 1,
            "spaces": [{
                "id": "default",
                "name": "旧源",
                "uiMode": "hall",
                "theme": "dark",
                "locked": false,
                "provider": {
                    "type": "rest-pool",
                    "fixedBases": ["https://old-a.example"],
                    "trustedAuthOrigins": ["https://old-a.example"],
                    "mediaDecrypt": {"enabled": false, "mode": "none"}
                }
            }]
        }"#;
        let profile_b = r#"{
            "schemaVersion": 1,
            "spaces": [{
                "id": "default",
                "name": "新源",
                "uiMode": "hall",
                "theme": "dark",
                "locked": false,
                "provider": {
                    "type": "rest-pool",
                    "fixedBases": ["https://new-b.example"],
                    "trustedAuthOrigins": ["https://new-b.example"],
                    "mediaDecrypt": {"enabled": false, "mode": "none"}
                }
            }]
        }"#;

        crate::source_profile::import_json(&dir, profile_a).unwrap();
        crate::space::bind(&dir);
        let space_dir = crate::space::space_dir("default").unwrap();
        bind_space("default", &space_dir);
        crate::net::bind_space(&space_dir);
        assert_eq!(crate::net::base(), "https://old-a.example");

        let mirrors = register_mirrors(&["https://old-m.example".to_string()]);
        assert_eq!(mirrors, vec!["https://old-m.example".to_string()]);
        record_success("https://old-a.example", 42.0);
        crate::net::set_base_silent("https://old-a.example").unwrap();
        assert!(space_dir.join("line_base.txt").exists());
        let stale_tmp = space_dir.join("line_health.json.tmp.123.1");
        std::fs::write(&stale_tmp, b"{}").unwrap();
        assert!(stale_tmp.exists());

        crate::source_profile::import_json(&dir, profile_b).unwrap();
        reset_spaces_for_profile_import(&dir);
        assert!(!stale_tmp.exists());
        crate::net::reset_space_bases_for_profile_import(&dir);
        crate::space::reset_to_default();
        let next_space_dir = crate::space::space_dir("default").unwrap();
        bind_space("default", &next_space_dir);
        crate::net::bind_space(&next_space_dir);

        let origins: Vec<String> = snapshot_all().into_iter().map(|s| s.origin).collect();
        assert!(origins.contains(&"https://new-b.example".to_string()));
        assert!(!origins.iter().any(|o| o.contains("old-a.example")));
        assert!(!origins.iter().any(|o| o.contains("old-m.example")));
        assert!(cached_mirrors(u64::MAX).is_none());
        assert_eq!(crate::net::base(), "https://new-b.example");
    }
}
