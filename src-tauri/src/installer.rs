use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

const HOOK_MATCHER: &str = "permission_prompt|idle_prompt|elicitation_dialog";

fn integration_home_override(value: Option<std::ffi::OsString>) -> Result<Option<PathBuf>, &'static str> {
    let Some(value) = value else { return Ok(None) };

    #[cfg(not(feature = "e2e"))]
    {
        let _ = value;
        Err("PATTY_E2E_INTEGRATION_HOME requires an E2E build; run npm run build:e2e")
    }

    #[cfg(feature = "e2e")]
    {
        let path = PathBuf::from(value);
        if path.is_absolute() {
            Ok(Some(path))
        } else {
            Err("PATTY_E2E_INTEGRATION_HOME must be an absolute path")
        }
    }
}

pub fn validate_integration_environment() -> Result<(), &'static str> {
    integration_home_override(std::env::var_os("PATTY_E2E_INTEGRATION_HOME")).map(|_| ())
}

fn home_dir() -> Option<PathBuf> {
    if let Some(path) = integration_home_override(std::env::var_os("PATTY_E2E_INTEGRATION_HOME")).ok()? {
        return Some(path);
    }
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()
        .map(PathBuf::from)

        .filter(|p| !p.as_os_str().is_empty())
}

fn config_path_override(name: &str) -> Option<PathBuf> {
    if std::env::var_os("PATTY_E2E_INTEGRATION_HOME").is_some() {
        return None;
    }
    std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from)
}

fn config_root(override_name: &str, fallback: &str) -> Option<PathBuf> {
    config_path_override(override_name).or_else(|| home_dir().map(|home| home.join(fallback)))
}

pub fn claude_settings_path() -> Option<PathBuf> {
    config_root("CLAUDE_CONFIG_DIR", ".claude").map(|root| root.join("settings.json"))
}

fn claude_legacy_local_settings_path() -> Option<PathBuf> {
    config_root("CLAUDE_CONFIG_DIR", ".claude").map(|root| root.join("settings.local.json"))
}

pub fn codex_settings_path() -> Option<PathBuf> {
    config_root("CODEX_HOME", ".codex").map(|root| root.join("hooks.json"))
}

pub fn qwen_settings_path() -> Option<PathBuf> {
    home_dir().map(|h| h.join(".qwen").join("settings.json"))
}

pub fn copilot_hooks_dir() -> Option<PathBuf> {
    config_root("COPILOT_HOME", ".copilot").map(|root| root.join("hooks"))
}

fn opencode_plugin_path() -> Option<PathBuf> {
    let config = config_path_override("OPENCODE_CONFIG_DIR").or_else(|| {
        config_root("XDG_CONFIG_HOME", ".config").map(|root| root.join("opencode"))
    })?;
    Some(config.join("plugins").join("patty-notifier.ts"))
}
fn hook_script_source() -> PathBuf {
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("resources")
        .join("patty-hook.ps1");
    if dev.exists() {
        return dev;
    }
    crate::pty::resource_dir()
        .join("resources")
        .join("patty-hook.ps1")
}

pub fn opencode_plugin_source() -> PathBuf {
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("resources")
        .join("opencode-patty-plugin.ts");
    if dev.exists() {
        return dev;
    }
    crate::pty::resource_dir()
        .join("resources")
        .join("opencode-patty-plugin.ts")
}

pub fn omp_hook_source() -> PathBuf {
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("resources")
        .join("omp-patty-hook.bundle.js");
    if dev.exists() {
        return dev;
    }
    crate::pty::resource_dir()
        .join("resources")
        .join("omp-patty-hook.bundle.js")
}

pub fn installed_hook_path() -> PathBuf {
    crate::store::data_dir().join("patty-hook.ps1")
}

pub fn ensure_hook_script_exists() -> PathBuf {
    let dest = installed_hook_path();
    if let Some(dir) = dest.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let source = hook_script_source();
    if source.exists() {
        let _ = fs::copy(&source, &dest);
    }
    dest
}



fn cmd_hook(matcher: &str, command: String) -> Value {
    json!({
        "matcher": matcher,
        "hooks": [{ "type": "command", "command": command, "timeout": 5 }]
    })
}


#[cfg(test)]
fn args_hook(matcher: &str, extra_args: &[&str], hook_script_path: &str) -> Value {
    let mut args = vec![
        json!("-ExecutionPolicy"),
        json!("Bypass"),
        json!("-File"),
        json!(hook_script_path),
    ];
    args.extend(extra_args.iter().map(|a| json!(a)));
    json!({
        "matcher": matcher,
        "hooks": [{
            "type": "command",
            "command": "powershell",
            "args": args
        }]
    })
}


