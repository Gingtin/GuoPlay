use crate::source_profile::{ProviderConfig, SourceProfile, SpaceConfig};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use once_cell::sync::Lazy;
use pbkdf2::pbkdf2_hmac;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use std::path::{Path, PathBuf};
use std::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};
use subtle::ConstantTimeEq;

const DEFAULT_SPACE: &str = "default";
const PIN_ITERATIONS: u32 = 210_000;

static ACTIVE: Lazy<RwLock<String>> = Lazy::new(|| RwLock::new(DEFAULT_SPACE.to_string()));
static ROOT: Lazy<RwLock<Option<PathBuf>>> = Lazy::new(|| RwLock::new(None));

fn read_lock<T>(lock: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(|err| err.into_inner())
}

fn write_lock<T>(lock: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    lock.write().unwrap_or_else(|err| err.into_inner())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PinRecord {
    salt: String,
    hash: String,
    iterations: u32,
}

pub fn bind(dir: &Path) {
    let root = dir.join("spaces");
    let _ = std::fs::create_dir_all(&root);
    *write_lock(&ROOT) = Some(root);
    *write_lock(&ACTIVE) = DEFAULT_SPACE.to_string();
}

pub fn active_space_id() -> String {
    read_lock(&ACTIVE).clone()
}

pub fn activate(space_id: &str) {
    *write_lock(&ACTIVE) = space_id.to_string();
}

pub fn reset_to_default() {
    activate(DEFAULT_SPACE);
}

pub fn current_space() -> Option<SpaceConfig> {
    let profile: SourceProfile = crate::source_profile::current_profile()?;
    let active = active_space_id();
    profile
        .spaces
        .iter()
        .find(|space| space.id == active)
        .or_else(|| profile.spaces.iter().find(|space| space.id == DEFAULT_SPACE))
        .cloned()
}

pub fn current_provider() -> Option<ProviderConfig> {
    current_space().map(|space| space.provider)
}

pub fn line_bases() -> Vec<String> {
    current_provider()
        .map(|provider| provider.line_bases())
        .unwrap_or_default()
}

pub fn active_base() -> Option<String> {
    line_bases().into_iter().next()
}

pub fn publish_page() -> Option<String> {
    match current_provider()? {
        ProviderConfig::RestPool { publish_page, .. } => {
            publish_page.filter(|value| !value.trim().is_empty())
        }
        ProviderConfig::StandardContent { .. } => None,
    }
}

pub fn trusted_auth_origins() -> Option<Vec<String>> {
    match current_provider()? {
        ProviderConfig::RestPool {
            trusted_auth_origins, ..
        } => Some(trusted_auth_origins),
        ProviderConfig::StandardContent { .. } => None,
    }
}

pub fn standard_content_base() -> Option<String> {
    match current_provider()? {
        ProviderConfig::StandardContent { base_url, .. } => Some(base_url),
        ProviderConfig::RestPool { .. } => None,
    }
}

pub fn image_decryption_enabled() -> bool {
    match current_provider() {
        Some(ProviderConfig::RestPool { media_decrypt, .. }) => {
            media_decrypt.enabled && media_decrypt.mode == "aes-cbc"
        }
        Some(ProviderConfig::StandardContent { .. }) => false,
        None => true,
    }
}

pub fn space_dir(space_id: &str) -> Result<PathBuf, String> {
    let root_lock = read_lock(&ROOT);
    let root = root_lock
        .as_ref()
        .ok_or_else(|| "空间存储尚未初始化".to_string())?;
    Ok(root.join(space_id))
}

fn pin_path(space_id: &str) -> Result<PathBuf, String> {
    Ok(space_dir(space_id)?.join("pin.json"))
}

fn pin_exists(space_id: &str) -> bool {
    pin_path(space_id)
        .map(|path| path.is_file())
        .unwrap_or(false)
}

pub fn state_value() -> Value {
    let spaces = crate::source_profile::current_profile()
        .map(|profile| {
            profile
                .spaces
                .iter()
                .map(|space| {
                    let bases = match &space.provider {
                        ProviderConfig::StandardContent { base_url, .. } => vec![base_url.clone()],
                        ProviderConfig::RestPool { fixed_bases, .. } => fixed_bases.clone(),
                    };
                    json!({
                        "id": space.id,
                        "name": space.name,
                        "uiMode": space.ui_mode,
                        "theme": space.theme,
                        "locked": space.locked,
                        "pinSet": pin_exists(&space.id),
                        "providerType": space.provider.provider_type(),
                        "baseUrl": bases.first(),
                        "lineCount": bases.len(),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    json!({
        "configured": crate::source_profile::configured(),
        "activeSpaceId": active_space_id(),
        "spaces": spaces,
    })
}

pub fn validate_switch(space_id: &str, pin: Option<&str>) -> Result<SpaceConfig, String> {
    let profile = crate::source_profile::current_profile()
        .ok_or_else(|| "尚未导入数据源".to_string())?;
    let space = profile
        .spaces
        .iter()
        .find(|space| space.id == space_id)
        .cloned()
        .ok_or_else(|| "空间不存在".to_string())?;
    if space.locked && !verify_pin_file(space_id, pin.unwrap_or_default()) {
        return Err("空间密码错误或尚未设置".to_string());
    }
    Ok(space)
}

pub fn set_pin(space_id: &str, pin: &str) -> Result<(), String> {
    let profile = crate::source_profile::current_profile()
        .ok_or_else(|| "尚未导入数据源".to_string())?;
    let space = profile
        .spaces
        .iter()
        .find(|space| space.id == space_id)
        .ok_or_else(|| "空间不存在".to_string())?;
    if !space.locked {
        return Err("该空间未启用密码锁".to_string());
    }
    if !(4..=32).contains(&pin.chars().count())
        || !pin
            .chars()
            .all(|ch| ch.is_ascii() && !ch.is_whitespace() && !ch.is_control())
    {
        return Err("空间密码需要为 4 到 32 位非空白字符".to_string());
    }
    let mut salt = [0u8; 16];
    getrandom::fill(&mut salt).map_err(|_| "无法生成密码盐".to_string())?;
    let record = hash_pin(pin, &salt, PIN_ITERATIONS);
    let path = pin_path(space_id)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "无法创建空间目录".to_string())?;
    }
    let temp = path.with_extension("json.tmp");
    std::fs::write(
        &temp,
        serde_json::to_string_pretty(&record).map_err(|e| e.to_string())?,
    )
    .and_then(|_| std::fs::rename(&temp, &path))
    .map_err(|_| "无法保存空间密码".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn hash_pin(pin: &str, salt: &[u8], iterations: u32) -> PinRecord {
    let mut hash = [0u8; 32];
    pbkdf2_hmac::<Sha256>(pin.as_bytes(), salt, iterations, &mut hash);
    PinRecord {
        salt: BASE64.encode(salt),
        hash: BASE64.encode(hash),
        iterations,
    }
}

fn verify_pin_record(pin: &str, record: &PinRecord) -> bool {
    if !(100_000..=1_000_000).contains(&record.iterations) {
        return false;
    }
    let Ok(salt) = BASE64.decode(&record.salt) else {
        return false;
    };
    let Ok(expected) = BASE64.decode(&record.hash) else {
        return false;
    };
    if salt.len() != 16 || expected.len() != 32 {
        return false;
    }
    let mut actual = [0u8; 32];
    pbkdf2_hmac::<Sha256>(pin.as_bytes(), &salt, record.iterations, &mut actual);
    bool::from(actual.ct_eq(&expected))
}

fn verify_pin_file(space_id: &str, pin: &str) -> bool {
    let Ok(path) = pin_path(space_id) else {
        return false;
    };
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    let Ok(record) = serde_json::from_str::<PinRecord>(&text) else {
        return false;
    };
    verify_pin_record(pin, &record)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pin_hash_round_trip_and_rejects_wrong_pin() {
        let record = hash_pin("1234", b"0123456789abcdef", PIN_ITERATIONS);
        assert!(verify_pin_record("1234", &record));
        assert!(!verify_pin_record("4321", &record));
    }

    #[test]
    fn pin_hash_rejects_invalid_work_factor() {
        let mut record = hash_pin("1234", b"0123456789abcdef", PIN_ITERATIONS);
        record.iterations = 1;
        assert!(!verify_pin_record("1234", &record));
    }
}
