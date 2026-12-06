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
    let html = get_text(&publish_page).await?;
    let js_rel = script_src(&html).unwrap_or_else(|| "publish.js".to_string());
    let js_url = absolute(&publish_page, &js_rel);
    let js = get_text(&js_url).await?;

    let domains = js_array(&js, "var urls");
    let subs = js_array(&js, "var subdomains");
    if domains.is_empty() {
        return Err("地址发布页格式有变化：没找到镜像域名".to_string());
    }

    let mut raw_candidates: Vec<String> = Vec::new();
    let mut seen_host = HashSet::new();
    'outer: for domain in domains {
        let domain = domain.trim_end_matches('/').to_string();
        if domain.is_empty() {
            continue;
        }
        let hosts: Vec<String> = if subs.is_empty() {
            vec![domain.clone()]
        } else {
            subs.iter().map(|s| format!("{s}.{domain}")).collect()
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
    if let Some(items) = line_health::cached_mirrors(MIRRORS_CACHE_TTL_MS) {
        return items;
    }
    let _guard = MIRROR_FETCH_LOCK.lock().await;
    if let Some(items) = line_health::cached_mirrors(MIRRORS_CACHE_TTL_MS) {
        return items;
    }
    if !line_health::should_refresh_mirrors() {
        return line_health::cached_mirrors(u64::MAX).unwrap_or_default();
    }
    let _ = mirrors().await;
    line_health::cached_mirrors(u64::MAX).unwrap_or_default()
}

/// 可达性探测（并发 6 条一组）：识别质询页并将延迟/成败同步回写至 `line_health`。
const PROBE_MAX_URLS: usize = 64;
const MAX_PUBLISH_TEXT_BYTES: usize = 2 * 1024 * 1024;

pub async fn probe(urls: Vec<String>) -> Value {
    let bounded: Vec<String> = urls.into_iter().take(PROBE_MAX_URLS).collect();
    let mut out: Vec<Value> = Vec::new();
    for chunk in bounded.chunks(6) {
        let mut handles = Vec::new();
        for u in chunk {
            let u = u.clone();
            handles.push(tokio::spawn(async move { probe_one(u).await }));
        }
        for h in handles {
            if let Ok(v) = h.await {
                out.push(v);
            }
        }
    }
    json!(out)
}

async fn probe_one(url: String) -> Value {
    let Some(norm) = crate::net::normalize_base(&url) else {
        return json!({ "url": url, "ok": false, "ms": 0, "error": "线路地址无效" });
    };
    let target = format!("{norm}/api/videos?page=1&size=1");
    let started_ms = line_health::now_ms();
    let started = Instant::now();
    let res = crate::net::get(&target, PROBE_TIMEOUT, Some("application/json"), None).await;
    let ms = started.elapsed().as_millis() as u64;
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
            let body = r.text().await.unwrap_or_default();
            let challenge = cf_mitigated
                || ((status == 403 || status == 503 || status < 400)
                    && crate::net::is_challenge_html(&body));
            let html_like = crate::net::is_html_like(&ctype, &body);
            let parsed_ok = status == 200
                && !challenge
                && !html_like
                && serde_json::from_str::<Value>(&body)
                    .ok()
                    .and_then(|v| v.get("status").and_then(Value::as_i64))
                    == Some(1);

            if parsed_ok {
                line_health::record_success(&norm, ms.max(1) as f64);
                json!({
                    "url": url,
                    "ok": true,
                    "status": status,
                    "ms": ms,
                    "health": line_health::snapshot_for(&norm),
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
                line_health::record_failure(&norm, category, started_ms);
                json!({
                    "url": url,
                    "ok": false,
                    "status": status,
                    "ms": ms,
                    "error": err_msg,
                    "health": line_health::snapshot_for(&norm),
                })
            }
        }
        Err(e) => {
            let cat = crate::net::classify_error_message(&e);
            line_health::record_failure(&norm, cat, started_ms);
            json!({
                "url": url,
                "ok": false,
                "ms": ms,
                "error": e,
                "health": line_health::snapshot_for(&norm),
            })
        }
    }
}

async fn get_text(url: &str) -> Result<String, String> {
    let mut resp = crate::net::get(url, Duration::from_secs(12), None, None).await?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    if resp.content_length().is_some_and(|n| n > MAX_PUBLISH_TEXT_BYTES as u64) {
        return Err("发布页响应体积超出上限".to_string());
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| crate::net::err_text(&e))? {
        if buf.len() + chunk.len() > MAX_PUBLISH_TEXT_BYTES {
            return Err("发布页响应体积超出上限".to_string());
        }
        buf.extend_from_slice(&chunk);
    }
    String::from_utf8(buf).map_err(|_| "发布页内容不是有效的 UTF-8 文本".to_string())
}

/// 从 HTML 里挑出脚本地址（发布页只有一个 `publish.js?<版本>`）。
fn script_src(html: &str) -> Option<String> {
    let mut rest = html;
    while let Some(i) = rest.find("src=\"") {
        let after = &rest[i + 5..];
        let end = after.find('"')?;
        let candidate = &after[..end];
        if candidate.contains(".js") {
            return Some(candidate.to_string());
        }
        rest = &after[end..];
    }
    None
}

fn absolute(base: &str, rel: &str) -> String {
    if rel.starts_with("http://") || rel.starts_with("https://") {
        return rel.to_string();
    }
    url::Url::parse(base)
        .and_then(|u| u.join(rel))
        .map(|u| u.to_string())
        .unwrap_or_else(|_| rel.to_string())
}

/// 取 JS 里 `var <name> = [ ... ]` 的字符串数组（去掉行尾 `//` 注释，但保留字符串里的 `//`）。
fn js_array(src: &str, decl: &str) -> Vec<String> {
    let Some(at) = src.find(decl) else {
        return Vec::new();
    };
    let rest = &src[at..];
    let Some(open) = rest.find('[') else {
        return Vec::new();
    };
    let Some(close) = rest[open..].find(']') else {
        return Vec::new();
    };
    strip_line_comments(&rest[open + 1..open + close])
        .split(',')
        .map(|raw| {
            raw.trim()
                .trim_matches(|c: char| c == '\'' || c == '"')
                .trim()
                .to_string()
        })
        .filter(|s| !s.is_empty())
        .collect()
}

/// 去掉 `//` 行尾注释（引号内的 `//` 是 URL，不能动）。
fn strip_line_comments(body: &str) -> String {
    let mut out = String::with_capacity(body.len());
    let mut quote: Option<char> = None;
    let mut chars = body.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some(q) => {
                out.push(c);
                if c == q {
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
    fn resolves_relative_script() {
        assert_eq!(
            absolute("https://publish.example/", "publish.js?20261103-2"),
            "https://publish.example/publish.js?20261103-2"
        );
        assert_eq!(
            absolute("https://publish.example/", "/a/b.js"),
            "https://publish.example/a/b.js"
        );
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
}
