//! 线路（数据源）：当前空间固定线路 + 地址发布页上的镜像线路。
//!
//! 上游只是域名在变，请求链路与数据模型完全一致，所以「切线路」等价于换 `net::base()`。
//! 发布页地址和初始线路只来自外部 source-profile.json。

use crate::line_health::{self, FailureCategory, MIRRORS_CACHE_TTL_MS};
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::{Duration, Instant};

/// 镜像列表上限（子域 × 域名是笛卡尔积，界面只展示这么多）
const MIRROR_MAX: usize = 60;
/// 单条线路探测超时
const PROBE_TIMEOUT: Duration = Duration::from_secs(8);

static MIRROR_FETCH_LOCK: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));

pub fn fixed_items() -> Vec<Value> {
    crate::space::line_bases()
        .into_iter()
        .enumerate()
        .map(|(index, url)| {
            let host = url::Url::parse(&url)
                .ok()
                .and_then(|u| u.host_str().map(str::to_owned))
                .unwrap_or_default();
            json!({
                "name": format!("线路 {}", index + 1),
                "url": url,
                "host": host,
                "health": line_health::snapshot_for(&url),
            })
        })
        .collect()
}

/// 规整并去重镜像地址：仅保留通过 `normalize_base` 校验的纯 HTTPS origin，且剔除固定线路。
pub(crate) fn normalize_and_dedup_mirrors(raw_urls: &[String]) -> Vec<String> {
    let fixed_set: HashSet<String> = crate::space::line_bases().into_iter().collect();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in raw_urls {
        if out.len() >= MIRROR_MAX {
            break;
        }
        if let Some(norm) = crate::net::normalize_base(raw) {
            if !fixed_set.contains(&norm) && seen.insert(norm.clone()) {
                out.push(norm);
            }
        }
    }
    out
}

/// 拉地址发布页 → 解析 publish.js → 拼出镜像地址，经 `normalize_base` 去重后写入健康缓存。
pub async fn mirrors() -> Result<Value, String> {
    let Some(publish_page) = crate::space::publish_page() else {
        return Ok(json!({ "source": "", "script": "", "items": [] }));
    };
    let captured_epoch = crate::api::current_space_epoch();
    let store = line_health::active();
    let strict = crate::network_policy::strict_security();
    let html = get_text(&publish_page, None).await?;
    let js_rel = script_src(&html).unwrap_or_else(|| "publish.js".to_string());
    let js_url = resolve_publish_script_url(&publish_page, &js_rel, strict)?;
    let expected_origin = if strict {
        url::Url::parse(&publish_page)
            .ok()
            .map(|u| u.origin().ascii_serialization())
    } else {
        None
    };
    let js = get_text(&js_url, expected_origin.as_deref()).await?;

    let domains = {
        let primary = extract_js_domain_array(&js, &["urls"]);
        if primary.is_empty() {
            extract_js_domain_array(&html, &["urls"])
        } else {
            primary
        }
    };
    let subs = {
        let primary = extract_js_domain_array(&js, &["subdomains"]);
        if primary.is_empty() {
            extract_js_domain_array(&html, &["subdomains"])
        } else {
            primary
        }
    };
    if domains.is_empty() {
        return Err("地址发布页格式有变化：没找到镜像域名".to_string());
    }

    let mut raw_candidates: Vec<String> = Vec::new();
    let mut seen_host = HashSet::new();
    'outer: for domain in domains {
        let domain = domain
            .trim()
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .trim_end_matches('/')
            .to_string();
        if domain.is_empty() {
            continue;
        }
        let hosts: Vec<String> = if subs.is_empty() {
            vec![domain.clone()]
        } else {
            subs.iter()
                .map(|s| s.trim().trim_matches('.'))
                .filter(|s| !s.is_empty())
                .map(|s| format!("{s}.{domain}"))
                .collect()
        };
        for host in hosts {
            if !seen_host.insert(host.clone()) {
                continue;
            }
            raw_candidates.push(format!("https://{host}"));
            if raw_candidates.len() >= MIRROR_MAX * 2 {
                break 'outer;
            }
        }
    }

    let normalized = normalize_and_dedup_mirrors(&raw_candidates);
    if normalized.is_empty() {
        return Err("地址发布页里没有可用的镜像地址".to_string());
    }

    if crate::api::current_space_epoch() != captured_epoch
        || !std::sync::Arc::ptr_eq(&line_health::active(), &store)
    {
        return Err("空间已切换，已放弃写入旧空间镜像缓存".to_string());
    }

    let registered = line_health::register_mirrors(&normalized);
    let items: Vec<Value> = registered
        .iter()
        .map(|u| {
            let host = url::Url::parse(u)
                .ok()
                .and_then(|parsed| parsed.host_str().map(str::to_owned))
                .unwrap_or_default();
            json!({
                "url": u,
                "host": host,
                "health": line_health::snapshot_for(u),
            })
        })
        .collect();

    Ok(json!({ "source": publish_page, "script": js_url, "items": items }))
}

