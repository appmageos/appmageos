//! The Browser in its own process (`shell --browser-mode`).
//!
//! One process for every Browser window, as Chrome does: `appmage-browser.service` runs the
//! primary instance (`--browser-mode --service`, the unique GApplication `org.appmage.Browser`),
//! and each launch runs `shell --browser-mode --window-instance X --app-url U ...`, which never
//! becomes the primary (IS_LAUNCHER): it forwards its arguments over D-Bus and exits. The primary
//! opens window X, or brings it forward when it is already open
//! (DesktopAppRegistryService.launchApp then delivers the URL with `app:open-tab`, as before).
//!
//! A window gets what the desktop process gives a Browser window (desktop.rs create_window):
//! the same `/browser?windowInstanceId=...` page, token, dialog, loader and memory APIs, window
//! bridge, file access, native frame, "not responding" watch and `attach_browser_engine`. What
//! the desktop page did for it there (location for tabs, not-responding reports and settings)
//! the Browser's own page does here through the `browserProcess` handler (BrowserProcessBridge.js).
//!
//! What this process owns that the shared shell could not: its own WebKitWebContext with
//! WebKitMemoryPressureSettings (a per-tab memory limit), and a main loop no busy page of the
//! desktop's shares -- a heavy or hung Browser no longer costs or stalls the desktop.

use gtk4::prelude::*;
use gtk4::{Application, ApplicationWindow};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashMap;
use webkit6::prelude::*;
use webkit6::{UserContentManager, WebView};

pub const APP_ID: &str = "org.appmage.Browser";
const CHROME_ORIGIN: &str = "http://localhost:7070";

/// One request to open (or bring forward) a Browser window.
#[derive(Debug, Clone, PartialEq)]
pub struct OpenRequest {
    pub window_instance: String,
    pub url: String,
    pub title: String,
    pub width: i32,
    pub height: i32,
}

/// What a `--browser-mode` command line asks for.
#[derive(Debug, PartialEq)]
pub enum Command {
    /// The service itself: stay running, no window yet.
    Service,
    Open(OpenRequest),
}

/// Parses a `--browser-mode` command line (the program name first, as argv).
/// Without `--window-instance`, opens a fresh window (a `--browser-url` becomes its first tab).
pub fn parse_command(args: &[String]) -> Command {
    let mut window_instance = None;
    let mut app_url = None;
    let mut browser_url = None;
    let mut title = "Browser".to_string();
    let (mut width, mut height) = (1200, 800);
    let mut service = false;
    let mut i = 1;
    while i < args.len() {
        let value = args.get(i + 1).cloned();
        let mut takes_value = true;
        match args[i].as_str() {
            "--window-instance" => window_instance = value,
            "--app-url" => app_url = value,
            "--browser-url" => browser_url = value,
            "--title" => title = value.unwrap_or(title),
            "--width" => width = value.and_then(|v| v.parse().ok()).unwrap_or(width),
            "--height" => height = value.and_then(|v| v.parse().ok()).unwrap_or(height),
            "--service" => { service = true; takes_value = false; }
            _ => takes_value = false,
        }
        i += if takes_value { 2 } else { 1 };
    }
    if service {
        return Command::Service;
    }
    let window_instance = window_instance
        .filter(|id| is_valid_instance_id(id))
        .unwrap_or_else(|| format!("window-{}", uuid::Uuid::new_v4()));
    let url = app_url.filter(|url| is_chrome_url(url)).unwrap_or_else(|| {
        let mut url = format!("{CHROME_ORIGIN}/browser?windowInstanceId={}&startup=new", encode(&window_instance));
        if let Some(initial) = browser_url.filter(|u| !u.is_empty()) {
            url.push_str("&initialUrl=");
            url.push_str(&encode(&initial));
        }
        url
    });
    Command::Open(OpenRequest {
        window_instance,
        url,
        title: title.chars().take(128).collect(),
        width: width.clamp(320, 8192),
        height: height.clamp(200, 8192),
    })
}

/// Only the Browser's own page loads as a window's chrome: it gets the session token and the
/// native bridges, so a launch can never point them at another page.
pub fn is_chrome_url(url: &str) -> bool {
    url.strip_prefix(CHROME_ORIGIN)
        .is_some_and(|rest| rest == "/browser" || rest.starts_with("/browser?") || rest.starts_with("/browser#"))
}

/// The window id is part of the native title the compositor matches on: plain characters only.
fn is_valid_instance_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn encode(value: &str) -> String {
    value.bytes().map(|b| match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
        _ => format!("%{b:02X}"),
    }).collect()
}

