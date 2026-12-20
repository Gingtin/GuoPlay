//! 业务命令：登录 / 列表 / 详情 / 播放 / 互动。

use crate::net::{base, edge};
use crate::session::SessionStore;
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Manager, State};
use tauri_plugin_opener::OpenerExt;

static SPACE_SWITCH_LOCK: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));
static SPACE_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

pub(crate) fn current_space_epoch() -> u64 {
    SPACE_EPOCH.load(std::sync::atomic::Ordering::Acquire)
}

fn bump_space_epoch() -> u64 {
    SPACE_EPOCH.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1
}

pub struct Api {
    pub session: SessionStore,
}

impl Api {
    pub fn new() -> Self {
        Self {
            session: SessionStore::new(),
        }
    }

    fn rest_pool_origin(&self) -> Result<String, String> {
        if crate::source_profile::configured()
            && !matches!(
                crate::space::current_provider(),
                Some(crate::source_profile::ProviderConfig::RestPool { .. })
            )
        {
            return Err("当前标准内容服务不支持账号、帖子和互动接口".to_string());
        }
        let origin = base();
        if origin.is_empty() {
            return Err("尚未导入数据源".to_string());
        }
        Ok(origin)
    }

    async fn get(&self, path: &str) -> Result<Value, String> {
        let origin = self.rest_pool_origin()?;
        let token = self.session.token(&origin);
        edge(&origin, "GET", path, None, token.as_deref()).await
    }

    async fn authed(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
        let origin = self.rest_pool_origin()?;
        let token = self
            .session
            .token(&origin)
            .ok_or_else(|| "请先登录".to_string())?;
        edge(&origin, method, path, body, Some(&token)).await
    }

    pub fn bind_space_runtime(&self) -> Result<std::path::PathBuf, String> {
        let space_id = crate::space::active_space_id();
        let dir = crate::space::space_dir(&space_id)?;
        std::fs::create_dir_all(&dir).map_err(|_| "无法创建空间目录".to_string())?;
        self.session.bind(dir.clone());
        crate::line_health::bind_space(&space_id, &dir);
        crate::net::bind_space(&dir);
        crate::media::set_image_decryption_config(crate::space::image_decryption_config());
        Ok(dir)
    }
}

/// API/运行错误与自检统一写入 debug.log，每行附 RFC 3339 UTC 时间和进程编号。
#[tauri::command]
pub async fn debug_log(app: tauri::AppHandle, msg: String) -> Result<(), String> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::logging::append_debug(&dir, &msg)
}

/// 网络自检：系统代理 / DNS / 连通性快照，用于远程定位「打不开」。
#[tauri::command]
pub async fn net_diag() -> Result<Value, String> {
    Ok(crate::net::diagnose().await)
}

#[tauri::command]
pub async fn source_profile_state() -> Result<Value, String> {
    Ok(crate::space::state_value())
}

#[tauri::command]
pub async fn source_profile_export() -> Result<String, String> {
    crate::source_profile::export_json()
}

fn emit_space_changed(app: &tauri::AppHandle, session_cleared: bool) {
    use tauri::Emitter;
    let space = crate::space::current_space();
    let _ = app.emit(
        "space:changed",
        json!({
            "spaceId": crate::space::active_space_id(),
            "uiMode": space.as_ref().map(|value| value.ui_mode.as_str()).unwrap_or("hall"),
            "theme": space.as_ref().map(|value| value.theme.as_str()).unwrap_or("dark"),
            "providerType": space.as_ref().map(|value| value.provider.provider_type()).unwrap_or(""),
            "base": base(),
            "sessionCleared": session_cleared,
        }),
    );
}

#[tauri::command]
pub async fn source_profile_import(
    app: tauri::AppHandle,
    state: State<'_, Api>,
    text: String,
) -> Result<Value, String> {
    let switch_guard = SPACE_SWITCH_LOCK.lock().await;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let previous_base = base();
    let had_session = state.session.token(&previous_base).is_some();
    crate::source_profile::import_json(&dir, &text)?;
    let imported_epoch = bump_space_epoch();
    state.session.clear();
    crate::session::reset_spaces_for_profile_import(&dir);
    crate::space::reset_to_default();
    crate::line_health::reset_spaces_for_profile_import(&dir);
    crate::net::reset_space_bases_for_profile_import(&dir);
    clear_prewarm_cache();
    state.bind_space_runtime()?;
    // 先清理旧缓存与 HTTP 客户端，避免后续拉取镜像复用旧配置的连接/DNS 缓存。
    crate::media::clear_caches();
    crate::net::refresh_all_clients();
    let next = base();
    let imported_space = crate::space::active_space_id();
    let should_fetch_mirrors = next.is_empty() && crate::space::publish_page().is_some();
    if previous_base != next {
        crate::net::emit_line_changed(&previous_base, &next, "source_profile", had_session);
    }
    emit_space_changed(&app, had_session);
    drop(switch_guard);
    if should_fetch_mirrors {
        let mirrors = crate::lines::ensure_mirrors_cached().await;
        if let Some(first) = mirrors.first() {
            let _guard = SPACE_SWITCH_LOCK.lock().await;
            if current_space_epoch() == imported_epoch
                && crate::space::active_space_id() == imported_space
                && base().is_empty()
                && crate::net::set_base_silent(first).is_ok()
            {
                let resolved = base();
                if !resolved.is_empty() {
                    crate::net::emit_line_changed(&next, &resolved, "source_profile", false);
                }
            }
        }
    }
    Ok(crate::space::state_value())
}

