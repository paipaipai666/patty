pub mod fonts;
pub mod hooks;
pub mod installer;
pub mod metrics;
pub mod pty;
pub mod ssh;
pub mod sshconn;
mod ssh_passwords;
pub mod store;
mod conpty;
mod hook_identity;
mod hook_state;
mod window_material;
mod pty_output;
mod output_wake;
mod open_directory;
mod desktop_notifications;
mod command_state;
mod program_status;
mod program_state;
mod omp_navigation;
mod omp_navigation_state;
mod session_history;

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::LazyLock;
use tauri::{Emitter, Manager};
use open_directory::DirectoryRequests;

pub fn parse_hex_color(hex: &str) -> Option<tauri::window::Color> {
    let h = hex.strip_prefix('#')?;
    if h.len() != 6 {
        return None;
    }
    let r = u8::from_str_radix(&h[0..2], 16).ok()?;
    let g = u8::from_str_radix(&h[2..4], 16).ok()?;
    let b = u8::from_str_radix(&h[4..6], 16).ok()?;
    Some(tauri::window::Color(r, g, b, 255))
}

pub fn boot_background_color() -> tauri::window::Color {
    boot_bg_from_settings(&store::load_settings())
}

#[tauri::command]
fn settings_get_all() -> Value {
    store::load_settings()
}

#[tauri::command]
fn window_set_material(
    window: tauri::WebviewWindow,
    cache: tauri::State<'_, window_material::MaterialCache>,
    request: window_material::MaterialRequest,
) -> Result<window_material::MaterialMode, String> {
    window_material::set(&window, &cache, request)
}

#[tauri::command]
fn settings_set(key: &str, value: Value) -> Result<Value, String> {
    let settings = store::update_settings(key, value)?;

    if key == "notifications" {
        hooks::clear_disabled_tools(&settings);
        installer::sync_notification_tools(&settings);
    }
    Ok(settings)
}

#[tauri::command]
fn state_load() -> Result<Value, String> {
    store::try_load_state()
}

#[tauri::command]
fn state_save(state: Value) -> Result<(), String> {
    store::save_state(&state)
}

#[tauri::command]
async fn create_pty(
    app: tauri::AppHandle,
    id: String,
    cols: Option<u16>,
    rows: Option<u16>,
    ssh: ssh::SshTarget,
) -> Value {
    sshconn::create(Some(app), &id, ssh, cols.unwrap_or(80), rows.unwrap_or(24)).await
}

#[tauri::command]
async fn create_local_pty(
    app: tauri::AppHandle,
    id: String,
    cwd: Option<String>,
    shell: Option<String>,
    cols: u16,
    rows: u16,
    connection: String,
    output: tauri::ipc::Channel<pty_output::Message>,
) -> Value {
    if connection.is_empty() || connection.len() > 64 {
        return json!({ "pid": 0, "success": false, "error": "Invalid local terminal connection" });
    }
    let send: pty_output::SendMessage = std::sync::Arc::new(move |message| output.send(message.clone()).is_ok());
    pty::create(Some(&app), &id, cwd.as_deref(), shell.as_deref(), Some(cols), Some(rows), Some((connection, send)))
}

#[tauri::command]
fn acknowledge_local_pty(connection: &str, through: u32) {
    pty_output::acknowledge(connection, through);
}

#[tauri::command]
fn disconnect_local_pty(connection: &str) {
    pty_output::disconnect(connection);
}

#[tauri::command]
fn write_pty(id: &str, data: &str) {
    #[cfg(feature = "e2e")]
    benchmark::record_input_received(id, data);
    if sshconn::owns(id) {
        sshconn::write(id, data)
    } else {
        pty::write(id, data)
    }
}

#[tauri::command]
fn resize_pty(id: &str, cols: u16, rows: u16) -> Result<(), String> {
    if cols == 0 || rows == 0 {
        return Err("Terminal dimensions must be positive".into());
    }
    if sshconn::owns(id) {
        sshconn::resize(id, cols, rows);
        Ok(())
    } else {
        pty::resize(id, cols, rows)
    }
}

#[tauri::command]
fn kill_pty(id: &str) -> Value {
    if sshconn::owns(id) {
        sshconn::kill(id);
        return json!({ "success": true });
    }
    pty::kill(id)
}

#[tauri::command]
fn ssh_auth_respond(id: &str, secret: Option<String>, remember: Option<bool>) {
    sshconn::auth_respond(id, secret, remember.unwrap_or(false))
}

#[tauri::command]
fn ssh_hostkey_respond(id: &str, trust: bool) {
    sshconn::hostkey_respond(id, trust)
}