/// The per-web-process memory settings for the Browser's tabs, from the machine's memory.
/// A tab's limit is a third of RAM, between 768 MB and 4 GB. WebKit frees caches from half of
/// it, harder from three quarters, and ends a tab that passes the whole limit (the tab then shows
/// "This page used too much memory and was closed."). Returns (limit MB, conservative, strict, kill).
pub fn tab_memory_limits(total_ram_mb: u64) -> (u32, f64, f64, f64) {
    let limit = (total_ram_mb / 3).clamp(768, 4096) as u32;
    (limit, 0.5, 0.75, 1.0)
}

fn total_ram_mb() -> u64 {
    std::fs::read_to_string("/proc/meminfo").ok()
        .and_then(|text| text.lines().find(|l| l.starts_with("MemTotal:"))
            .and_then(|l| l.split_whitespace().nth(1)).and_then(|kb| kb.parse::<u64>().ok()))
        .map(|kb| kb / 1024)
        .unwrap_or(4096)
}

/// The Browser's own WebKitWebContext, made once with the memory limits above. Its web
/// processes are this process's children only.
fn own_web_context() -> webkit6::WebContext {
    let (limit, conservative, strict, kill) = tab_memory_limits(total_ram_mb());
    let mut settings = webkit6::MemoryPressureSettings::new();
    settings.set_memory_limit(limit);
    // WebKit checks each threshold against the ones already set (conservative < strict < kill;
    // its defaults are 0.33 and 0.5): highest first.
    settings.set_kill_threshold(kill);
    settings.set_strict_threshold(strict);
    settings.set_conservative_threshold(conservative);
    let context = webkit6::WebContext::builder().memory_pressure_settings(&settings).build();
    // The Mesa shader cache the session points at (bridge::bind_shader_cache_into_sandbox does
    // this for the default context).
    if let Ok(dir) = std::env::var("MESA_SHADER_CACHE_DIR") {
        if dir.starts_with('/') && std::path::Path::new(&dir).is_dir() {
            context.add_path_to_sandbox(&dir, false);
        }
    }
    println!("[Browser] own web context: tab memory limit {limit} MB (conservative {conservative}, strict {strict}, kill {kill})");
    context
}

thread_local! {
    static WINDOWS: RefCell<HashMap<String, (ApplicationWindow, WebView)>> = RefCell::new(HashMap::new());
}

/// Starts the primary instance: one web context, the shared window style, and the process
/// kept running between windows (the service; a Browser crash restarts only itself).
pub fn start_primary(app: &Application) {
    crate::browser::set_own_web_context(own_web_context());
    let provider = gtk4::CssProvider::new();
    provider.load_from_data(&format!("window {{ {} }}", crate::bridge::CLEAR_BACKGROUND));
    if let Some(display) = gtk4::gdk::Display::default() {
        gtk4::style_context_add_provider_for_display(&display, &provider, gtk4::STYLE_PROVIDER_PRIORITY_APPLICATION);
    }
    std::mem::forget(app.hold());
    // Under a global OOM, a page is killed before this process (web_process_oom.rs).
    crate::web_process_oom::start();
}

/// Handles one command line, local or forwarded from a launcher.
pub fn handle(app: &Application, args: &[String]) {
    match parse_command(args) {
        Command::Service => println!("[Browser] service ready"),
        Command::Open(request) => open_window(app, &request),
    }
}

fn present(win: &ApplicationWindow, webview: &WebView) {
    win.show();
    let (w, v) = (win.downgrade(), webview.downgrade());
    gtk4::glib::idle_add_local_once(move || {
        if let (Some(w), Some(v)) = (w.upgrade(), v.upgrade()) {
            w.present();
            v.grab_focus();
        }
    });
}

/// The page that reports for this process (location requests, not-responding reports): the
/// Browser window the person used last.
fn make_reporter(webview: &WebView) {
    crate::web_app::set_desktop_view(webview);
    crate::responsiveness::set_reporter(webview);
}