/// 10 分钟节流 + 单飞（single-flight）镜像缓存供给：供自动容灾与换线重试使用，避免发布页故障反复阻塞。
pub async fn ensure_mirrors_cached() -> Vec<String> {
    let store = line_health::active();
    let captured_epoch = crate::api::current_space_epoch();
    let now_ms = line_health::now_ms();
    if let Some(items) = store.cached_mirrors_at(MIRRORS_CACHE_TTL_MS, now_ms) {
        return items;
    }
    let _guard = MIRROR_FETCH_LOCK.lock().await;
    if crate::api::current_space_epoch() != captured_epoch
        || !std::sync::Arc::ptr_eq(&line_health::active(), &store)
    {
        return Vec::new();
    }
    let now_ms = line_health::now_ms();
    if let Some(items) = store.cached_mirrors_at(MIRRORS_CACHE_TTL_MS, now_ms) {
        return items;
    }
    if !line_health::should_refresh_mirrors() {
        return store.cached_mirrors_at(u64::MAX, now_ms).unwrap_or_default();
    }
    let _ = mirrors().await;
    if crate::api::current_space_epoch() != captured_epoch {
        return Vec::new();
    }
    store
        .cached_mirrors_at(u64::MAX, line_health::now_ms())
        .unwrap_or_default()
}

/// 可达性探测（并发 6 条一组）：识别质询页并将延迟/成败同步回写至 `line_health`。
const PROBE_MAX_URLS: usize = 64;
const MAX_PUBLISH_TEXT_BYTES: usize = 2 * 1024 * 1024;

pub async fn probe(urls: Vec<String>) -> Value {
    let store = line_health::active();
    let captured_epoch = crate::api::current_space_epoch();
    let bounded: Vec<String> = urls.into_iter().take(PROBE_MAX_URLS).collect();
    let mut out: Vec<Value> = Vec::new();
    for chunk in bounded.chunks(6) {
        let mut handles = Vec::new();
        for u in chunk {
            let u = u.clone();
            let store = store.clone();
            handles.push(tokio::spawn(
                async move { probe_one(u, store, captured_epoch).await },
            ));
        }
        for h in handles {
            if let Ok(v) = h.await {
                out.push(v);
            }
        }
    }
    json!(out)
}

async fn probe_one(
    url: String,
    store: std::sync::Arc<line_health::HealthStore>,
    captured_epoch: u64,
) -> Value {
    let Some(norm) = crate::net::normalize_base(&url) else {
        return json!({ "url": url, "ok": false, "ms": 0, "error": "线路地址无效" });
    };
    let target = format!("{norm}/api/videos?page=1&size=1");
    let started_ms = line_health::now_ms();
    let started = Instant::now();
    let res = crate::net::get(&target, PROBE_TIMEOUT, Some("application/json"), None).await;
    let ms = started.elapsed().as_millis() as u64;
    let same_epoch = crate::api::current_space_epoch() == captured_epoch
        && std::sync::Arc::ptr_eq(&line_health::active(), &store);
    match res {
        Ok(r) => {
            let status = r.status().as_u16();
            let cf_mitigated = r.headers().get("cf-mitigated").is_some();
            let ctype = r
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let body = crate::net::read_bounded_text(r, 512 * 1024)
                .await
                .unwrap_or_default();
            let clean_body = body.trim_start_matches('\u{feff}');
            let parsed_json = if ctype.to_ascii_lowercase().contains("json") {
                serde_json::from_str::<Value>(clean_body).ok()
            } else {
                None
            };
            let challenge = cf_mitigated
                || (parsed_json.is_none()
                    && (status == 403 || status == 503 || status < 400)
                    && crate::net::is_challenge_html(clean_body));
            let html_like = parsed_json.is_none() && crate::net::is_html_like(&ctype, clean_body);
            let parsed_ok = (200..300).contains(&status)
                && !challenge
                && !html_like
                && parsed_json
                    .or_else(|| serde_json::from_str::<Value>(clean_body).ok())
                    .and_then(|v| v.get("status").and_then(Value::as_i64))
                    == Some(1);

            if parsed_ok {
                if same_epoch {
                    line_health::record_success(&norm, ms.max(1) as f64);
                }
                json!({
                    "url": url,
                    "ok": true,
                    "status": status,
                    "ms": ms,
                    "health": store.snapshot_for_at(&norm, line_health::now_ms()),
                })
            } else {
                let (category, err_msg) = if challenge {
                    (
                        FailureCategory::ChallengeOrWaf,
                        format!("WAF/防刷挑战页 (HTTP {status})"),
                    )
                } else if matches!(status, 408 | 425 | 429 | 500..=599) {
                    (FailureCategory::UpstreamStatus, format!("HTTP {status}"))
                } else if status == 403 && html_like {
                    (FailureCategory::ChallengeOrWaf, "HTTP 403 WAF".to_string())
                } else if html_like || status == 200 {
                    (
                        FailureCategory::UnexpectedHtml,
                        format!("API 不可用或返回非预期内容 (HTTP {status})"),
                    )
                } else {
                    (FailureCategory::BusinessOrAuth, format!("HTTP {status}"))
                };
                if same_epoch {
                    line_health::record_failure(&norm, category, started_ms);
                }
                json!({
                    "url": url,
                    "ok": false,
                    "status": status,
                    "ms": ms,
                    "error": err_msg,
                    "health": store.snapshot_for_at(&norm, line_health::now_ms()),
                })
            }
        }
        Err(e) => {
            let cat = crate::net::classify_error_message(&e);
            if same_epoch {
                line_health::record_failure(&norm, cat, started_ms);
            }
            json!({
                "url": url,
                "ok": false,
                "ms": ms,
                "error": e,
                "health": store.snapshot_for_at(&norm, line_health::now_ms()),
            })
        }
    }
}