#[tauri::command]
fn ssh_metrics_start(app: tauri::AppHandle, id: &str) {
    sshconn::metrics_start(Some(app), id)
}

#[tauri::command]
fn ssh_metrics_stop(id: &str) {
    sshconn::metrics_stop(id)
}

#[tauri::command]
fn ssh_config_import() -> Value {
    ssh::import_ssh_config()
}

#[tauri::command]
async fn shell_availability() -> Result<HashMap<&'static str, &'static str>, String> {
    tauri::async_runtime::spawn_blocking(pty::shell_availability)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn get_fonts() -> Result<Vec<String>, String> {
    fonts::get_fonts()
}


#[tauri::command]
fn hook_server_status() -> Value {
    json!({ "available": hooks::hook_port() != 0 })
}

#[tauri::command]
fn agent_state_snapshot() -> Value { hooks::agent_snapshot() }

#[tauri::command]
async fn take_directory_requests(app: tauri::AppHandle) -> Result<Vec<Option<String>>, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<DirectoryRequests>().take())
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn select_directory() -> Value {
    let folder = rfd::AsyncFileDialog::new()
        .set_title("Select project directory")
        .pick_folder()
        .await;
    match folder {
        Some(f) => json!({ "canceled": false, "directory": f.path().to_string_lossy() }),
        None => json!({ "canceled": true, "directory": Value::Null }),
    }
}

#[tauri::command]
async fn theme_export(theme: Value) -> Value {
    let name = theme.get("name").and_then(Value::as_str).unwrap_or("theme");
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Export Theme")
        .set_file_name(format!("{name}.json"))
        .add_filter("JSON", &["json"])
        .save_file()
        .await
    else {
        return json!({ "success": false });
    };
    match serde_json::to_string_pretty(&theme) {
        Ok(payload) => match std::fs::write(file.path(), payload) {
            Ok(_) => json!({ "success": true }),
            Err(e) => json!({ "success": false, "error": e.to_string() }),
        },
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}

#[tauri::command]
async fn theme_import() -> Value {
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Import Theme")
        .add_filter("JSON", &["json"])
        .pick_file()
        .await
    else {
        return json!({ "success": false });
    };
    let parse = (|| -> Result<Value, String> {
        let raw = std::fs::read_to_string(file.path()).map_err(|e| e.to_string())?;
        let mut theme: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;

        let string_map = |v: &Value| {
            v.as_object().is_some_and(|o| o.values().all(Value::is_string))
        };
        if !theme.get("name").is_some_and(Value::is_string)
            || !theme.get("ui").is_some_and(string_map)
            || !theme.get("terminal").is_some_and(string_map)
        {
            return Err("Invalid theme file: name must be a string, ui/terminal must be string maps".into());
        }
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let mut entropy = [0u8; 4];
        let _ = getrandom::fill(&mut entropy);
        theme["id"] = json!(format!("custom-{millis}-{:06x}", u32::from_le_bytes(entropy) & 0xFFFFFF));
        Ok(theme)
    })();
    match parse {
        Ok(theme) => json!({ "success": true, "theme": theme }),
        Err(e) => json!({ "success": false, "error": e }),
    }
}

#[tauri::command]
fn metrics_history() -> Value {
    metrics::snapshot()
}

#[tauri::command]
fn metrics_set_sampling(app: tauri::AppHandle, enabled: bool) {
    metrics::set_sampling(&app, enabled)
}

#[tauri::command]
fn metrics_record_first_terminal(entry: Value) -> Value {
    metrics::record_first_terminal(entry);
    json!({ "success": true })
}


fn builtin_themes() -> &'static HashMap<&'static str, Value> {
    static BUILTIN: LazyLock<HashMap<&'static str, Value>> = LazyLock::new(|| {
        [
            ("dark", include_str!("../../src/renderer/themes/dark.json")),
            ("light", include_str!("../../src/renderer/themes/light.json")),
            ("dracula", include_str!("../../src/renderer/themes/dracula.json")),
            ("nord", include_str!("../../src/renderer/themes/nord.json")),
            ("tokyo-night", include_str!("../../src/renderer/themes/tokyo-night.json")),
            ("solarized-light", include_str!("../../src/renderer/themes/solarized-light.json")),
        ]
        .into_iter()
        .filter_map(|(id, raw)| serde_json::from_str::<Value>(raw).ok().map(|v| (id, v)))
        .collect()
    });
    &BUILTIN
}

fn builtin_bg(theme: &str) -> Option<String> {
    builtin_themes().get(theme)?["ui"]["--bg-app"].as_str().map(String::from)
}