/// Opens window `request.window_instance`, or brings it forward when it is open.
pub fn open_window(app: &Application, request: &OpenRequest) {
    let existing = WINDOWS.with(|w| w.borrow().get(&request.window_instance).cloned());
    if let Some((win, webview)) = existing {
        present(&win, &webview);
        return;
    }
    let id = request.window_instance.clone();
    let title = crate::desktop::app_window_title(&request.title, APP_ID, &id);
    let win = ApplicationWindow::builder().application(app).title(&title).decorated(false).build();
    // The WebView is transparent (set_initial_background(.., true)): without this the GTK theme's
    // grey window background shows until the page paints, the same flash native dialogs had.
    crate::bridge::make_window_transparent(&win);
    crate::desktop::set_accessible_window_name(&win, &crate::desktop::accessible_window_name(&title, &id));
    let (min_w, min_h) = crate::desktop::toplevel_min_size(request.width, request.height);
    win.set_size_request(min_w, min_h);
    win.set_default_size(request.width, request.height);

    let cm = UserContentManager::new();
    bind_controller(app, &win, &cm, &id);
    crate::session_cookie::provide(&cm);
    crate::bridge::inject_dialog_api(&cm);
    crate::bridge::inject_loader_api(&cm);
    crate::supervisor::setup_window_bridge(&cm, &win, &crate::native_bridge::system_origins());
    // The page knows it runs in its own process and carries what the desktop page carries
    // for the shell's windows (BrowserProcessBridge.js).
    cm.add_script(&webkit6::UserScript::new(
        "window.__appmageBrowserProcess = true;",
        webkit6::UserContentInjectedFrames::TopFrame,
        webkit6::UserScriptInjectionTime::Start,
        &[], &[],
    ));
    let origins = crate::native_bridge::system_origins();
    crate::native_bridge::register(&cm, "browserProcess", &origins, handle_bridge_message);
    let win_weak = win.downgrade();
    crate::native_bridge::register(&cm, "overlay", &origins, move |message| {
        let close = serde_json::from_str::<Value>(message).ok().is_some_and(|d| d["action"].as_str() == Some("close"));
        if let (true, Some(w)) = (close, win_weak.upgrade()) {
            w.close();
        }
    });
    crate::native_bridge::register(&cm, "loader", &origins, |_| {});

    let policies = crate::bridge::default_website_policies();
    let webview = WebView::builder().user_content_manager(&cm).website_policies(&policies).build();
    crate::bridge::configure_app_webview(&cm, &webview, crate::view_profile::Profile::System);
    crate::bridge_policy::lock_to_first_party(&webview);
    crate::bridge::set_initial_background(&webview, true);
    webview.set_background_color(&gtk4::gdk::RGBA::new(0.0, 0.0, 0.0, 0.0));

    let win_weak = win.downgrade();
    let id_for_title = id.clone();
    webview.connect_title_notify(move |web| {
        if let (Some(w), Some(page_title)) = (win_weak.upgrade(), web.title()) {
            let full = crate::desktop::app_window_title(&page_title, APP_ID, &id_for_title);
            w.set_title(Some(&full));
            crate::desktop::set_accessible_window_name(&w, &crate::desktop::accessible_window_name(&full, &id_for_title));
        }
    });
    crate::supervisor::bind_maximize_state(&win, &webview);
    crate::bridge::setup_webview_logging(&webview);
    crate::bridge::setup_dialog_bridge(app, &cm, &webview, &crate::native_bridge::system_origins(), crate::bridge::Requester::System);
    crate::responsiveness::watch(&webview, &id, APP_ID, crate::responsiveness::Kind::App);
    crate::responsiveness::watch_window_activation(&win, &id);
    crate::file_access::install(&cm, &webview, APP_ID);
    let view_for_active = webview.downgrade();
    win.connect_is_active_notify(move |w| {
        if let (true, Some(v)) = (w.is_active(), view_for_active.upgrade()) {
            make_reporter(&v);
        }
    });
    make_reporter(&webview);

    let id_for_close = id.clone();
    let on_close: std::rc::Rc<dyn Fn()> = std::rc::Rc::new(move || {
        println!("[Browser] window closing: {id_for_close}");
        WINDOWS.with(|w| w.borrow_mut().remove(&id_for_close));
        let next = WINDOWS.with(|w| w.borrow().values().next().map(|(_, v)| v.clone()));
        if let Some(view) = next {
            make_reporter(&view);
        }
    });
    let overlay = crate::browser::attach_browser_engine(&win, &webview, &cm, &request.url, Some(on_close));
    win.set_child(Some(&overlay));
    // attach_browser_engine sets the Browser's usual 1200x800; the launch size wins.
    win.set_default_size(request.width, request.height);

    println!("[Browser] opening window {id}");
    webview.load_uri(&request.url);
    WINDOWS.with(|w| w.borrow_mut().insert(id, (win.clone(), webview.clone())));
    present(&win, &webview);
}