async fn get_text(url: &str, expected_origin: Option<&str>) -> Result<String, String> {
    let resp = crate::net::get(url, Duration::from_secs(12), None, None).await?;
    if let Some(origin) = expected_origin {
        if resp.url().origin().ascii_serialization() != origin {
            return Err("发布页脚本重定向到非同源地址".to_string());
        }
    }
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    crate::net::read_bounded_text(resp, MAX_PUBLISH_TEXT_BYTES).await
}

/// 从 HTML `<script>` 标签里挑出脚本地址（兼容单/双/无引号、大小写与 `&amp;`，优先 `publish*.js`）。
fn script_src(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let mut rest_idx = 0usize;
    let mut fallback: Option<String> = None;
    while let Some(rel) = lower[rest_idx..].find("<script") {
        let tag_start = rest_idx + rel;
        let after_name = tag_start + 7;
        if let Some(ch) = lower[after_name..].chars().next() {
            if !ch.is_ascii_whitespace() && ch != '>' && ch != '/' {
                rest_idx = after_name;
                continue;
            }
        }
        let Some(tag_end_rel) = html[after_name..].find('>') else {
            break;
        };
        let attrs = &html[after_name..after_name + tag_end_rel];
        let attrs_lower = &lower[after_name..after_name + tag_end_rel];
        if let Some(src) = extract_html_attr(attrs, attrs_lower, "src") {
            let decoded = src.replace("&amp;", "&").trim().to_string();
            if decoded.to_ascii_lowercase().contains(".js") {
                if decoded.to_ascii_lowercase().contains("publish") {
                    return Some(decoded);
                }
                if fallback.is_none() {
                    fallback = Some(decoded);
                }
            }
        }
        rest_idx = after_name + tag_end_rel + 1;
    }
    fallback
}

fn extract_html_attr<'a>(attrs: &'a str, attrs_lower: &str, name: &str) -> Option<&'a str> {
    let bytes = attrs_lower.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'=' && bytes[i] != b'>' {
            i += 1;
        }
        let key = &attrs_lower[start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            return None;
        }
        let val = match bytes[i] {
            b'"' | b'\'' => {
                let q = bytes[i];
                i += 1;
                let vs = i;
                while i < bytes.len() && bytes[i] != q {
                    i += 1;
                }
                let slice = &attrs[vs..i];
                if i < bytes.len() {
                    i += 1;
                }
                slice
            }
            _ => {
                let vs = i;
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                    i += 1;
                }
                &attrs[vs..i]
            }
        };
        if key == name {
            return Some(val);
        }
    }
    None
}

fn resolve_publish_script_url(
    publish_page: &str,
    rel: &str,
    strict: bool,
) -> Result<String, String> {
    let publish_url = url::Url::parse(publish_page).map_err(|_| "发布页地址无效".to_string())?;
    let js_url = crate::network_policy::redirect_target_with_mode(&publish_url, rel, strict)?;
    if publish_url.scheme() == "https" && js_url.scheme() != "https" {
        return Err("禁止 HTTPS 降级加载发布页脚本".to_string());
    }
    if strict && js_url.origin() != publish_url.origin() {
        return Err("发布页脚本不允许跨源加载".to_string());
    }
    Ok(js_url.to_string())
}

