#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

const DEFAULT_PORT: u16 = 17420;
const RELAY_URL: &str = "http://127.0.0.1:17420";
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

struct SidecarState {
    child: Arc<Mutex<Option<Child>>>,
}

impl SidecarState {
    fn kill(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn is_relay_healthy(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(300)));
    let req = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 128];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let head = String::from_utf8_lossy(&buf[..n]);
            head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
}

fn resolve_sidecar_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;

    #[cfg(target_os = "windows")]
    let candidates = [
        dir.join("dusk-relay-core.exe"),
        dir.join("dusk-relay-core-x86_64-pc-windows-msvc.exe"),
        dir.join("binaries").join("dusk-relay-core-x86_64-pc-windows-msvc.exe"),
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("binaries")
            .join("dusk-relay-core-x86_64-pc-windows-msvc.exe"),
    ];

    #[cfg(not(target_os = "windows"))]
    let candidates = [
        dir.join("dusk-relay-core"),
        dir.join("binaries").join("dusk-relay-core"),
    ];

    candidates.into_iter().find(|p| p.is_file())
}

fn resolve_data_dir() -> PathBuf {
    if let Some(env_dir) = std::env::var_os("DUSK_RELAY_DATA_DIR") {
        if !env_dir.is_empty() {
            return PathBuf::from(env_dir);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            return dir.join("DRA");
        }
    }
    PathBuf::from("DRA")
}

fn sidecar_log_stdio() -> Stdio {
    let dir = resolve_data_dir();
    if fs::create_dir_all(&dir).is_ok() {
        if let Ok(file) = OpenOptions::new().create(true).append(true).open(dir.join("sidecar.log")) {
            return Stdio::from(file);
        }
    }
    Stdio::null()
}

fn spawn_sidecar(port: u16) -> Option<Child> {
    let path = resolve_sidecar_path()?;
    let mut cmd = Command::new(&path);
    if let Some(dir) = path.parent() {
        cmd.current_dir(dir);
    }
    cmd.args(["--port", &port.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(sidecar_log_stdio());

    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.spawn().ok()
}

fn open_in_browser(url: &str) {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("cmd.exe");
        cmd.args(["/c", "start", "", url])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = cmd.spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn log_desktop(dir: &PathBuf, msg: &str) {
    let _ = fs::create_dir_all(dir);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(dir.join("desktop.log")) {
        let _ = writeln!(file, "{msg}");
    }
}

fn main() {
    let data_dir = resolve_data_dir();
    let _ = fs::create_dir_all(&data_dir);
    let webview_dir = data_dir.join("webview2");
    let _ = fs::create_dir_all(&webview_dir);
    if std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_none() {
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &webview_dir);
    }

    let sidecar_holder: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));

    // Start local DuskAgentRelay sidecar if not already running on port 17420.
    if !is_relay_healthy(DEFAULT_PORT) {
        if let Some(mut child) = spawn_sidecar(DEFAULT_PORT) {
            let deadline = Instant::now() + Duration::from_secs(12);
            while Instant::now() < deadline {
                if is_relay_healthy(DEFAULT_PORT) {
                    break;
                }
                if let Ok(Some(_status)) = child.try_wait() {
                    break;
                }
                thread::sleep(Duration::from_millis(100));
            }
            if let Ok(mut guard) = sidecar_holder.lock() {
                *guard = Some(child);
            }
        }
    }

    let state_for_app = SidecarState {
        child: Arc::clone(&sidecar_holder),
    };
    let state_for_exit = Arc::clone(&sidecar_holder);
    let setup_data_dir = data_dir.clone();
    let setup_webview_dir = webview_dir.clone();

    let app = tauri::Builder::default()
        .manage(state_for_app)
        .setup(move |app| {
            let show_item = MenuItem::with_id(app, "show", "打开 DuskAgentRelay", true, None::<&str>)?;
            let browser_item = MenuItem::with_id(app, "browser", "在浏览器中打开", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出（停止本地服务）", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &browser_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("dusk-relay-tray")
                .tooltip("DuskAgentRelay · 本地多 Agent 群聊")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "browser" => open_in_browser(RELAY_URL),
                    "quit" => {
                        if let Some(state) = app.try_state::<SidecarState>() {
                            state.kill();
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            if let Err(err) = tray_builder.build(app) {
                log_desktop(&setup_data_dir, &format!("tray build error: {err}"));
            }

            let url = RELAY_URL.parse()?;
            match WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("DuskAgentRelay · 本地多 Agent 群聊")
                .inner_size(1360.0, 860.0)
                .min_inner_size(920.0, 620.0)
                .resizable(true)
                .center()
                .data_directory(setup_webview_dir)
                .build()
            {
                Ok(window) => {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                Err(err) => {
                    log_desktop(&setup_data_dir, &format!("window build error: {err}"));
                    open_in_browser(RELAY_URL);
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build DuskAgentRelay desktop app");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            if let Ok(mut guard) = state_for_exit.lock() {
                if let Some(mut child) = guard.take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }
    });
}
