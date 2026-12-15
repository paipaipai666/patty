use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};


pub fn data_dir() -> PathBuf {
    TEST_DATA_DIR
        .lock()
        .unwrap()
        .clone()
        .unwrap_or_else(|| {
            std::env::var_os("APPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("."))
                .join("Patty")
        })
}

#[doc(hidden)]
pub fn set_data_dir_for_test(dir: PathBuf) {
    *TEST_DATA_DIR.lock().unwrap() = Some(dir);
    *SETTINGS_CACHE.lock().unwrap() = None;
}


#[doc(hidden)]
pub static TEST_ENV_LOCK: Mutex<()> = Mutex::new(());

static TEST_DATA_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

pub fn default_settings() -> Value {
    json!({
        "theme": "dark",
        "windowMaterial": "auto",
        "desktopNotifications": true,
        "fontFamily": "Cascadia Code",
        "fontSize": 14,
        "cursorStyle": "bar",
        "cursorBlink": true,
        "opacity": 1.0,
        "scrollback": 5000,
        "defaultShell": "powershell",
        "sidebarPosition": "left",
        "shortcuts": {
            "commandPalette": "Ctrl+Shift+P",
            "turnDirectory": "Ctrl+Shift+J",
            "previousTurn": "Ctrl+Shift+PageUp",
            "nextTurn": "Ctrl+Shift+PageDown",
            "returnToLive": "Ctrl+Shift+End",
            "newTerminal": "Ctrl+T",
            "closeTerminal": "Ctrl+W",
            "nextTab": "Ctrl+]",
            "prevTab": "Ctrl+[",
            "toggleSidebar": "Ctrl+B",
            "settings": "Ctrl+,",
            "splitHorizontal": "Ctrl+Shift+D",
            "splitVertical": "Ctrl+Shift+E",
            "closePane": "Ctrl+Shift+W"
        },
        "customThemes": [],
        "sshProfiles": [],
        "notifications": { "claudeCode": true, "openCode": true, "codex": true, "ohMyPi": true, "qwenCode": true, "copilotCli": true }
    })
}

pub fn default_state() -> Value {

    json!({
        "sessions": [],
        "collections": [],
        "activeSessionId": null,
        "sidebarVisible": true,
        "sidebarWidth": 264,
        "workspaces": [],
        "activeWorkspaceId": null
    })
}

fn deep_merge_subobject(defaults: &Value, parsed: &Value, target: &mut Value, key: &str) {
    let mut merged = defaults.get(key).and_then(Value::as_object).cloned().unwrap_or_default();
    if let Some(p) = parsed.get(key).and_then(Value::as_object) {
        for (k, v) in p {
            merged.insert(k.clone(), v.clone());
        }
    }
    target[key] = Value::Object(merged);
}


fn merge_json(parsed: &Value, defaults: &Value, deep_keys: &[&str], force_arrays: &[&str]) -> Value {
    let mut merged = defaults.clone();
    let obj = merged.as_object_mut().expect("defaults is an object");
    if let Some(p) = parsed.as_object() {
        for (k, v) in p {
            obj.insert(k.clone(), v.clone());
        }
    }
    for key in deep_keys {
        deep_merge_subobject(defaults, parsed, &mut merged, key);
    }
    for key in force_arrays {
        if !merged.get(key).is_some_and(Value::is_array) {
            merged[*key] = json!([]);
        }
    }
    merged
}

fn merge_settings(parsed: &Value, defaults: &Value) -> Value {
    merge_json(parsed, defaults, &["shortcuts", "notifications"], &[])
}

fn merge_state(parsed: &Value, defaults: &Value) -> Value {
    merge_json(parsed, defaults, &[], &["sessions", "collections"])
}

fn load_json_from(path: &Path, defaults: &Value, merge: fn(&Value, &Value) -> Value) -> Value {
    let Ok(raw) = fs::read_to_string(path) else {
        return defaults.clone();
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(parsed) => merge(&parsed, defaults),
        Err(_) => defaults.clone(),
    }
}

pub(crate) fn save_atomic_to(path: &Path, data: &Value) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    let payload = serde_json::to_string_pretty(data).map_err(|e| e.to_string())?;
    fs::write(&tmp, payload).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(())
}


