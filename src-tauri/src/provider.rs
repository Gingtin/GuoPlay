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
            return Err(format!("HTTP {status}"));
        }
        let text = net::read_bounded_text(response, 8 * 1024 * 1024).await?;
        let value: Value = serde_json::from_str(&text).map_err(|_| "内容服务返回了无效 JSON".to_string())?;
        if value.get("status").and_then(Value::as_i64) == Some(1) {
            Ok(value.get("data").cloned().unwrap_or(Value::Null))
        } else if value.get("status").is_some() {
            Err(value
                .get("msg")
                .and_then(Value::as_str)
                .filter(|msg| !msg.is_empty())
                .unwrap_or("内容服务返回失败")
                .to_string())
        } else {
            Ok(value)
        }
    }
}

#[async_trait]
impl SourceProvider for StandardContentProvider {
    async fn feed(&self, page: u32, size: u32) -> Result<Value, String> {
        self.get(
            &self.endpoints.home,
            &[
                ("page".to_string(), page.to_string()),
                ("size".to_string(), size.to_string()),
            ],
        )
        .await
    }

    async fn category(&self, cate: &str, page: u32, size: u32) -> Result<Value, String> {
        let template = self
            .endpoints
            .category
            .as_deref()
            .ok_or_else(|| "当前标准内容服务未配置分类接口".to_string())?;
        let encoded = encode_category_path_segment(cate);
        let path = template.replace("{cate}", &encoded);
        self.get(
            &path,
            &[
                ("page".to_string(), page.to_string()),
                ("size".to_string(), size.to_string()),
            ],
        )
        .await
    }

    async fn rank(&self, kind: &str) -> Result<Value, String> {
        let template = self
            .endpoints
            .rank
            .as_deref()
            .ok_or_else(|| "当前标准内容服务未配置排行榜接口".to_string())?;
        self.get(&template.replace("{kind}", kind), &[]).await
    }

    async fn search(&self, q: &str, page: u32, size: u32) -> Result<Value, String> {
        self.get(
            &self.endpoints.search,
            &[
                ("q".to_string(), q.to_string()),
                ("page".to_string(), page.to_string()),
                ("size".to_string(), size.to_string()),
            ],
        )
        .await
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
}
