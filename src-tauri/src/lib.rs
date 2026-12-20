mod api;
mod line_health;
mod lines;
mod logging;
#[cfg(target_os = "macos")]
mod macos_titlebar;
mod media;
mod media_proxy;
mod net;
mod network_policy;
mod playback_log;
mod provider;
mod session;
mod source_profile;
mod space;

use api::Api;
use tauri::utils::config::{Csp, CspDirectiveSources};
use tauri::Manager;

#[cfg(target_os = "android")]
#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn Java_io_guoplay_app_MainActivity_nativeRefreshNetwork(
    _env: *mut std::ffi::c_void,
    _thiz: *mut std::ffi::c_void,
) {
    net::refresh_all_clients();
}

#[cfg(target_os = "android")]
#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn Java_io_guoplay_app_MainActivity_nativeTrimMediaCache(
    _env: *mut std::ffi::c_void,
    _thiz: *mut std::ffi::c_void,
) {
    media::clear_caches();
}

#[cfg(target_os = "android")]
#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn Java_io_guoplay_app_MainActivity_nativeMediaProxyPort(
    _env: *mut std::ffi::c_void,
    _thiz: *mut std::ffi::c_void,
) -> i32 {
    media_proxy::self_port().map(i32::from).unwrap_or(0)
}

fn allowed_dev_host(host: &str) -> bool {
    if matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]") {
        return true;
    }
    if let Some(configured) = option_env!("TAURI_DEV_HOST") {
        if host.eq_ignore_ascii_case(configured.trim()) {
            return true;
        }
    }
    std::env::var("TAURI_DEV_HOST")
        .ok()
        .is_some_and(|v| host.eq_ignore_ascii_case(v.trim()))
}

pub(crate) fn allowed_frontend_origin(origin: &str) -> bool {
    if matches!(
        origin,
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    ) {
        return true;
    }
    // 移动端开发可能使用 TAURI_DEV_HOST；严格模式下仅放行本机或显式配置的 TAURI_DEV_HOST。
    cfg!(debug_assertions)
        && url::Url::parse(origin).is_ok_and(|u| {
            u.scheme() == "http"
                && u.port() == Some(1420)
                && (!network_policy::strict_security()
                    || u.host_str().is_some_and(allowed_dev_host))
        })
}

fn should_allow_navigation(url: &url::Url, _strict: bool) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
        || (matches!(url.scheme(), "http" | "https")
            && allowed_frontend_origin(&url.origin().ascii_serialization()))
}

fn rewrite_csp_token(text: &str, port: Option<u16>) -> String {
    match port {
        Some(p) => text.replace("http://127.0.0.1:*", &format!("http://127.0.0.1:{p}")),
        None => text
            .replace(" http://127.0.0.1:*", "")
            .replace("http://127.0.0.1:* ", "")
            .replace("http://127.0.0.1:*", ""),
    }
}