fn migrate_old_data_from(user_data: &Path, file_name: &str, old_app_name: &str) {
    let current = user_data.join(file_name);
    if current.exists() {
        return;
    }
    let old = user_data.with_file_name(old_app_name).join(file_name);
    if old.exists() {
        if let Err(e) = fs::create_dir_all(user_data).and_then(|_| fs::copy(&old, &current)) {
            eprintln!("[store] failed to migrate {file_name}: {e}");
        }
    }
}


static SETTINGS_CACHE: LazyLock<Mutex<Option<Value>>> = LazyLock::new(|| Mutex::new(None));

fn load_settings_uncached() -> Value {
    migrate_old_data_from(&data_dir(), "settings.json", "terminal-sidebar");
    let defaults = default_settings();
    load_json_from(&data_dir().join("settings.json"), &defaults, merge_settings)
}

pub fn load_settings() -> Value {
    let mut cache = SETTINGS_CACHE.lock().unwrap();
    if let Some(cached) = cache.as_ref() {
        return cached.clone();
    }
    let settings = load_settings_uncached();
    *cache = Some(settings.clone());
    settings
}

pub fn save_settings(settings: &Value) -> Result<(), String> {
    save_atomic_to(&data_dir().join("settings.json"), settings)?;
    *SETTINGS_CACHE.lock().unwrap() = Some(settings.clone());
    Ok(())
}


pub fn update_settings(key: &str, value: Value) -> Result<Value, String> {
    let mut cache = SETTINGS_CACHE.lock().unwrap();
    if !default_settings().as_object().unwrap().contains_key(key) {
        return Err(format!("Unknown settings key: {key}"));
    }
    let mut settings = cache.clone().unwrap_or_else(load_settings_uncached);
    settings[key] = value;
    save_atomic_to(&data_dir().join("settings.json"), &settings)?;
    *cache = Some(settings.clone());
    Ok(settings)
}

pub fn try_load_state() -> Result<Value, String> {
    let dir = data_dir();
    migrate_old_data_from(&dir, "state.json", "terminal-sidebar");
    let raw = match fs::read_to_string(dir.join("state.json")) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let legacy = dir.with_file_name("terminal-sidebar").join("state.json");
            if legacy.try_exists().map_err(|e| e.to_string())? {
                return Err("Could not migrate the previous layout".into());
            }
            return Ok(default_state());
        }
        Err(error) => return Err(error.to_string()),
    };
    let parsed: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if !parsed.get("sessions").is_some_and(Value::is_array)
        || parsed.get("collections").is_some_and(|value| !value.is_array())
    {
        return Err("Invalid saved layout".into());
    }
    let state = merge_state(&parsed, &default_state());
    validate_state(&state)?;
    Ok(state)
}

pub fn load_state() -> Value {
    try_load_state().unwrap_or_else(|_| default_state())
}

pub fn save_state(state: &Value) -> Result<(), String> {
    validate_state(state)?;
    try_load_state()?;
    save_atomic_to(&data_dir().join("state.json"), state)
}


fn validate_record_ids<'a>(state: &'a Value, key: &str) -> Result<&'a [Value], String> {
    let records = state[key]
        .as_array()
        .ok_or_else(|| format!("Invalid state: {key} must be an array"))?;
    let mut ids = HashSet::with_capacity(records.len());
    for record in records {
        let id = record.get("id").and_then(Value::as_str).unwrap_or_default();
        if id.trim().is_empty() || !ids.insert(id) {
            return Err(format!("Invalid state: missing or duplicate id in {key}"));
        }
    }
    Ok(records)
}

pub fn validate_state(state: &Value) -> Result<(), String> {
    let obj = state.as_object().ok_or("Invalid state payload: not an object")?;
    validate_record_ids(state, "sessions")?;
    validate_record_ids(state, "collections")?;
    if !obj.get("sidebarWidth").is_some_and(Value::is_number) {
        return Err("Invalid state: sidebarWidth must be a number".into());
    }
    if !obj.get("sidebarVisible").is_some_and(Value::is_boolean) {
        return Err("Invalid state: sidebarVisible must be a boolean".into());
    }

    if obj.contains_key("workspaces") {
        for ws in validate_record_ids(state, "workspaces")? {
            let tree = ws.get("paneTree").ok_or("Invalid state: workspace missing paneTree")?;
            if !validate_pane_tree(tree) {
                return Err("Invalid state: malformed paneTree".into());
            }
        }
    }
    Ok(())
}


