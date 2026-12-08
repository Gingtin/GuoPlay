//! 会话持久化：token + 用户资料存到应用数据目录。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

static TMP_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

fn lock_unpoisoned<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 以独占临时文件（Unix `0o600`）+ 原子替换写盘，失败时清理残留临时文件。
pub(crate) fn write_file_atomic_secure(path: &Path, data: &[u8]) -> std::io::Result<()> {
    write_file_atomic_secure_inner(path, data, true)
}

/// 仅在父目录已存在时执行原子安全写盘（供失败测试断言父目录缺失时报错）。
pub(crate) fn write_file_atomic_secure_existing_dir(path: &Path, data: &[u8]) -> std::io::Result<()> {
    write_file_atomic_secure_inner(path, data, false)
}

fn write_file_atomic_secure_inner(
    path: &Path,
    data: &[u8],
    create_parent: bool,
) -> std::io::Result<()> {
    use std::io::Write;
    if create_parent {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let file_name = path.file_name().and_then(|s| s.to_str()).unwrap_or("file");
    let seq = TMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp = path.with_file_name(format!("{file_name}.tmp.{}.{seq}", std::process::id()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let write_res = opts.open(&temp).and_then(|mut file| {
        file.write_all(data)?;
        file.sync_all()
    });
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&temp);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&temp, path) {
        let _ = std::fs::remove_file(&temp);
        return Err(err);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct Session {
    // 旧版本没有 origin：不能推断其 token 属于哪个镜像，升级后必须重新登录。
    #[serde(default)]
    pub origin: String,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub user: serde_json::Value,
}

#[derive(Default)]
struct SessionState {
    file: Option<PathBuf>,
    current: Session,
}

pub struct SessionStore {
    state: Mutex<SessionState>,
}

impl SessionStore {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(SessionState::default()),
        }
    }

    pub fn bind(&self, dir: PathBuf) {
        let mut path = dir;
        path.push("session.json");
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let mut loaded = Session::default();
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Ok(sess) = serde_json::from_str::<Session>(&text) {
                loaded = sess;
            }
        }
        let mut state = lock_unpoisoned(&self.state);
        state.current = loaded;
        state.file = Some(path);
    }

    pub fn token(&self, origin: &str) -> Option<String> {
        let state = lock_unpoisoned(&self.state);
        (state.current.origin == origin && !state.current.token.is_empty())
            .then(|| state.current.token.clone())
    }

    pub fn user(&self, origin: &str) -> serde_json::Value {
        let state = lock_unpoisoned(&self.state);
        if state.current.origin == origin && !state.current.token.is_empty() {
            state.current.user.clone()
        } else {
            serde_json::Value::Null
        }
    }

    pub fn set(&self, origin: &str, token: String, user: serde_json::Value) {
        let mut state = lock_unpoisoned(&self.state);
        state.current.origin = origin.to_string();
        state.current.token = token;
        state.current.user = user;
        Self::persist_locked(&state);
    }

    pub fn clear(&self) {
        let mut state = lock_unpoisoned(&self.state);
        state.current.token.clear();
        state.current.origin.clear();
        state.current.user = serde_json::Value::Null;
        Self::persist_locked(&state);
    }

    fn persist_locked(state: &SessionState) {
        if let Some(path) = state.file.as_ref() {
            if let Ok(text) = serde_json::to_string_pretty(&state.current) {
                let _ = write_file_atomic_secure(path, text.as_bytes());
            }
        }
    }
}

fn remove_session_files(dir: &Path) {
    let _ = std::fs::remove_file(dir.join("session.json"));
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            if entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.starts_with("session.json.tmp"))
            {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

/// 导入新数据源配置时清理根级与各空间目录下残留的 `session.json`（及临时文件），防止旧会话跨配置复用。
pub fn reset_spaces_for_profile_import(app_data_dir: &Path) {
    remove_session_files(app_data_dir);
    let spaces_root = app_data_dir.join("spaces");
    if let Ok(entries) = std::fs::read_dir(&spaces_root) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if dir.is_dir() {
                remove_session_files(&dir);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn credentials_are_bound_to_origin() {
        let store = SessionStore::new();
        store.set(
            "https://line-a.example",
            "secret-token".into(),
            json!({"id": 1}),
        );
        assert_eq!(
            store.token("https://line-a.example").as_deref(),
            Some("secret-token")
        );
        assert_eq!(store.token("https://line-b.example"), None);
        assert_eq!(store.token("https://evil.example"), None);
        assert!(store.user("https://evil.example").is_null());
        store.clear();
        assert_eq!(store.token("https://line-a.example"), None);
    }

    #[test]
    fn binding_a_space_replaces_memory_and_loads_only_that_session() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("guoplay-session-{}-{unique}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("session.json"),
            r#"{"origin":"https://space-b.invalid","token":"space-b-token","user":{"id":2}}"#,
        )
        .unwrap();
        let store = SessionStore::new();
        store.set("https://space-a.invalid", "space-a-token".into(), json!({"id": 1}));
        store.bind(dir.clone());
        assert_eq!(store.token("https://space-a.invalid"), None);
        assert_eq!(
            store.token("https://space-b.invalid").as_deref(),
            Some("space-b-token")
        );
        store.bind(dir.join("missing"));
        assert_eq!(store.token("https://space-b.invalid"), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn legacy_sessions_are_not_assigned_to_current_line() {
        let store = SessionStore::new();
        store.state.lock().unwrap().current =
            serde_json::from_str(r#"{"token":"legacy","user":{"id":1}}"#).unwrap();
        assert_eq!(store.token("https://line-a.example"), None);
        assert!(store.user("https://line-a.example").is_null());
    }

    #[test]
    fn reset_spaces_for_profile_import_clears_root_and_space_sessions() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("guoplay-session-reset-{}-{unique}", std::process::id()));
        let default_dir = dir.join("spaces").join("default");
        let private_dir = dir.join("spaces").join("private");
        std::fs::create_dir_all(&default_dir).unwrap();
        std::fs::create_dir_all(&private_dir).unwrap();

        std::fs::write(dir.join("session.json"), "{}").unwrap();
        std::fs::write(dir.join("session.json.tmp"), "{}").unwrap();
        std::fs::write(default_dir.join("session.json"), "{}").unwrap();
        std::fs::write(private_dir.join("session.json"), "{}").unwrap();
        std::fs::write(private_dir.join("session.json.tmp1"), "{}").unwrap();
        std::fs::write(private_dir.join("pin.json"), "{}").unwrap();

        reset_spaces_for_profile_import(&dir);
        reset_spaces_for_profile_import(&dir.join("missing"));

        assert!(!dir.join("session.json").exists());
        assert!(!dir.join("session.json.tmp").exists());
        assert!(!default_dir.join("session.json").exists());
        assert!(!private_dir.join("session.json").exists());
        assert!(!private_dir.join("session.json.tmp1").exists());
        assert!(private_dir.join("pin.json").exists());

        std::fs::remove_dir_all(dir).unwrap();
    }
}
