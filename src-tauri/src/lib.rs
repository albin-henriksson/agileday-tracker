mod claude_runner;
mod local_api;

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{
    menu::{MenuBuilder, MenuItem, MenuItemBuilder, PredefinedMenuItem},
    tray::TrayIconBuilder,
    Emitter, Manager, Wry,
};

struct TrayMenuItems {
    timer_status: MenuItem<Wry>,
    continue_item: MenuItem<Wry>,
    stop_item: MenuItem<Wry>,
}

#[tauri::command]
fn set_timer_status(
    app: tauri::AppHandle,
    running: bool,
    elapsed_text: Option<String>,
) -> Result<(), String> {
    let items = app.state::<TrayMenuItems>();
    let text = if running {
        match elapsed_text.as_deref() {
            Some(t) if !t.is_empty() => format!("Timer running — {}", t),
            _ => "Timer running".to_string(),
        }
    } else {
        "Timer is not running".to_string()
    };
    items.timer_status.set_text(text).map_err(|e| e.to_string())?;
    items
        .continue_item
        .set_enabled(!running)
        .map_err(|e| e.to_string())?;
    items
        .stop_item
        .set_enabled(running)
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Shared state for the local API server (see `local_api.rs`).
#[derive(Default)]
struct LocalApiState {
    enabled: AtomicBool,
    started: Mutex<bool>,
    snapshot: Mutex<local_api::TimerSnapshot>,
    custom_instructions: Mutex<String>,
}

/// Bridges the local API to the app: reads the timer snapshot pushed by the
/// frontend and forwards description changes to it as an event.
struct AppBackend {
    app: tauri::AppHandle,
    sessions: local_api::SessionTracker,
}

impl local_api::Backend for AppBackend {
    fn enabled(&self) -> bool {
        self.app.state::<LocalApiState>().enabled.load(Ordering::SeqCst)
    }

    fn snapshot(&self) -> local_api::TimerSnapshot {
        self.app
            .state::<LocalApiState>()
            .snapshot
            .lock()
            .map(|s| s.clone())
            .unwrap_or_default()
    }

    fn set_description(&self, description: &str) -> Result<(), String> {
        // Update our copy right away so an immediate GET reflects the change;
        // the frontend pushes the authoritative snapshot back after applying it.
        if let Ok(mut snapshot) = self.app.state::<LocalApiState>().snapshot.lock() {
            snapshot.description = description.to_string();
        }
        self.app
            .emit("local-api-set-description", description)
            .map_err(|e| e.to_string())
    }

    fn now_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    fn sessions(&self) -> &local_api::SessionTracker {
        &self.sessions
    }

    fn custom_instructions(&self) -> String {
        self.app
            .state::<LocalApiState>()
            .custom_instructions
            .lock()
            .map(|s| s.clone())
            .unwrap_or_default()
    }
}

/// Frontend → shell: the user's custom instructions for descriptions, used in
/// the hook text and the `describe_timer` MCP prompt.
#[tauri::command]
fn set_claude_instructions(app: tauri::AppHandle, instructions: String) {
    if let Ok(mut current) = app.state::<LocalApiState>().custom_instructions.lock() {
        *current = instructions;
    }
}

#[derive(serde::Serialize)]
struct ClaudeStatus {
    path: String,
    version: String,
}

/// Find Claude Code and report its version. `refresh` re-runs the search.
#[tauri::command]
async fn claude_status(refresh: bool) -> Result<ClaudeStatus, String> {
    tokio::task::spawn_blocking(move || {
        let install = claude_runner::find_claude(refresh)?;
        let version = claude_runner::claude_version(&install)?;
        Ok(ClaudeStatus {
            path: install.path,
            version,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Run Claude Code headless and return its JSON result. See `claude_runner.rs`.
#[tauri::command]
async fn run_claude(
    app: tauri::AppHandle,
    request: claude_runner::RunRequest,
) -> Result<String, String> {
    let work_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("claude-runs");
    tokio::task::spawn_blocking(move || claude_runner::run(&request, &work_dir))
        .await
        .map_err(|e| e.to_string())?
}

/// Stop the Claude run in progress. The pending `run_claude` call then fails
/// with "Cancelled".
#[tauri::command]
fn cancel_claude() {
    claude_runner::cancel();
}

/// Frontend → shell: the timer changed.
#[tauri::command]
fn update_local_api_timer(app: tauri::AppHandle, snapshot: local_api::TimerSnapshot) {
    if let Ok(mut current) = app.state::<LocalApiState>().snapshot.lock() {
        *current = snapshot;
    }
}

/// Turn the local API on or off. The listener is bound the first time it's
/// enabled and kept for the app's lifetime; while disabled every request gets 403.
#[tauri::command]
fn set_local_api_enabled(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let state = app.state::<LocalApiState>();
    if !enabled {
        state.enabled.store(false, Ordering::SeqCst);
        return Ok(());
    }

    let mut started = state.started.lock().map_err(|e| e.to_string())?;
    if !*started {
        let listener = TcpListener::bind(("127.0.0.1", local_api::PORT)).map_err(|e| {
            if e.kind() == std::io::ErrorKind::AddrInUse {
                format!(
                    "Port {} is already in use — is another copy of the app running?",
                    local_api::PORT
                )
            } else {
                format!("Failed to start local API: {}", e)
            }
        })?;
        let handle = app.clone();
        std::thread::spawn(move || {
            let backend = AppBackend {
                app: handle,
                sessions: local_api::SessionTracker::default(),
            };
            for stream in listener.incoming().flatten() {
                local_api::serve_connection(stream, &backend);
            }
        });
        *started = true;
    }
    state.enabled.store(true, Ordering::SeqCst);
    Ok(())
}

#[cfg(target_os = "macos")]
fn set_dock_visible(app: &tauri::AppHandle, visible: bool) {
    let _ = if visible {
        app.set_activation_policy(tauri::ActivationPolicy::Regular)
    } else {
        app.set_activation_policy(tauri::ActivationPolicy::Accessory)
    };
}

/// Start a one-shot HTTP server on localhost:19847 to capture the OAuth callback.
/// Returns the code and state from the redirect URL.
#[tauri::command]
async fn wait_for_oauth_callback() -> Result<(String, String), String> {
    let result = tokio::task::spawn_blocking(|| {
        let listener = TcpListener::bind("127.0.0.1:19847").map_err(|e| {
            if e.kind() == std::io::ErrorKind::AddrInUse {
                "Port 19847 is already in use. Please close any other application using this port and try again.".to_string()
            } else {
                format!("Failed to start login server: {}", e)
            }
        })?;

        // Set a timeout so we don't block forever if the user abandons login
        listener
            .set_nonblocking(false)
            .map_err(|e| format!("Failed to configure server: {}", e))?;

        let (mut stream, _) = listener
            .accept()
            .map_err(|e| format!("Failed to receive login callback: {}", e))?;

        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut request_line = String::new();
        reader
            .read_line(&mut request_line)
            .map_err(|e| format!("Failed to read request: {}", e))?;

        // Parse query params from: GET /auth/callback?code=X&state=Y HTTP/1.1
        let path = request_line
            .split_whitespace()
            .nth(1)
            .unwrap_or("")
            .to_string();

        let query = path.split('?').nth(1).unwrap_or("");
        let params: std::collections::HashMap<&str, &str> = query
            .split('&')
            .filter_map(|p| {
                let mut kv = p.splitn(2, '=');
                Some((kv.next()?, kv.next()?))
            })
            .collect();

        let code = params
            .get("code")
            .ok_or("Missing 'code' parameter")?
            .to_string();
        let state = params
            .get("state")
            .ok_or("Missing 'state' parameter")?
            .to_string();

        // Respond with a success page that auto-closes
        let html = r#"<!DOCTYPE html>
<html><head><title>QTE Time Tracker</title></head>
<body style="font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#F0EDEB;color:#241143;">
<div style="text-align:center">
<h2 style="color:#7A59FC">Signed in!</h2>
<p>You can close this tab and return to the app.</p>
</div>
</body></html>"#;

        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            html.len(),
            html
        );
        let _ = stream.write_all(response.as_bytes());
        let _ = stream.flush();

        Ok((code, state))
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?;

    result
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_http::init())
        .manage(LocalApiState::default())
        .invoke_handler(tauri::generate_handler![
            wait_for_oauth_callback,
            set_timer_status,
            update_local_api_timer,
            set_local_api_enabled,
            set_claude_instructions,
            claude_status,
            run_claude,
            cancel_claude
        ])
        .setup(move |app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }

            if let Some(window) = app.get_webview_window("main") {
                let _ = window.hide();
            }

            let app_handle = app.handle().clone();

            let app_name = MenuItemBuilder::with_id("app_name", "QTE Time Tracker")
                .enabled(false)
                .build(app)?;
            let timer_status = MenuItemBuilder::with_id("timer_status", "Timer is not running")
                .enabled(false)
                .build(app)?;

            let new_item = MenuItemBuilder::with_id("new", "New")
                .accelerator("CmdOrCtrl+N")
                .build(app)?;
            let continue_item = MenuItemBuilder::with_id("continue", "Continue")
                .accelerator("CmdOrCtrl+P")
                .build(app)?;
            let stop_item = MenuItemBuilder::with_id("stop", "Stop")
                .accelerator("CmdOrCtrl+S")
                .enabled(false)
                .build(app)?;

            let show_item = MenuItemBuilder::with_id("show", "Show")
                .accelerator("CmdOrCtrl+T")
                .build(app)?;

            let sync_item = MenuItemBuilder::with_id("sync", "Sync")
                .accelerator("CmdOrCtrl+R")
                .build(app)?;

            let finalize_item = MenuItemBuilder::with_id("finalize", "Finalize Timesheet")
                .accelerator("CmdOrCtrl+F")
                .build(app)?;

            let settings_item = MenuItemBuilder::with_id("settings", "Settings")
                .accelerator("CmdOrCtrl+,")
                .build(app)?;

            let quit_item = MenuItemBuilder::with_id("quit", "Quit")
                .accelerator("CmdOrCtrl+Q")
                .build(app)?;

            let sep = PredefinedMenuItem::separator(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let sep3 = PredefinedMenuItem::separator(app)?;

            let menu = MenuBuilder::new(app)
                .item(&app_name)
                .item(&timer_status)
                .item(&sep)
                .item(&new_item)
                .item(&continue_item)
                .item(&stop_item)
                .item(&sep2)
                .item(&show_item)
                .item(&sync_item)
                .item(&finalize_item)
                .item(&settings_item)
                .item(&sep3)
                .item(&quit_item)
                .build()?;

            app.manage(TrayMenuItems {
                timer_status: timer_status.clone(),
                continue_item: continue_item.clone(),
                stop_item: stop_item.clone(),
            });

            TrayIconBuilder::new()
                .tooltip("QTE Time Tracker")
                .icon_as_template(false)
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| {
                    match event.id().as_ref() {
                        "new" | "show" => {
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.set_focus();
                                #[cfg(target_os = "macos")]
                                set_dock_visible(app, true);
                            }
                        }
                        "continue" => {
                            let _ = app.emit("tray-continue-last", ());
                        }
                        "stop" => {
                            let _ = app.emit("tray-stop-timer", ());
                        }
                        "sync" => {
                            let _ = app.emit("sync-data", ());
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.set_focus();
                                #[cfg(target_os = "macos")]
                                set_dock_visible(app, true);
                            }
                        }
                        "finalize" => {
                            let _ = app.emit("tray-open-finalize", ());
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.set_focus();
                                #[cfg(target_os = "macos")]
                                set_dock_visible(app, true);
                            }
                        }
                        "settings" => {
                            let _ = app.emit("tray-open-settings", ());
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.set_focus();
                                #[cfg(target_os = "macos")]
                                set_dock_visible(app, true);
                            }
                        }
                        "quit" => {
                            app.exit(0);
                        }
                        _ => {}
                    }
                })
                .build(&app_handle)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                #[cfg(target_os = "macos")]
                set_dock_visible(window.app_handle(), false);
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
