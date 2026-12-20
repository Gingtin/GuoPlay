//! 本地内嵌 HTTP 媒体代理（`127.0.0.1:<随机空闲端口>`）。
//!
//! 将封面解密、m3u8 重写与流式分片/MP4 透传从 Tauri 自定义协议（`guoplay://`）
//! 迁移到真实本地 TCP HTTP/1.1 服务，支持真流式 Range 206 透传（根治 tauri#15472）
//! 与客户端断连即刻取消上游下载，同时通过 256-bit 启动 Token + Host + Origin
//! 四重 fail-closed 校验防止跨站与本机滥用。

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use bytes::Bytes;
use http::{header, HeaderValue, Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Empty, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::Serialize;
use std::convert::Infallible;
use std::net::TcpListener as StdTcpListener;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use subtle::ConstantTimeEq;

use crate::media::ProxyBody;

/// 向前端下发的本地媒体代理配置。
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct ProxyInfo {
    /// `"http"` 表示内嵌 `127.0.0.1:<port>` 代理，`"legacy"` 表示降级回 `guoplay://` 协议。
    pub mode: String,
    /// 代理源（例如 `http://127.0.0.1:54321` 或 `http://guoplay.localhost`）。
    pub origin: String,
    /// 含 Token 路径前缀的媒体基址（例如 `http://127.0.0.1:54321/<token>`）。
    pub base: String,
}

struct ProxyRuntime {
    port: Option<u16>,
    token: Option<String>,
    info: ProxyInfo,
    listener: Mutex<Option<StdTcpListener>>,
}

static RUNTIME: OnceLock<ProxyRuntime> = OnceLock::new();

#[cfg(test)]
static TEST_SELF_PORTS: once_cell::sync::Lazy<Mutex<Vec<u16>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(Vec::new()));

#[cfg(test)]
static TEST_REDACT_TOKENS: once_cell::sync::Lazy<Mutex<Vec<String>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(Vec::new()));

fn legacy_info() -> ProxyInfo {
    ProxyInfo {
        mode: "legacy".to_string(),
        origin: crate::media::LOCAL_ORIGIN.to_string(),
        base: crate::media::LOCAL_ORIGIN.to_string(),
    }
}

