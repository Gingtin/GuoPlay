use async_trait::async_trait;
use serde_json::{json, Value};
use std::sync::Arc;

use crate::net;
use crate::session::SessionStore;
use crate::source_profile::{ProviderConfig, StandardEndpoints};

const CATEGORY_PATH_SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

pub(crate) fn encode_category_path_segment(raw: &str) -> String {
    percent_encoding::utf8_percent_encode(raw, CATEGORY_PATH_SET).to_string()
}

#[async_trait]
pub trait SourceProvider: Send + Sync {
    async fn feed(&self, page: u32, size: u32) -> Result<Value, String>;
    async fn category(&self, cate: &str, page: u32, size: u32) -> Result<Value, String>;
    async fn rank(&self, kind: &str) -> Result<Value, String>;
    async fn search(&self, q: &str, page: u32, size: u32) -> Result<Value, String>;
    async fn detail(&self, id: i64) -> Result<Value, String>;
    async fn play(&self, id: i64, ep: u32) -> Result<Value, String>;
}

pub fn active_provider(session: &SessionStore) -> Result<Arc<dyn SourceProvider>, String> {
    if crate::source_profile::configured() {
        let provider = crate::space::current_provider()
            .ok_or_else(|| "当前空间没有可用数据源".to_string())?;
        return match provider {
            ProviderConfig::StandardContent {
                base_url,
                auth_header,
                endpoints,
            } => Ok(Arc::new(StandardContentProvider {
                base_url,
                auth_header,
                endpoints,
            })),
            ProviderConfig::RestPool { .. } => {
                let origin = net::base();
                if origin.is_empty() {
                    return Err("当前空间尚未选择线路".to_string());
                }
                let token = session.token(&origin);
                Ok(Arc::new(RestPoolProvider { origin, token }))
            }
        };
    }

    Err("尚未导入数据源".to_string())
}

struct RestPoolProvider {
    origin: String,
    token: Option<String>,
}

#[async_trait]
impl SourceProvider for RestPoolProvider {
    async fn feed(&self, page: u32, size: u32) -> Result<Value, String> {
        net::edge(
            &self.origin,
            "GET",
            &format!("/api/videos?page={page}&size={size}"),
            None,
            self.token.as_deref(),
        )
        .await
    }

    async fn category(&self, cate: &str, page: u32, size: u32) -> Result<Value, String> {
        let encoded = encode_category_path_segment(cate);
        net::edge(
            &self.origin,
            "GET",
            &format!("/api/videos/category/{encoded}?page={page}&size={size}"),
            None,
            self.token.as_deref(),
        )
        .await
    }

    async fn rank(&self, kind: &str) -> Result<Value, String> {
        net::edge(
            &self.origin,
            "GET",
            &format!("/api/ranks/{kind}"),
            None,
            self.token.as_deref(),
        )
        .await
    }

    async fn search(&self, q: &str, page: u32, size: u32) -> Result<Value, String> {
        let encoded: String = url::form_urlencoded::byte_serialize(q.as_bytes()).collect();
        net::edge(
            &self.origin,
            "GET",
            &format!("/api/search?q={encoded}&page={page}&size={size}"),
            None,
            self.token.as_deref(),
        )
        .await
    }

    async fn detail(&self, id: i64) -> Result<Value, String> {
        net::edge(
            &self.origin,
            "GET",
            &format!("/api/videos/{id}"),
            None,
            self.token.as_deref(),
        )
        .await
    }

    async fn play(&self, id: i64, ep: u32) -> Result<Value, String> {
        let primary = net::edge(
            &self.origin,
            "POST",
            &format!("/api/videos/{id}/episodes/{ep}/playback"),
            Some(json!({})),
            self.token.as_deref(),
        )
        .await;
        if primary.as_ref().is_ok_and(crate::api::has_play_url) {
            return primary;
        }
        match net::edge(
            &self.origin,
            "GET",
            &format!("/api/videos/{id}/play?ep={ep}&page_texts=0"),
            None,
            self.token.as_deref(),
        )
        .await
        {
            Ok(legacy) if crate::api::has_play_url(&legacy) || primary.is_err() => Ok(legacy),
            Err(_) => primary,
            _ => primary,
        }
    }
}

struct StandardContentProvider {
    base_url: String,
    auth_header: Option<String>,
    endpoints: StandardEndpoints,
}

impl StandardContentProvider {
    async fn get(&self, path: &str, query: &[(String, String)]) -> Result<Value, String> {
        let mut url = format!("{}{path}", self.base_url.trim_end_matches('/'));
        if !query.is_empty() {
            let encoded: String = url::form_urlencoded::Serializer::new(String::new())
                .extend_pairs(query.iter().map(|(key, value)| (key.as_str(), value.as_str())))
                .finish();
            url.push(if url.contains('?') { '&' } else { '?' });
            url.push_str(&encoded);
        }
        let response = net::standard_get(&url, &self.base_url, self.auth_header.as_deref()).await?;
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            let err_body = net::read_bounded_text(response, 4096)
                .await
                .unwrap_or_default();
            let detail = extract_error_detail(err_body.trim_start_matches('\u{feff}'));
            return Err(match detail {
                Some(msg) => format!("HTTP {status}: {msg}"),
                None => format!("HTTP {status}"),
            });
        }
        let text = net::read_bounded_text(response, 8 * 1024 * 1024).await?;
        let clean = text.trim_start_matches('\u{feff}');
        let value: Value =
            serde_json::from_str(clean).map_err(|_| "内容服务返回了无效 JSON".to_string())?;
        unwrap_standard_envelope(value)
    }
}

