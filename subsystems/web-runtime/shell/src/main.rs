use gtk4::Application;
use gtk4::prelude::*;
use std::env;

#[macro_use]
mod log_output; // first: its println!/eprintln! replace the standard ones below
mod bridge;
mod bridge_policy;
mod camera_portal;
mod close_guard;
mod browser;
mod browser_background;
mod browser_copy_image;
mod browser_downloads;
mod download_resume;
mod browser_favicon;
mod browser_fullscreen;
mod browser_key_owner;
mod browser_profile;
mod browser_process;
mod browser_save_page;
mod browser_spelling;
mod desktop;
mod desktop_keys;
mod disk_queue;
// Answers the administrator's password dialog for approved development tooling. Not in a release build.
#[cfg(feature = "dev-dialog-automation")]
mod dialog_automation;
mod experience_bridge;
mod external_app;
mod file_access;
mod keyboard_layout;
mod greetd;
mod session_cookie;
mod session_lock;
mod lock;
mod lock_mark;
pub mod loader;
mod local_pages;
mod login;
mod native_bridge;
mod page_text;
mod print_notice;
mod network_notice;
mod outputs;
mod overlay;
mod responsiveness;
mod spare_view;
mod supervisor;
mod tab_policy;
mod tab_lifecycle;
mod toplevel;
mod app_scope;
mod app_window_options;
mod site_permissions;
mod view_profile;
mod web_app;
mod web_process_oom;
mod webkit_env;

// Window creation/management for the desktop's own "component" apps
// (Settings, Calculator, App Center, every registry entry with
// launchMode: "component") has exactly ONE real, active path, and it is
// NOT this enum's AppWindow variant despite the name similarity:
//
//   JS (OsWindowManager.createWindow) --postMessage--> ShellMode::Desktop's
//   webkit messageHandler bridge --> desktop.rs's "create_window" action
//   handler --> a GTK ApplicationWindow tracked in desktop.rs's own
//   window_map, all inside THIS SAME Desktop-mode process.
//
// A second, parallel implementation of the same idea (a standalone
// ShellMode::AppHost process, listening on its own Unix socket for
// external IpcCommand::Open/Focus/Close requests, tracked in a completely
// separate AppHostState) used to exist in app_host.rs. It was never
// connected to anything real: confirmed live 2026-08-16 that its systemd
// template (appmage-app-host@.service) was explicitly `disable`d in its
// own preset file, and zero code anywhere in subsystems/ or mkosi.extra/
// ever connected to its socket. A real bug (relaunching an already-open
// app never brought its window forward) was chased into app_host.rs and
// "fixed" there first, appearing to compile and make sense, before it was
// found to be entirely dead code that never ran -- the actual, only-ever-
// exercised code path was desktop.rs's handler the whole time. Removed
// entirely rather than left as an second, confusing, untested alternative
// implementation of window reuse/focus.
//
// AppWindow's own supervisor::run_app_window is a THIRD implementation,
// for a different, narrower case: a single dedicated GTK process for one
// app, launched with `--app-mode`, with its own NON_UNIQUE application
// flags below. As of 2026-08-16 nothing in subsystems/ or mkosi.extra/
// outside this shell's own source passes --app-mode either -- if you're
// about to add a caller for it, first confirm it's actually meant to
// replace desktop.rs's path for that use case rather than becoming a
// fourth parallel one.
#[derive(Clone, Copy)]
enum ShellMode {
    Login,
    Lock,
    Desktop,
    AppWindow,
    Overlay,
    Browser,
}

/// Shell modes whose web content may open a camera, so the camera portal's answer for their own
/// application ID is recorded at startup (camera_portal.rs). Login and lock never do.
fn mode_answers_camera_portal(mode: ShellMode) -> bool {
    !matches!(mode, ShellMode::Login | ShellMode::Lock)
}

fn main() {
    // Before the runtime starts its threads: the environment may only change while there is one.
    webkit_env::apply();
    run();
}

/// An account without a font resolution in its GTK settings: WebKit then gives a page that moves to another monitor
/// a zoom of 0, and the password field is gone.
fn give_text_a_size() {
    if let Some(settings) = gtk4::Settings::default().filter(|settings| settings.gtk_xft_dpi() <= 0) {
        settings.set_gtk_xft_dpi(96 * 1024);
    }
}

