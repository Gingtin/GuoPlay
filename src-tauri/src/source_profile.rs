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

impl SourceProfile {
    fn normalize_in_place(&mut self) {
        for space in &mut self.spaces {
            match &mut space.provider {
                ProviderConfig::StandardContent { base_url, .. } => {
                    if let Some(norm) = normalize_profile_base(base_url) {
                        *base_url = norm;
                    }
                }
                ProviderConfig::RestPool {
                    fixed_bases,
                    publish_page,
                    trusted_auth_origins,
                    ..
                } => {
                    for raw in fixed_bases.iter_mut() {
                        if let Some(norm) = normalize_base(raw) {
                            *raw = norm;
                        }
                    }
                    if let Some(page) = publish_page.as_mut() {
                        let trimmed = page.trim().to_string();
                        *page = trimmed;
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
}

pub fn bind(dir: &Path) {
    let path = dir.join(PROFILE_FILE);
    let loaded = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| {
            let clean = text.trim_start_matches('\u{feff}');
            serde_json::from_str::<SourceProfile>(clean).ok()
        })
        .and_then(|mut profile| {
            if profile.validate().is_ok() {
                profile.normalize_in_place();
                Some(profile)
            } else {
                None
            }
        });
    set_profile(loaded);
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
}