#[tauri::command]
pub async fn space_switch(
    app: tauri::AppHandle,
    state: State<'_, Api>,
    space_id: String,
    pin: Option<String>,
) -> Result<Value, String> {
    let pre_epoch = current_space_epoch();
    let validate_space = space_id.clone();
    tokio::task::spawn_blocking(move || crate::space::validate_switch(&validate_space, pin.as_deref()))
        .await
        .map_err(|_| "空间验证任务异常".to_string())??;
    let _switch_guard = SPACE_SWITCH_LOCK.lock().await;
    if current_space_epoch() != pre_epoch {
        return Err("空间配置已变更，请重试".to_string());
    }
    let previous_id = crate::space::active_space_id();
    if previous_id == space_id {
        return Ok(crate::space::state_value());
    }
    let previous_base = base();
    let had_session = state.session.token(&previous_base).is_some();
    crate::space::activate(&space_id)?;
    bump_space_epoch();
    clear_prewarm_cache();
    state.bind_space_runtime()?;
    let next = base();
    crate::media::clear_memory_caches();
    crate::net::refresh_all_clients();
    if previous_base != next {
        crate::net::emit_line_changed(&previous_base, &next, "space", had_session);
    }
    emit_space_changed(&app, had_session);
    Ok(crate::space::state_value())
}

#[tauri::command]
pub async fn space_set_pin(
    space_id: String,
    pin: String,
    current_pin: Option<String>,
) -> Result<Value, String> {
    let _switch_guard = SPACE_SWITCH_LOCK.lock().await;
    tokio::task::spawn_blocking(move || {
        crate::space::set_pin(&space_id, &pin, current_pin.as_deref())
    })
    .await
    .map_err(|_| "保存空间密码任务异常".to_string())??;
    Ok(crate::space::state_value())
}

/* ───────────────────────── 线路（数据源） ───────────────────────── */

fn sort_line_items_by_health(items: &mut [Value]) {
    let snapshots = crate::line_health::snapshot_all();
    let rank: std::collections::HashMap<String, usize> = snapshots
        .into_iter()
        .enumerate()
        .map(|(idx, s)| (s.origin, idx))
        .collect();
    items.sort_by_key(|it| {
        it.get("url")
            .and_then(Value::as_str)
            .and_then(|u| rank.get(u).copied())
            .unwrap_or(usize::MAX)
    });
}

fn build_line_state_payload() -> Value {
    let cur = base();
    let mut fixed_items = crate::lines::fixed_items();
    sort_line_items_by_health(&mut fixed_items);

    let mut mirror_items: Vec<Value> = crate::line_health::cached_mirrors(u64::MAX)
        .unwrap_or_default()
        .into_iter()
        .map(|u| {
            let host = url::Url::parse(&u)
                .ok()
                .and_then(|parsed| parsed.host_str().map(str::to_owned))
                .unwrap_or_default();
            json!({
                "url": u,
                "host": host,
                "health": crate::line_health::snapshot_for(&u),
            })
        })
        .collect();
    sort_line_items_by_health(&mut mirror_items);

    let all_health = crate::line_health::snapshot_all();
    let has_penalized = all_health
        .iter()
        .any(|h| h.penalty_level > 0 || h.consecutive_failures > 0);

    json!({
        "base": cur,
        "default": crate::space::active_base().unwrap_or_default(),
        "fixed": fixed_items,
        "mirrors": mirror_items,
        "health": all_health,
        "has_penalized": has_penalized,
        "offline_guarded": crate::line_health::is_offline_guarded(),
    })
}

/// 当前线路 + 按健康度排序的固定/缓存镜像线路与熔断快照。
#[tauri::command]
pub async fn line_state() -> Result<Value, String> {
    Ok(build_line_state_payload())
}

fn ensure_rest_pool_space() -> Result<(), String> {
    if !crate::source_profile::configured() {
        return Err("尚未导入数据源".to_string());
    }
    if !matches!(
        crate::space::current_provider(),
        Some(crate::source_profile::ProviderConfig::RestPool { .. })
    ) {
        return Err("当前标准内容空间不支持多线路切换或探测".to_string());
    }
    Ok(())
}

/// 手动切换线路：立即生效并原子落盘，跨站清空登录态并广播 `line:changed`。
#[tauri::command]
pub async fn line_set(state: State<'_, Api>, url: String) -> Result<String, String> {
    let _switch_guard = SPACE_SWITCH_LOCK.lock().await;
    ensure_rest_pool_space()?;
    let (previous, next) = crate::net::set_base_silent(&url)?;
    if previous != next {
        let had_session = state.session.token(&previous).is_some();
        state.session.clear();
        crate::net::emit_line_changed(&previous, &next, "manual", had_session);
    }
    Ok(next)
}