fn generate_token() -> Result<String, String> {
    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw).map_err(|e| format!("CSPRNG failed: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(raw))
}

fn force_legacy_mode() -> bool {
    std::env::var("GUOPLAY_LEGACY_MEDIA")
        .ok()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

/// 在 Tauri 启动前同步绑定 `127.0.0.1:0` 并生成 256-bit 一次性启动 Token。
///
/// 若 `GUOPLAY_LEGACY_MEDIA=1` 或极端设备禁止绑定 loopback，自动降级为 `legacy` (`guoplay://`) 模式。
pub fn bind_and_init() -> ProxyInfo {
    let runtime = RUNTIME.get_or_init(|| {
        if force_legacy_mode() {
            return ProxyRuntime {
                port: None,
                token: None,
                info: legacy_info(),
                listener: Mutex::new(None),
            };
        }
        match init_http_runtime() {
            Ok(rt) => rt,
            Err(err) => {
                eprintln!("[media_proxy] bind failed, falling back to legacy guoplay:// protocol: {err}");
                ProxyRuntime {
                    port: None,
                    token: None,
                    info: legacy_info(),
                    listener: Mutex::new(None),
                }
            }
        }
    });
    runtime.info.clone()
}

fn init_http_runtime() -> Result<ProxyRuntime, String> {
    let listener = StdTcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("TcpListener::bind(127.0.0.1:0) failed: {e}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("set_nonblocking failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {e}"))?
        .port();
    let token = generate_token()?;
    let origin = format!("http://127.0.0.1:{port}");
    let base = format!("{origin}/{token}");
    Ok(ProxyRuntime {
        port: Some(port),
        token: Some(token),
        info: ProxyInfo {
            mode: "http".to_string(),
            origin,
            base,
        },
        listener: Mutex::new(Some(listener)),
    })
}

/// 读取当前媒体代理配置（供 `app_boot` / `media_proxy_config` 下发前端）。
pub fn info() -> ProxyInfo {
    RUNTIME
        .get()
        .map(|rt| rt.info.clone())
        .unwrap_or_else(legacy_info)
}

/// 返回当前绑定的本地代理端口；降级模式或未初始化时返回 `None`。
pub fn self_port() -> Option<u16> {
    RUNTIME.get().and_then(|rt| rt.port)
}

/// 判断指定端口是否属于当前进程的本地媒体代理（含测试期并发隔离端口集合）。
pub(crate) fn is_self_port(port: u16) -> bool {
    #[cfg(test)]
    {
        self_port() == Some(port)
            || TEST_SELF_PORTS.lock().is_ok_and(|ports| ports.contains(&port))
    }
    #[cfg(not(test))]
    {
        self_port() == Some(port)
    }
}

/// 将任意日志文本中可能意外混入的当前启动 Token 替换为 `[redacted-token]`。
pub fn redact_token(text: &str) -> String {
    let mut out = text.to_string();
    if let Some(tok) = RUNTIME.get().and_then(|rt| rt.token.as_deref()) {
        if !tok.is_empty() && out.contains(tok) {
            out = out.replace(tok, "[redacted-token]");
        }
    }
    #[cfg(test)]
    {
        if let Ok(guard) = TEST_REDACT_TOKENS.lock() {
            for tok in guard.iter() {
                if !tok.is_empty() && out.contains(tok.as_str()) {
                    out = out.replace(tok.as_str(), "[redacted-token]");
                }
            }
        }
    }
    out
}

/// 在 Tauri `.setup()` 中启动内嵌 hyper HTTP/1.1 监听循环。
pub fn spawn_server() {
    let Some(runtime) = RUNTIME.get() else {
        return;
    };
    let Some(port) = runtime.port else {
        return;
    };
    let Some(token) = runtime.token.clone() else {
        return;
    };
    let base = runtime.info.base.clone();
    let std_listener = runtime
        .listener
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    let Some(std_listener) = std_listener else {
        return;
    };

    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(std_listener) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("[media_proxy] failed to convert TcpListener to tokio: {e}");
                return;
            }
        };
        run_accept_loop(listener, port, token, base).await;
    });
}

const MAX_PROXY_CONNECTIONS: usize = 128;

async fn run_accept_loop(
    listener: tokio::net::TcpListener,
    port: u16,
    token: String,
    base: String,
) {
    run_accept_loop_with_limit(listener, port, token, base, MAX_PROXY_CONNECTIONS).await;
}

async fn run_accept_loop_with_limit(
    listener: tokio::net::TcpListener,
    port: u16,
    token: String,
    base: String,
    max_connections: usize,
) {
    let conn_limit = std::sync::Arc::new(tokio::sync::Semaphore::new(max_connections));
    let reject_limit = std::sync::Arc::new(tokio::sync::Semaphore::new(max_connections.clamp(1, 16)));
    loop {
        match listener.accept().await {
            Ok((stream, _addr)) => {
                let permit = match conn_limit.clone().try_acquire_owned() {
                    Ok(permit) => permit,
                    Err(tokio::sync::TryAcquireError::NoPermits) => {
                        let Ok(reject_permit) = reject_limit.clone().try_acquire_owned() else {
                            drop(stream);
                            continue;
                        };
                        tokio::spawn(async move {
                            let _reject_permit = reject_permit;
                            use tokio::io::AsyncWriteExt;
                            let mut stream = stream;
                            let _ = tokio::time::timeout(
                                Duration::from_secs(2),
                                stream.write_all(
                                    b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                                ),
                            )
                            .await;
                            let _ = stream.shutdown().await;
                        });
                        continue;
                    }
                    Err(tokio::sync::TryAcquireError::Closed) => break,
                };
                let _ = stream.set_nodelay(true);
                let token = token.clone();
                let base = base.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let io = TokioIo::new(stream);
                    let service = service_fn(move |req: Request<Incoming>| {
                        let token = token.clone();
                        let base = base.clone();
                        async move {
                            Ok::<_, Infallible>(
                                handle_http_request(req, port, &token, &base).await,
                            )
                        }
                    });
                    // 仅限制请求头读取超时（header_read_timeout），不对整条连接施加密闭总时长硬超时，
                    // 避免长视频 MP4 Range 流式传输或 keep-alive 复用在 60s 整点被强制拦腰截断。
                    let _ = http1::Builder::new()
                        .timer(TokioTimer::new())
                        .keep_alive(true)
                        .header_read_timeout(Duration::from_secs(10))
                        .serve_connection(io, service)
                        .await;
                });
            }
            Err(_) => {
                // 瞬态错误（如 EMFILE / ECONNABORTED）：短暂退避后继续监听，绝不退出循环。
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }
}

