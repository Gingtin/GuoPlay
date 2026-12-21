use crate::source_profile::{ProviderConfig, SourceProfile, SpaceConfig};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use once_cell::sync::Lazy;
use pbkdf2::pbkdf2_hmac;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;

const DEFAULT_SPACE: &str = "default";
const PIN_ITERATIONS: u32 = 210_000;
const PIN_FREE_ATTEMPTS: u32 = 5;
const PIN_MAX_COOLDOWN_SECS: u64 = 60;

#[derive(Default)]
struct PinThrottle {
    failures: u32,
    locked_until: Option<Instant>,
}

static ACTIVE: Lazy<RwLock<String>> = Lazy::new(|| RwLock::new(DEFAULT_SPACE.to_string()));
static ROOT: Lazy<RwLock<Option<PathBuf>>> = Lazy::new(|| RwLock::new(None));
static PIN_THROTTLE: Lazy<Mutex<HashMap<String, PinThrottle>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn check_pin_throttle(space_id: &str) -> Result<(), String> {
    let guard = PIN_THROTTLE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = guard.get(space_id) {
        if let Some(until) = entry.locked_until {
            let now = Instant::now();
            if until > now {
                let secs = (until - now).as_secs().saturating_add(1);
                return Err(format!("密码错误次数过多，请 {secs} 秒后重试"));
            }
        }
    }
    Ok(())
}

fn record_pin_failure(space_id: &str) {
    let mut guard = PIN_THROTTLE.lock().unwrap_or_else(|e| e.into_inner());
    let entry = guard.entry(space_id.to_string()).or_default();
    entry.failures = entry.failures.saturating_add(1);
    if entry.failures >= PIN_FREE_ATTEMPTS {
        let shift = (entry.failures - PIN_FREE_ATTEMPTS).min(6);
        let secs = (1u64 << shift).min(PIN_MAX_COOLDOWN_SECS);
        entry.locked_until = Some(Instant::now() + Duration::from_secs(secs));
    }
}

fn record_pin_success(space_id: &str) {
    let mut guard = PIN_THROTTLE.lock().unwrap_or_else(|e| e.into_inner());
    guard.remove(space_id);
}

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

pub fn activate(space_id: &str) -> Result<(), String> {
    if !crate::source_profile::valid_space_id(space_id) {
        return Err("空间 id 无效".to_string());
    }
    *write_lock(&ACTIVE) = space_id.to_string();
    Ok(())
}

pub fn reset_to_default() {
    let preserved_locked_ids: std::collections::HashSet<String> =
        crate::source_profile::current_profile()
            .map(|profile| {
                profile
                    .spaces
                    .into_iter()
                    .filter(|space| space.locked && pin_exists(&space.id))
                    .map(|space| space.id)
                    .collect()
            })
            .unwrap_or_default();
    PIN_THROTTLE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|space_id, _| preserved_locked_ids.contains(space_id));
    let _ = activate(DEFAULT_SPACE);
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

pub fn image_decryption_config() -> Option<([u8; 16], [u8; 16])> {
    match current_provider() {
        Some(ProviderConfig::RestPool { media_decrypt, .. }) => media_decrypt.resolved_key_iv(),
        Some(ProviderConfig::StandardContent { .. }) | None => None,
    }
}

pub fn space_dir(space_id: &str) -> Result<PathBuf, String> {
    if !crate::source_profile::valid_space_id(space_id) {
        return Err("空间 id 无效".to_string());
    }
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
    if space.locked {
        check_pin_throttle(space_id)?;
        if !verify_pin_file(space_id, pin.unwrap_or_default()) {
            record_pin_failure(space_id);
            return Err("空间密码错误或尚未设置".to_string());
        }
        record_pin_success(space_id);
    }
    Ok(space)
}