fn validate_pane_tree(tree: &Value) -> bool {
    match tree.get("type").and_then(Value::as_str) {
        Some("leaf") => {
            tree.get("id").is_some_and(Value::is_string)
                && tree.get("sessionId").is_some_and(Value::is_string)
        }
        Some("split") => {
            tree.get("id").is_some_and(Value::is_string)
                && matches!(
                    tree.get("direction").and_then(Value::as_str),
                    Some("horizontal" | "vertical")
                )
                && tree.get("ratio").is_some_and(Value::is_number)
                && tree.get("first").is_some_and(validate_pane_tree)
                && tree.get("second").is_some_and(validate_pane_tree)
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_settings_deep_merges_shortcuts() {
        let parsed = json!({ "shortcuts": { "newTerminal": "Ctrl+N" } });
        let merged = merge_settings(&parsed, &default_settings());
        assert_eq!(merged["shortcuts"]["newTerminal"], "Ctrl+N");
        assert_eq!(merged["shortcuts"]["closeTerminal"], "Ctrl+W");
        assert_eq!(merged["theme"], "dark");
    }

    #[test]
    fn command_palette_shortcut_backfills_old_settings_and_preserves_custom_bindings() {
        let legacy = json!({ "shortcuts": { "newTerminal": "Ctrl+N" } });
        let merged = merge_settings(&legacy, &default_settings());
        assert_eq!(merged["shortcuts"]["commandPalette"], "Ctrl+Shift+P");
        assert_eq!(merged["shortcuts"]["newTerminal"], "Ctrl+N");
        let customized = json!({ "shortcuts": { "commandPalette": "Ctrl+Alt+P" } });
        let merged = merge_settings(&customized, &default_settings());
        assert_eq!(merged["shortcuts"]["commandPalette"], "Ctrl+Alt+P");
        assert_eq!(merged["shortcuts"]["splitHorizontal"], "Ctrl+Shift+D");
    }

    #[test]
    fn merge_settings_backfills_ssh_profiles() {

        let parsed = json!({ "theme": "light" });
        let merged = merge_settings(&parsed, &default_settings());
        assert_eq!(merged["sshProfiles"], json!([]));

        let parsed = json!({ "sshProfiles": [{ "id": "p1", "name": "prod", "host": "10.0.0.5" }] });
        let merged = merge_settings(&parsed, &default_settings());
        assert_eq!(merged["sshProfiles"][0]["host"], "10.0.0.5");
    }

    #[test]
    fn merge_settings_overrides_top_level() {
        let parsed = json!({ "fontSize": 20, "notifications": { "codex": false } });
        let merged = merge_settings(&parsed, &default_settings());
        assert_eq!(merged["fontSize"], 20);
        assert_eq!(merged["notifications"]["codex"], false);
        assert_eq!(merged["notifications"]["claudeCode"], true);
    }

    #[test]
    fn merge_state_forces_arrays() {
        let parsed = json!({ "sessions": "garbage", "sidebarWidth": 300 });
        let merged = merge_state(&parsed, &default_state());
        assert_eq!(merged["sessions"], json!([]));
        assert_eq!(merged["collections"], json!([]));
        assert_eq!(merged["sidebarWidth"], 300);
    }

    #[test]
    fn validate_state_rejects_malformed_workspaces() {

        let mut state = json!({
            "sessions": [],
            "collections": [],
            "sidebarWidth": 220,
            "sidebarVisible": true
        });
        state["workspaces"] = json!([{ "id": "w1", "paneTree": "garbage" }]);
        assert!(
            validate_state(&state).is_err(),
            "workspace with non-object paneTree must be rejected"
        );


        state["workspaces"] = json!([{ "id": "w1", "paneTree": { "type": "split" } }]);
        assert!(
            validate_state(&state).is_err(),
            "split node without first/second must be rejected"
        );
    }

    #[test]
    fn validate_state_checks_shape() {
        assert!(validate_state(&json!(null)).is_err());
        assert!(validate_state(&json!({})).is_err());
        assert!(validate_state(&json!({
            "sessions": [], "collections": [], "sidebarWidth": 220, "sidebarVisible": true
        }))
        .is_ok());
        assert!(validate_state(&json!({
            "sessions": [], "collections": [], "sidebarWidth": "220", "sidebarVisible": true
        }))
        .is_err());
    }

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("patty-store-test-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn atomic_save_and_load_roundtrip() {
        let dir = tmp_dir("roundtrip");
        let file = dir.join("settings.json");
        let data = json!({ "theme": "nord", "fontSize": 16 });
        save_atomic_to(&file, &data).unwrap();

        save_atomic_to(&file, &json!({ "theme": "light" })).unwrap();
        let loaded = load_json_from(&file, &default_settings(), merge_settings);
        assert_eq!(loaded["theme"], "light");
        assert!(!file.with_extension("json.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_file_yields_defaults() {
        let dir = tmp_dir("corrupt");
        let file = dir.join("settings.json");
        fs::write(&file, "{not json").unwrap();
        let loaded = load_json_from(&file, &default_settings(), merge_settings);
        assert_eq!(loaded, default_settings());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn default_state_shape() {
        let s = default_state();
        assert_eq!(s["sessions"], json!([]));
        assert_eq!(s["sidebarWidth"], 264);
        assert!(s["activeSessionId"].is_null());
        assert!(s["sidebarVisible"].as_bool().unwrap());
    }

    #[test]
    fn deep_merge_subobject_merges_and_preserves() {
        let defaults = json!({"a": 1, "b": 2, "nested": {"x": 10, "y": 20}});
        let parsed = json!({"a": 99, "nested": {"x": 100}});
        let mut target = defaults.clone();
        deep_merge_subobject(&defaults, &parsed, &mut target, "nested");

        assert_eq!(target["nested"]["x"], 100);

        assert_eq!(target["nested"]["y"], 20);

        assert_eq!(target["a"], 1);
        assert_eq!(target["b"], 2);
    }

    #[test]
    fn deep_merge_subobject_handles_missing_key_in_defaults() {
        let defaults = json!({"a": 1});
        let parsed = json!({"nested": {"z": 30}});
        let mut target = defaults.clone();
        deep_merge_subobject(&defaults, &parsed, &mut target, "nested");
        assert_eq!(target["nested"]["z"], 30);
    }

    #[test]
    fn save_atomic_to_creates_parent_dir() {
        let dir = tmp_dir("deep_nested");
        let file = dir.join("sub").join("nested").join("settings.json");
        let data = json!({"key": "val"});
        save_atomic_to(&file, &data).unwrap();
        assert!(file.exists());
        let loaded = load_json_from(&file, &default_settings(), merge_settings);
        assert_eq!(loaded["key"], "val");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_atomic_to_removes_tmp_on_success() {
        let dir = tmp_dir("no_tmp_left");
        let file = dir.join("state.json");
        save_atomic_to(&file, &json!({"a": 1})).unwrap();
        assert!(!file.with_extension("json.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_json_from_non_existent_path_returns_defaults() {
        let dir = tmp_dir("nonexistent");
        let loaded = load_json_from(&dir.join("nope.json"), &default_settings(), merge_settings);
        assert_eq!(loaded, default_settings());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_json_from_empty_file_returns_defaults() {
        let dir = tmp_dir("empty_file");
        let file = dir.join("settings.json");
        fs::write(&file, "").unwrap();
        let loaded = load_json_from(&file, &default_settings(), merge_settings);
        assert_eq!(loaded, default_settings());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_state_preserves_extra_keys() {
        let parsed = json!({"extraField": "hello", "sessions": []});
        let merged = merge_state(&parsed, &default_state());
        assert_eq!(merged["extraField"], "hello");
        assert_eq!(merged["sessions"], json!([]));
    }

    #[test]
    fn merge_state_preserves_saved_sidebar_width() {
        let merged = merge_state(&json!({"sidebarWidth": 220}), &default_state());
        assert_eq!(merged["sidebarWidth"], 220);
    }

    #[test]
    fn migration_copies_only_when_missing() {
        let dir = tmp_dir("migrate");
        let user_data = dir.join("Patty");
        let old_dir = dir.join("terminal-sidebar");
        fs::create_dir_all(&old_dir).unwrap();
        fs::write(old_dir.join("state.json"), r#"{"sessions":[1]}"#).unwrap();

        migrate_old_data_from(&user_data, "state.json", "terminal-sidebar");
        assert!(user_data.join("state.json").exists());


        fs::write(user_data.join("state.json"), r#"{"sessions":[2]}"#).unwrap();
        migrate_old_data_from(&user_data, "state.json", "terminal-sidebar");
        assert_eq!(
            fs::read_to_string(user_data.join("state.json")).unwrap(),
            r#"{"sessions":[2]}"#
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
