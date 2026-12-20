use crate::net::normalize_base;
#[cfg(not(test))]
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;
#[cfg(not(test))]
use std::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

const MAX_PROFILE_BYTES: usize = 1_000_000;
const PROFILE_FILE: &str = "source-profile.json";

#[cfg(not(test))]
static PROFILE: Lazy<RwLock<Option<SourceProfile>>> = Lazy::new(|| RwLock::new(None));

#[cfg(not(test))]
fn read_lock<T>(lock: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(|err| err.into_inner())
}

#[cfg(not(test))]
fn write_lock<T>(lock: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    lock.write().unwrap_or_else(|err| err.into_inner())
}

#[cfg(test)]
thread_local! {
    static TEST_PROFILE: std::cell::RefCell<Option<SourceProfile>> = const { std::cell::RefCell::new(None) };
}

fn has_profile() -> bool {
    #[cfg(not(test))]
    {
        read_lock(&PROFILE).is_some()
    }
    #[cfg(test)]
    {
        TEST_PROFILE.with(|cell| cell.borrow().is_some())
    }
}

fn clone_profile() -> Option<SourceProfile> {
    #[cfg(not(test))]
    {
        read_lock(&PROFILE).clone()
    }
    #[cfg(test)]
    {
        TEST_PROFILE.with(|cell| cell.borrow().clone())
    }
}

fn set_profile(next: Option<SourceProfile>) {
    #[cfg(not(test))]
    {
        *write_lock(&PROFILE) = next;
    }
    #[cfg(test)]
    {
        TEST_PROFILE.with(|cell| {
            *cell.borrow_mut() = next;
        });
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceProfile {
    #[serde(deserialize_with = "deserialize_schema_version")]
    pub schema_version: u32,
    pub spaces: Vec<SpaceConfig>,
}

fn deserialize_schema_version<'de, D>(deserializer: D) -> Result<u32, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = serde_json::Value::deserialize(deserializer)?;
    match val {
        serde_json::Value::Number(n) => n
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .ok_or_else(|| serde::de::Error::custom("schemaVersion 必须是正整数")),
        serde_json::Value::String(s) => s
            .trim()
            .parse::<u32>()
            .map_err(|_| serde::de::Error::custom("schemaVersion 必须是正整数")),
        _ => Err(serde::de::Error::custom("schemaVersion 必须是数字或数字字符串")),
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceConfig {
    pub id: String,
    pub name: String,
    pub ui_mode: String,
    pub theme: String,
    #[serde(default)]
    pub locked: bool,
    pub provider: ProviderConfig,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum ProviderConfig {
    StandardContent {
        #[serde(rename = "baseUrl")]
        base_url: String,
        #[serde(rename = "authHeader", default)]
        auth_header: Option<String>,
        endpoints: StandardEndpoints,
    },
    RestPool {
        #[serde(rename = "fixedBases", default)]
        fixed_bases: Vec<String>,
        #[serde(rename = "publishPage", default)]
        publish_page: Option<String>,
        #[serde(rename = "trustedAuthOrigins", default)]
        trusted_auth_origins: Vec<String>,
        #[serde(rename = "mediaDecrypt", default)]
        media_decrypt: MediaDecryptConfig,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StandardEndpoints {
    pub home: String,
    pub search: String,
    pub series: String,
    pub play: String,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub rank: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaDecryptConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_decrypt_mode")]
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iv: Option<String>,
}

impl Default for MediaDecryptConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: default_decrypt_mode(),
            key: None,
            iv: None,
        }
    }
}

fn decode_hex_16(text: &str) -> Option<[u8; 16]> {
    if text.len() != 32 || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0u8; 16];
    for (i, slot) in out.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

fn decode_base64_16(text: &str) -> Option<[u8; 16]> {
    use base64::{engine::general_purpose, Engine as _};
    if !(22..=24).contains(&text.len()) {
        return None;
    }
    let decoded = general_purpose::STANDARD
        .decode(text)
        .or_else(|_| general_purpose::STANDARD_NO_PAD.decode(text))
        .ok()?;
    if decoded.len() != 16 {
        return None;
    }
    let mut out = [0u8; 16];
    out.copy_from_slice(&decoded);
    Some(out)
}

fn parse_decrypt_16_bytes(raw: Option<&str>, label: &str) -> Result<[u8; 16], String> {
    let text = raw
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("启用 AES-CBC 封面解密时必须提供 16 字节 {label}"))?;
    let bytes = text.as_bytes();
    if bytes.len() == 16 {
        let mut out = [0u8; 16];
        out.copy_from_slice(bytes);
        return Ok(out);
    }
    if let Some(hex) = decode_hex_16(text) {
        return Ok(hex);
    }
    if let Some(b64) = decode_base64_16(text) {
        return Ok(b64);
    }
    Err(format!(
        "封面解密 {label} 必须为 16 字节原文、32 位十六进制或 Base64 编码（当前 {} 字节）",
        bytes.len()
    ))
}

fn normalize_decrypt_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "none" | "off" | "disabled" => "none".to_string(),
        "aes-cbc" | "aes-128-cbc" | "aes_cbc" | "aes128cbc" | "cbc" => "aes-cbc".to_string(),
        other => other.to_string(),
    }
}