/// 智能换线重试（播放器/界面故障触发）：按健康分层 + EWMA 优选下一条线路，必要时单飞补拉镜像池。
#[tauri::command]
pub async fn line_failover(
    state: State<'_, Api>,
    failed_url: Option<String>,
    reason: Option<String>,
) -> Result<Value, String> {
    let request_space = crate::space::active_space_id();
    let request_epoch = current_space_epoch();
    ensure_rest_pool_space()?;
    let previous = base();
    let exclude = failed_url
        .as_deref()
        .and_then(crate::net::normalize_base)
        .unwrap_or_else(|| previous.clone());

    let mut candidates = crate::line_health::select_candidates(
        Some(&previous),
        crate::line_health::SelectionMode::All,
        &[exclude.as_str()],
        false,
    );
    let has_healthy = candidates.iter().any(|c| c.tier <= 1 && !c.is_fallback);
    if !has_healthy {
        let _ = crate::lines::ensure_mirrors_cached().await;
        candidates = crate::line_health::select_candidates(
            Some(&previous),
            crate::line_health::SelectionMode::All,
            &[exclude.as_str()],
            false,
        );
    }

    let best = candidates
        .into_iter()
        .next()
        .ok_or_else(|| "暂无其他可用备用线路".to_string())?;
    let _switch_guard = SPACE_SWITCH_LOCK.lock().await;
    if current_space_epoch() != request_epoch
        || crate::space::active_space_id() != request_space
        || base() != previous
    {
        return Err("当前空间或线路已切换，请重试".to_string());
    }
    ensure_rest_pool_space()?;
    let (prev, next) = crate::net::set_base_silent(&best.origin)?;
    let had_session = state.session.token(&prev).is_some();
    let changed = prev != next;
    let session_cleared = changed && had_session;
    if changed {
        state.session.clear();
        let reason_tag = reason.as_deref().unwrap_or("failover");
        crate::net::emit_line_changed(&prev, &next, reason_tag, session_cleared);
    }
    Ok(json!({
        "previous": prev,
        "next": next,
        "session_cleared": session_cleared,
        "fallback_mode": best.is_fallback,
        "health": crate::line_health::snapshot_for(&next),
    }))
}

/// 重置单条或全部线路的阶梯熔断状态，返回更新后的完整线路状态。
#[tauri::command]
pub async fn line_reset_health(url: Option<String>) -> Result<Value, String> {
    ensure_rest_pool_space()?;
    match url.as_deref() {
        Some(target) => {
            crate::line_health::reset_line(target);
        }
        None => {
            crate::line_health::reset_all();
        }
    }
    Ok(build_line_state_payload())
}

/// 从地址发布页抓镜像线路（只在用户点开「线路」或刷新时调用）；仅刷新 API 客户端池，不影响在播媒体流。
#[tauri::command]
pub async fn line_mirrors() -> Result<Value, String> {
    ensure_rest_pool_space()?;
    crate::net::refresh_client();
    crate::lines::mirrors().await
}

/// 可达性探测：同步更新 `line_health` 延迟与健康度；仅按需刷新 API 客户端池，不影响在播媒体流。
#[tauri::command]
pub async fn line_probe(urls: Vec<String>) -> Result<Value, String> {
    ensure_rest_pool_space()?;
    if urls.len() > 1 {
        crate::net::refresh_client();
    }
    Ok(crate::lines::probe(urls).await)
}

/* ───────────────────────── 更新检查 ───────────────────────── */

const REPO: &str = "Gingtin/GuoPlay";

fn ver_parts(v: &str) -> Vec<u64> {
    v.trim()
        .trim_start_matches(['v', 'V'])
        .split(['.', '-', '+'])
        .map(|s| s.trim().parse::<u64>().unwrap_or(0))
        .collect()
}

/// 只比较数字段：`v1.2.0` > `1.1.9`；解析不出的段按 0 处理。
fn is_newer(latest: &str, current: &str) -> bool {
    let (a, b) = (ver_parts(latest), ver_parts(current));
    for i in 0..a.len().max(b.len()) {
        let x = *a.get(i).unwrap_or(&0);
        let y = *b.get(i).unwrap_or(&0);
        if x != y {
            return x > y;
        }
    }
    false
}

/// 对比 GitHub Release 的 tag 与当前版本（未认证 60 次/小时/IP，够用）。
#[tauri::command]
pub async fn check_update() -> Result<Value, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    let resp = crate::net::get(
        &url,
        std::time::Duration::from_secs(12),
        Some("application/vnd.github+json"),
        None,
    )
    .await?;

    let status = resp.status();
    if status.as_u16() == 404 {
        // 还没发过 release
        return Ok(json!({
            "current": current, "latest": "", "has_update": false,
            "url": format!("https://github.com/{REPO}/releases"),
        }));
    }
    if !status.is_success() {
        return Err(format!("GitHub 返回 HTTP {status}"));
    }

    let text = crate::net::read_bounded_text(resp, 1024 * 1024).await?;
    let v: Value = serde_json::from_str(&text).map_err(|_| "更新接口返回了无效 JSON".to_string())?;
    let tag = v
        .get("tag_name")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let html = v
        .get("html_url")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("https://github.com/{REPO}/releases"));
    let notes = v.get("body").and_then(|x| x.as_str()).unwrap_or("");

    Ok(json!({
        "current": current,
        "latest": tag.trim_start_matches(['v', 'V']).to_string(),
        "tag": tag,
        "has_update": !tag.is_empty() && is_newer(&tag, &current),
        "url": html,
        "name": v.get("name").and_then(|x| x.as_str()).unwrap_or(""),
        "published_at": v.get("published_at").and_then(|x| x.as_str()).unwrap_or(""),
        "notes": notes.chars().take(800).collect::<String>(),
    }))
}

