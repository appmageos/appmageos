use gtk4::prelude::*;
use gtk4::{Application, ApplicationWindow, Overlay};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::cell::RefCell;
use std::rc::Rc;
use webkit6::prelude::*;
use webkit6::{UserContentManager, WebView};

/// Reports the login screen's first painted frame, once, as the boot-timing
/// marker `greeter-first-paint-<reason>`. The boot splash handoff
/// (appmage-plymouth-handoff.service, root) quits Plymouth on that marker.
/// This process runs as the unprivileged greeter account, and plymouthd
/// refuses requests from any non-root client, so the `plymouth quit
/// --retain-splash` it used to run here was always rejected (2026-12-16).
fn report_first_paint_once(already_reported: &Arc<AtomicBool>, reason: &str) {
    if already_reported.swap(true, Ordering::SeqCst) {
        return;
    }
    println!("[Greeter Shell] Login screen painted ({reason}).");
    let _ = std::process::Command::new("/usr/lib/appmage/appmage-boot-mark")
        .arg(first_paint_marker(reason))
        .spawn();
}

/// The marker name the splash handoff waits for (`^greeter-first-paint`).
fn first_paint_marker(reason: &str) -> String {
    format!("greeter-first-paint-{reason}")
}

#[cfg(test)]
mod first_paint_tests {
    use super::first_paint_marker;

    #[test]
    fn markers_match_the_splash_handoff_pattern() {
        assert_eq!(first_paint_marker("login-page-ready"), "greeter-first-paint-login-page-ready");
        assert!(first_paint_marker("fallback-timeout").starts_with("greeter-first-paint"));
    }
}

// Regression introduced alongside the window.close()-based graceful-quit
// fix (see the Err/Ok match arm below): std::process::exit(0) used to kill
// this process the instant auth succeeded, so GApplication's connect_
// activate (main.rs) could never fire again. window.close() is graceful --
// WebKit's own teardown (install_webview_close_teardown's bounded 250ms
// wait, plus terminate_webview() itself) takes real time, during which the
// process is still alive with no window. Confirmed live 2026-09-02: a
// second login screen appeared during exactly that window (GApplication's
// single-instance semantics reactivate an already-running instance via
// D-Bus instead of starting fresh, calling this run() function a second
// time). Guard against it directly: once auth has succeeded and shutdown
// is underway, any further activation is a no-op.
static AUTH_SUCCEEDED: AtomicBool = AtomicBool::new(false);