impl MediaDecryptConfig {
    pub fn resolved_key_iv(&self) -> Option<([u8; 16], [u8; 16])> {
        if !self.enabled || normalize_decrypt_mode(&self.mode) != "aes-cbc" {
            return None;
        }
        let key = parse_decrypt_16_bytes(self.key.as_deref(), "key").ok()?;
        let iv = parse_decrypt_16_bytes(self.iv.as_deref(), "iv").ok()?;
        Some((key, iv))
    }
}

fn default_decrypt_mode() -> String {
    "none".to_string()
}

impl ProviderConfig {
    pub fn provider_type(&self) -> &'static str {
        match self {
            Self::StandardContent { .. } => "standard-content",
            Self::RestPool { .. } => "rest-pool",
        }
    }

    pub fn line_bases(&self) -> Vec<String> {
        match self {
            Self::StandardContent { base_url, .. } => vec![base_url.clone()],
            Self::RestPool { fixed_bases, .. } => fixed_bases.clone(),
        }
    }
}

impl SourceProfile {
    pub fn validate(&self) -> Result<(), String> {
        if self.schema_version != 1 {
            return Err("不支持的数据源配置版本".to_string());
        }
        if self.spaces.is_empty() || self.spaces.len() > 16 {
            return Err("数据源配置需要包含 1 到 16 个空间".to_string());
        }

        let mut ids = HashSet::new();
        let mut has_default = false;
        for space in &self.spaces {
            if !valid_space_id(&space.id) || !ids.insert(space.id.clone()) {
                return Err("空间 id 无效或重复".to_string());
            }
            if space.name.trim().is_empty() || space.name.chars().count() > 40 {
                return Err("空间名称无效".to_string());
            }
            if !matches!(space.ui_mode.as_str(), "hall" | "feed") {
                return Err("空间界面模式无效".to_string());
            }
            if !matches!(space.theme.as_str(), "dark" | "light" | "amoled") {
                return Err("空间主题无效".to_string());
            }
            has_default |= space.id == "default";
            space.provider.validate()?;
        }
        if !has_default {
            return Err("数据源配置必须包含 default 空间".to_string());
        }
        Ok(())
    }
}

fn valid_standard_endpoint(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && !path.contains("://")
        && !path.contains('#')
        && !path.chars().any(|c| c.is_control())
}