fn upsert_hook(hooks: &mut Value, key: &str, entry: Value, is_patty: fn(&Value) -> bool) {
    let Some(obj) = hooks.as_object_mut() else { return };
    let list = obj.entry(key.to_string()).or_insert_with(|| json!([]));
    if list.is_null() {
        *list = json!([]);
    }
    let Some(arr) = list.as_array_mut() else {
        eprintln!("[installer] hook key {key}: not an array, skipping");
        return;
    };
    if let Some(idx) = arr.iter().position(is_patty) {
        arr[idx] = entry;
    } else {
        arr.push(entry);
    }
}

fn command_contains(h: &Value, needle: &str) -> bool {
    h.get("command")
        .and_then(Value::as_str)
        .is_some_and(|c| c.contains(needle))
}


fn is_patty_hook(n: &Value) -> bool {
    n.get("hooks")
        .and_then(Value::as_array)
        .is_some_and(|hooks| {
            hooks.iter().any(|h| {
                command_contains(h, "patty-hook.ps1")
                    || h
                        .get("args")
                        .and_then(Value::as_array)
                        .is_some_and(|args| {
                            args.iter().any(|a| {
                                a.as_str().is_some_and(|s| s.contains("patty-hook.ps1"))
                            })
                        })
            })
        })
}

fn is_patty_codex_hook(n: &Value) -> bool {
    n.get("hooks")
        .and_then(Value::as_array)
        .is_some_and(|hooks| {
            hooks.iter().any(|h| {
                command_contains(h, "patty-hook.ps1") && command_contains(h, "-Source \"codex\"")
            })
        })
}

fn is_patty_source_hook(n: &Value, source: &str) -> bool {
    let needle = format!("-Source \"{source}\"");
    n.get("hooks")
        .and_then(Value::as_array)
        .is_some_and(|hooks| {
            hooks.iter().any(|h| {
                command_contains(h, "patty-hook.ps1") && command_contains(h, &needle)
            })
        })
}

fn apply_claude_hooks(settings: &mut Value, hook_script_path: &str) {
    let Some(obj) = settings.as_object_mut() else {
        eprintln!("[installer] settings top level is not an object, skipping claude hook install");
        return;
    };
    let hooks = obj.entry("hooks".to_string()).or_insert_with(|| json!({}));
    if !hooks.is_object() {
        *hooks = json!({});
    }

    let base = format!("powershell -ExecutionPolicy Bypass -File \"{hook_script_path}\"");
    let with_event = |event: &str| format!("{base} -EventType {event}");

    upsert_hook(hooks, "Notification", cmd_hook(HOOK_MATCHER, base.clone()), is_patty_hook);
    upsert_hook(hooks, "Stop", cmd_hook("", base.clone()), is_patty_hook);
    upsert_hook(hooks, "StopFailure", cmd_hook("", base.clone()), is_patty_hook);
    upsert_hook(hooks, "SessionStart", cmd_hook("startup|resume", with_event("session_start")), is_patty_hook);
    upsert_hook(hooks, "SessionEnd", cmd_hook("", with_event("session_end")), is_patty_hook);
    upsert_hook(hooks, "PreToolUse", cmd_hook("", with_event("pre_tool_use")), is_patty_hook);
    upsert_hook(hooks, "PostToolUse", cmd_hook("", with_event("post_tool_use")), is_patty_hook);
    upsert_hook(hooks, "UserPromptSubmit", cmd_hook("", with_event("user_prompt_submit")), is_patty_hook);
}

fn apply_codex_hooks(settings: &mut Value, hook_script_path: &str) {
    let hook_command = format!("powershell -ExecutionPolicy Bypass -File \"{hook_script_path}\" -Source \"codex\"");
    let Some(obj) = settings.as_object_mut() else {
        eprintln!("[installer] settings top level is not an object, skipping codex hook install");
        return;
    };
    let hooks = obj.entry("hooks".to_string()).or_insert_with(|| json!({}));
    if !hooks.is_object() {
        *hooks = json!({});
    }

    upsert_hook(hooks, "SessionStart", cmd_hook("startup|resume", hook_command.clone()), is_patty_codex_hook);
    upsert_hook(hooks, "PermissionRequest", cmd_hook("", hook_command.clone()), is_patty_codex_hook);
    upsert_hook(hooks, "Stop", cmd_hook("", hook_command.clone()), is_patty_codex_hook);
    upsert_hook(hooks, "PreToolUse", cmd_hook("", hook_command.clone()), is_patty_codex_hook);
    upsert_hook(hooks, "PostToolUse", cmd_hook("", hook_command.clone()), is_patty_codex_hook);
    upsert_hook(hooks, "UserPromptSubmit", cmd_hook("", hook_command), is_patty_codex_hook);
}