/// 用系统默认浏览器打开链接（只允许 http/https）。
#[tauri::command]
pub async fn open_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let target = crate::network_policy::parse_target(&url)?;
    // 固定使用默认处理器；不向前端暴露可指定程序的 opener 命令。
    app.opener()
        .open_url(target.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

/// 切换移动端屏幕方向（iOS 原生旋转屏幕方向：横屏 Landscape / 竖屏 Portrait）。
#[tauri::command]
pub async fn set_orientation(app: tauri::AppHandle, landscape: bool) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        let _ = app.run_on_main_thread(move || {
            request_ios_orientation(landscape);
        });
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, landscape);
    }
    Ok(())
}

#[cfg(target_os = "ios")]
fn request_ios_orientation(landscape: bool) {
    use std::ffi::{c_char, c_void};
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }
    unsafe {
        let msg0: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let msg0_usize: unsafe extern "C" fn(*mut c_void, *mut c_void) -> usize =
            std::mem::transmute(objc_msgSend as *const ());
        let msg1_usize: unsafe extern "C" fn(*mut c_void, *mut c_void, usize) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let msg2_ptr: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void, *mut c_void) =
            std::mem::transmute(objc_msgSend as *const ());
        let msg1_void: unsafe extern "C" fn(*mut c_void, *mut c_void) =
            std::mem::transmute(objc_msgSend as *const ());

        struct ObjcReleaseGuard {
            ptr: *mut c_void,
            sel_release: *mut c_void,
            msg1_void: unsafe extern "C" fn(*mut c_void, *mut c_void),
        }

        impl Drop for ObjcReleaseGuard {
            fn drop(&mut self) {
                if !self.ptr.is_null() {
                    (self.msg1_void)(self.ptr, self.sel_release);
                }
            }
        }

        // 1. iOS 16+ UIWindowScene.requestGeometryUpdateWithPreferences:errorHandler:
        // UIInterfaceOrientationMaskPortrait = 1 << 1 = 2
        // UIInterfaceOrientationMaskLandscapeRight = 1 << 3 = 8
        let mask: usize = if landscape { 8 } else { 2 };
        let prefs_cls = objc_getClass(b"UIWindowSceneGeometryPreferencesIOS\0".as_ptr() as *const c_char);
        let app_cls = objc_getClass(b"UIApplication\0".as_ptr() as *const c_char);
        if !prefs_cls.is_null() && !app_cls.is_null() {
            let sel_alloc = sel_registerName(b"alloc\0".as_ptr() as *const c_char);
            let sel_init = sel_registerName(b"initWithInterfaceOrientations:\0".as_ptr() as *const c_char);
            let sel_release = sel_registerName(b"release\0".as_ptr() as *const c_char);
            let raw_prefs = msg0(prefs_cls, sel_alloc);
            let prefs = if !raw_prefs.is_null() {
                msg1_usize(raw_prefs, sel_init, mask)
            } else {
                std::ptr::null_mut()
            };
            let _prefs_guard = ObjcReleaseGuard {
                ptr: prefs,
                sel_release,
                msg1_void,
            };

            let sel_shared = sel_registerName(b"sharedApplication\0".as_ptr() as *const c_char);
            let app = msg0(app_cls, sel_shared);
            if !app.is_null() && !prefs.is_null() {
                let sel_scenes = sel_registerName(b"connectedScenes\0".as_ptr() as *const c_char);
                let scenes_set = msg0(app, sel_scenes);
                if !scenes_set.is_null() {
                    let sel_all = sel_registerName(b"allObjects\0".as_ptr() as *const c_char);
                    let arr = msg0(scenes_set, sel_all);
                    if !arr.is_null() {
                        let sel_count = sel_registerName(b"count\0".as_ptr() as *const c_char);
                        let sel_at = sel_registerName(b"objectAtIndex:\0".as_ptr() as *const c_char);
                        let sel_req = sel_registerName(
                            b"requestGeometryUpdateWithPreferences:errorHandler:\0".as_ptr() as *const c_char,
                        );
                        let sel_responds = sel_registerName(b"respondsToSelector:\0".as_ptr() as *const c_char);
                        let msg_responds: unsafe extern "C" fn(
                            *mut c_void,
                            *mut c_void,
                            *mut c_void,
                        ) -> std::os::raw::c_schar = std::mem::transmute(objc_msgSend as *const ());
                        let count = msg0_usize(arr, sel_count);
                        let mut updated = false;
                        for i in 0..count {
                            let scene = msg1_usize(arr, sel_at, i);
                            if !scene.is_null() && msg_responds(scene, sel_responds, sel_req) != 0 {
                                msg2_ptr(scene, sel_req, prefs, std::ptr::null_mut());
                                updated = true;
                            }
                        }
                        if updated {
                            return;
                        }
                    }
                }
            }
        }

        // 2. Fallback (iOS < 16): UIDevice setValue:forKey:@"orientation" + attemptRotationToDeviceOrientation
        let dev_cls = objc_getClass(b"UIDevice\0".as_ptr() as *const c_char);
        let num_cls = objc_getClass(b"NSNumber\0".as_ptr() as *const c_char);
        let str_cls = objc_getClass(b"NSString\0".as_ptr() as *const c_char);
        let vc_cls = objc_getClass(b"UIViewController\0".as_ptr() as *const c_char);
        if !dev_cls.is_null() && !num_cls.is_null() && !str_cls.is_null() {
            let sel_cur = sel_registerName(b"currentDevice\0".as_ptr() as *const c_char);
            let dev = msg0(dev_cls, sel_cur);
            let sel_num = sel_registerName(b"numberWithInteger:\0".as_ptr() as *const c_char);
            let orient_val: usize = if landscape { 3 } else { 1 };
            let num = msg1_usize(num_cls, sel_num, orient_val);
            let sel_str = sel_registerName(b"stringWithUTF8String:\0".as_ptr() as *const c_char);
            let msg_str: unsafe extern "C" fn(*mut c_void, *mut c_void, *const c_char) -> *mut c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let key = msg_str(str_cls, sel_str, b"orientation\0".as_ptr() as *const c_char);
            if !dev.is_null() && !num.is_null() && !key.is_null() {
                let sel_set_val = sel_registerName(b"setValue:forKey:\0".as_ptr() as *const c_char);
                msg2_ptr(dev, sel_set_val, num, key);
            }
            if !vc_cls.is_null() {
                let sel_attempt = sel_registerName(b"attemptRotationToDeviceOrientation\0".as_ptr() as *const c_char);
                msg1_void(vc_cls, sel_attempt);
            }
        }
    }
}