/// 恒定时间比对启动 Token，避免侧信道时序泄露。
pub(crate) fn verify_token_ct(candidate: &str, expected: &str) -> bool {
    if candidate.is_empty() || candidate.len() != expected.len() {
        return false;
    }
    bool::from(candidate.as_bytes().ct_eq(expected.as_bytes()))
}

/// 严格校验 `Host` 头必须精确等于 `127.0.0.1:<port>`，阻断 DNS Rebinding。
pub(crate) fn verify_host(host: Option<&str>, expected_port: u16) -> bool {
    let Some(host) = host else {
        return false;
    };
    let expected = format!("127.0.0.1:{expected_port}");
    host.trim().eq_ignore_ascii_case(&expected)
}

fn parse_token_and_route(path: &str) -> Option<(&str, &str)> {
    let rest = path.strip_prefix('/')?;
    let (token, tail) = rest.split_once('/')?;
    let route = match tail {
        "img" => "/img",
        "hls" => "/hls",
        "seg" => "/seg",
        _ => return None,
    };
    Some((token, route))
}

fn plain_response(status: StatusCode, msg: &'static [u8]) -> Response<ProxyBody> {
    let body: ProxyBody = Full::new(Bytes::from_static(msg))
        .map_err(|never| match never {})
        .boxed_unsync();
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CONTENT_LENGTH, msg.len().to_string())
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap_or_else(|_| {
            Response::new(Empty::new().map_err(|never| match never {}).boxed_unsync())
        })
}

fn close_plain_response(status: StatusCode, msg: &'static [u8]) -> Response<ProxyBody> {
    let mut resp = plain_response(status, msg);
    resp.headers_mut()
        .insert(header::CONNECTION, HeaderValue::from_static("close"));
    apply_security_and_cors_headers(&mut resp, None);
    resp
}

fn apply_security_and_cors_headers(
    resp: &mut Response<ProxyBody>,
    verified_origin: Option<&str>,
) {
    let headers = resp.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("cross-origin"),
    );
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("Content-Length, Content-Type, Accept-Ranges, Content-Range"),
    );
    // 严格 CORS：仅对通过白名单的 Origin 精确反射，无 Origin 头绝不回退到 `*`。
    if let Some(origin) = verified_origin {
        if let Ok(val) = HeaderValue::from_str(origin) {
            headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
            headers.insert(header::VARY, HeaderValue::from_static("Origin"));
        }
    }
}