/// What the Browser's page may ask of this process: its answers to the shell's location
/// requests and the not-responding settings, checks and recoveries (the desktop page's
/// SitePermissionBridge/WindowResponsivenessBridge messages, for this process's windows).
/// Nothing else: no window creation, no other app's windows.
fn handle_bridge_message(json: &str) {
    let Ok(data) = serde_json::from_str::<Value>(json) else { return };
    match data["action"].as_str() {
        Some("location_response") => crate::site_permissions::location_response(&data),
        Some("set_responsiveness_policy") => crate::responsiveness::set_policy(crate::responsiveness::Policy::from_json(&data)),
        Some("probe_window") => { crate::responsiveness::probe_windows(data["id"].as_str()); }
        Some("recover_window") => {
            if let Some(id) = data["id"].as_str() {
                crate::responsiveness::recover(id, data["how"].as_str().unwrap_or("reload"));
            }
        }
        other => eprintln!("[Browser] browserProcess message {other:?} refused"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        std::iter::once("shell").chain(list.iter().copied()).map(str::to_string).collect()
    }

    #[test]
    fn a_launch_opens_the_window_the_desktop_named_with_its_route() {
        let url = "http://localhost:7070/browser?windowInstanceId=shared-org.appmage.Browser&startup=default&initialUrl=https%3A%2F%2Fbbc.com";
        let cmd = parse_command(&args(&["--browser-mode", "--window-instance", "shared-org.appmage.Browser", "--app-url", url, "--title", "Browser", "--width", "1000", "--height", "700"]));
        assert_eq!(cmd, Command::Open(OpenRequest {
            window_instance: "shared-org.appmage.Browser".into(), url: url.into(), title: "Browser".into(), width: 1000, height: 700,
        }));
    }

    #[test]
    fn the_service_opens_no_window() {
        assert_eq!(parse_command(&args(&["--browser-mode", "--service"])), Command::Service);
    }

    #[test]
    fn only_the_browser_page_gets_the_bridges() {
        assert!(is_chrome_url("http://localhost:7070/browser?windowInstanceId=x"));
        assert!(is_chrome_url("http://localhost:7070/browser"));
        for url in ["https://evil.example/browser", "http://localhost:7070/settings", "http://localhost:70701/browser", "http://localhost:7070/browserx", "file:///etc/passwd"] {
            assert!(!is_chrome_url(url), "{url}");
        }
        let Command::Open(req) = parse_command(&args(&["--browser-mode", "--window-instance", "w1", "--app-url", "https://evil.example/"])) else { panic!() };
        assert_eq!(req.url, "http://localhost:7070/browser?windowInstanceId=w1&startup=new");
    }

    #[test]
    fn a_bare_launch_gets_a_fresh_window_and_its_first_tab() {
        let Command::Open(req) = parse_command(&args(&["--browser-mode", "--browser-url", "https://a.b/?q=1 2"])) else { panic!() };
        assert!(req.window_instance.starts_with("window-"));
        assert!(req.url.ends_with("&initialUrl=https%3A%2F%2Fa.b%2F%3Fq%3D1%202"), "{}", req.url);
        let Command::Open(req) = parse_command(&args(&["--browser-mode", "--window-instance", "bad id | x - AppMageOS - y"])) else { panic!() };
        assert!(req.window_instance.starts_with("window-"), "a window id cannot forge the native title");
    }

    #[test]
    fn a_tab_gets_a_third_of_memory_within_bounds() {
        assert_eq!(tab_memory_limits(8192).0, 2730);
        assert_eq!(tab_memory_limits(1024).0, 768);
        assert_eq!(tab_memory_limits(65536).0, 4096);
        let (_, conservative, strict, kill) = tab_memory_limits(8192);
        assert!(conservative < strict && strict < kill && kill <= 1.0);
    }
}

#[test]
fn browser_binding_depends_on_both_the_native_window_and_the_capability() {
    let marker = browser_marker("one", "proof");
    assert_ne!(marker, browser_marker("two", "proof"));
    assert_ne!(marker, browser_marker("one", "other"));
    assert!(!marker.contains("proof"));
    assert_eq!(marker, "browser-0d1d47b5975be421ba35c94d46da48cc5704ff3a1384f93f99262ed067de73f2");
}

fn browser_marker(id: &str, capability: &str) -> String {
    let digest = gtk4::glib::compute_checksum_for_data(
        gtk4::glib::ChecksumType::Sha256,
        format!("{id}:{capability}").as_bytes(),
    ).expect("GLib supports SHA-256");
    format!("browser-{digest}")
}

// GApplication exports this inert marker on the session bus. Only native Browser
// chrome receives its random preimage, never a tab, external frame or launch URL.
pub fn bind_controller(app: &Application, win: &ApplicationWindow, cm: &UserContentManager, id: &str) {
    let capability = uuid::Uuid::new_v4().to_string();
    let name = browser_marker(id, &capability);
    let marker = gtk4::gio::SimpleAction::new(&name, None);
    marker.set_enabled(false);
    app.add_action(&marker);
    let owner = app.downgrade();
    win.connect_destroy(move |_| {
        if let Some(host) = owner.upgrade() {
            host.remove_action(&name);
        }
    });
    let capability = crate::page_text::js(&capability);
    cm.add_script(&webkit6::UserScript::new(
        &format!("if (location.origin === 'http://localhost:7070' && location.pathname === '/browser') Object.defineProperty(window, '__browserControllerProof', {{value:{capability}}});"),
        webkit6::UserContentInjectedFrames::TopFrame,
        webkit6::UserScriptInjectionTime::Start,
        // WebKit match patterns use host without port. The script checks the exact origin.
        &["http://localhost/browser*"], &[],
    ));
}