/* ───────────────────────── 会话 ───────────────────────── */

#[tauri::command]
pub async fn app_boot(state: State<'_, Api>) -> Result<Value, String> {
    let origin = base();
    Ok(json!({
        "user": state.session.user(&origin),
        "logged_in": state.session.token(&origin).is_some(),
        "base": origin,
        "line_health": crate::line_health::snapshot_for(&origin),
        "strict_security": crate::network_policy::strict_security(),
        "cli_relaxed": crate::network_policy::cli_strict_override() == Some(false),
        "media_proxy": crate::media_proxy::info(),
        "source_profile": crate::space::state_value(),
    }))
}

/// 独立查询本地媒体代理配置（供前端容错重取，与 app_boot 共享只读内存状态）。
#[tauri::command]
pub async fn media_proxy_config() -> Result<Value, String> {
    Ok(json!(crate::media_proxy::info()))
}

/// 切换严格安全模式（关闭后回退到兼容清洗与网络守卫模式，立即生效并落盘）。
#[tauri::command]
pub async fn security_set(strict: bool) -> Result<bool, String> {
    crate::network_policy::set_strict_security(strict)?;
    crate::net::refresh_client();
    crate::playback_log::record(
        "security.mode_changed",
        json!({"strict": crate::network_policy::strict_security()}),
    );
    Ok(crate::network_policy::strict_security())
}