impl ProviderConfig {
    fn validate(&self) -> Result<(), String> {
        match self {
            Self::StandardContent {
                base_url,
                auth_header,
                endpoints,
            } => {
                normalize_profile_base(base_url)
                    .ok_or_else(|| "标准内容服务地址需要是不带路径的 HTTP(S) origin".to_string())?;
                if let Some(value) = auth_header {
                    let trimmed = value.trim();
                    if trimmed.len() > 4096
                        || trimmed
                            .chars()
                            .any(|ch| !ch.is_ascii() || ch.is_control())
                    {
                        return Err("标准内容服务认证头无效".to_string());
                    }
                }
                for path in [
                    &endpoints.home,
                    &endpoints.search,
                    &endpoints.series,
                    &endpoints.play,
                ] {
                    if !valid_standard_endpoint(path) {
                        return Err("标准内容服务接口路径无效".to_string());
                    }
                }
                if !endpoints.series.contains("{id}") || !endpoints.play.contains("{id}") {
                    return Err("详情或播放接口需要包含 {id} 占位符".to_string());
                }
                if let Some(path) = endpoints.category.as_ref().filter(|v| !v.trim().is_empty()) {
                    if !valid_standard_endpoint(path) || !path.contains("{cate}") {
                        return Err("分类接口需要包含 {cate} 占位符".to_string());
                    }
                }
                if let Some(path) = endpoints.rank.as_ref().filter(|v| !v.trim().is_empty()) {
                    if !valid_standard_endpoint(path) || !path.contains("{kind}") {
                        return Err("排行榜接口需要包含 {kind} 占位符".to_string());
                    }
                }
            }
            Self::RestPool {
                fixed_bases,
                publish_page,
                trusted_auth_origins,
                media_decrypt,
            } => {
                let has_publish_page = publish_page
                    .as_ref()
                    .is_some_and(|value| !value.trim().is_empty());
                if fixed_bases.is_empty() && !has_publish_page {
                    return Err("线路池空间至少需要配置 1 条固定线路或地址发布页".to_string());
                }
                let mut seen = HashSet::new();
                for raw in fixed_bases {
                    let normalized = normalize_base(raw)
                        .ok_or_else(|| "固定线路需要是不带路径的 HTTPS origin".to_string())?;
                    if !seen.insert(normalized) {
                        return Err("固定线路不能重复".to_string());
                    }
                }
                if let Some(page) = publish_page.as_ref().filter(|value| !value.trim().is_empty()) {
                    validate_publish_page(page)?;
                }
                let mut trusted = HashSet::new();
                for raw in trusted_auth_origins {
                    let normalized = normalize_base(raw)
                        .ok_or_else(|| "账号信任来源需要是 HTTPS origin".to_string())?;
                    if !trusted.insert(normalized) {
                        return Err("账号信任来源不能重复".to_string());
                    }
                }
                let mode = normalize_decrypt_mode(&media_decrypt.mode);
                if !matches!(mode.as_str(), "none" | "aes-cbc") {
                    return Err("不支持的媒体解密模式".to_string());
                }
                if media_decrypt.enabled {
                    if mode != "aes-cbc" {
                        return Err("启用媒体解密时必须使用 aes-cbc 模式".to_string());
                    }
                    parse_decrypt_16_bytes(media_decrypt.key.as_deref(), "key")?;
                    parse_decrypt_16_bytes(media_decrypt.iv.as_deref(), "iv")?;
                }
            }
        }
        Ok(())
    }
}

pub(crate) fn valid_space_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn normalize_profile_base(raw: &str) -> Option<String> {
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

fn validate_publish_page(raw: &str) -> Result<(), String> {
    let parsed = crate::network_policy::parse_target_with_mode(raw.trim(), true)
        .map_err(|_| "地址发布页无效（仅允许安全的 HTTPS 公网地址）".to_string())?;
    if parsed.scheme() != "https"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("地址发布页需要是不带查询参数的 HTTPS 地址".to_string());
    }
    Ok(())
}

pub fn configured() -> bool {
    has_profile()
}

pub fn current_profile() -> Option<SourceProfile> {
    clone_profile()
}

impl SourceProfile {
    fn normalize_fields(&mut self) {
        for space in &mut self.spaces {
            space.id = space.id.trim().to_string();
            space.name = space.name.trim().to_string();
            space.ui_mode = space.ui_mode.trim().to_ascii_lowercase();
            space.theme = space.theme.trim().to_ascii_lowercase();
            match &mut space.provider {
                ProviderConfig::StandardContent {
                    base_url,
                    auth_header,
                    endpoints,
                } => {
                    *base_url = normalize_profile_base(base_url)
                        .unwrap_or_else(|| base_url.trim().to_string());
                    *auth_header = auth_header
                        .as_deref()
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .map(str::to_string);
                    endpoints.home = endpoints.home.trim().to_string();
                    endpoints.search = endpoints.search.trim().to_string();
                    endpoints.series = endpoints.series.trim().to_string();
                    endpoints.play = endpoints.play.trim().to_string();
                    endpoints.category = endpoints
                        .category
                        .as_deref()
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .map(str::to_string);
                    endpoints.rank = endpoints
                        .rank
                        .as_deref()
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .map(str::to_string);
                }
                ProviderConfig::RestPool {
                    fixed_bases,
                    publish_page,
                    trusted_auth_origins,
                    media_decrypt,
                } => {
                    for raw in fixed_bases.iter_mut() {
                        *raw = raw.trim().to_string();
                    }
                    if let Some(page) = publish_page.as_mut() {
                        *page = page.trim().to_string();
                    }
                    for raw in trusted_auth_origins.iter_mut() {
                        *raw = raw.trim().to_string();
                    }
                    media_decrypt.mode = normalize_decrypt_mode(&media_decrypt.mode);
                }
            }
        }
    }