pub fn run(app: &Application) {
    if AUTH_SUCCEEDED.load(Ordering::SeqCst) {
        println!("[Greeter Shell] Ignoring re-activation after successful auth (shutdown already underway).");
        return;
    }
    // Paint the native window surface the same dark tone as the WebView background
    // before anything is shown, so there's no light-themed GTK default flash while
    // the compositor maps the surface and WebKit's own backing store catches up.
    let provider = gtk4::CssProvider::new();
    provider.load_from_data("window { background-color: #000000; } .os-desktop-window { background-color: #000000; } .appmage-desktop-loader-label { color: hsl(230,15%,70%); font-size: 15px; }");
    gtk4::style_context_add_provider_for_display(
        &gtk4::gdk::Display::default().expect("Failed to initialize GDK display"),
        &provider,
        gtk4::STYLE_PROVIDER_PRIORITY_APPLICATION,
    );

    let height = crate::outputs::main_monitor().map_or(1080, |monitor| monitor.geometry().height());

    let window = ApplicationWindow::builder()
        .application(app)
        .title("AppMageOS Login Screen")
        .decorated(false)
        .build();

    // Use gtk4-layer-shell for kiosk greeter mode overlay
    use gtk4_layer_shell::LayerShell;

    window.init_layer_shell();
    window.set_layer(gtk4_layer_shell::Layer::Overlay);
    window.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::Exclusive);

    // Anchor to all edges and ignore compositor exclusive zones (cover the panel!)
    window.set_anchor(gtk4_layer_shell::Edge::Top, true);
    window.set_anchor(gtk4_layer_shell::Edge::Bottom, true);
    window.set_anchor(gtk4_layer_shell::Edge::Left, true);
    window.set_anchor(gtk4_layer_shell::Edge::Right, true);
    window.set_exclusive_zone(-1);

    let content_manager = UserContentManager::new();
    crate::session_cookie::provide(&content_manager);
    crate::bridge::inject_dialog_api(&content_manager);

    let webview = WebView::builder()
        .user_content_manager(&content_manager)
        .build();
    crate::supervisor::install_webview_close_teardown(&window, &webview, None);
    crate::bridge::configure_app_webview(&content_manager, &webview, crate::view_profile::Profile::SignIn);
    crate::bridge_policy::lock_to_first_party(&webview);
    // The greeter reloads by itself if its page freezes.
    crate::responsiveness::watch(&webview, "login", "org.appmage.Login", crate::responsiveness::Kind::Shell);

    let login_overlay = Overlay::new();
    login_overlay.set_child(Some(&webview));

    let loader = crate::loader::ShellLoader::new("Starting AppMageOS\u{2026}", height);
    login_overlay.add_overlay(&loader.container);

    let first_paint_reported = Arc::new(AtomicBool::new(false));

    // Safety net: if the real login page never signals ready (crashed, stuck
    // health-check poll, unexpected JS error before the postMessage call),
    // hide the loader and report the frame anyway. The splash handoff has its
    // own deadline too, so Plymouth never waits on this process alone.
    {
        let flag = first_paint_reported.clone();
        let loader_for_timeout = loader.clone();
        gtk4::glib::timeout_add_local_once(std::time::Duration::from_secs(30), move || {
            loader_for_timeout.hide();
            report_first_paint_once(&flag, "fallback-timeout");
        });
    }

    // Register script message handler for JavaScript interaction
    let first_paint_from_message = first_paint_reported.clone();
    let loader_for_greeter_handler = loader.clone();
    let window_for_greeter_handler = window.clone();
    let webview_for_greeter_handler = webview.clone();
    let outputs_slot = Rc::new(RefCell::new(None::<crate::outputs::Outputs>));
    let outputs_for_greeter_handler = outputs_slot.clone();
    crate::native_bridge::register(&content_manager, "greeter", &crate::native_bridge::system_origins(), move |message| {
        let window = window_for_greeter_handler.clone();
        let webview = webview_for_greeter_handler.clone();
        if let Ok(data) = serde_json::from_str::<serde_json::Value>(message) {
            // Handle native system power actions requested via bootloader error screen
            if let Some(action) = data["action"].as_str() {
                match action {
                    "login-page-ready" => {
                        loader_for_greeter_handler.hide();
                        report_first_paint_once(&first_paint_from_message, "login-page-ready");
                        return;
                    }
                    "reboot" => {
                        println!("[Greeter Shell] Reboot requested via bootloader.");
                        let _ = std::process::Command::new("systemctl")
                            .arg("reboot")
                            .spawn();
                        return;
                    }
                    "shutdown" | "poweroff" => {
                        println!("[Greeter Shell] Poweroff requested via bootloader.");
                        let _ = std::process::Command::new("systemctl")
                            .arg("poweroff")
                            .spawn();
                        return;
                    }
                    _ => {}
                }
            }

            let username = data["username"].as_str().unwrap_or("").to_string();
            let password = data["password"].as_str().unwrap_or("").to_string();

            if !username.is_empty() {
                // spawn_local, not tokio::spawn: this future needs to call
                // app.quit() on success, and gtk4::Application isn't Send --
                // it can never cross into a tokio-scheduled task (a first
                // attempt at marshaling that through a
                // glib::MainContext::channel() instead crashed the greeter
                // process itself with SIGSEGV, confirmed live 2026-09-02,
                // worse than the WebProcess crashes it was meant to fix).
                // spawn_local runs this future on GLib's own main-loop
                // executor instead, so app/window/webview can be used
                // directly with no cross-thread marshaling at all. The
                // .await on authenticate_with_greetd() below still works:
                // it's a tokio::net::UnixStream under the hood, and this
                // whole process is still inside #[tokio::main]'s active
                // runtime context (app.run_with_args() in main.rs runs
                // synchronously within that same async fn main() body) for
                // as long as the GTK main loop is running, so the reactor
                // tokio needs is present regardless of which executor
                // actually polls this specific future.
                let window = window.clone();
                let webview = webview.clone();
                let outputs = outputs_for_greeter_handler.clone();
                gtk4::glib::MainContext::default().spawn_local(async move {
                    println!(
                        "[Greeter Shell] Received credentials for user: {}",
                        username
                    );
                    match crate::greetd::authenticate_with_greetd(&username, &password).await {
                        Ok(_) => {
                            println!(
                                "[Greeter Shell] Greetd session launch initiated. Exiting greeter immediately."
                            );
                            // This process exiting is what lets greetd tear down the
                            // greeter's own Wayfire session and release DRM master for the
                            // desktop's Wayfire to acquire -- the two compositors can't
                            // hold master simultaneously, so there's a real gap here where
                            // neither one does and the kernel's own text console (fbcon)
                            // can become visible (confirmed live 2026-09-02: actual
                            // scrolling kernel/systemd text for several seconds during a
                            // real logout->login cycle). Set it black-on-black as early as
                            // physically possible -- appmage-start-session does the same
                            // thing again once the new session actually starts, but that's
                            // well after this point and wouldn't cover the start of the
                            // gap. This setting persists on the VT until something else
                            // changes it, so doing it here isn't redundant with -- it's
                            // strictly earlier than -- that later call.
                            let _ = std::process::Command::new("sh")
                                .args(["-c", "setterm -term linux -background black -foreground black -clear all > /dev/tty7 2>/dev/null || true"])
                                .spawn();
                            // Boot-timing instrumentation: marks the greeter side of the
                            // DRM-master gap (desktop side: shell-desktop-run-start, though
                            // that fires after Wayfire already has master and is fully
                            // initialized, not at first frame -- an upper bound on the gap,
                            // not an exact one).
                            let _ = std::process::Command::new("/usr/lib/appmage/appmage-boot-mark")
                                .arg("greeter-shell-exit")
                                .spawn();
                            // std::process::exit(0) used to be called here directly --
                            // confirmed live 2026-09-02 (screen recording + journalctl,
                            // reproducible on every single logout) that this hard-kills
                            // the process out from under WebKit's own multi-process
                            // architecture: its sandboxed WebProcess children lose their
                            // IPC connection to this main process mid-teardown instead of
                            // being told to shut down, and crash (SIGSEGV/SIGABRT, both
                            // observed) rather than exiting cleanly. greetd then has to
                            // wait for logind to actually reap those crashed processes
                            // (kernel-side crash handling -- signal delivery, coredump
                            // attempt) before it can close the greeter's session and let
                            // the real login proceed, measured as a consistent ~5s stall
                            // on top of the DRM-master gap.
                            //
                            // A first fix called app.quit() directly here -- confirmed
                            // live 2026-09-02 that this STILL crashed WebProcess
                            // intermittently (2 more SIGSEGVs, same uid 961), because
                            // app.quit() just stops the GTK main loop; it does NOT run
                            // through window.connect_close_request(), which is where
                            // install_webview_close_teardown() (called above, line 71)
                            // actually wires up the correct shutdown: a bounded JS
                            // prepareClose() call, then terminate_webview() (the real
                            // WebKit process-termination API), then win.destroy(). Only
                            // window.close() triggers that handler. GTK4 Applications
                            // quit automatically once their last window closes (no
                            // explicit app.hold() anywhere in this codebase), so closing
                            // the window is sufficient -- no separate app.quit() needed.
                            AUTH_SUCCEEDED.store(true, Ordering::SeqCst);
                            // They would keep this process, and with it the greeter's compositor, running.
                            if let Some(outputs) = outputs.borrow().as_ref() {
                                outputs.close();
                            }
                            window.close();
                        }
                        Err(e) => {
                            eprintln!("[Greeter Shell] Greetd auth failed: {}", e);
                            // The JS side used to pre-validate credentials via a separate
                            // AuthRpc.authenticate RPC call before ever notifying this
                            // process, specifically so it could show an inline error
                            // without waiting on the real greetd flow -- confirmed live
                            // 2026-09-02 that this RPC path does a full, real
                            // systemd-homed authenticate/activate cycle (the same
                            // expensive LUKS-unlock-and-mount work greetd's own PAM stack
                            // does moments later), i.e. an entire redundant home
                            // activation on every single successful login, and very
                            // likely the cause of the "activation failed, then succeeds"
                            // systemd-homed churn seen in every test this session (two
                            // independent activate attempts racing each other's
                            // transitional state). Removed the JS pre-check
                            // (LoginForm.js) in favor of a single source of truth (greetd
                            // itself); this reports failure back to the page directly so
                            // the "Invalid credentials" UX isn't lost.
                            let escaped = crate::page_text::js(&e.to_string());
                            let script = format!("window.__appmageLoginFailed && window.__appmageLoginFailed({escaped});");
                            webview.evaluate_javascript(&script, None, None, None::<&gtk4::gio::Cancellable>, |_| {});
                        }
                    }
                });
            }
        }
    });

    crate::bridge::set_initial_background(&webview, false);

    crate::bridge::setup_webview_logging(&webview);
    crate::bridge::setup_dialog_bridge(&app, &content_manager, &webview, &crate::native_bridge::system_origins(), crate::bridge::Requester::System);

    crate::loader::wait_and_load_url(
        &webview,
        &loader,
        "http://localhost:7070/login",
        "http://localhost:7070/api/health",
        true,
    );

    window.set_child(Some(&login_overlay));
    // The sign-in card on the main monitor, the wallpaper on every other one.
    let outputs = crate::outputs::Outputs::install(app, &window, &webview, &content_manager, |_| {});
    outputs_slot.replace(Some(outputs));
    window.present();
}