fn boot_bg_from_settings(settings: &Value) -> tauri::window::Color {
    let theme = settings["theme"].as_str().unwrap_or("dark");
    let hex = builtin_bg(theme)
        .or_else(|| {
            settings["customThemes"]
                .as_array()?
                .iter()
                .find(|t| t["id"].as_str() == Some(theme))
                .and_then(|t| t["ui"]["--bg-app"].as_str().map(String::from))
        })
        .unwrap_or_else(|| builtin_bg("dark").unwrap_or_else(|| "#0a0a0c".into()));
    parse_hex_color(&hex).unwrap_or(tauri::window::Color(10, 10, 12, 255))
}

#[cfg(feature = "e2e")]
mod benchmark;
#[cfg(feature = "e2e")]
mod native_verification;

pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(feature = "e2e")]
    if let Err(error) = native_verification::prepare(&context.config().identifier) {
        eprintln!("[main] {error}");
        std::process::exit(1);
    }
    if let Err(error) = installer::validate_integration_environment() {
        eprintln!("[main] {error}");
        std::process::exit(1);
    }
    #[cfg(feature = "e2e")]
    if context.config().identifier == "com.patty.benchmark" {
        if let Err(error) = benchmark::load_count(&store::data_dir()) {
            eprintln!("[main] {error}");
            std::process::exit(1);
        }
    }
    let directories = DirectoryRequests::default();
    directories.receive(&std::env::args().collect::<Vec<_>>());
    tauri::Builder::default()
        .manage(directories)
        .manage(window_material::MaterialCache::default())
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if app.state::<DirectoryRequests>().receive(&args) {
                let _ = app.emit("desktop:open-directory", ());
            }
            desktop_notifications::receive_activation(app, args);
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .setup(|app| {
            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                .title(app.config().product_name.as_deref().unwrap_or("Patty"))
                .inner_size(1280.0, 800.0)
                .min_inner_size(600.0, 400.0)
                .decorations(false)
                .resizable(true)
                .disable_drag_drop_handler()
                .background_color(boot_background_color())
                .transparent(cfg!(target_os = "windows"))
                .build()?;

            pty::init_resource_dir(app.handle());
            if let Err(error)=program_state::initialize(app.handle().clone()) {
                eprintln!("[main] program status publisher failed to start: {error}");
            }
            if let Err(error) = desktop_notifications::start(app.handle()) {
                eprintln!("[main] notification callback failed to start: {error}");
            }
            desktop_notifications::receive_activation(app.handle(), std::env::args());
            if let Err(e) = hooks::start_hook_server(app.handle().clone()) {
                eprintln!("[main] hook server failed to start: {e}");
            }
            hooks::start_heartbeat_watchdog(app.handle().clone());
            metrics::load_history();

            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let settings = store::load_settings();
                installer::sync_notification_tools(&settings);
                pty::warm_startup(&handle);
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            settings_get_all,
            window_set_material,
            settings_set,
            state_load,
            state_save,
            create_pty,
            create_local_pty,
            acknowledge_local_pty,
            disconnect_local_pty,
            write_pty,
            resize_pty,
            kill_pty,
            ssh_auth_respond,
            ssh_hostkey_respond,
            ssh_metrics_start,
            ssh_metrics_stop,
            ssh_config_import,
            shell_availability,
            get_fonts,
            hook_server_status,
            agent_state_snapshot,
            session_history::session_history_snapshot,
            session_history::session_history_turn,
            omp_navigation::omp_navigation_snapshot,
            omp_navigation::omp_navigation_status,
            omp_navigation::omp_navigation_catalog_page,
            omp_navigation::omp_navigation_request,
            omp_navigation::omp_navigation_observe,
            omp_navigation::omp_navigation_release,
            command_state::command_state_snapshot,
            program_state::program_state_snapshot,
            desktop_notifications::notify_attention,
            desktop_notifications::dismiss_desktop_notification,
            desktop_notifications::test_desktop_notification,
            desktop_notifications::take_desktop_activation,
            take_directory_requests,
            select_directory,
            theme_export,
            theme_import,
            metrics_history,
            metrics_set_sampling,
            metrics_record_first_terminal,
            #[cfg(feature = "e2e")]
            benchmark::benchmark_exchange,
            #[cfg(feature = "e2e")]
            native_verification::native_verification_exchange,
            #[cfg(feature = "e2e")]
            native_verification::native_verification_cleanup,
        ])
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) { omp_navigation::stop(); desktop_notifications::stop(app); }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "e2e")]
    #[test]
    fn benchmark_request_requires_isolated_app_data_and_supported_session_count() {
        let root = std::env::temp_dir().join("patty-e2e-fixture");
        let data = root.join("Patty");
        let integrations = root.join("integrations");
        assert_eq!(benchmark::request_count(&data, Some(&integrations), "10"), Ok(10));
        assert!(benchmark::request_count(&data, Some(&integrations), "31").is_err());
        assert!(benchmark::request_count(&data, Some(&root), "10").is_err());
        assert!(benchmark::request_count(&data, None, "10").is_err());
    }

    #[test]
    fn resize_command_rejects_zero_dimensions() {
        assert_eq!(resize_pty("zero-size", 0, 24), Err("Terminal dimensions must be positive".into()));
        assert_eq!(resize_pty("zero-size", 80, 0), Err("Terminal dimensions must be positive".into()));
    }


    struct EnvRestore {
        key: &'static str,
        old: Option<std::ffi::OsString>,
    }
    impl EnvRestore {
        fn set(key: &'static str, value: &std::path::Path) -> Self {
            let old = std::env::var_os(key);
            std::env::set_var(key, value);
            Self { key, old }
        }
    }
    impl Drop for EnvRestore {
        fn drop(&mut self) {
            match &self.old {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }

    #[test]
    fn disabling_notification_tool_removes_its_installed_hooks() {

        let _env_guard = store::TEST_ENV_LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("patty-uninstall-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        store::set_data_dir_for_test(dir.join("appdata"));
        let _guard = EnvRestore::set("USERPROFILE", &dir);

        installer::ensure_claude_code_hook();
        let settings_file = installer::claude_settings_path().unwrap();
        let installed = std::fs::read_to_string(&settings_file).unwrap();
        assert!(installed.contains("patty-hook.ps1"), "precondition: hooks installed");

        settings_set(
            "notifications",
            json!({ "claudeCode": false, "openCode": true, "codex": true, "ohMyPi": true, "qwenCode": true, "copilotCli": true }),
        )
        .unwrap();

        let after = std::fs::read_to_string(&settings_file).unwrap();
        assert!(
            !after.contains("patty-hook.ps1"),
            "disabling the tool must strip its installed hooks, got: {after}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_hex_color_6_digit() {
        let c = parse_hex_color("#ff8800").unwrap();
        assert_eq!(c, tauri::window::Color(255, 136, 0, 255));
    }

    #[test]
    fn parse_hex_color_black() {
        let c = parse_hex_color("#000000").unwrap();
        assert_eq!(c, tauri::window::Color(0, 0, 0, 255));
    }

    #[test]
    fn parse_hex_color_rejects_missing_hash() {
        assert!(parse_hex_color("ff8800").is_none());
    }

    #[test]
    fn parse_hex_color_rejects_short() {
        assert!(parse_hex_color("#fff").is_none());
    }

    #[test]
    fn parse_hex_color_rejects_alpha() {
        assert!(parse_hex_color("#ff880088").is_none());
    }

    #[test]
    fn parse_hex_color_rejects_non_hex() {
        assert!(parse_hex_color("#ff88zz").is_none());
    }

    #[test]
    fn boot_bg_defaults_to_dark() {
        let settings = store::default_settings();
        let c = boot_bg_from_settings(&settings);
        assert_eq!(c, tauri::window::Color(32, 32, 32, 255));
    }

    #[test]
    fn boot_bg_nord() {
        let mut settings = store::default_settings();
        settings["theme"] = json!("nord");
        let c = boot_bg_from_settings(&settings);
        assert_eq!(c, tauri::window::Color(46, 52, 64, 255));
    }

    #[test]
    fn boot_bg_light() {
        let mut settings = store::default_settings();
        settings["theme"] = json!("light");
        let c = boot_bg_from_settings(&settings);
        assert_eq!(c, tauri::window::Color(243, 243, 243, 255));
    }

    #[test]
    fn boot_bg_solarized_light() {
        let mut settings = store::default_settings();
        settings["theme"] = json!("solarized-light");
        let c = boot_bg_from_settings(&settings);
        assert_eq!(c, tauri::window::Color(253, 246, 227, 255));
    }

    #[test]
    fn boot_bg_unknown_theme_falls_back_to_dark() {
        let mut settings = store::default_settings();
        settings["theme"] = json!("nonexistent-theme");
        let c = boot_bg_from_settings(&settings);
        assert_eq!(c, tauri::window::Color(32, 32, 32, 255));
    }

    #[test]
    fn boot_bg_custom_theme() {
        let mut settings = store::default_settings();
        settings["theme"] = json!("my-custom");
        settings["customThemes"] = json!([{
            "id": "my-custom",
            "ui": { "--bg-app": "#112233" },
            "terminal": {}
        }]);
        let c = boot_bg_from_settings(&settings);
        assert_eq!(c, tauri::window::Color(17, 34, 51, 255));
    }
}