fn extract_error_detail(body: &str) -> Option<String> {
    if body.is_empty() {
        return None;
    }
    if let Ok(val) = serde_json::from_str::<Value>(body) {
        for key in ["msg", "message", "error", "detail"] {
            if let Some(s) = val.get(key).and_then(Value::as_str).map(str::trim) {
                if !s.is_empty() {
                    return Some(s.chars().take(120).collect());
                }
            }
        }
    }
    None
}

fn is_success_status_field(v: &Value) -> bool {
    match v {
        Value::Number(n) => matches!(n.as_i64(), Some(1 | 200)),
        Value::Bool(b) => *b,
        Value::String(s) => matches!(
            s.trim().to_ascii_lowercase().as_str(),
            "1" | "200" | "ok" | "success" | "true"
        ),
        _ => false,
    }
}

fn is_success_code_field(v: &Value) -> bool {
    match v {
        Value::Number(n) => matches!(n.as_i64(), Some(0 | 200)),
        Value::String(s) => matches!(
            s.trim().to_ascii_lowercase().as_str(),
            "0" | "200" | "ok" | "success"
        ),
        _ => false,
    }
}

fn unwrap_standard_envelope(value: Value) -> Result<Value, String> {
    if let Some(status) = value.get("status") {
        if is_success_status_field(status) {
            return Ok(value.get("data").cloned().unwrap_or(Value::Null));
        }
        return Err(extract_error_msg(&value).unwrap_or_else(|| "内容服务返回失败".to_string()));
    }
    if let Some(code) = value.get("code") {
        if is_success_code_field(code) && value.get("data").is_some() {
            return Ok(value.get("data").cloned().unwrap_or(Value::Null));
        }
        if !is_success_code_field(code) {
            return Err(extract_error_msg(&value).unwrap_or_else(|| "内容服务返回失败".to_string()));
        }
    }
    if let Some(ok) = value.get("ok").and_then(Value::as_bool) {
        if ok && value.get("data").is_some() {
            return Ok(value.get("data").cloned().unwrap_or(Value::Null));
        }
        if !ok {
            return Err(extract_error_msg(&value).unwrap_or_else(|| "内容服务返回失败".to_string()));
        }
    }
    if value.get("items").is_none()
        && value.get("list").is_none()
        && value.get("records").is_none()
        && value.get("video_url").is_none()
        && value.get("streams").is_none()
        && value.get("data").is_some_and(|d| d.is_object() || d.is_array())
    {
        return Ok(value.get("data").cloned().unwrap_or(Value::Null));
    }
    Ok(value)
}

fn extract_error_msg(value: &Value) -> Option<String> {
    for key in ["msg", "message", "error", "detail"] {
        if let Some(s) = value.get(key).and_then(Value::as_str).map(str::trim) {
            if !s.is_empty() {
                return Some(s.to_string());
            }
        }
    }
    None
}

fn build_list_target(
    template: &str,
    page: u32,
    size: u32,
    keyword: Option<&str>,
) -> (String, Vec<(String, String)>) {
    let mut path = template.to_string();
    let mut query = Vec::new();
    if let Some(q) = keyword {
        if path.contains("{q}") {
            path = path.replace("{q}", &encode_category_path_segment(q));
        } else {
            query.push(("q".to_string(), q.to_string()));
        }
    }
    if path.contains("{page}") {
        path = path.replace("{page}", &page.to_string());
    } else {
        query.push(("page".to_string(), page.to_string()));
    }
    if path.contains("{size}") {
        path = path.replace("{size}", &size.to_string());
    } else {
        query.push(("size".to_string(), size.to_string()));
    }
    (path, query)
}

#[async_trait]
impl SourceProvider for StandardContentProvider {
    async fn feed(&self, page: u32, size: u32) -> Result<Value, String> {
        let (path, query) = build_list_target(&self.endpoints.home, page, size, None);
        self.get(&path, &query).await
    }

    async fn category(&self, cate: &str, page: u32, size: u32) -> Result<Value, String> {
        let template = self
            .endpoints
            .category
            .as_deref()
            .ok_or_else(|| "当前标准内容服务未配置分类接口".to_string())?;
        let encoded = encode_category_path_segment(cate);
        let cat_path = template.replace("{cate}", &encoded);
        let (path, query) = build_list_target(&cat_path, page, size, None);
        self.get(&path, &query).await
    }

