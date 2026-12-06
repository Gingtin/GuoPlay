//! 会话持久化：token + 用户资料存到应用数据目录。

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

fn lock_unpoisoned<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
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

pub struct SessionStore {
    pub file: Mutex<Option<PathBuf>>,
    pub current: Mutex<Session>,
}

impl SessionStore {
    pub fn new() -> Self {
        Self {
            file: Mutex::new(None),
            current: Mutex::new(Session::default()),
        }
    }

    pub fn bind(&self, dir: PathBuf) {
        let mut path = dir;
        path.push("session.json");
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        *lock_unpoisoned(&self.current) = Session::default();
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Ok(sess) = serde_json::from_str::<Session>(&text) {
                *lock_unpoisoned(&self.current) = sess;
            }
        }
        *lock_unpoisoned(&self.file) = Some(path);
    }

    pub fn token(&self, origin: &str) -> Option<String> {
        let cur = lock_unpoisoned(&self.current);
        (cur.origin == origin && !cur.token.is_empty()).then(|| cur.token.clone())
    }

    pub fn user(&self, origin: &str) -> serde_json::Value {
        let cur = lock_unpoisoned(&self.current);
        if cur.origin == origin && !cur.token.is_empty() {
            cur.user.clone()
        } else {
            serde_json::Value::Null
        }
    }

    pub fn set(&self, origin: &str, token: String, user: serde_json::Value) {
        {
            let mut cur = lock_unpoisoned(&self.current);
            cur.origin = origin.to_string();
            cur.token = token;
            cur.user = user;
        }
        self.persist();
    }

    pub fn clear(&self) {
        {
            let mut cur = lock_unpoisoned(&self.current);
            cur.token.clear();
            cur.origin.clear();
            cur.user = serde_json::Value::Null;
        }
        self.persist();
    }

    fn persist(&self) {
        let snapshot = lock_unpoisoned(&self.current).clone();
        if let Some(path) = lock_unpoisoned(&self.file).as_ref() {
            if let Ok(text) = serde_json::to_string_pretty(&snapshot) {
                if let Some(parent) = path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let temp = path.with_extension("json.tmp");
                if std::fs::write(&temp, text)
                    .and_then(|_| std::fs::rename(&temp, path))
                    .is_ok()
                {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
                    }
                }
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
        *store.current.lock().unwrap() =
            serde_json::from_str(r#"{"token":"legacy","user":{"id":1}}"#).unwrap();
        assert_eq!(store.token("https://line-a.example"), None);
        assert!(store.user("https://line-a.example").is_null());
    }
}