    fn normalize_in_place(&mut self) {
        self.normalize_fields();
        for space in &mut self.spaces {
            if let ProviderConfig::RestPool {
                fixed_bases,
                publish_page,
                trusted_auth_origins,
                ..
            } = &mut space.provider
            {
                for raw in fixed_bases.iter_mut() {
                    if let Some(norm) = normalize_base(raw) {
                        *raw = norm;
                    }
                }
                if let Some(page) = publish_page.as_mut() {
                    if let Ok(parsed) = url::Url::parse(page.trim()) {
                        if parsed.scheme() == "https" {
                            *page = parsed.to_string();
                        }
                    }
                }
                for raw in trusted_auth_origins.iter_mut() {
                    if let Some(norm) = normalize_base(raw) {
                        *raw = norm;
                    }
                }
            }
        }
    }
}

pub fn bind(dir: &Path) {
    let path = dir.join(PROFILE_FILE);
    let raw = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(_) => {
            set_profile(None);
            return;
        }
    };
    let clean = raw.trim_start_matches('\u{feff}');
    let mut profile = match serde_json::from_str::<SourceProfile>(clean) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("[guoplay] persisted source-profile.json parse failed: {e}");
            set_profile(None);
            return;
        }
    };
    profile.normalize_fields();
    if let Err(e) = profile.validate() {
        eprintln!("[guoplay] persisted source-profile.json validation failed: {e}");
        set_profile(None);
        return;
    }
    profile.normalize_in_place();
    set_profile(Some(profile));
}