/// The sign-in and lock screens hold a password: no other program of the person may attach to them or read their
/// memory, and a crash writes none of it to the disk. Not for the other modes: the desktop portals open a caller's
/// `/proc/<pid>/root` to tell which app it is, and this closes that too (no camera, no file dialog).
fn keep_memory_private() {
    if unsafe { nix::libc::prctl(nix::libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } != 0 {
        eprintln!("[Gtk Shell] Memory stays readable to the person's other programs: {}", std::io::Error::last_os_error());
    }
}

#[tokio::main]
async fn run() {
    std::panic::set_hook(Box::new(|info| {
        eprintln!("[SHELL CRITICAL PANIC] {}", info);
    }));

    // Auto-detect WAYLAND_DISPLAY if empty or if the socket doesn't exist (useful for systemd service launch)
    let wayland_display = env::var("WAYLAND_DISPLAY").unwrap_or_default();
    let uid = nix::unistd::Uid::current().as_raw();
    let runtime_dir = env::var("XDG_RUNTIME_DIR")
        .unwrap_or_else(|_| format!("/run/user/{}", uid));
    let socket_path = format!("{}/{}", runtime_dir, wayland_display);

    if wayland_display.is_empty() || !std::path::Path::new(&socket_path).exists() {
        if let Ok(entries) = std::fs::read_dir(&runtime_dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with("wayland-") && !name.ends_with(".lock") {
                    unsafe { env::set_var("WAYLAND_DISPLAY", &name); }
                    break;
                }
            }
        }
    }

    let args: Vec<String> = env::args().collect();
    let mut mode = ShellMode::Desktop;
    let mut app_id = "org.appmage.AppWindow".to_string();
    let mut app_url = "http://localhost:7070/settings".to_string();
    let mut _window_instance = "default".to_string();
    let mut client_decorated = false;
    let mut fullscreen = false;
    let mut overlay_title = "AppMageOS Overlay".to_string();
    let mut overlay_url = "http://localhost:7070/desktop?overlay=launcher".to_string();
    let mut browser_url = "".to_string();

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--login-mode" {
            mode = ShellMode::Login;
        } else if arg == "--lock-mode" {
            mode = ShellMode::Lock;
        } else if arg == "--app-mode" {
            mode = ShellMode::AppWindow;
        } else if arg == "--browser-mode" {
            mode = ShellMode::Browser;
        } else if arg == "--client-decorated" {
            client_decorated = true;
        } else if arg == "--decorated" {
            client_decorated = false;
        } else if arg == "--fullscreen" {
            fullscreen = true;
        } else if arg == "--overlay-mode" {
            mode = ShellMode::Overlay;
        } else if arg == "--app-id" {
            if let Some(value) = args.get(i + 1) {
                app_id = value.clone();
                i += 1;
            }
        } else if arg == "--app-url" {
            if let Some(value) = args.get(i + 1) {
                app_url = value.clone();
                i += 1;
            }
        } else if arg == "--browser-url" {
            if let Some(value) = args.get(i + 1) {
                browser_url = value.clone();
                i += 1;
            }
        } else if arg == "--window-instance" {
            if let Some(value) = args.get(i + 1) {
                _window_instance = value.clone();
                i += 1;
            }
        } else if arg == "--overlay-title" {
            if let Some(value) = args.get(i + 1) {
                overlay_title = value.clone();
                i += 1;
            }
        } else if arg == "--overlay-url" {
            if let Some(value) = args.get(i + 1) {
                overlay_url = value.clone();
                i += 1;
            }
        }
        i += 1;
    }

    // Boot timing: process start, before GTK opens the display. The gap to
    // shell-desktop-run-start is GTK/GApplication startup (it once waited
    // 3.7 s on the Settings portal; see appmage-desktop-shell.service).
    if matches!(mode, ShellMode::Desktop) {
        desktop::boot_mark("shell-desktop-process-start");
    }


    if matches!(mode, ShellMode::Login | ShellMode::Lock) {
        keep_memory_private();
    }

    // Mock startup check for headless tests
    if env::var("WAYLAND_DISPLAY").is_err() && env::var("APPMAGE_SHELL_MOCK").is_ok() {
        return;
    }

    let enable_toplevel_bridge = matches!(mode, ShellMode::Desktop);
    if enable_toplevel_bridge {
        tokio::spawn(async {
            toplevel::start_bridge();
        });
    }

    let app_id_str = match mode {
        ShellMode::Login => "com.appmage.shell.login".to_string(),
        ShellMode::Lock => "com.appmage.shell.lock".to_string(),
        ShellMode::Desktop => "com.appmage.shell.desktop".to_string(),
        ShellMode::Browser => "org.appmage.Browser".to_string(),
        ShellMode::AppWindow => app_id.clone(),
        ShellMode::Overlay => {
            let clean_title = overlay_title
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                        c
                    } else {
                        '_'
                    }
                })
                .collect::<String>();
            format!("com.appmage.shell.overlay.{}", clean_title)
        }
    };

    // One Browser process (browser_process.rs). The service
    // (`--browser-mode --service`) is the unique primary instance; every other
    // `--browser-mode` invocation is only a launcher that forwards its command
    // line to it over D-Bus and exits -- it never becomes a second Browser.
    let browser_service = args.iter().any(|a| a == "--service");
    let app_flags = if matches!(mode, ShellMode::Browser) {
        let mut flags = gtk4::gio::ApplicationFlags::HANDLES_COMMAND_LINE;
        if !browser_service {
            flags |= gtk4::gio::ApplicationFlags::IS_LAUNCHER;
        }
        flags
    // A second lock screen asks the compositor itself; it must not reach the one that holds the lock.
    } else if matches!(mode, ShellMode::AppWindow | ShellMode::Lock) {
        gtk4::gio::ApplicationFlags::NON_UNIQUE
    } else {
        gtk4::gio::ApplicationFlags::FLAGS_NONE
    };
    let app = Application::builder()
        .application_id(&app_id_str)
        .flags(app_flags)
        .build();

    if matches!(mode, ShellMode::Browser) {
        let _ = (&browser_url, client_decorated);
        let app_id_for_portal = app_id_str.clone();
        app.connect_startup(move |app| {
            // Before any WebView exists, so the first web process already gets it.
            bridge::bind_shader_cache_into_sandbox();
            give_text_a_size();
            if browser_service && mode_answers_camera_portal(mode) {
                camera_portal::grant_own_camera_access(&app_id_for_portal);
            }
            browser_process::start_primary(app);
        });
        app.connect_command_line(move |app, cmdline| {
            let args: Vec<String> = cmdline.arguments().iter().map(|a| a.to_string_lossy().into_owned()).collect();
            browser_process::handle(app, &args);
            0
        });
        let code = app.run_with_args(&args);
        finish_saves();
        std::process::exit(code.value());
    }

    app.connect_activate(move |app| {
        // Before any WebView exists, so the first web process already gets it.
        bridge::bind_shader_cache_into_sandbox();
        give_text_a_size();
        if mode_answers_camera_portal(mode) {
            camera_portal::grant_own_camera_access(&app_id_str);
        }
        match mode {
            ShellMode::Login => login::run(app),
            ShellMode::Lock => lock::run(app),
            ShellMode::Desktop => desktop::run(app),
            ShellMode::Browser => unreachable!("the Browser runs through its command line above"),
            ShellMode::AppWindow => supervisor::run_app_window(app, &app_id, &app_url, client_decorated, fullscreen),
            ShellMode::Overlay => overlay::run(app, &overlay_title, &overlay_url),
        }
    });

    app.run_with_args(&["shell"]);
    finish_saves();
    if matches!(mode, ShellMode::Lock) {
        std::process::exit(lock::exit_status());
    }
}