fn extract_js_domain_array(src: &str, names: &[&str]) -> Vec<String> {
    let clean = strip_js_comments(src);
    for name in names {
        for decl in [
            format!("var {name}"),
            format!("let {name}"),
            format!("const {name}"),
            format!("window.{name}"),
            (*name).to_string(),
        ] {
            let items = js_array_from_clean(&clean, &decl);
            if !items.is_empty() {
                return items;
            }
        }
    }
    Vec::new()
}

/// 取 JS 里 `var <name> = [ ... ]` 的字符串数组（兼容注释、转义 `\/` 与引号）。
#[cfg_attr(not(test), allow(dead_code))]
fn js_array(src: &str, decl: &str) -> Vec<String> {
    let clean = strip_js_comments(src);
    js_array_from_clean(&clean, decl)
}

fn js_array_from_clean(src: &str, decl: &str) -> Vec<String> {
    let mut search_from = 0usize;
    while let Some(rel) = src[search_from..].find(decl) {
        let at = search_from + rel;
        let after_decl = at + decl.len();
        search_from = after_decl;
        // 避免 `urls` 误匹配 `urlsBackup` 或 `myurls`
        if let Some(prev) = src[..at].chars().next_back() {
            if prev.is_ascii_alphanumeric() || prev == '_' || prev == '$' {
                continue;
            }
        }
        if let Some(next) = src[after_decl..].chars().next() {
            if next.is_ascii_alphanumeric() || next == '_' || next == '$' {
                continue;
            }
        }
        let rest = src[after_decl..].trim_start();
        let Some(after_eq) = rest.strip_prefix('=') else {
            continue;
        };
        let after_eq = after_eq.trim_start();
        if !after_eq.starts_with('[') {
            continue;
        }
        let Some(inner) = slice_bracket_body(after_eq) else {
            continue;
        };
        let items = parse_js_string_list(inner);
        if !items.is_empty() {
            return items;
        }
    }
    Vec::new()
}

fn slice_bracket_body(s: &str) -> Option<&str> {
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for (idx, c) in s.char_indices().skip(1) {
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == q {
                quote = None;
            }
        } else if c == '\'' || c == '"' {
            quote = Some(c);
        } else if c == ']' {
            return Some(&s[1..idx]);
        }
    }
    None
}

