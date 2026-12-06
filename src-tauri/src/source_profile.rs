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
    pub schema_version: u32,
    pub spaces: Vec<SpaceConfig>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceConfig {
    pub id: String,
    pub name: String,
    pub ui_mode: String,
    pub theme: String,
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

fn parse_decrypt_16_bytes(raw: Option<&str>, label: &str) -> Result<[u8; 16], String> {
    let text = raw
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("启用 AES-CBC 封面解密时必须提供 16 字节 {label}"))?;
    let bytes = text.as_bytes();
    if bytes.len() != 16 {
        return Err(format!(
            "封面解密 {label} 必须为 16 字节（当前 {} 字节）",
            bytes.len()
        ));
    }
    let mut out = [0u8; 16];
    out.copy_from_slice(bytes);
    Ok(out)
}

impl MediaDecryptConfig {
    pub fn resolved_key_iv(&self) -> Option<([u8; 16], [u8; 16])> {
        if !self.enabled || self.mode != "aes-cbc" {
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
                    if value.len() > 4096 || value.contains(['\r', '\n']) {
                        return Err("标准内容服务认证头无效".to_string());
                    }
                }
                for path in [
                    &endpoints.home,
                    &endpoints.search,
                    &endpoints.series,
                    &endpoints.play,
                ] {
                    if !path.starts_with('/') || path.contains("://") || path.contains(['?', '#']) {
                        return Err("标准内容服务接口路径无效".to_string());
                    }
                }
                if !endpoints.series.contains("{id}") || !endpoints.play.contains("{id}") {
                    return Err("详情或播放接口需要包含 {id} 占位符".to_string());
                }
                if let Some(path) = endpoints.category.as_ref() {
                    if !path.starts_with('/')
                        || path.contains("://")
                        || path.contains(['?', '#'])
                        || !path.contains("{cate}")
                    {
                        return Err("分类接口需要包含 {cate} 占位符".to_string());
                    }
                }
                if let Some(path) = endpoints.rank.as_ref() {
                    if !path.starts_with('/')
                        || path.contains("://")
                        || path.contains(['?', '#'])
                        || !path.contains("{kind}")
                    {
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
                if !matches!(media_decrypt.mode.as_str(), "none" | "aes-cbc") {
                    return Err("不支持的媒体解密模式".to_string());
                }
                if media_decrypt.enabled {
                    if media_decrypt.mode != "aes-cbc" {
                        return Err("启用媒体解密时必须使用 aes-cbc 模式".to_string());
                    }
                    parse_decrypt_16_bytes(media_decrypt.key.as_deref(), "key")?;
                    parse_decrypt_16_bytes(media_decrypt.iv.as_deref(), "iv")?;
                } else {
                    if media_decrypt
                        .key
                        .as_deref()
                        .is_some_and(|value| !value.trim().is_empty())
                    {
                        parse_decrypt_16_bytes(media_decrypt.key.as_deref(), "key")?;
                    }
                    if media_decrypt
                        .iv
                        .as_deref()
                        .is_some_and(|value| !value.trim().is_empty())
                    {
                        parse_decrypt_16_bytes(media_decrypt.iv.as_deref(), "iv")?;
                    }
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

pub fn bind(dir: &Path) {
    let path = dir.join(PROFILE_FILE);
    let loaded = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<SourceProfile>(&text).ok())
        .filter(|profile| profile.validate().is_ok());
    set_profile(loaded);
}

pub fn import_json(dir: &Path, text: &str) -> Result<(), String> {
    if text.len() > MAX_PROFILE_BYTES {
        return Err("数据源配置文件过大".to_string());
    }
    let profile: SourceProfile =
        serde_json::from_str(text).map_err(|_| "数据源配置 JSON 格式无效".to_string())?;
    profile.validate()?;
    let path = dir.join(PROFILE_FILE);
    std::fs::create_dir_all(dir).map_err(|_| "无法创建应用数据目录".to_string())?;
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, serde_json::to_string_pretty(&profile).map_err(|e| e.to_string())?)
        .and_then(|_| std::fs::rename(&temp, &path))
        .map_err(|_| "无法保存数据源配置".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    set_profile(Some(profile));
    Ok(())
}

pub fn export_json() -> Result<String, String> {
    let profile = current_profile().ok_or_else(|| "尚未导入数据源".to_string())?;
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
}