async fn handle_http_request<B>(
    req: Request<B>,
    expected_port: u16,
    expected_token: &str,
    base_prefix: &str,
) -> Response<ProxyBody> {
    let method = req.method().clone();
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let request_origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    // 1) Host 精确校验：阻断 DNS Rebinding
    if !verify_host(host.as_deref(), expected_port) {
        return close_plain_response(StatusCode::FORBIDDEN, b"host denied");
    }

    // 2) 仅允许 GET / HEAD / OPTIONS
    if !matches!(method, Method::GET | Method::HEAD | Method::OPTIONS) {
        let mut resp = close_plain_response(StatusCode::METHOD_NOT_ALLOWED, b"method not allowed");
        resp.headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("GET, HEAD, OPTIONS"));
        return resp;
    }

    // 3) 路径首段 Token 恒定时间校验（在解析任何 query 前 fail-closed）
    let uri = req.uri();
    let Some((candidate_token, route)) = parse_token_and_route(uri.path()) else {
        return close_plain_response(StatusCode::FORBIDDEN, b"forbidden");
    };
    if !verify_token_ct(candidate_token, expected_token) {
        return close_plain_response(StatusCode::FORBIDDEN, b"forbidden");
    }

    // 4) Origin 白名单校验（无条件执行，不随 strict_security 放宽）
    if let Some(origin) = request_origin.as_deref() {
        if !crate::allowed_frontend_origin(origin) {
            crate::playback_log::record(
                "security.origin_denied",
                serde_json::json!({ "origin_null": origin == "null" }),
            );
            return close_plain_response(StatusCode::FORBIDDEN, b"origin denied");
        }
    }
    let verified_origin = request_origin.as_deref();

    // 5) OPTIONS 预检响应（Range 等跨源请求）
    if method == Method::OPTIONS {
        let mut resp = Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(header::CONTENT_LENGTH, "0")
            .header(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                "GET, HEAD, OPTIONS",
            )
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range")
            .header(header::ACCESS_CONTROL_MAX_AGE, "600")
            .body(Empty::new().map_err(|never| match never {}).boxed_unsync())
            .unwrap_or_else(|_| {
                Response::new(Empty::new().map_err(|never| match never {}).boxed_unsync())
            });
        apply_security_and_cors_headers(&mut resp, verified_origin);
        return resp;
    }

    let query = uri.query().unwrap_or("");
    let range_header = req
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    if crate::playback_log::enabled() {
        let resource = query
            .split('&')
            .find_map(|kv| kv.strip_prefix("u="))
            .map(|raw| {
                percent_encoding::percent_decode_str(raw)
                    .decode_utf8_lossy()
                    .into_owned()
            })
            .map(|value| crate::playback_log::resource_id(&value));
        let route_label = match route {
            "/hls" => "playlist",
            "/seg" => "segment_or_key",
            "/img" => "image",
            _ => "unknown",
        };
        let range = range_header
            .as_deref()
            .filter(|v| v.len() <= 100 && v.bytes().all(|b| b.is_ascii_digit() || b"bytes=,- ".contains(&b)));
        let origin_kind = match verified_origin {
            None => "missing",
            Some("null") => "null",
            Some(_) => "app",
        };
        crate::playback_log::record(
            "protocol.request",
            serde_json::json!({
                "resource": resource,
                "route": route_label,
                "method": method.as_str(),
                "range": range,
                "origin_kind": origin_kind,
                "transport": "http_proxy",
            }),
        );
    }

    let is_head = method == Method::HEAD;
    let mut resp =
        crate::media::handle_http(route, query, base_prefix, range_header.as_deref(), is_head)
            .await;
    apply_security_and_cors_headers(&mut resp, verified_origin);
    resp
}

#[cfg(test)]
pub(crate) struct TestSelfPortGuard(u16);

#[cfg(test)]
impl Drop for TestSelfPortGuard {
    fn drop(&mut self) {
        if let Ok(mut ports) = TEST_SELF_PORTS.lock() {
            if let Some(pos) = ports.iter().position(|&p| p == self.0) {
                ports.remove(pos);
            }
        }
    }
}

#[cfg(test)]
pub(crate) fn guard_test_self_port(port: u16) -> TestSelfPortGuard {
    if let Ok(mut ports) = TEST_SELF_PORTS.lock() {
        ports.push(port);
    }
    TestSelfPortGuard(port)
}