fn parse_js_string_list(body: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let flush = |cur: &mut String, out: &mut Vec<String>| {
        let item = cur
            .trim()
            .trim_matches(|c: char| c == '\'' || c == '"')
            .trim()
            .replace("\\/", "/");
        cur.clear();
        if !item.is_empty() {
            out.push(item);
        }
    };
    for c in body.chars() {
        if let Some(q) = quote {
            if escaped {
                if c == '/' {
                    cur.push('/');
                } else {
                    cur.push(c);
                }
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == q {
                quote = None;
            } else {
                cur.push(c);
            }
        } else if c == '\'' || c == '"' {
            quote = Some(c);
        } else if c == ',' {
            flush(&mut cur, &mut out);
        } else {
            cur.push(c);
        }
    }
    flush(&mut cur, &mut out);
    out
}

/// 去掉 `//` 行尾注释与 `/* ... */` 块注释（保留引号内 URL 中的 `//` 与转义字符）。
fn strip_js_comments(body: &str) -> String {
    let mut out = String::with_capacity(body.len());
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut chars = body.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some(q) => {
                out.push(c);
                if escaped {
                    escaped = false;
                } else if c == '\\' {
                    escaped = true;
                } else if c == q {
                    quote = None;
                }
            }
            None => {
                if c == '\'' || c == '"' {
                    quote = Some(c);
                    out.push(c);
                } else if c == '/' && chars.peek() == Some(&'/') {
                    for n in chars.by_ref() {
                        if n == '\n' {
                            out.push('\n');
                            break;
                        }
                    }
                } else if c == '/' && chars.peek() == Some(&'*') {
                    let _ = chars.next();
                    let mut prev = '\0';
                    for n in chars.by_ref() {
                        if prev == '*' && n == '/' {
                            break;
                        }
                        if n == '\n' {
                            out.push('\n');
                        }
                        prev = n;
                    }
                } else {
                    out.push(c);
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"
var subdomains = [
    'thu',  // 清华
    'pku',  // 北大
];
var urls=[
	'mirror.example/',
];
var otherUrls = [
	'https://publish.example',
];
var foreverUrls = [
	  'https://line-a.example',
	JumpPage,
	'https://line-b.example',
];
"#;

    #[test]
    fn parses_publish_js_arrays() {
        assert_eq!(js_array(SAMPLE, "var urls"), vec!["mirror.example/"]);
        assert_eq!(js_array(SAMPLE, "var subdomains"), vec!["thu", "pku"]);
        assert_eq!(
            js_array(SAMPLE, "var foreverUrls"),
            vec![
                "https://line-a.example",
                "JumpPage",
                "https://line-b.example"
            ]
        );
    }

    #[test]
    fn resolves_relative_script_and_blocks_downgrade_or_cross_origin() {
        assert_eq!(
            resolve_publish_script_url("https://publish.example/", "publish.js?20261103-2", true)
                .unwrap(),
            "https://publish.example/publish.js?20261103-2"
        );
        assert_eq!(
            resolve_publish_script_url("https://publish.example/", "/a/b.js", true).unwrap(),
            "https://publish.example/a/b.js"
        );
        assert!(resolve_publish_script_url(
            "https://publish.example/",
            "http://publish.example/publish.js",
            true
        )
        .is_err());
        assert!(resolve_publish_script_url(
            "https://publish.example/",
            "http://publish.example/publish.js",
            false
        )
        .is_err());
        assert!(resolve_publish_script_url(
            "https://publish.example/",
            "https://evil.example/publish.js",
            true
        )
        .is_err());
    }

    #[test]
    fn picks_script_src() {
        let html = r#"<link rel="stylesheet" href="publish.css?1" /><script type="text/javascript" src="publish.js?20261103-2"></script>"#;
        assert_eq!(script_src(html).as_deref(), Some("publish.js?20261103-2"));
    }

    #[test]
    fn mirrors_normalizes_dedups_and_caches() {
        let raw = vec![
            "https://fixed.example.com".to_string(),
            "http://insecure.example.com".to_string(), // 非 HTTPS 应被剔除
            "https://127.0.0.1".to_string(),           // 内网应被剔除
            "https://M1.EXAMPLE.COM:443/".to_string(),
            "https://m1.example.com".to_string(), // 重复项应去重
            "https://m2.example.com/path".to_string(), // 带路径无效
            "https://m3.example.com".to_string(),
        ];
        let cleaned = normalize_and_dedup_mirrors(&raw);
        assert_eq!(
            cleaned,
            vec![
                "https://fixed.example.com",
                "https://m1.example.com",
                "https://m3.example.com"
            ]
        );

        let store = crate::line_health::HealthStore::new();
        let registered = store.register_mirrors_at(&cleaned, 1_000_000);
        assert_eq!(registered, cleaned);
        assert_eq!(
            store.cached_mirrors_at(crate::line_health::MIRRORS_CACHE_TTL_MS, 1_005_000),
            Some(cleaned)
        );
    }

    /// 手动跑：`cargo test --lib -- --ignored lines::tests::mirrors_live -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：请求上游镜像列表，手动用 --ignored 运行"]
    async fn mirrors_live() {
        match mirrors().await {
            Ok(v) => println!("{}", serde_json::to_string_pretty(&v).expect("json")),
            Err(e) => panic!("mirrors failed: {e}"),
        }
    }

    /// 手动跑：`cargo test --lib -- --ignored lines::tests::probe_live -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：探测上游线路连通性，手动用 --ignored 运行"]
    async fn probe_live() {
        let urls = crate::space::line_bases();
        assert!(!urls.is_empty(), "先导入数据源配置再运行联网线路探测");
        println!(
            "{}",
            serde_json::to_string_pretty(&probe(urls).await).expect("json")
        );
    }

    #[test]
    fn parses_compat_publish_html_and_js_variants() {
        let html = r#"<html><img src="logo.js"><SCRIPT SRC='assets/publish.js?v=2&amp;t=9'></SCRIPT></html>"#;
        assert_eq!(
            script_src(html).as_deref(),
            Some("assets/publish.js?v=2&t=9")
        );
        let js = r#"
            // var urls = ["commented.example"];
            const urlsBackup = ["wrong.example"];
            /* block comment */
            const urls = [
                'https:\/\/mirror-a.example\/',
                "mirror-b.example",
            ];
            let subdomains = ["www", "m",];
        "#;
        assert_eq!(
            extract_js_domain_array(js, &["urls"]),
            vec!["https://mirror-a.example/", "mirror-b.example"]
        );
        assert_eq!(
            extract_js_domain_array(js, &["subdomains"]),
            vec!["www", "m"]
        );
    }
}