#[tauri::command]
pub async fn api_login(
    state: State<'_, Api>,
    username: String,
    password: String,
) -> Result<Value, String> {
    let origin = state.rest_pool_origin()?;
    let request_space = crate::space::active_space_id();
    let request_epoch = current_space_epoch();
    let data = edge(
        &origin,
        "POST",
        "/api/account/loginByPassword",
        Some(json!({ "username": username, "password": password })),
        None,
    )
    .await?;
    let token = data
        .get("token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "登录返回缺少 token".to_string())?
        .to_string();
    let user = data.get("user").cloned().unwrap_or(Value::Null);
    let _guard = SPACE_SWITCH_LOCK.lock().await;
    if current_space_epoch() != request_epoch
        || crate::space::active_space_id() != request_space
        || base() != origin
    {
        return Err("登录期间空间或线路已变化，请重新登录".into());
    }
    state.session.set(&origin, token, user.clone());
    Ok(json!({ "user": user }))
}

#[tauri::command]
pub async fn api_register(
    state: State<'_, Api>,
    username: String,
    password: String,
    email: String,
) -> Result<Value, String> {
    let origin = state.rest_pool_origin()?;
    let request_space = crate::space::active_space_id();
    let request_epoch = current_space_epoch();
    let mut body = json!({
        "username": username,
        "password": password,
        "confirm_password": password,
    });
    if !email.trim().is_empty() {
        body["email"] = json!(email);
    }
    let data = edge(
        &origin,
        "POST",
        "/api/account/registerByPassword",
        Some(body),
        None,
    )
    .await?;
    let token = data
        .get("token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "注册返回缺少 token".to_string())?
        .to_string();
    let user = data.get("user").cloned().unwrap_or(Value::Null);
    let _guard = SPACE_SWITCH_LOCK.lock().await;
    if current_space_epoch() != request_epoch
        || crate::space::active_space_id() != request_space
        || base() != origin
    {
        return Err("注册期间空间或线路已变化，请重新登录".into());
    }
    state.session.set(&origin, token, user.clone());
    Ok(json!({ "user": user }))
}

#[tauri::command]
pub async fn api_logout(state: State<'_, Api>) -> Result<Value, String> {
    let origin = state.rest_pool_origin()?;
    let request_space = crate::space::active_space_id();
    let request_epoch = current_space_epoch();
    let token = state.session.token(&origin);
    let _ = edge(
        &origin,
        "POST",
        "/api/account/logout",
        None,
        token.as_deref(),
    )
    .await;
    let _guard = SPACE_SWITCH_LOCK.lock().await;
    if current_space_epoch() == request_epoch
        && crate::space::active_space_id() == request_space
        && base() == origin
    {
        state.session.clear();
    }
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub async fn api_me(state: State<'_, Api>) -> Result<Value, String> {
    let origin = state.rest_pool_origin()?;
    let request_space = crate::space::active_space_id();
    let request_epoch = current_space_epoch();
    let token = state.session.token(&origin);
    let me = edge(&origin, "GET", "/api/account/me", None, token.as_deref()).await?;
    let _guard = SPACE_SWITCH_LOCK.lock().await;
    if current_space_epoch() != request_epoch
        || crate::space::active_space_id() != request_space
        || base() != origin
    {
        return Err("读取账号期间空间或线路已变化".into());
    }
    if let Some(token) = state.session.token(&origin) {
        state.session.set(&origin, token, me.clone());
    }
    Ok(me)
}

/* ───────────────────────── 列表 ───────────────────────── */

#[tauri::command]
pub async fn api_feed(state: State<'_, Api>, page: u32, size: u32) -> Result<Value, String> {
    crate::provider::active_provider(&state.session)?
        .feed(page, size)
        .await
}

#[tauri::command]
pub async fn api_category(
    state: State<'_, Api>,
    cate: String,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    crate::provider::active_provider(&state.session)?
        .category(&cate, page, size)
        .await
}

#[tauri::command]
pub async fn api_rank(state: State<'_, Api>, kind: String) -> Result<Value, String> {
    let kind = match kind.as_str() {
        "recommend" | "potential" => kind,
        _ => "hot".to_string(),
    };
    crate::provider::active_provider(&state.session)?
        .rank(&kind)
        .await
}

#[tauri::command]
pub async fn api_search(
    state: State<'_, Api>,
    q: String,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    crate::provider::active_provider(&state.session)?
        .search(&q, page, size)
        .await
}

#[tauri::command]
pub async fn api_posts(state: State<'_, Api>, page: u32, size: u32) -> Result<Value, String> {
    state
        .get(&format!("/api/posts?page={page}&size={size}"))
        .await
}

#[tauri::command]
pub async fn api_post(state: State<'_, Api>, id: i64) -> Result<Value, String> {
    state.get(&format!("/api/posts/{id}")).await
}

/* ───────────────────────── 详情 / 播放 ───────────────────────── */

#[tauri::command]
pub async fn api_video(state: State<'_, Api>, id: i64) -> Result<Value, String> {
    crate::provider::active_provider(&state.session)?
        .detail(id)
        .await
}

/// 新版播放接口返回 `streams.{main,hevc,preview}`，旧接口的 `video_url` 现在恒为空串。
/// 这里把新字段回填到 `video_url` / `video_url_hevc`，前端和自检继续按原字段取流。
/// 同时补齐 id 和 ep_num 字段，防止前端反序列化时出现字段缺失。
fn normalize_play_info(info: &mut Value, id: i64, ep: u32) {
    fn non_empty(v: Option<&Value>) -> Option<String> {
        v.and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    }
    let main = non_empty(info.get("streams").and_then(|s| s.get("main")))
        .or_else(|| non_empty(info.get("play_url")))
        .or_else(|| non_empty(info.get("hls_url")))
        .or_else(|| non_empty(info.get("url")))
        .or_else(|| non_empty(info.get("src")));
    let hevc = non_empty(info.get("streams").and_then(|s| s.get("hevc")));
    let preview = non_empty(info.get("streams").and_then(|s| s.get("preview")));
    let Some(obj) = info.as_object_mut() else { return };
    if let Some(url) = main.or(preview) {
        if non_empty(obj.get("video_url")).is_none() {
            obj.insert("video_url".into(), json!(url));
        }
    }
    if let Some(url) = hevc {
        if non_empty(obj.get("video_url_hevc")).is_none() {
            obj.insert("video_url_hevc".into(), json!(url));
        }
    }
    obj.entry("id").or_insert_with(|| json!(id));
    obj.entry("ep_num").or_insert_with(|| json!(ep));
}

pub(crate) fn has_play_url(info: &Value) -> bool {
    [
        info.get("video_url").and_then(Value::as_str),
        info.get("video_url_hevc").and_then(Value::as_str),
        info.get("play_url").and_then(Value::as_str),
        info.get("hls_url").and_then(Value::as_str),
        info.get("url").and_then(Value::as_str),
        info.get("src").and_then(Value::as_str),
        info.get("streams")
            .and_then(|streams| streams.get("main"))
            .and_then(Value::as_str),
        info.get("streams")
            .and_then(|streams| streams.get("hevc"))
            .and_then(Value::as_str),
    ]
    .into_iter()
    .flatten()
    .any(|url| !url.trim().is_empty())
}

#[tauri::command]
pub async fn api_play(state: State<'_, Api>, id: i64, ep: u32) -> Result<Value, String> {
    let mut info = crate::provider::active_provider(&state.session)?
        .play(id, ep)
        .await?;
    normalize_play_info(&mut info, id, ep);
    Ok(info)
}

/* ───────────────────────── 评论 / 互动 ───────────────────────── */

#[tauri::command]
pub async fn api_comments(
    state: State<'_, Api>,
    id: i64,
    ep: u32,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    state
        .get(&format!(
            "/api/videos/{id}/comments?ep={ep}&page={page}&size={size}"
        ))
        .await
}

#[tauri::command]
pub async fn api_comment_send(
    state: State<'_, Api>,
    id: i64,
    ep: u32,
    text: String,
    reply_id: Option<i64>,
) -> Result<Value, String> {
    let mut body = json!({ "text": text });
    let path = match reply_id {
        Some(rid) if rid > 0 => {
            body["reply_id"] = json!(rid);
            format!("/api/videos/{id}/comments")
        }
        _ => format!("/api/videos/{id}/comments?ep={ep}"),
    };
    state.authed("POST", &path, Some(body)).await
}

#[tauri::command]
pub async fn api_like(state: State<'_, Api>, id: i64, ep: u32, on: bool) -> Result<Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/videos/{id}/like?ep={ep}"), None)
        .await
}

#[tauri::command]
pub async fn api_collect(state: State<'_, Api>, id: i64, on: bool) -> Result<Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/videos/{id}/collect"), None)
        .await
}

#[tauri::command]
pub async fn api_follow(state: State<'_, Api>, uid: i64, on: bool) -> Result<Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/users/{uid}/follow"), None)
        .await
}

/* ───────────────────────── 本地缓存与预热 ───────────────────────── */

const PREWARM_COOLDOWN: Duration = Duration::from_secs(60);
type PrewarmRecentMap = HashMap<(String, i64, u32), Instant>;
static PREWARM_RECENT: Lazy<Mutex<PrewarmRecentMap>> = Lazy::new(|| Mutex::new(HashMap::new()));

fn should_prewarm_at(
    cache: &mut PrewarmRecentMap,
    origin: &str,
    id: i64,
    ep: u32,
    now: Instant,
) -> bool {
    if id <= 0 || ep == 0 {
        return false;
    }
    let key = (origin.to_string(), id, ep);
    if cache
        .get(&key)
        .is_some_and(|at| now.saturating_duration_since(*at) < PREWARM_COOLDOWN)
    {
        return false;
    }
    if cache.len() >= 64 {
        cache.retain(|_, at| now.saturating_duration_since(*at) < PREWARM_COOLDOWN);
        if cache.len() >= 64 {
            cache.clear();
        }
    }
    cache.insert(key, now);
    true
}

fn clear_prewarm_cache() {
    if let Ok(mut cache) = PREWARM_RECENT.lock() {
        cache.clear();
    }
}

/// 静默预热指定剧集播放列表与首片（60s 内同剧同集同空间自动去重，不阻塞 UI）。
#[tauri::command]
pub async fn prewarm_episode(state: State<'_, Api>, id: i64, ep: u32) -> Result<bool, String> {
    let Ok(prov) = crate::provider::active_provider(&state.session) else {
        return Ok(false);
    };
    let scope_key = format!("{}|{}", crate::space::active_space_id(), base());
    let accepted = {
        let Ok(mut cache) = PREWARM_RECENT.lock() else {
            return Ok(false);
        };
        should_prewarm_at(&mut cache, &scope_key, id, ep, Instant::now())
    };
    if !accepted {
        return Ok(false);
    }

    let captured_epoch = current_space_epoch();
    let proxy_base = crate::media_proxy::info().base;
    tauri::async_runtime::spawn(async move {
        let Ok(mut info) = prov.play(id, ep).await else {
            return;
        };
        if current_space_epoch() != captured_epoch {
            return;
        }
        normalize_play_info(&mut info, id, ep);
        let Some(url) = info
            .get("video_url")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        if url.to_ascii_lowercase().contains(".m3u8") {
            crate::media::prewarm_playlist_and_head(url, &proxy_base).await;
        }
    });
    Ok(true)
}

#[tauri::command]
pub async fn cache_stats(app: tauri::AppHandle) -> Result<Value, String> {
    let media_stats = crate::media::cache_stats();
    let log_bytes = app
        .path()
        .app_data_dir()
        .map(|dir| {
            crate::logging::debug_log_bytes(&dir)
                .saturating_add(crate::playback_log::log_bytes(&dir))
        })
        .unwrap_or(0);
    let img_bytes = media_stats["images"]["bytes"].as_u64().unwrap_or(0);
    let stream_bytes = media_stats["media"]["bytes"].as_u64().unwrap_or(0);
    Ok(json!({
        "images": media_stats["images"],
        "media": media_stats["media"],
        "logs": { "bytes": log_bytes },
        "total_bytes": img_bytes.saturating_add(stream_bytes).saturating_add(log_bytes),
    }))
}

#[tauri::command]
pub async fn cache_clear(app: tauri::AppHandle, scope: Option<String>) -> Result<(), String> {
    let normalized = scope.as_deref().unwrap_or("all").trim().to_ascii_lowercase();
    match normalized.as_str() {
        "" | "all" => {
            crate::media::clear_caches();
            if let Ok(dir) = app.path().app_data_dir() {
                crate::logging::clear_debug(&dir)?;
            }
            crate::playback_log::clear_logs()?;
        }
        "images" => crate::media::clear_image_caches(),
        "media" => crate::media::clear_stream_caches(),
        "logs" => {
            if let Ok(dir) = app.path().app_data_dir() {
                crate::logging::clear_debug(&dir)?;
            }
            crate::playback_log::clear_logs()?;
        }
        other => return Err(format!("未知清理范围: {other}")),
    }
    Ok(())
}

/* ───────────────────────── 吃瓜帖子互动 ───────────────────────── */

#[tauri::command]
pub async fn api_post_like(state: State<'_, Api>, id: i64, on: bool) -> Result<Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/posts/{id}/like"), None)
        .await
}

#[tauri::command]
pub async fn api_post_collect(state: State<'_, Api>, id: i64, on: bool) -> Result<Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/posts/{id}/collect"), None)
        .await
}

#[tauri::command]
pub async fn api_post_comments(
    state: State<'_, Api>,
    id: i64,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    state
        .get(&format!("/api/posts/{id}/comments?page={page}&size={size}"))
        .await
}
#[cfg(test)]
mod tests {
    use super::{has_play_url, is_newer, normalize_play_info, should_prewarm_at};
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::time::{Duration, Instant};

    #[test]
    fn new_playback_streams_fill_legacy_url_fields() {
        let mut info = json!({
            "video_url": "",
            "streams": {"main": "https://x/main.m3u8", "hevc": "https://x/hevc.m3u8", "preview": "https://x/p.m3u8"}
        });
        normalize_play_info(&mut info, 117, 3);
        assert_eq!(info["video_url"], "https://x/main.m3u8");
        assert_eq!(info["video_url_hevc"], "https://x/hevc.m3u8");
        assert_eq!(info["id"], 117);
        assert_eq!(info["ep_num"], 3);
        assert!(has_play_url(&info));
        assert!(has_play_url(&json!({
            "streams": {"main": "https://x/main.m3u8"}
        })));
    }

    #[test]
    fn existing_video_url_is_kept_and_empty_streams_stay_empty() {
        let mut keep = json!({"video_url": "https://old/a.m3u8", "streams": {"main": "https://x/main.m3u8"}});
        normalize_play_info(&mut keep, 42, 2);
        assert_eq!(keep["video_url"], "https://old/a.m3u8");
        assert_eq!(keep["id"], 42);
        assert_eq!(keep["ep_num"], 2);

        let mut empty = json!({"video_url": "", "streams": {"main": ""}});
        normalize_play_info(&mut empty, 99, 5);
        assert_eq!(empty["id"], 99);
        assert_eq!(empty["ep_num"], 5);
        assert!(!has_play_url(&empty));
        assert!(!has_play_url(&json!({"id": 1})));
    }

    #[test]
    fn frontend_cannot_bypass_url_policy_with_opener_commands() {
        let capability: Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        for permission in capability["permissions"].as_array().unwrap() {
            let name = permission
                .as_str()
                .or_else(|| permission["identifier"].as_str())
                .unwrap();
            assert!(
                !name.starts_with("opener:"),
                "frontend opener command exposed: {name}"
            );
        }
    }

    #[test]
    fn external_links_are_urls_not_shell_commands() {
        for raw in [
            "https://example.com/|calc.exe",
            "https://example.com/?a=1&b=2",
            "https://example.com/%25PATH%25",
            "https://example.com/%VAR%",
        ] {
            assert!(crate::network_policy::parse_target(raw).is_ok());
        }
        for raw in [
            "file:///etc/passwd",
            "mailto:user@example.com",
            "tel:123",
            "data:text/html,test",
            "javascript:alert(1)",
            "https://example.com/\0cmd",
            "https://user:password@example.com/",
        ] {
            assert!(crate::network_policy::parse_target(raw).is_err());
        }
    }

    #[test]
    fn category_path_segments_are_encoded() {
        assert_eq!(crate::provider::encode_category_path_segment("ai-duanju"), "ai-duanju");
        assert_eq!(
            crate::provider::encode_category_path_segment("../admin?a=1#frag"),
            "..%2Fadmin%3Fa%3D1%23frag"
        );
    }

    #[test]
    fn compares_versions() {
        assert!(is_newer("v1.0.2", "1.0.1"));
        assert!(is_newer("v1.1", "1.0.9"));
        assert!(is_newer("1.0.10", "1.0.9"));
        assert!(!is_newer("v1.0.1", "1.0.1"));
        assert!(!is_newer("v0.9.9", "1.0.1"));
        assert!(!is_newer("", "1.0.1"));
    }

    #[test]
    fn prewarm_dedup_respects_60s_cooldown_and_line_isolation() {
        let mut cache = HashMap::new();
        let t0 = Instant::now();
        assert!(!should_prewarm_at(&mut cache, "https://line-a.example", 0, 2, t0));
        assert!(!should_prewarm_at(&mut cache, "https://line-a.example", 42, 0, t0));

        assert!(should_prewarm_at(&mut cache, "https://line-a.example", 42, 2, t0));
        // 60s 内同一线路+剧+集必须去重
        assert!(!should_prewarm_at(
            &mut cache,
            "https://line-a.example",
            42,
            2,
            t0 + Duration::from_secs(59)
        ));
        // 换线路或换集不受影响
        assert!(should_prewarm_at(
            &mut cache,
            "https://line-b.example",
            42,
            2,
            t0 + Duration::from_secs(10)
        ));
        assert!(should_prewarm_at(
            &mut cache,
            "https://line-a.example",
            42,
            3,
            t0 + Duration::from_secs(10)
        ));
        // 超过 60s 冷却后允许再次预热
        assert!(should_prewarm_at(
            &mut cache,
            "https://line-a.example",
            42,
            2,
            t0 + Duration::from_secs(60)
        ));
    }
}