/// 将静态 CSP 中的 `http://127.0.0.1:*` 在运行期精确收窄为当前随机绑定的端口，
/// 既规避旧版 WebKit 通配端口兼容差异，也遵循最小权限原则。
fn narrow_csp_for_proxy(csp: &mut Option<Csp>, port: Option<u16>) {
    let Some(policy) = csp.as_mut() else {
        return;
    };
    match policy {
        Csp::Policy(raw) => {
            *raw = rewrite_csp_token(raw, port);
        }
        Csp::DirectiveMap(map) => {
            for sources in map.values_mut() {
                match sources {
                    CspDirectiveSources::Inline(s) => {
                        *s = rewrite_csp_token(s, port);
                    }
                    CspDirectiveSources::List(list) => {
                        for item in list.iter_mut() {
                            *item = rewrite_csp_token(item, port);
                        }
                        list.retain(|s| !s.trim().is_empty());
                    }
                }
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _proxy_info = media_proxy::bind_and_init();
    let mut ctx = tauri::generate_context!();
    let proxy_port = media_proxy::self_port();
    narrow_csp_for_proxy(&mut ctx.config_mut().app.security.csp, proxy_port);
    narrow_csp_for_proxy(&mut ctx.config_mut().app.security.dev_csp, proxy_port);

    if let Err(err) = tauri::Builder::default()
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .manage(Api::new())
        .setup(|app| {
            let emit_handle = app.handle().clone();
            net::set_line_changed_hook(move |previous, base, reason, session_cleared| {
                use tauri::Emitter;
                let _ = emit_handle.emit(
                    "line:changed",
                    serde_json::json!({
                        "base": base,
                        "previous": previous,
                        "reason": reason,
                        "session_cleared": session_cleared,
                    }),
                );
            });
            if let Ok(dir) = app.path().app_data_dir() {
                let _ = std::fs::create_dir_all(&dir);
                // 上次选择的线路（设置 → 线路）与健康熔断表在启动时恢复
                net::bind_base(&dir);
                let cover_cache_base = app
                    .path()
                    .app_cache_dir()
                    .ok()
                    .unwrap_or_else(|| dir.clone());
                media::bind_cover_cache_dir(&cover_cache_base);
                crate::source_profile::bind(&dir);
                crate::space::bind(&dir);
                playback_log::bind(&dir);
                let state: tauri::State<Api> = app.state();
                state.bind_space_runtime()?;

                let current_base = net::base();
                let has_session = state.session.token(&current_base).is_some();
                if let Some(better) =
                    line_health::preferred_cold_start_base(&current_base, has_session)
                {
                    if let Ok((previous, next)) = net::set_base_silent(&better) {
                        if previous != next {
                            playback_log::record(
                                "line.cold_start_switch",
                                serde_json::json!({
                                    "previous_host": url::Url::parse(&previous).ok().and_then(|u| u.host_str().map(str::to_owned)),
                                    "line_host": url::Url::parse(&next).ok().and_then(|u| u.host_str().map(str::to_owned)),
                                }),
                            );
                        }
                    }
                }
            }
            media_proxy::spawn_server();
            // macOS 主窗口在此创建：先按系统红绿灯尺寸算出居中位置（见 macos_titlebar.rs）
            #[cfg(target_os = "macos")]
            macos_titlebar::create_main_window(app)?;
            Ok(())
        })
        .plugin(
            tauri::plugin::Builder::<_, ()>::new("navigation-guard")
                .on_navigation(|_webview, url| {
                    should_allow_navigation(url, network_policy::strict_security())
                })
                .build(),
        )
        .register_asynchronous_uri_scheme_protocol("guoplay", |_app, request, responder| {
            let request_origin = request
                .headers()
                .get("Origin")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            if playback_log::enabled() {
                let resource = url::form_urlencoded::parse(request.uri().query().unwrap_or("").as_bytes())
                    .find(|(key, _)| key == "u")
                    .map(|(_, value)| playback_log::resource_id(&value));
                let route = match request.uri().path() { "/hls" => "playlist", "/seg" => "segment_or_key", "/img" => "image", _ => "unknown" };
                let range = request.headers().get("Range").and_then(|v| v.to_str().ok())
                    .filter(|v| v.len() <= 100 && v.bytes().all(|b| b.is_ascii_digit() || b"bytes=,- ".contains(&b)));
                let origin_kind = match request_origin.as_deref() { None => "missing", Some("null") => "null", Some(origin) if allowed_frontend_origin(origin) => "app", _ => "other" };
                playback_log::record("protocol.request", serde_json::json!({"resource": resource, "route": route, "method": request.method().as_str(), "range": range, "origin_kind": origin_kind}));
            }
            if request_origin
                .as_deref()
                .is_some_and(|origin| !allowed_frontend_origin(origin))
            {
                playback_log::record("security.origin_denied", serde_json::json!({"origin_null": request_origin.as_deref() == Some("null")}));
                responder.respond(
                    tauri::http::Response::builder()
                        .status(403)
                        .body(b"origin denied".to_vec())
                        .unwrap_or_else(|_| {
                            tauri::http::Response::new(b"origin denied".to_vec())
                        }),
                );
                return;
            }
            let uri = request.uri().clone();
            let path = uri.path().to_string();
            let query = uri.query().unwrap_or("").to_string();
            let range_header = request
                .headers()
                .get("Range")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            // 自定义协议基址随平台不同，统一定义在 media::LOCAL_ORIGIN
            // （Windows/Android 是 http://<scheme>.localhost，macOS/iOS/Linux 是 <scheme>://localhost）。
            // 它同时是 m3u8 分片/key 改写用的前缀，必须与前端 src/api.ts 的 LOCAL 一致。
            tauri::async_runtime::spawn(async move {
                let mut resp = media::handle(&path, &query, media::LOCAL_ORIGIN, range_header.as_deref()).await;
                if let Some(origin) =
                    request_origin.and_then(|s| tauri::http::HeaderValue::from_str(&s).ok())
                {
                    resp.headers_mut()
                        .insert("Access-Control-Allow-Origin", origin);
                    resp.headers_mut()
                        .insert("Vary", tauri::http::HeaderValue::from_static("Origin"));
                }
                responder.respond(resp);
            });
        })
        .invoke_handler(tauri::generate_handler![
            api::app_boot,
            api::media_proxy_config,
            api::source_profile_state,
            api::source_profile_export,
            api::source_profile_import,
            api::space_switch,
            api::space_set_pin,
            playback_log::playback_log_status,
            playback_log::playback_log_set,
            playback_log::playback_log_write,
            playback_log::playback_log_read,
            api::security_set,
            api::debug_log,
            api::net_diag,
            api::line_state,
            api::line_set,
            api::line_mirrors,
            api::line_probe,
            api::line_failover,
            api::line_reset_health,
            api::check_update,
            api::open_url,
            api::set_orientation,
            api::api_login,
            api::api_register,
            api::api_logout,
            api::api_me,
            api::api_feed,
            api::api_category,
            api::api_rank,
            api::api_search,
            api::cache_stats,
            api::cache_clear,
            api::prewarm_episode,
            api::api_posts,
            api::api_post,
            api::api_post_like,
            api::api_post_collect,
            api::api_post_comments,
            api::api_video,
            api::api_play,
            api::api_comments,
            api::api_comment_send,
            api::api_like,
            api::api_collect,
            api::api_follow,
        ])
        .run(ctx)
    {
        eprintln!("error while running tauri application: {err}");
        #[cfg(not(mobile))]
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn narrow_csp_replaces_wildcard_with_exact_port_or_removes_on_legacy() {
        let mut csp = Some(Csp::Policy(
            "img-src 'self' http://127.0.0.1:* guoplay:; connect-src ipc: http://127.0.0.1:*".into(),
        ));
        narrow_csp_for_proxy(&mut csp, Some(51234));
        assert_eq!(
            match csp.as_ref().unwrap() {
                Csp::Policy(s) => s.as_str(),
                _ => "",
            },
            "img-src 'self' http://127.0.0.1:51234 guoplay:; connect-src ipc: http://127.0.0.1:51234"
        );

        let mut legacy = Some(Csp::Policy(
            "img-src 'self' http://127.0.0.1:* guoplay:".into(),
        ));
        narrow_csp_for_proxy(&mut legacy, None);
        assert_eq!(
            match legacy.as_ref().unwrap() {
                Csp::Policy(s) => s.as_str(),
                _ => "",
            },
            "img-src 'self' guoplay:"
        );
    }

    #[test]
    fn allowed_frontend_origin_rejects_null_and_external_origins() {
        assert!(!allowed_frontend_origin("null"));
        assert!(!allowed_frontend_origin(""));
        assert!(!allowed_frontend_origin("https://evil.example"));
        assert!(!allowed_frontend_origin("http://localhost:8080"));
        assert!(!allowed_frontend_origin("file://"));
        assert!(!allowed_frontend_origin("guoplay://localhost"));

        assert!(allowed_frontend_origin("tauri://localhost"));
        assert!(allowed_frontend_origin("http://tauri.localhost"));
        assert!(allowed_frontend_origin("https://tauri.localhost"));
        if cfg!(debug_assertions) {
            assert!(allowed_frontend_origin("http://127.0.0.1:1420"));
            assert!(allowed_frontend_origin("http://localhost:1420"));
        }
    }

    #[test]
    fn navigation_guard_enforces_strict_origin_and_blocks_dangerous_schemes() {
        for allowed in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/",
            "https://tauri.localhost/settings",
        ] {
            let parsed = url::Url::parse(allowed).expect("valid url");
            assert!(should_allow_navigation(&parsed, true), "must allow {allowed}");
        }

        for denied in [
            "https://evil.example/login",
            "http://127.0.0.1:8787/api",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "guoplay://localhost/hls?u=foo",
        ] {
            let parsed = url::Url::parse(denied).expect("valid url");
            assert!(!should_allow_navigation(&parsed, true), "must block {denied}");
        }

        // 兼容模式同样禁止主 WebView 跳转到外部、内部协议、代理或带凭据 URL。
        for denied_relaxed in [
            "https://example.org/",
            "http://127.0.0.1:51234/token/hls?u=foo",
            "http://guoplay.localhost/hls?u=foo",
            "http://ipc.localhost/",
            "https://user:pass@tauri.localhost/",
            "file:///C:/Windows/win.ini",
            "javascript:void(0)",
        ] {
            let parsed = url::Url::parse(denied_relaxed).expect("valid url");
            assert!(
                !should_allow_navigation(&parsed, false),
                "must block {denied_relaxed} in relaxed mode"
            );
        }
    }
}