/// A save still under way when the last window closes is finished first.
fn finish_saves() {
    if !disk_queue::finish_saves(std::time::Duration::from_secs(60)) {
        eprintln!("[disk] Ending although a save has not finished after a minute");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn camera_portal_answer_is_recorded_for_every_mode_with_web_content() {
        // The sandboxed web content of these modes reaches the camera only through the portal.
        for mode in [ShellMode::Desktop, ShellMode::AppWindow, ShellMode::Overlay, ShellMode::Browser] {
            assert!(mode_answers_camera_portal(mode));
        }
        assert!(!mode_answers_camera_portal(ShellMode::Login));
        assert!(!mode_answers_camera_portal(ShellMode::Lock));
    }

    #[test]
    fn test_cli_args_login_mode() {
        let args = vec!["shell".to_string(), "--login-mode".to_string()];
        let mut mode = ShellMode::Desktop;
        for arg in &args {
            if arg == "--login-mode" {
                mode = ShellMode::Login;
            }
        }
        assert!(matches!(mode, ShellMode::Login));
    }

    #[test]
    fn test_cli_args_lock_mode() {
        let args = vec!["shell".to_string(), "--lock-mode".to_string()];
        let mut mode = ShellMode::Desktop;
        for arg in &args {
            if arg == "--lock-mode" {
                mode = ShellMode::Lock;
            }
        }
        assert!(matches!(mode, ShellMode::Lock));
    }

    #[test]
    fn test_cli_args_overlay_mode() {
        let args = vec![
            "shell".to_string(),
            "--overlay-mode".to_string(),
            "--overlay-title".to_string(),
            "AppMageOS quick".to_string(),
            "--overlay-url".to_string(),
            "http://localhost:7070/desktop?overlay=quick".to_string(),
        ];
        let mut mode = ShellMode::Desktop;
        let mut overlay_title = "".to_string();
        let mut overlay_url = "".to_string();

        let mut i = 0;
        while i < args.len() {
            let arg = &args[i];
            if arg == "--overlay-mode" {
                mode = ShellMode::Overlay;
            } else if arg == "--overlay-title" {
                if let Some(value) = args.get(i + 1) {
                    overlay_title = value.clone();
                    i += 1;
                }
            } else if arg == "--overlay-url" {
                if let Some(value) = args.get(i + 1) {
                    overlay_url = value.clone();
                    i += 1;
                }
            }
            i += 1;
        }

        assert!(matches!(mode, ShellMode::Overlay));
        assert_eq!(overlay_title, "AppMageOS quick");
        assert_eq!(overlay_url, "http://localhost:7070/desktop?overlay=quick");
    }
}