fn remove_space_lock_and_session(space_dir: &Path) {
    let _ = std::fs::remove_file(space_dir.join("pin.json"));
    let _ = std::fs::remove_file(space_dir.join("session.json"));
    if let Ok(entries) = std::fs::read_dir(space_dir) {
        for entry in entries.flatten() {
            if entry.file_name().to_str().is_some_and(|name| {
                name.starts_with("session.json.tmp") || name.starts_with("pin.json.tmp")
            }) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

pub fn import_json(dir: &Path, text: &str) -> Result<(), String> {
    if text.len() > MAX_PROFILE_BYTES {
        return Err("数据源配置文件过大".to_string());
    }
    let clean = text.trim_start_matches('\u{feff}');
    let mut profile: SourceProfile = serde_json::from_str(clean).map_err(|e| {
        format!(
            "数据源配置 JSON 格式无效（第 {} 行第 {} 列：{}）",
            e.line(),
            e.column(),
            e
        )
    })?;
    profile.normalize_fields();
    profile.validate()?;
    profile.normalize_in_place();
    let prev_profile = current_profile();
    let path = dir.join(PROFILE_FILE);
    std::fs::create_dir_all(dir).map_err(|_| "无法创建应用数据目录".to_string())?;
    let payload = serde_json::to_string_pretty(&profile).map_err(|e| e.to_string())?;
    crate::session::write_file_atomic_secure(&path, payload.as_bytes())
        .map_err(|_| "无法保存数据源配置".to_string())?;
    for space in &profile.spaces {
        let was_locked = prev_profile
            .as_ref()
            .and_then(|prev| prev.spaces.iter().find(|s| s.id == space.id))
            .is_some_and(|s| s.locked);
        let space_dir = dir.join("spaces").join(&space.id);
        let pin_file = space_dir.join("pin.json");
        if !space.locked && (was_locked || pin_file.exists()) {
            remove_space_lock_and_session(&space_dir);
        }
    }
    set_profile(Some(profile));
    Ok(())
}

/// 导出当前数据源配置；未处于当前激活（已解锁）状态的加密空间会脱敏 `authHeader` 与媒体解密密钥/IV。
pub fn export_json() -> Result<String, String> {
    let mut profile = current_profile().ok_or_else(|| "尚未导入数据源".to_string())?;
    let active_id = crate::space::active_space_id();
    for space in &mut profile.spaces {
        if space.locked && space.id != active_id {
            match &mut space.provider {
                ProviderConfig::StandardContent { auth_header, .. } => {
                    *auth_header = None;
                }
                ProviderConfig::RestPool { media_decrypt, .. } => {
                    media_decrypt.enabled = false;
                    media_decrypt.mode = "none".to_string();
                    media_decrypt.key = None;
                    media_decrypt.iv = None;
                }
            }
        }
    }
    serde_json::to_string_pretty(&profile).map_err(|e| e.to_string())
}

#[cfg(test)]
pub(crate) fn swap_profile_for_test(next: Option<SourceProfile>) -> Option<SourceProfile> {
    TEST_PROFILE.with(|cell| std::mem::replace(&mut *cell.borrow_mut(), next))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> SourceProfile {
        serde_json::from_str(
            r#"{
                "schemaVersion": 1,
                "spaces": [{
                    "id": "default",
                    "name": "默认片库",
                    "uiMode": "hall",
                    "theme": "dark",
                    "locked": false,
                    "provider": {
                        "type": "rest-pool",
                        "fixedBases": ["https://line-a.invalid"],
                        "publishPage": "https://publish.invalid/",
                        "trustedAuthOrigins": ["https://line-a.invalid"],
                        "mediaDecrypt": {"enabled": false, "mode": "none"}
                    }
                }]
            }"#,
        )
        .unwrap_or_else(|_| panic!("sample profile"))
    }

    #[test]
    fn public_example_profile_is_valid() {
        let profile: SourceProfile =
            serde_json::from_str(include_str!("../../source-profile.example.json")).unwrap();
        assert!(profile.validate().is_ok());

        // 允许静态查询参数接口，但拒绝协议相对路径与 fragment
        let mut query_ok = sample();
        query_ok.spaces[0].provider = ProviderConfig::StandardContent {
            base_url: "http://127.0.0.1:8787".to_string(),
            auth_header: None,
            endpoints: StandardEndpoints {
                home: "/api/vod?ac=list".to_string(),
                search: "/api/vod?ac=search&wd={q}".to_string(),
                series: "/api/vod?ac=detail&ids={id}".to_string(),
                play: "/api/play?id={id}".to_string(),
                category: Some("/api/vod?ac=list&t={cate}".to_string()),
                rank: Some("/api/vod?ac=rank&kind={kind}".to_string()),
            },
        };
        assert!(query_ok.validate().is_ok());

        let mut proto_rel = query_ok.clone();
        if let ProviderConfig::StandardContent { endpoints, .. } = &mut proto_rel.spaces[0].provider {
            endpoints.home = "//evil.example/api".to_string();
        }
        assert!(proto_rel.validate().is_err());

        let mut with_frag = query_ok;
        if let ProviderConfig::StandardContent { endpoints, .. } = &mut with_frag.spaces[0].provider {
            endpoints.home = "/api/home#frag".to_string();
        }
        assert!(with_frag.validate().is_err());
    }

    #[test]
    fn validates_external_profile() {
        assert!(sample().validate().is_ok());
    }

    #[test]
    fn rejects_duplicate_space_ids() {
        let mut profile = sample();
        let duplicate = profile.spaces[0].clone();
        profile.spaces.push(duplicate);
        assert!(profile.validate().is_err());
    }

    #[test]
    fn rejects_insecure_rest_pool_lines() {
        let mut profile = sample();
        if let ProviderConfig::RestPool { fixed_bases, .. } = &mut profile.spaces[0].provider {
            fixed_bases.push("http://line-b.invalid".to_string());
        }
        assert!(profile.validate().is_err());
    }

    #[test]
    fn accepts_loopback_standard_content_origin() {
        let mut profile = sample();
        profile.spaces[0].provider = ProviderConfig::StandardContent {
            base_url: "http://127.0.0.1:8787".to_string(),
            auth_header: None,
            endpoints: StandardEndpoints {
                home: "/api/home".to_string(),
                search: "/api/search".to_string(),
                series: "/api/series/{id}".to_string(),
                play: "/api/episodes/{id}/play".to_string(),
                category: None,
                rank: None,
            },
        };
        assert!(profile.validate().is_ok());

        // 允许静态查询参数接口，但拒绝协议相对路径与 fragment
        let mut query_ok = sample();
        query_ok.spaces[0].provider = ProviderConfig::StandardContent {
            base_url: "http://127.0.0.1:8787".to_string(),
            auth_header: None,
            endpoints: StandardEndpoints {
                home: "/api/vod?ac=list".to_string(),
                search: "/api/vod?ac=search&wd={q}".to_string(),
                series: "/api/vod?ac=detail&ids={id}".to_string(),
                play: "/api/play?id={id}".to_string(),
                category: Some("/api/vod?ac=list&t={cate}".to_string()),
                rank: Some("/api/vod?ac=rank&kind={kind}".to_string()),
            },
        };
        assert!(query_ok.validate().is_ok());

        let mut proto_rel = query_ok.clone();
        if let ProviderConfig::StandardContent { endpoints, .. } = &mut proto_rel.spaces[0].provider {
            endpoints.home = "//evil.example/api".to_string();
        }
        assert!(proto_rel.validate().is_err());

        let mut with_frag = query_ok;
        if let ProviderConfig::StandardContent { endpoints, .. } = &mut with_frag.spaces[0].provider {
            endpoints.home = "/api/home#frag".to_string();
        }
        assert!(with_frag.validate().is_err());
    }

    #[test]
    fn rejects_empty_rest_pool_and_insecure_publish_page() {
        let mut empty_pool = sample();
        empty_pool.spaces[0].provider = ProviderConfig::RestPool {
            fixed_bases: Vec::new(),
            publish_page: None,
            trusted_auth_origins: Vec::new(),
            media_decrypt: MediaDecryptConfig::default(),
        };
        assert!(empty_pool.validate().is_err());

        let mut http_publish = sample();
        if let ProviderConfig::RestPool { publish_page, .. } = &mut http_publish.spaces[0].provider
        {
            *publish_page = Some("http://publish.invalid/".to_string());
        }
        assert!(http_publish.validate().is_err());

        let mut private_publish = sample();
        if let ProviderConfig::RestPool { publish_page, .. } =
            &mut private_publish.spaces[0].provider
        {
            *publish_page = Some("https://127.0.0.1/pub".to_string());
        }
        assert!(private_publish.validate().is_err());
    }

    #[test]
    fn media_decrypt_validates_16_byte_key_and_iv() {
        let mut missing = sample();
        if let ProviderConfig::RestPool { media_decrypt, .. } = &mut missing.spaces[0].provider {
            *media_decrypt = MediaDecryptConfig {
                enabled: true,
                mode: "aes-cbc".to_string(),
                key: None,
                iv: None,
            };
        }
        assert!(missing.validate().is_err());

        let mut bad_len = sample();
        if let ProviderConfig::RestPool { media_decrypt, .. } = &mut bad_len.spaces[0].provider {
            *media_decrypt = MediaDecryptConfig {
                enabled: true,
                mode: "aes-cbc".to_string(),
                key: Some("short-key".to_string()),
                iv: Some("0123456789abcdef".to_string()),
            };
        }
        assert!(bad_len.validate().is_err());

        let mut valid = sample();
        if let ProviderConfig::RestPool { media_decrypt, .. } = &mut valid.spaces[0].provider {
            *media_decrypt = MediaDecryptConfig {
                enabled: true,
                mode: "aes-cbc".to_string(),
                key: Some("0123456789abcdef".to_string()),
                iv: Some("fedcba9876543210".to_string()),
            };
        }
        assert!(valid.validate().is_ok());
    }

    #[test]
    fn import_json_downgrading_locked_space_clears_pin_and_session() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "guoplay-profile-downgrade-{}-{unique}",
            std::process::id()
        ));
        let _guard = crate::space::test_runtime_guard(dir.clone());
        std::fs::create_dir_all(&dir).unwrap();

        let locked_json = include_str!("../../source-profile.example.json");
        import_json(&dir, locked_json).unwrap();
        crate::space::bind(&dir);
        crate::space::set_pin("private", "1234", None).unwrap();

        let private_dir = dir.join("spaces").join("private");
        std::fs::write(private_dir.join("session.json"), r#"{"token":"secret"}"#).unwrap();
        std::fs::write(private_dir.join("session.json.tmp1"), r#"{"token":"secret"}"#).unwrap();
        assert!(private_dir.join("pin.json").exists());

        let mut downgraded: SourceProfile = serde_json::from_str(locked_json).unwrap();
        downgraded.spaces[1].locked = false;
        let downgraded_json = serde_json::to_string(&downgraded).unwrap();
        import_json(&dir, &downgraded_json).unwrap();

        assert!(!private_dir.join("pin.json").exists());
        assert!(!private_dir.join("session.json").exists());
        assert!(!private_dir.join("session.json.tmp1").exists());
        assert!(!current_profile().unwrap().spaces[1].locked);
    }

    #[test]
    fn import_json_keeping_locked_space_preserves_pin() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "guoplay-profile-keep-lock-{}-{unique}",
            std::process::id()
        ));
        let _guard = crate::space::test_runtime_guard(dir.clone());
        std::fs::create_dir_all(&dir).unwrap();

        let locked_json = include_str!("../../source-profile.example.json");
        import_json(&dir, locked_json).unwrap();
        crate::space::bind(&dir);
        crate::space::set_pin("private", "1234", None).unwrap();

        import_json(&dir, locked_json).unwrap();
        assert!(dir.join("spaces").join("private").join("pin.json").exists());
        assert!(crate::space::validate_switch("private", Some("1234")).is_ok());
    }

    #[test]
    fn export_json_redacts_inactive_locked_space_secrets_only() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "guoplay-profile-export-redact-{}-{unique}",
            std::process::id()
        ));
        let _guard = crate::space::test_runtime_guard(dir.clone());
        std::fs::create_dir_all(&dir).unwrap();

        let raw = r#"{
            "schemaVersion": 1,
            "spaces": [
                {
                    "id": "default",
                    "name": "公开",
                    "uiMode": "hall",
                    "theme": "dark",
                    "locked": false,
                    "provider": {
                        "type": "standard-content",
                        "baseUrl": "http://127.0.0.1:8787",
                        "authHeader": "Bearer public-token",
                        "endpoints": {
                            "home": "/api/home",
                            "search": "/api/search",
                            "series": "/api/series/{id}",
                            "play": "/api/episodes/{id}/play"
                        }
                    }
                },
                {
                    "id": "private-rest",
                    "name": "隐私线路",
                    "uiMode": "feed",
                    "theme": "amoled",
                    "locked": true,
                    "provider": {
                        "type": "rest-pool",
                        "fixedBases": ["https://line-a.invalid"],
                        "mediaDecrypt": {
                            "enabled": true,
                            "mode": "aes-cbc",
                            "key": "0123456789abcdef",
                            "iv": "fedcba9876543210"
                        }
                    }
                },
                {
                    "id": "private-std",
                    "name": "隐私标准",
                    "uiMode": "hall",
                    "theme": "dark",
                    "locked": true,
                    "provider": {
                        "type": "standard-content",
                        "baseUrl": "https://std.invalid",
                        "authHeader": "Bearer private-secret",
                        "endpoints": {
                            "home": "/api/home",
                            "search": "/api/search",
                            "series": "/api/series/{id}",
                            "play": "/api/episodes/{id}/play"
                        }
                    }
                }
            ]
        }"#;
        import_json(&dir, raw).unwrap();
        crate::space::bind(&dir);

        // 默认空间激活时，两个未解锁的加密空间密钥均应脱敏，公开空间保留。
        let exported: SourceProfile = serde_json::from_str(&export_json().unwrap()).unwrap();
        match &exported.spaces[0].provider {
            ProviderConfig::StandardContent { auth_header, .. } => {
                assert_eq!(auth_header.as_deref(), Some("Bearer public-token"));
            }
            _ => panic!("expected standard-content"),
        }
        assert!(exported.validate().is_ok(), "redacted export must remain re-importable");
        match &exported.spaces[1].provider {
            ProviderConfig::RestPool { media_decrypt, .. } => {
                assert!(!media_decrypt.enabled);
                assert_eq!(media_decrypt.mode, "none");
                assert_eq!(media_decrypt.key, None);
                assert_eq!(media_decrypt.iv, None);
            }
            _ => panic!("expected rest-pool"),
        }
        match &exported.spaces[2].provider {
            ProviderConfig::StandardContent { auth_header, .. } => {
                assert_eq!(*auth_header, None);
            }
            _ => panic!("expected standard-content"),
        }

        // 切换到 private-rest 后，当前已解锁空间保留密钥，另一个未解锁空间仍脱敏。
        crate::space::activate("private-rest").unwrap();
        let exported_unlocked: SourceProfile =
            serde_json::from_str(&export_json().unwrap()).unwrap();
        match &exported_unlocked.spaces[1].provider {
            ProviderConfig::RestPool { media_decrypt, .. } => {
                assert_eq!(media_decrypt.key.as_deref(), Some("0123456789abcdef"));
                assert_eq!(media_decrypt.iv.as_deref(), Some("fedcba9876543210"));
            }
            _ => panic!("expected rest-pool"),
        }
        match &exported_unlocked.spaces[2].provider {
            ProviderConfig::StandardContent { auth_header, .. } => {
                assert_eq!(*auth_header, None);
            }
            _ => panic!("expected standard-content"),
        }
    }

    #[test]
    fn import_compat_accepts_hex_base64_decrypt_string_version_and_empty_optionals() {
        let dir = std::env::temp_dir().join(format!(
            "guoplay-compat-profile-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let hex_key = "30313233343536373839616263646566";
        let b64_iv = "ZmVkY2JhOTg3NjU0MzIxMA==";
        let json = format!(
            r#"\u{{feff}}{{"schemaVersion":"1","spaces":[
                {{"id":" default ","name":" 默认 ","uiMode":"HALL","theme":"DARK","provider":{{
                    "type":"standard-content",
                    "baseUrl":" http://127.0.0.1:8787/ ",
                    "authHeader":"   ",
                    "endpoints":{{"home":" /api/home ","search":"/api/search","series":"/api/s/{{id}}","play":"/api/p/{{id}}","category":"","rank":" "}}
                }}}},
                {{"id":"priv","name":"隐私","uiMode":"FEED","theme":"AMOLED","locked":true,"provider":{{
                    "type":"rest-pool",
                    "fixedBases":[" HTTPS://LINE-1.EXAMPLE:443/ "],
                    "mediaDecrypt":{{"enabled":true,"mode":"AES-128-CBC","key":"{hex_key}","iv":"{b64_iv}"}}
                }}}}
            ]}}"#
        )
        .replace(r#"\u{feff}"#, "\u{feff}");
        import_json(&dir, &json).expect("compat import must succeed");
        let loaded = current_profile().expect("loaded profile");
        assert_eq!(loaded.schema_version, 1);
        assert_eq!(loaded.spaces[0].id, "default");
        assert_eq!(loaded.spaces[0].name, "默认");
        assert_eq!(loaded.spaces[0].ui_mode, "hall");
        assert_eq!(loaded.spaces[0].theme, "dark");
        assert!(!loaded.spaces[0].locked);
        match &loaded.spaces[0].provider {
            ProviderConfig::StandardContent {
                base_url,
                auth_header,
                endpoints,
            } => {
                assert_eq!(base_url, "http://127.0.0.1:8787");
                assert_eq!(*auth_header, None);
                assert_eq!(endpoints.category, None);
                assert_eq!(endpoints.rank, None);
            }
            _ => panic!("expected standard-content"),
        }
        match &loaded.spaces[1].provider {
            ProviderConfig::RestPool {
                fixed_bases,
                media_decrypt,
                ..
            } => {
                assert_eq!(fixed_bases, &vec!["https://line-1.example".to_string()]);
                assert_eq!(media_decrypt.mode, "aes-cbc");
                let (key, iv) = media_decrypt.resolved_key_iv().expect("hex/b64 key+iv");
                assert_eq!(&key, b"0123456789abcdef");
                assert_eq!(&iv, b"fedcba9876543210");
            }
            _ => panic!("expected rest-pool"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