fn apply_qwen_hooks(settings: &mut Value, hook_script_path: &str) {
    let hook_command = format!("powershell -ExecutionPolicy Bypass -File \"{hook_script_path}\" -Source \"qwen-code\"");
    let is_patty = |n: &Value| is_patty_source_hook(n, "qwen-code");
    let Some(obj) = settings.as_object_mut() else {
        eprintln!("[installer] settings top level is not an object, skipping qwen hook install");
        return;
    };
    let hooks = obj.entry("hooks".to_string()).or_insert_with(|| json!({}));
    if !hooks.is_object() {
        *hooks = json!({});
    }

    upsert_hook(hooks, "SessionStart", cmd_hook("startup|resume", hook_command.clone()), is_patty);
    upsert_hook(hooks, "SessionEnd", cmd_hook("", hook_command.clone()), is_patty);
    upsert_hook(hooks, "Notification", cmd_hook(HOOK_MATCHER, hook_command.clone()), is_patty);
    upsert_hook(hooks, "PermissionRequest", cmd_hook("", hook_command.clone()), is_patty);
    upsert_hook(hooks, "Stop", cmd_hook("", hook_command.clone()), is_patty);
    upsert_hook(hooks, "StopFailure", cmd_hook("", hook_command.clone()), is_patty);
    upsert_hook(hooks, "PreToolUse", cmd_hook("", hook_command.clone()), is_patty);
    upsert_hook(hooks, "PostToolUse", cmd_hook("", hook_command.clone()), is_patty);
    upsert_hook(hooks, "UserPromptSubmit", cmd_hook("", hook_command), is_patty);
}

fn install_at(settings_path: &PathBuf, apply: fn(&mut Value, &str), hook_script_path: &str) {
    let mut settings = if settings_path.exists() {
        match fs::read_to_string(settings_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        {
            Some(s) => s,
            None => {

                eprintln!("[installer] failed to parse, leaving untouched: {}", settings_path.display());
                return;
            }
        }
    } else {
        json!({})
    };

    if !settings.is_object() {
        eprintln!("[installer] top level is not an object, leaving untouched: {}", settings_path.display());
        return;
    }

    apply(&mut settings, hook_script_path);


    if let Err(e) = crate::store::save_atomic_to(settings_path, &settings) {
        eprintln!("[installer] failed to write {}: {e}", settings_path.display());
    }
}



pub fn ensure_claude_code_hook() {
    let Some(settings_path) = claude_settings_path() else {
        eprintln!("[installer] no home directory (USERPROFILE/HOME unset) — skipping claude hook install");
        return;
    };
    let hook_script = ensure_hook_script_exists();

    if let Some(legacy) = claude_legacy_local_settings_path() {
        strip_patty_hooks(&legacy);
    }
    install_at(&settings_path, apply_claude_hooks, &hook_script.to_string_lossy());
}


fn strip_patty_hooks(path: &PathBuf) {
    let Ok(raw) = fs::read_to_string(path) else { return };
    let Ok(mut settings) = serde_json::from_str::<Value>(&raw) else { return };
    let Some(hooks) = settings.get_mut("hooks").and_then(Value::as_object_mut) else { return };
    let mut changed = false;
    for list in hooks.values_mut() {
        if let Some(arr) = list.as_array_mut() {
            let before = arr.len();
            arr.retain(|h| !is_patty_hook(h));
            changed |= arr.len() != before;
        }
    }
    if changed {
        if let Err(e) = crate::store::save_atomic_to(path, &settings) {
            eprintln!("[installer] failed to write {}: {e}", path.display());
        }
    }
}

pub fn ensure_codex_hook() {
    let Some(settings_path) = codex_settings_path() else {
        eprintln!("[installer] no home directory (USERPROFILE/HOME unset) — skipping codex hook install");
        return;
    };
    let hook_script = ensure_hook_script_exists();
    install_at(&settings_path, apply_codex_hooks, &hook_script.to_string_lossy());
}

pub fn ensure_qwen_hook() {
    let Some(settings_path) = qwen_settings_path() else {
        eprintln!("[installer] no home directory (USERPROFILE/HOME unset) — skipping qwen hook install");
        return;
    };
    let hook_script = ensure_hook_script_exists();
    install_at(&settings_path, apply_qwen_hooks, &hook_script.to_string_lossy());
}

pub fn remove_qwen_hook() {
    if let Some(p) = qwen_settings_path() {
        strip_source_hooks(&p, "qwen-code");
    }
}

fn strip_source_hooks(path: &PathBuf, source: &str) {
    let Ok(raw) = fs::read_to_string(path) else { return };
    let Ok(mut settings) = serde_json::from_str::<Value>(&raw) else { return };
    let Some(hooks) = settings.get_mut("hooks").and_then(Value::as_object_mut) else { return };
    let mut changed = false;
    for list in hooks.values_mut() {
        if let Some(arr) = list.as_array_mut() {
            let before = arr.len();
            arr.retain(|h| !is_patty_source_hook(h, source));
            changed |= arr.len() != before;
        }
    }
    if changed {
        if let Err(e) = crate::store::save_atomic_to(path, &settings) {
            eprintln!("[installer] failed to write {}: {e}", path.display());
        }
    }
}


fn apply_copilot_hooks_file(hook_script_path: &str) -> Value {
    let ps = format!("powershell -NoProfile -ExecutionPolicy Bypass -File \"{hook_script_path}\" -Source \"copilot-cli\"");
    let with_event = |event: &str| format!("{ps} -EventType {event}");
    let entry = |cmd: String| json!([{ "type": "command", "powershell": cmd, "timeoutSec": 5 }]);

    json!({
        "version": 1,
        "hooks": {
            "sessionStart": entry(with_event("session_start")),
            "sessionEnd": entry(with_event("session_end")),
            "agentStop": entry(with_event("stop")),
            "errorOccurred": entry(with_event("error")),
            "preToolUse": entry(with_event("pre_tool_use")),
            "postToolUse": entry(with_event("post_tool_use")),
            "userPromptSubmitted": entry(with_event("user_prompt_submit")),
        }
    })
}

pub fn ensure_copilot_hook() {
    let Some(dir) = copilot_hooks_dir() else {
        eprintln!("[installer] no home directory (USERPROFILE/HOME unset) — skipping copilot hook install");
        return;
    };
    let hook_script = ensure_hook_script_exists();
    if let Err(e) = fs::create_dir_all(&dir) {
        eprintln!("[installer] copilot hooks dir: {e}");
        return;
    }
    let dest = dir.join("patty-notifier.json");
    let doc = apply_copilot_hooks_file(&hook_script.to_string_lossy());
    if let Err(e) = crate::store::save_atomic_to(&dest, &doc) {
        eprintln!("[installer] failed to write {}: {e}", dest.display());
    }
}

pub fn remove_copilot_hook() {
    if let Some(dir) = copilot_hooks_dir() {
        remove_file_if_present(dir.join("patty-notifier.json"), "copilot hook file");
    }
}


pub fn remove_claude_code_hook() {
    if let Some(p) = claude_settings_path() {
        strip_patty_hooks(&p);
    }
    if let Some(p) = claude_legacy_local_settings_path() {
        strip_patty_hooks(&p);
    }
}

pub fn remove_codex_hook() {
    if let Some(p) = codex_settings_path() {
        strip_patty_hooks(&p);
    }
}

fn remove_file_if_present(path: PathBuf, what: &str) {
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => eprintln!("[installer] remove {what}: {e}"),
    }
}