    async fn rank(&self, kind: &str) -> Result<Value, String> {
        let template = self
            .endpoints
            .rank
            .as_deref()
            .ok_or_else(|| "当前标准内容服务未配置排行榜接口".to_string())?;
        let encoded = encode_category_path_segment(kind);
        self.get(&template.replace("{kind}", &encoded), &[]).await
    }

    async fn search(&self, q: &str, page: u32, size: u32) -> Result<Value, String> {
        let (path, query) = build_list_target(&self.endpoints.search, page, size, Some(q));
        self.get(&path, &query).await
    }

    async fn detail(&self, id: i64) -> Result<Value, String> {
        self.get(&self.endpoints.series.replace("{id}", &id.to_string()), &[])
            .await
    }

    async fn play(&self, id: i64, ep: u32) -> Result<Value, String> {
        let (path, query) = build_play_target(&self.endpoints.play, id, ep);
        self.get(&path, &query).await
    }
}

fn build_play_target(template: &str, id: i64, ep: u32) -> (String, Vec<(String, String)>) {
    let id_str = id.to_string();
    let ep_str = ep.to_string();
    if template.contains("{ep}") {
        (
            template.replace("{id}", &id_str).replace("{ep}", &ep_str),
            Vec::new(),
        )
    } else {
        (
            template.replace("{id}", &id_str),
            vec![("ep".to_string(), ep_str)],
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn standard_endpoints_keep_ids_and_queries_separate() {
        let endpoints = StandardEndpoints {
            home: "/api/home".to_string(),
            search: "/api/search".to_string(),
            series: "/api/series/{id}".to_string(),
            play: "/api/episodes/{id}/play".to_string(),
            category: Some("/api/category/{cate}".to_string()),
            rank: Some("/api/rank/{kind}".to_string()),
        };
        assert_eq!(endpoints.series.replace("{id}", "42"), "/api/series/42");
        assert_eq!(endpoints.play.replace("{id}", "42"), "/api/episodes/42/play");
        assert_eq!(
            build_play_target("/api/episodes/{id}/play", 42, 3),
            (
                "/api/episodes/42/play".to_string(),
                vec![("ep".to_string(), "3".to_string())]
            )
        );
        assert_eq!(
            build_play_target("/api/videos/{id}/ep/{ep}/play", 42, 3),
            ("/api/videos/42/ep/3/play".to_string(), Vec::new())
        );
        assert_eq!(
            build_list_target("/api/vod?ac=list", 2, 12, None),
            (
                "/api/vod?ac=list".to_string(),
                vec![
                    ("page".to_string(), "2".to_string()),
                    ("size".to_string(), "12".to_string()),
                ]
            )
        );
        assert_eq!(
            build_list_target("/api/search?wd={q}&pg={page}&limit={size}", 3, 20, Some("短剧 a")),
            (
                "/api/search?wd=%E7%9F%AD%E5%89%A7%20a&pg=3&limit=20".to_string(),
                Vec::new()
            )
        );
    }

    #[tokio::test]
    async fn standard_content_uses_explicit_loopback_origin_and_auth_header() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let _port_guard = crate::network_policy::guard_test_upstream_port(port);
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0u8; 2048];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = socket.read(&mut buffer).await.unwrap();
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..read]);
            }
            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}",
                )
                .await
                .unwrap();
            String::from_utf8(request).unwrap()
        });
        let base = format!("http://127.0.0.1:{port}");
        let response = net::standard_get(
            &format!("{base}/api/home?page=1&size=20"),
            &base,
            Some("Bearer test-token"),
        )
        .await
        .unwrap();
        assert_eq!(response.json::<Value>().await.unwrap(), json!({"ok": true}));
        let request = server.await.unwrap();
        assert!(request.starts_with("GET /api/home?page=1&size=20 HTTP/1.1\r\n"));
        assert!(request.to_ascii_lowercase().contains("authorization: bearer test-token\r\n"));
        assert!(net::standard_get(
            &format!("http://127.0.0.1:{}/api/home", port + 1),
            &base,
            None,
        )
        .await
        .is_err());
    }

    #[test]
    fn unwraps_common_standard_response_envelopes() {
        let ok_code = json!({ "code": 0, "data": { "items": [1] } });
        assert_eq!(unwrap_standard_envelope(ok_code).unwrap(), json!({ "items": [1] }));

        let ok_status_str = json!({ "status": "ok", "data": [1, 2] });
        assert_eq!(unwrap_standard_envelope(ok_status_str).unwrap(), json!([1, 2]));

        let ok_bool = json!({ "ok": true, "data": { "title": "hi" } });
        assert_eq!(unwrap_standard_envelope(ok_bool).unwrap(), json!({ "title": "hi" }));

        let bare_data = json!({ "data": { "items": [] } });
        assert_eq!(unwrap_standard_envelope(bare_data).unwrap(), json!({ "items": [] }));

        let fail_code = json!({ "code": 500, "message": "boom" });
        assert_eq!(unwrap_standard_envelope(fail_code).unwrap_err(), "boom");
    }
}