pub fn set_pin(space_id: &str, pin: &str, current_pin: Option<&str>) -> Result<(), String> {
    if !crate::source_profile::valid_space_id(space_id) {
        return Err("空间 id 无效".to_string());
    }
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
    if pin_exists(space_id) {
        check_pin_throttle(space_id)?;
        let supplied = current_pin.unwrap_or_default();
        if supplied.is_empty() || !verify_pin_file(space_id, supplied) {
            record_pin_failure(space_id);
            return Err("当前空间密码错误".to_string());
        }
        record_pin_success(space_id);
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
    let payload = serde_json::to_string_pretty(&record).map_err(|e| e.to_string())?;
    crate::session::write_file_atomic_secure(&path, payload.as_bytes())
        .map_err(|_| "无法保存空间密码".to_string())?;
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
pub(crate) struct TestRuntimeGuard {
    _lock: std::sync::MutexGuard<'static, ()>,
    prev_profile: Option<SourceProfile>,
    prev_root: Option<PathBuf>,
    prev_active: String,
    temp_dir: PathBuf,
}

#[cfg(test)]
impl Drop for TestRuntimeGuard {
    fn drop(&mut self) {
        crate::line_health::reset_spaces_for_profile_import(&self.temp_dir);
        crate::net::reset_space_bases_for_profile_import(&self.temp_dir);
        let _ = crate::source_profile::swap_profile_for_test(self.prev_profile.take());
        *write_lock(&ROOT) = self.prev_root.take();
        *write_lock(&ACTIVE) = std::mem::take(&mut self.prev_active);
        let _ = std::fs::remove_dir_all(&self.temp_dir);
    }
}

#[cfg(test)]
pub(crate) fn test_runtime_guard(temp_dir: PathBuf) -> TestRuntimeGuard {
    static TEST_RUNTIME_LOCK: Lazy<std::sync::Mutex<()>> = Lazy::new(|| std::sync::Mutex::new(()));
    let lock = TEST_RUNTIME_LOCK
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    let prev_profile = crate::source_profile::swap_profile_for_test(None);
    let prev_root = read_lock(&ROOT).clone();
    let prev_active = read_lock(&ACTIVE).clone();
    TestRuntimeGuard {
        _lock: lock,
        prev_profile,
        prev_root,
        prev_active,
        temp_dir,
    }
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

    #[test]
    fn space_dir_and_activate_reject_traversal_and_pin_requires_current_when_already_set() {
        assert!(space_dir("../escape").is_err());
        assert!(space_dir("bad/id").is_err());
        assert!(activate("../escape").is_err());
        assert!(activate("").is_err());

        let dir = std::env::temp_dir().join(format!("guoplay-space-pin-{}", std::process::id()));
        let _guard = test_runtime_guard(dir.clone());
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        crate::source_profile::import_json(
            &dir,
            include_str!("../../source-profile.example.json"),
        )
        .unwrap();
        bind(&dir);

        // 初次设密允许 current_pin = None
        set_pin("private", "1234", None).unwrap();
        assert!(validate_switch("private", Some("1234")).is_ok());

        // 已有密码时，不传或传错 current_pin 必须被拒绝且不覆盖原密码
        assert!(set_pin("private", "5678", None).is_err());
        assert!(set_pin("private", "5678", Some("0000")).is_err());
        assert!(validate_switch("private", Some("1234")).is_ok());

        // 提供正确 current_pin 才允许更新为新密码
        set_pin("private", "5678", Some("1234")).unwrap();
        assert!(validate_switch("private", Some("1234")).is_err());
        assert!(validate_switch("private", Some("5678")).is_ok());
    }

    #[test]
    fn reset_to_default_preserves_pin_throttle_for_locked_space_with_pin() {
        let dir = std::env::temp_dir().join(format!("guoplay-space-throttle-{}", std::process::id()));
        let _guard = test_runtime_guard(dir.clone());
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        crate::source_profile::import_json(
            &dir,
            include_str!("../../source-profile.example.json"),
        )
        .unwrap();
        bind(&dir);
        set_pin("private", "1234", None).unwrap();

        for _ in 0..PIN_FREE_ATTEMPTS {
            assert!(validate_switch("private", Some("0000")).is_err());
        }
        assert!(check_pin_throttle("private").is_err());

        // Re-importing profile while locked space keeps pin.json must NOT clear its lockout throttle.
        crate::source_profile::import_json(
            &dir,
            include_str!("../../source-profile.example.json"),
        )
        .unwrap();
        reset_to_default();
        assert!(check_pin_throttle("private").is_err());

        // Removing the lock clears throttle for that space.
        let mut unlocked: SourceProfile =
            serde_json::from_str(include_str!("../../source-profile.example.json")).unwrap();
        if let Some(private) = unlocked.spaces.iter_mut().find(|s| s.id == "private") {
            private.locked = false;
        }
        crate::source_profile::import_json(&dir, &serde_json::to_string(&unlocked).unwrap())
            .unwrap();
        reset_to_default();
        assert!(check_pin_throttle("private").is_ok());
    }
}