pub fn remove_opencode_plugin() {
    if let Some(path) = opencode_plugin_path() {
        remove_file_if_present(path, "opencode plugin");
    }
}

pub fn remove_omp_hook() {
    if let Some(home) = home_dir() {
        remove_file_if_present(
            home.join(".omp").join("agent").join("extensions").join("patty-notifier.ts"),
            "omp hook",
        );
    }
}


pub fn sync_notification_tools(settings: &Value) {
    let on = |key: &str| settings["notifications"][key].as_bool().unwrap_or(true);
    if on("claudeCode") { ensure_claude_code_hook() } else { remove_claude_code_hook() }
    if on("openCode") { ensure_opencode_plugin() } else { remove_opencode_plugin() }
    if on("codex") { ensure_codex_hook() } else { remove_codex_hook() }
    if on("ohMyPi") { ensure_omp_hook() } else { remove_omp_hook() }
    if on("qwenCode") { ensure_qwen_hook() } else { remove_qwen_hook() }
    if on("copilotCli") { ensure_copilot_hook() } else { remove_copilot_hook() }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum HookSync {
    Written(u64),
    Unchanged(u64),
}

fn sync_hook_file(source: &Path, dest: &Path) -> std::io::Result<HookSync> {
    let incoming = fs::read(source)?;
    if fs::read(dest).is_ok_and(|current| current == incoming) {
        return Ok(HookSync::Unchanged(incoming.len() as u64));
    }
    let staged = dest.with_extension("ts.tmp");
    fs::write(&staged, &incoming)?;
    if let Err(e) = fs::rename(&staged, dest) {
        let _ = fs::remove_file(&staged);
        return Err(e);
    }
    Ok(HookSync::Written(incoming.len() as u64))
}

pub fn ensure_opencode_plugin() {
    let Some(dest) = opencode_plugin_path() else {
        eprintln!("[installer] no home directory (USERPROFILE/HOME unset) — skipping opencode plugin install");
        return;
    };
    let source = opencode_plugin_source();
    let Some(dest_dir) = dest.parent() else { return };
    if let Err(e) = fs::create_dir_all(dest_dir) {
        eprintln!("[installer] opencode plugin dir: {e}");
        return;
    }
    if source.exists() {
        if let Err(e) = sync_hook_file(&source, &dest) {
            eprintln!("[installer] opencode plugin copy: {e}");
        }
    } else {
        eprintln!("[installer] opencode plugin source not found: {}", source.display());
    }
}

pub fn ensure_omp_hook() {
    let source = omp_hook_source();

    let Some(home) = home_dir() else {
        eprintln!("[installer] no home directory (USERPROFILE/HOME unset) — skipping omp hook install");
        return;
    };
    let dest_dir = home.join(".omp").join("agent").join("extensions");
    let dest = dest_dir.join("patty-notifier.ts");
    if let Err(e) = fs::create_dir_all(&dest_dir) {
        eprintln!("[installer] omp extensions dir: {e}");
        return;
    }
    if source.exists() {
        match sync_hook_file(&source, &dest) {
            Ok(HookSync::Written(bytes)) => {
                eprintln!("[installer] omp hook installed: {bytes} bytes -> {}", dest.display())
            }
            Ok(HookSync::Unchanged(bytes)) => {
                eprintln!("[installer] omp hook unchanged: {bytes} bytes")
            }
            Err(e) => eprintln!("[installer] omp hook copy: {e}"),
        }
    } else {
        eprintln!("[installer] omp hook source not found: {}", source.display());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct IntegrationHomeRestore(Option<std::ffi::OsString>);

    impl Drop for IntegrationHomeRestore {
        fn drop(&mut self) {
            match &self.0 {
                Some(value) => std::env::set_var("PATTY_E2E_INTEGRATION_HOME", value),
                None => std::env::remove_var("PATTY_E2E_INTEGRATION_HOME"),
            }
        }
    }

    #[test]
    fn absent_integration_override_preserves_normal_startup() {
        assert_eq!(integration_home_override(None), Ok(None));
    }

    #[test]
    fn integration_override_rejects_empty_and_relative_paths() {
        for value in ["", "relative", "../outside"] {
            assert!(integration_home_override(Some(value.into())).is_err());
        }
    }

    #[test]
    fn integration_home_override_never_uses_the_user_profile() {
        let _env_guard = crate::store::TEST_ENV_LOCK.lock().unwrap();
        let _restore = IntegrationHomeRestore(std::env::var_os("PATTY_E2E_INTEGRATION_HOME"));
        let isolated = std::env::temp_dir().join("patty-integration-path-test");
        std::env::set_var("PATTY_E2E_INTEGRATION_HOME", &isolated);

        #[cfg(feature = "e2e")]
        {
            assert_eq!(validate_integration_environment(), Ok(()));
            assert_eq!(claude_settings_path(), Some(isolated.join(".claude/settings.json")));
            assert_eq!(claude_legacy_local_settings_path(), Some(isolated.join(".claude/settings.local.json")));
            assert_eq!(codex_settings_path(), Some(isolated.join(".codex/hooks.json")));
            assert_eq!(qwen_settings_path(), Some(isolated.join(".qwen/settings.json")));
            assert_eq!(copilot_hooks_dir(), Some(isolated.join(".copilot/hooks")));
        }

        #[cfg(not(feature = "e2e"))]
        {
            assert!(validate_integration_environment().is_err());
            assert_eq!(home_dir(), None);
            assert_eq!(claude_settings_path(), None);
        }
    }

    #[test]
    fn upsert_appends_then_replaces() {
        let mut hooks = json!({});
        let entry = cmd_hook("", "powershell -File \"X/patty-hook.ps1\"".into());
        upsert_hook(&mut hooks, "Stop", entry.clone(), is_patty_hook);
        assert_eq!(hooks["Stop"].as_array().unwrap().len(), 1);


        hooks["Stop"].as_array_mut().unwrap().push(cmd_hook("", "echo hi".into()));
        let updated = cmd_hook("m", "powershell -File \"Y/patty-hook.ps1\"".into());
        upsert_hook(&mut hooks, "Stop", updated, is_patty_hook);
        let list = hooks["Stop"].as_array().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["matcher"], "m");
        assert_eq!(list[1]["hooks"][0]["command"], "echo hi");
    }

    #[test]
    fn upsert_replaces_legacy_args_form_entry() {

        let mut hooks = json!({});
        hooks["Stop"] = json!([args_hook("", &[], "X/patty-hook.ps1")]);
        upsert_hook(&mut hooks, "Stop", cmd_hook("", "powershell -File \"X/patty-hook.ps1\"".into()), is_patty_hook);
        let list = hooks["Stop"].as_array().unwrap();
        assert_eq!(list.len(), 1);
        assert!(list[0]["hooks"][0]["command"].as_str().unwrap().contains("patty-hook.ps1"));
    }

    #[test]
    fn claude_apply_builds_all_keys() {
        let mut settings = json!({ "model": "opus" });
        apply_claude_hooks(&mut settings, "C:/Patty/patty-hook.ps1");
        for key in ["Notification", "Stop", "StopFailure", "SessionStart", "SessionEnd", "PreToolUse", "PostToolUse", "UserPromptSubmit"] {
            assert!(settings["hooks"].get(key).is_some(), "missing {key}");
        }
        assert_eq!(settings["model"], "opus");
        assert_eq!(settings["hooks"]["Notification"][0]["matcher"], HOOK_MATCHER);

        let cmd = settings["hooks"]["SessionStart"][0]["hooks"][0]["command"].as_str().unwrap();
        assert!(cmd.starts_with("powershell -ExecutionPolicy Bypass -File "));
        assert!(cmd.contains("patty-hook.ps1"));
        assert!(cmd.ends_with("-EventType session_start"));
        assert!(settings["hooks"]["SessionStart"][0]["hooks"][0].get("args").is_none());

        let stop = settings["hooks"]["Stop"][0]["hooks"][0]["command"].as_str().unwrap();
        assert!(!stop.contains("-EventType"));
    }

    #[test]
    fn codex_apply_builds_all_keys_with_source() {
        let mut settings = json!({});
        apply_codex_hooks(&mut settings, "C:/Patty/patty-hook.ps1");
        for key in ["SessionStart", "PermissionRequest", "Stop", "PreToolUse", "PostToolUse", "UserPromptSubmit"] {
            assert!(settings["hooks"].get(key).is_some(), "missing {key}");
        }
        assert!(settings["hooks"]["Stop"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .contains("-Source \"codex\""));
    }

    #[test]
    fn qwen_apply_builds_keys_with_source() {
        let mut settings = json!({ "model": "qwen3" });
        apply_qwen_hooks(&mut settings, "C:/Patty/patty-hook.ps1");
        for key in ["SessionStart", "SessionEnd", "Notification", "PermissionRequest", "Stop", "StopFailure", "PreToolUse", "PostToolUse", "UserPromptSubmit"] {
            assert!(settings["hooks"].get(key).is_some(), "missing {key}");
        }
        assert_eq!(settings["model"], "qwen3");
        assert!(settings["hooks"]["SessionStart"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .contains("-Source \"qwen-code\""));
    }

    #[test]
    fn copilot_hooks_file_shape() {
        let doc = apply_copilot_hooks_file("C:/Patty/patty-hook.ps1");
        assert_eq!(doc["version"], 1);
        for key in ["sessionStart", "sessionEnd", "agentStop", "errorOccurred", "preToolUse", "postToolUse", "userPromptSubmitted"] {
            assert!(doc["hooks"].get(key).is_some(), "missing {key}");
        }
        let cmd = doc["hooks"]["sessionStart"][0]["powershell"].as_str().unwrap();
        assert!(cmd.contains("patty-hook.ps1"));
        assert!(cmd.contains("-Source \"copilot-cli\""));
        assert!(cmd.contains("-EventType session_start"));
        assert_eq!(doc["hooks"]["sessionStart"][0]["timeoutSec"], 5);
    }

    #[test]
    fn claude_hooks_carry_a_timeout_so_a_hung_hook_cannot_block_the_cli() {
        let mut settings = json!({});
        apply_claude_hooks(&mut settings, "X/patty-hook.ps1");
        for key in ["Notification", "Stop", "StopFailure", "SessionStart", "SessionEnd", "PreToolUse", "PostToolUse", "UserPromptSubmit"] {
            let entry = &settings["hooks"][key][0]["hooks"][0];
            assert_eq!(entry["timeout"], 5, "{key} is missing a timeout");
        }
    }

    #[test]
    fn codex_hooks_carry_a_timeout_so_a_hung_hook_cannot_block_the_cli() {
        let mut settings = json!({});
        apply_codex_hooks(&mut settings, "X/patty-hook.ps1");
        for key in ["SessionStart", "PermissionRequest", "Stop", "PreToolUse", "PostToolUse", "UserPromptSubmit"] {
            let entry = &settings["hooks"][key][0]["hooks"][0];
            assert_eq!(entry["timeout"], 5, "{key} is missing a timeout");
        }
    }

    #[test]
    fn qwen_hooks_carry_a_timeout_so_a_hung_hook_cannot_block_the_cli() {
        let mut settings = json!({});
        apply_qwen_hooks(&mut settings, "X/patty-hook.ps1");
        for key in ["SessionStart", "SessionEnd", "Notification", "PermissionRequest", "Stop", "StopFailure", "PreToolUse", "PostToolUse", "UserPromptSubmit"] {
            let entry = &settings["hooks"][key][0]["hooks"][0];
            assert_eq!(entry["timeout"], 5, "{key} is missing a timeout");
        }
    }

    #[test]
    fn install_leaves_corrupt_claude_settings_untouched() {
        let dir = std::env::temp_dir().join(format!("patty-installer-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("settings.json");
        fs::write(&file, "{corrupt").unwrap();
        install_at(&file, apply_claude_hooks, "X/patty-hook.ps1");
        assert_eq!(fs::read_to_string(&file).unwrap(), "{corrupt");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn strip_removes_only_patty_hooks() {
        let dir = std::env::temp_dir().join(format!("patty-strip-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("settings.json");
        let patty_cmd = cmd_hook("", "powershell -File \"X/patty-hook.ps1\"".into());
        let patty_args = args_hook("", &["-EventType", "session_start"], "X/patty-hook.ps1");
        let other = cmd_hook("Bash", "rtk hook claude".into());
        fs::write(
            &file,
            serde_json::to_string(&json!({
                "hooks": { "Stop": [patty_cmd, other], "SessionStart": [patty_args] }
            }))
            .unwrap(),
        )
        .unwrap();
        strip_patty_hooks(&file);
        let written: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(written["hooks"]["Stop"].as_array().unwrap().len(), 1);
        assert_eq!(written["hooks"]["Stop"][0]["hooks"][0]["command"], "rtk hook claude");
        assert_eq!(written["hooks"]["SessionStart"].as_array().unwrap().len(), 0);

        strip_patty_hooks(&file);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn is_patty_codex_hook_matches() {
        let entry = cmd_hook("startup|resume", "powershell -File \"C:/patty-hook.ps1\" -Source \"codex\"".into());
        assert!(is_patty_codex_hook(&entry));
    }

    #[test]
    fn is_patty_codex_hook_rejects_non_codex_hook() {
        let entry = args_hook("", &["-Source", "claude-code"], "C:/patty-hook.ps1");
        assert!(!is_patty_codex_hook(&entry));
    }

    #[test]
    fn is_patty_hook_matches_cmd_form() {
        let entry = cmd_hook("", "powershell -File \"C:/patty-hook.ps1\" -Source codex".into());
        assert!(is_patty_hook(&entry));
    }

    #[test]
    fn is_patty_hook_matches_args_form() {
        let entry = args_hook("", &["-Source", "claude-code"], "C:/patty-hook.ps1");
        assert!(is_patty_hook(&entry));
    }

    #[test]
    fn is_patty_hook_rejects_non_patty() {
        let entry = cmd_hook("", "rtk hook claude".into());
        assert!(!is_patty_hook(&entry));
    }

    #[test]
    fn home_dir_is_none_without_env() {

        let _env_guard = crate::store::TEST_ENV_LOCK.lock().unwrap();
        let old_u = std::env::var("USERPROFILE").ok();
        let old_h = std::env::var("HOME").ok();
        std::env::remove_var("USERPROFILE");
        std::env::remove_var("HOME");
        assert!(home_dir().is_none());
        assert!(claude_settings_path().is_none());
        if let Some(v) = old_u { std::env::set_var("USERPROFILE", v); }
        if let Some(v) = old_h { std::env::set_var("HOME", v); }
    }

    #[test]
    fn claude_settings_path_ends_in_user_settings() {
        let _env_guard = crate::store::TEST_ENV_LOCK.lock().unwrap();
        let path = claude_settings_path().unwrap();
        assert_eq!(path.file_name().unwrap(), "settings.json");
        assert!(path.to_string_lossy().contains(".claude"));
    }

    #[test]
    fn codex_settings_path_ends_in_hooks_json() {
        let _env_guard = crate::store::TEST_ENV_LOCK.lock().unwrap();
        let path = codex_settings_path().unwrap();
        assert_eq!(path.file_name().unwrap(), "hooks.json");
        assert!(path.to_string_lossy().contains(".codex"));
    }

    #[test]
    fn claude_hooks_install_to_user_settings() {

        let _env_guard = crate::store::TEST_ENV_LOCK.lock().unwrap();
        assert_eq!(
            claude_settings_path().unwrap().file_name().unwrap(),
            "settings.json"
        );
    }

    #[test]
    fn hook_clients_authenticate_with_secret() {

        let plugin = fs::read_to_string(opencode_plugin_source()).unwrap();
        assert!(plugin.contains("PATTY_HOOK_SECRET"), "opencode plugin must send the hook secret");
        let ps1 = fs::read_to_string(hook_script_source()).unwrap();
        assert!(ps1.contains("PATTY_HOOK_SECRET"), "patty-hook.ps1 must send the hook secret");
    }

    #[test]
    fn install_writes_end_to_end() {
        let dir = std::env::temp_dir().join(format!("patty-installer-e2e-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let file = dir.join("hooks.json");
        install_at(&file, apply_codex_hooks, "X/patty-hook.ps1");
        let written: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert!(written["hooks"]["SessionStart"].is_array());
        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn install_codex_preserves_corrupt_settings() {

        let dir = std::env::temp_dir().join(format!("patty-installer-corrupt-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("hooks.json");
        let original = "{corrupt json — user content here";
        fs::write(&file, original).unwrap();
        install_at(&file, apply_codex_hooks, "X/patty-hook.ps1");
        assert_eq!(fs::read_to_string(&file).unwrap(), original);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn install_leaves_non_object_top_level_untouched() {
        let shapes = ["[]", "null", "\"string\"", "42"];
        for (idx, original) in shapes.iter().enumerate() {
            let dir = std::env::temp_dir().join(format!("patty-installer-shape-{}-{idx}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            let file = dir.join("settings.json");
            fs::write(&file, original.to_string()).unwrap();
            install_at(&file, apply_claude_hooks, "X/patty-hook.ps1");
            assert_eq!(fs::read_to_string(&file).unwrap(), *original, "top-level shape must survive");
            let _ = fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn apply_repairs_non_object_hooks_field() {
        for hooks_value in [Value::Null, json!([]), json!("str"), json!(42)] {
            let mut settings = json!({ "model": "opus", "hooks": hooks_value });
            apply_claude_hooks(&mut settings, "X/patty-hook.ps1");
            assert!(settings["hooks"].is_object(), "hooks must become an object");
            assert!(settings["hooks"]["Stop"].is_array());
            assert_eq!(settings["model"], "opus");
        }
    }

    #[test]
    fn apply_skips_hook_key_whose_value_is_not_an_array() {
        let mut hooks = json!({ "Stop": { "not": "an array" }, "SessionStart": "str" });
        let entry = cmd_hook("", "powershell -File \"X/patty-hook.ps1\"".into());
        upsert_hook(&mut hooks, "Stop", entry.clone(), is_patty_hook);
        upsert_hook(&mut hooks, "SessionStart", entry, is_patty_hook);
        assert_eq!(hooks["Stop"], json!({ "not": "an array" }));
        assert_eq!(hooks["SessionStart"], json!("str"));
    }

    #[test]
    fn apply_turns_null_hook_key_into_array() {
        let mut hooks = json!({ "Stop": Value::Null });
        let entry = cmd_hook("", "powershell -File \"X/patty-hook.ps1\"".into());
        upsert_hook(&mut hooks, "Stop", entry, is_patty_hook);
        assert_eq!(hooks["Stop"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn apply_survives_every_malformed_shape_without_panicking() {
        let hook_script = "X/patty-hook.ps1";
        for top in [
            json!({ "hooks": { "Stop": [ { "hooks": "not-array" } ] } }),
            json!({ "hooks": { "Stop": [ "plain-string" ] } }),
            json!({ "hooks": { "Notification": 7 } }),
        ] {
            let mut settings = top;
            apply_claude_hooks(&mut settings, hook_script);
            let codex = json!({ "hooks": { "Stop": [ { "hooks": "not-array" } ] } });
            apply_codex_hooks(&mut codex.clone(), hook_script);
            let qwen = json!({ "hooks": { "Notification": "str" } });
            apply_qwen_hooks(&mut qwen.clone(), hook_script);
        }
    }

    fn hook_sync_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("patty-hook-sync-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn hook_sync_writes_missing_destination() {
        let dir = hook_sync_dir("create");
        let source = dir.join("source.ts");
        let dest = dir.join("patty-notifier.ts");
        fs::write(&source, "export const version = 2;\n").unwrap();

        assert_eq!(sync_hook_file(&source, &dest).unwrap(), HookSync::Written(26));
        assert_eq!(fs::read_to_string(&dest).unwrap(), "export const version = 2;\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn hook_sync_leaves_identical_copy_untouched() {
        let dir = hook_sync_dir("same");
        let source = dir.join("source.ts");
        let dest = dir.join("patty-notifier.ts");
        fs::write(&source, "export const version = 2;\n").unwrap();
        fs::write(&dest, "export const version = 2;\n").unwrap();
        let before = fs::metadata(&dest).unwrap().modified().unwrap();

        assert_eq!(sync_hook_file(&source, &dest).unwrap(), HookSync::Unchanged(26));
        assert_eq!(fs::metadata(&dest).unwrap().modified().unwrap(), before);
        assert!(!dir.join("patty-notifier.ts.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn hook_sync_replaces_stale_copy() {
        let dir = hook_sync_dir("stale");
        let source = dir.join("source.ts");
        let dest = dir.join("patty-notifier.ts");
        fs::write(&source, "export const version = 2;\n").unwrap();
        fs::write(&dest, "export const version = 1;\n").unwrap();

        assert_eq!(sync_hook_file(&source, &dest).unwrap(), HookSync::Written(26));
        assert_eq!(fs::read_to_string(&dest).unwrap(), "export const version = 2;\n");
        assert!(!dir.join("patty-notifier.ts.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn hook_sync_reports_missing_source() {
        let dir = hook_sync_dir("missing");
        let source = dir.join("absent.ts");
        let dest = dir.join("patty-notifier.ts");

        let error = sync_hook_file(&source, &dest).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
        assert!(!dest.exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