#[cfg(test)]
pub(crate) struct TestRedactTokenGuard(String);

#[cfg(test)]
impl Drop for TestRedactTokenGuard {
    fn drop(&mut self) {
        if let Ok(mut tokens) = TEST_REDACT_TOKENS.lock() {
            if let Some(pos) = tokens.iter().position(|t| t == &self.0) {
                tokens.remove(pos);
            }
        }
    }
}

#[cfg(test)]
pub(crate) fn guard_test_redact_token(token: &str) -> TestRedactTokenGuard {
    let tok = token.to_string();
    if let Ok(mut tokens) = TEST_REDACT_TOKENS.lock() {
        tokens.push(tok.clone());
    }
    TestRedactTokenGuard(tok)
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use futures_util::stream;
    use http_body_util::StreamBody;
    use hyper::body::Frame;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn spawn_test_proxy(token: &str) -> (u16, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let base = format!("http://127.0.0.1:{port}/{token}");
        let tok = token.to_string();
        let handle = tokio::spawn(async move {
            run_accept_loop(listener, port, tok, base).await;
        });
        (port, handle)
    }

    async fn spawn_mock_upstream<F, Fut>(handler: F) -> (u16, tokio::task::JoinHandle<()>)
    where
        F: Fn(Request<Incoming>) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = Response<ProxyBody>> + Send + 'static,
    {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handler = Arc::new(handler);
        let handle = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let handler = handler.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req| {
                        let h = handler.clone();
                        async move { Ok::<_, Infallible>(h(req).await) }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });
        (port, handle)
    }

    #[test]
    fn token_and_host_verification_are_strict() {
        let tok = generate_token().unwrap();
        assert_eq!(tok.len(), 43);
        assert!(tok
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        assert!(verify_token_ct(&tok, &tok));
        assert!(!verify_token_ct("", &tok));
        assert!(!verify_token_ct(&tok[..42], &tok));
        let mut wrong = tok.clone().into_bytes();
        wrong[0] ^= 1;
        assert!(!verify_token_ct(std::str::from_utf8(&wrong).unwrap(), &tok));

        assert!(verify_host(Some("127.0.0.1:54321"), 54321));
        assert!(!verify_host(Some("127.0.0.1:54322"), 54321));
        assert!(!verify_host(Some("localhost:54321"), 54321));
        assert!(!verify_host(Some("evil.example:54321"), 54321));
        assert!(!verify_host(None, 54321));
    }

    #[tokio::test]
    async fn proxy_enforces_token_host_origin_cors_and_options() {
        let token = "test_token_0123456789abcdef0123456789abcdef";
        let (port, server) = spawn_test_proxy(token).await;
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 1) 错误 Token -> 403
        let r = client
            .get(format!("http://127.0.0.1:{port}/wrong-token/hls?u=https://example.com/a.m3u8"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403);
        assert!(r.headers().get("access-control-allow-origin").is_none());

        // 2) 非法 Host (DNS Rebinding) -> 403
        let mut raw = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        raw.write_all(
            format!("GET /{token}/hls?u=https://example.com/a.m3u8 HTTP/1.1\r\nHost: evil.example:{port}\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await
        .unwrap();
        let mut buf = Vec::new();
        raw.read_to_end(&mut buf).await.unwrap();
        let raw_text = String::from_utf8_lossy(&buf);
        assert!(raw_text.starts_with("HTTP/1.1 403"), "{raw_text}");

        // 3) 非法 Origin -> 403
        let r = client
            .get(format!("http://127.0.0.1:{port}/{token}/hls?u=https://example.com/a.m3u8"))
            .header("Origin", "https://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403);
        assert!(r.headers().get("access-control-allow-origin").is_none());

        // 4) 合法 Origin 的 OPTIONS 预检 -> 204 + 精确反射 ACAO + Range 允许
        let r = client
            .request(
                reqwest::Method::OPTIONS,
                format!("http://127.0.0.1:{port}/{token}/seg?u=https://example.com/a.ts"),
            )
            .header("Origin", "http://tauri.localhost")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 204);
        assert_eq!(
            r.headers().get("access-control-allow-origin").unwrap(),
            "http://tauri.localhost"
        );
        assert_eq!(r.headers().get("vary").unwrap(), "Origin");
        assert_eq!(
            r.headers().get("access-control-allow-headers").unwrap(),
            "Range"
        );
        assert_eq!(r.headers().get("x-content-type-options").unwrap(), "nosniff");
        assert_eq!(r.headers().get("referrer-policy").unwrap(), "no-referrer");
        assert_eq!(
            r.headers().get("cross-origin-resource-policy").unwrap(),
            "cross-origin"
        );

        // 5) 无 Origin 头的普通请求（如 <img>/<video>）不返回 ACAO: *
        let r = client
            .get(format!("http://127.0.0.1:{port}/{token}/hls"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 400); // missing u
        assert!(r.headers().get("access-control-allow-origin").is_none());

        // 6) 非法 HTTP 方法 -> 405 + Connection: close
        let r = client
            .post(format!("http://127.0.0.1:{port}/{token}/hls?u=https://example.com/a.m3u8"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 405);
        assert_eq!(r.headers().get("connection").unwrap(), "close");

        // 7) 403 拒绝响应也必须携带 Connection: close
        let r = client
            .get(format!("http://127.0.0.1:{port}/wrong_token/hls?u=https://example.com/a.m3u8"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403);
        assert_eq!(r.headers().get("connection").unwrap(), "close");

        server.abort();
    }

    #[tokio::test]
    async fn saturated_proxy_returns_503_with_connection_close() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let token = "sat_tok_0123456789abcdef0123456789abcdef0";
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let base = format!("http://127.0.0.1:{port}/{token}");
        let server = tokio::spawn(async move {
            run_accept_loop_with_limit(listener, port, token.to_string(), base, 1).await;
        });

        // 占用唯一的连接许可但不发完整请求
        let mut holder = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        holder.write_all(b"GET /").await.unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;

        // 第二条连接应立即收到 503 + Connection: close，而不被阻塞
        let mut second = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        let mut raw = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), second.read_to_end(&mut raw))
            .await
            .unwrap()
            .unwrap();
        let text = String::from_utf8_lossy(&raw);
        assert!(text.starts_with("HTTP/1.1 503 Service Unavailable"), "{text}");
        assert!(text.to_ascii_lowercase().contains("connection: close"), "{text}");

        drop(holder);
        server.abort();
    }

    #[tokio::test]
    async fn streaming_range_206_416_identity_encoding_and_disconnect_release_permit() {
        let _loopback_guard = crate::media::tests::GLOBAL_CACHE_TEST_LOCK.lock().await;
        let token = "stream_tok_0123456789abcdef0123456789abcdef";
        let (proxy_port, proxy_task) = spawn_test_proxy(token).await;
        let _self_guard = guard_test_self_port(proxy_port);

        let saw_identity = Arc::new(AtomicUsize::new(0));
        let saw_identity_clone = saw_identity.clone();
        let payload: Vec<u8> = (0..1024u32).map(|i| (i % 251) as u8).collect();
        let payload_arc = Arc::new(payload.clone());

        let (upstream_port, upstream_task) = spawn_mock_upstream(move |req| {
            let saw_identity = saw_identity_clone.clone();
            let payload_arc = payload_arc.clone();
            async move {
                if req
                    .headers()
                    .get(header::ACCEPT_ENCODING)
                    .and_then(|v| v.to_str().ok())
                    == Some("identity")
                {
                    saw_identity.fetch_add(1, Ordering::SeqCst);
                }
                let path = req.uri().path();
                if path == "/video.mp4" {
                    if let Some(range) = req.headers().get(header::RANGE).and_then(|v| v.to_str().ok())
                    {
                        if range == "bytes=100-199" {
                            let slice = Bytes::copy_from_slice(&payload_arc[100..=199]);
                            let body: ProxyBody = Full::new(slice)
                                .map_err(|never| match never {})
                                .boxed_unsync();
                            return Response::builder()
                                .status(StatusCode::PARTIAL_CONTENT)
                                .header(header::CONTENT_TYPE, "video/mp4")
                                .header(header::CONTENT_LENGTH, "100")
                                .header(header::CONTENT_RANGE, "bytes 100-199/1024")
                                .header(header::ACCEPT_RANGES, "bytes")
                                .body(body)
                                .unwrap();
                        }
                        if range == "bytes=9999-10000" {
                            return Response::builder()
                                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                                .header(header::CONTENT_RANGE, "bytes */1024")
                                .header(header::CONTENT_LENGTH, "0")
                                .body(Empty::new().map_err(|never| match never {}).boxed_unsync())
                                .unwrap();
                        }
                    }
                    let body: ProxyBody = Full::new(Bytes::copy_from_slice(&payload_arc))
                        .map_err(|never| match never {})
                        .boxed_unsync();
                    return Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, "video/mp4")
                        .header(header::CONTENT_LENGTH, "1024")
                        .header(header::ACCEPT_RANGES, "bytes")
                        .body(body)
                        .unwrap();
                }
                if path == "/slow-stream.bin" {
                    // 无限慢流：用于验证客户端提前断连后 Semaphore 许可立刻释放
                    let s = stream::unfold(0usize, |n| async move {
                        if n > 0 {
                            tokio::time::sleep(Duration::from_millis(40)).await;
                        }
                        Some((Ok::<_, std::io::Error>(Frame::data(Bytes::from_static(b"chunk-data-12345"))), n + 1))
                    });
                    let body: ProxyBody = StreamBody::new(s).boxed_unsync();
                    return Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, "application/octet-stream")
                        .body(body)
                        .unwrap();
                }
                if path == "/hidden-playlist.bin" {
                    // 无 Content-Length 且 Content-Type 为 octet-stream 的 BOM 子清单：验证 Peek 首 chunk 识别并改写
                    let s = stream::iter([
                        Ok::<_, std::io::Error>(Frame::data(Bytes::from_static(b"\xef\xbb\xbf#EXT"))),
                        Ok::<_, std::io::Error>(Frame::data(Bytes::from_static(b"M3U\n#EXTINF:4,\npart1.ts\n"))),
                    ]);
                    let body: ProxyBody = StreamBody::new(s).boxed_unsync();
                    return Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, "application/octet-stream")
                        .body(body)
                        .unwrap();
                }
                plain_response(StatusCode::NOT_FOUND, b"not found")
            }
        })
        .await;

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let _upstream_guard = crate::network_policy::guard_test_upstream_port(upstream_port);

        // 1) Range 206 真流式透传 + Accept-Encoding: identity
        let target = format!("http://127.0.0.1:{upstream_port}/video.mp4");
        let encoded = percent_encoding::utf8_percent_encode(
            &target,
            percent_encoding::NON_ALPHANUMERIC,
        )
        .to_string();
        let resp = client
            .get(format!("http://127.0.0.1:{proxy_port}/{token}/seg?u={encoded}"))
            .header("Range", "bytes=100-199")
            .header("Origin", "tauri://localhost")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 206);
        assert_eq!(
            resp.headers().get("content-range").unwrap(),
            "bytes 100-199/1024"
        );
        assert_eq!(
            resp.headers().get("access-control-allow-origin").unwrap(),
            "tauri://localhost"
        );
        let body = resp.bytes().await.unwrap();
        assert_eq!(body.as_ref(), &payload[100..=199]);
        assert!(saw_identity.load(Ordering::SeqCst) >= 1);

        // 2) Range 416 透传
        let resp416 = client
            .get(format!("http://127.0.0.1:{proxy_port}/{token}/seg?u={encoded}"))
            .header("Range", "bytes=9999-10000")
            .send()
            .await
            .unwrap();
        assert_eq!(resp416.status(), 416);
        assert_eq!(resp416.headers().get("content-range").unwrap(), "bytes */1024");

        // 3) 自身回环 SSRF 拦截（即使 strict=false！）
        let self_target = format!("http://127.0.0.1:{proxy_port}/{token}/hls?u=https://example.com");
        let self_encoded = percent_encoding::utf8_percent_encode(
            &self_target,
            percent_encoding::NON_ALPHANUMERIC,
        )
        .to_string();
        let resp_ssrf = client
            .get(format!("http://127.0.0.1:{proxy_port}/{token}/seg?u={self_encoded}"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp_ssrf.status(), 502);
        let ssrf_text = resp_ssrf.text().await.unwrap();
        assert!(ssrf_text.contains("本地媒体代理自身端口"), "{ssrf_text}");

        // 4) 客户端读取首包后主动断连，验证 Semaphore 许可被释放归还
        let before_permits = crate::net::available_media_permits(
            crate::net::MediaLane::Stream,
            "127.0.0.1",
        );
        let slow_target = format!("http://127.0.0.1:{upstream_port}/slow-stream.bin");
        let slow_encoded = percent_encoding::utf8_percent_encode(
            &slow_target,
            percent_encoding::NON_ALPHANUMERIC,
        )
        .to_string();
        let mut slow_resp = client
            .get(format!("http://127.0.0.1:{proxy_port}/{token}/seg?u={slow_encoded}"))
            .send()
            .await
            .unwrap();
        assert_eq!(slow_resp.status(), 200);
        let first = slow_resp.chunk().await.unwrap().unwrap();
        assert!(!first.is_empty());
        // 丢弃客户端响应关闭 TCP 连接
        drop(slow_resp);

        let mut recovered = false;
        for _ in 0..30 {
            tokio::time::sleep(Duration::from_millis(40)).await;
            let cur = crate::net::available_media_permits(
                crate::net::MediaLane::Stream,
                "127.0.0.1",
            );
            if cur == before_permits {
                recovered = true;
                break;
            }
        }
        assert!(recovered, "Semaphore permit was not released after client disconnect");

        // 5) 未知长度隐藏子 m3u8（含 BOM、分 chunk 到达）：验证 Peek 识别并重写且透传 Token
        let pl_target = format!("http://127.0.0.1:{upstream_port}/hidden-playlist.bin");
        let pl_encoded = percent_encoding::utf8_percent_encode(
            &pl_target,
            percent_encoding::NON_ALPHANUMERIC,
        )
        .to_string();
        let pl_resp = client
            .get(format!("http://127.0.0.1:{proxy_port}/{token}/seg?u={pl_encoded}"))
            .send()
            .await
            .unwrap();
        assert_eq!(pl_resp.status(), 200);
        assert_eq!(
            pl_resp.headers().get("content-type").unwrap(),
            "application/vnd.apple.mpegurl"
        );
        let pl_text = pl_resp.text().await.unwrap();
        assert!(
            pl_text.contains(&format!("http://127.0.0.1:{proxy_port}/{token}/seg?u=")),
            "nested playlist missing token prefix: {pl_text}"
        );
        assert!(pl_text.contains("part1%2Ets"), "{pl_text}");

        proxy_task.abort();
        upstream_task.abort();
    }

    #[test]
    fn redact_token_masks_runtime_token() {
        let _guard = guard_test_redact_token("secret_tok_abc123");
        let out = redact_token("failed http://127.0.0.1:55555/secret_tok_abc123/seg?u=x");
        assert!(!out.contains("secret_tok_abc123"));
        assert!(out.contains("[redacted-token]"));
    }
}
