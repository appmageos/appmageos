use gtk4::Application;
use gtk4::prelude::*;
use std::env;
use webkit6::UserContentManager;
use webkit6::WebView;
use webkit6::prelude::*;

mod surface;
mod teardown;
mod webview_config;

use surface::{Bounds, InputMode, SurfaceMode};

/// Phase 0 has no packaging/mkosi wiring yet (deliberately -- this is a
/// measurement spike, not production). Resolves the bundled bootstrap page
/// by checking, in order: the OS-installed location a real package would
/// use, then a path relative to the running executable (works for a plain
/// `cargo build --release && ./target/release/appmage-experience-host` dev
/// run from the crate's own directory), then finally the crate source tree
/// itself (works when run via `cargo run` from within experience-host/).
fn default_bootstrap_url() -> String {
    let candidates = [
        std::path::PathBuf::from("/usr/share/appmage/experience-host/assets/bootstrap.html"),
        env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|p| p.join("assets/bootstrap.html")))
            .unwrap_or_default(),
        std::path::PathBuf::from("assets/bootstrap.html"),
    ];
    for candidate in candidates {
        if candidate.exists() {
            if let Ok(canonical) = candidate.canonicalize() {
                return format!("file://{}", canonical.display());
            }
        }
    }
    // Nothing found -- fail loudly in the loaded page rather than silently
    // showing a blank window with no indication why.
    "about:blank".to_string()
}

/// Phase 0 validation spike (project/docs/architecture/specs/environment-host-asset-engine.md
/// §12-14). Deliberately does not initialize any AppMage Shell application
/// stack (no ShellMode enum, no window_map, no toplevel Wayland-client
/// bridge, no login/lock/desktop modes) -- this binary's only job is to host
/// one WebView showing one Babylon.js bootstrap page in one of the five
/// surface modes, expose the native surface.* control bridge, and terminate
/// cleanly (spec §13's zero-resident requirement) when its one window
/// closes.
fn main() {
    // Phase 0 measurement only -- wall-clock anchor for the cold-start-to-
    // first-frame latency metric (spec §43). bootstrap.html logs its own
    // `performance.now()` milestones to console, which
    // `enable-write-console-messages-to-stdout` routes to this process's
    // stdout; this line gives the "process spawn" end of that measurement.
    let spawn_time = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    eprintln!("[experience-host] process spawned at unix_ts={spawn_time:.3}");

    std::panic::set_hook(Box::new(|info| {
        eprintln!("[EXPERIENCE-HOST CRITICAL PANIC] {}", info);
    }));

    let args: Vec<String> = env::args().collect();
    let mut mode = SurfaceMode::Bounded;
    let mut input_mode = InputMode::Exclusive;
    let mut bounds = Bounds { x: 0, y: 0, width: 1024, height: 720 };
    let mut url = default_bootstrap_url();
    let mut decorated = true;
    let mut auto_close_after_ms: Option<u64> = None;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--url" => {
                if let Some(v) = args.get(i + 1) { url = v.clone(); i += 1; }
            }
            "--surface-mode" => {
                if let Some(v) = args.get(i + 1) {
                    if let Some(m) = SurfaceMode::parse(v) { mode = m; }
                    i += 1;
                }
            }
            "--input-mode" => {
                if let Some(v) = args.get(i + 1) {
                    if let Some(m) = InputMode::parse(v) { input_mode = m; }
                    i += 1;
                }
            }
            "--bounds" => {
                if let Some(v) = args.get(i + 1) {
                    let parts: Vec<i32> = v.split(',').filter_map(|p| p.parse().ok()).collect();
                    if parts.len() == 4 {
                        bounds = Bounds { x: parts[0], y: parts[1], width: parts[2], height: parts[3] };
                    }
                    i += 1;
                }
            }
            "--no-decorations" => {
                decorated = false;
            }
            // Debug-only: exercises the real close_request -> teardown path
            // deterministically, for Phase 0 measurement (no input-injection
            // tool -- wtype/ydotool -- is available on the target test
            // hardware to click the window's own close button). Not a
            // production flag.
            "--auto-close-after-ms" => {
                if let Some(v) = args.get(i + 1) {
                    auto_close_after_ms = v.parse().ok();
                    i += 1;
                }
            }
            _ => {}
        }
        i += 1;
    }

    // Overlay mode is always undecorated (a layer-shell surface has no
    // native titlebar concept) and starts in passthrough unless the caller
    // explicitly asked for a different initial input mode.
    if matches!(mode, SurfaceMode::Overlay) {
        decorated = false;
    }

    let app = Application::builder()
        .application_id("org.appmage.ExperienceHost")
        .flags(gtk4::gio::ApplicationFlags::NON_UNIQUE)
        .build();

    app.connect_activate(move |app| {
        let window = surface::build_window(app, mode, bounds, decorated);

        let content_manager = UserContentManager::new();
        surface::install_surface_bridge(&content_manager, &window, mode);

        let policies = webkit6::WebsitePolicies::builder()
            .autoplay(webkit6::AutoplayPolicy::Allow)
            .build();
        let webview = WebView::builder()
            .user_content_manager(&content_manager)
            .website_policies(&policies)
            .build();

        webview_config::configure_webview(&webview);
        let transparent = matches!(mode, SurfaceMode::Overlay);
        webview_config::set_initial_background(&webview, transparent);

        let app_weak = app.downgrade();
        teardown::install_close_teardown(&window, &webview, move || {
            if let Some(app) = app_weak.upgrade() {
                app.quit();
            }
        });

        window.set_child(Some(&webview));

        // Layer-shell surfaces must be realized (mapped) before a real
        // Wayland surface exists to call set_input_region() against --
        // apply the requested initial input mode on first map, matching how
        // desktop.rs's own system_overlay handling waits for `visible` to
        // actually toggle the input region rather than doing it pre-map.
        if matches!(mode, SurfaceMode::Overlay) {
            let window_for_map = window.clone();
            window.connect_map(move |_| {
                surface::apply_input_mode(&window_for_map, mode, input_mode);
            });
        }

        // Bug fixed 2026-09-15 (caught live during Phase 0 measurement on
        // a test laptop): unconditionally appending `?mode=` corrupted any caller-
        // supplied `--url` that already had its own query string (e.g.
        // `?scheduler=animated` became `?scheduler=animated?mode=bounded`,
        // which URLSearchParams parses as `scheduler=animated?mode=bounded`
        // -- garbage -- since only the first `?` starts a query string).
        let separator = if url.contains('?') { '&' } else { '?' };
        let full_url = format!("{}{}mode={}", url, separator, mode.as_str());
        webview.load_uri(&full_url);

        window.present();

        if let Some(ms) = auto_close_after_ms {
            let window_for_close = window.clone();
            gtk4::glib::timeout_add_local_once(std::time::Duration::from_millis(ms), move || {
                eprintln!("[experience-host] auto-close: invoking window.close() (real close_request path)");
                window_for_close.close();
            });
        }
    });

    app.run_with_args(&["appmage-experience-host"]);
}
