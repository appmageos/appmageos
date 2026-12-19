use gtk4::ApplicationWindow;
use gtk4::prelude::*;
use webkit6::WebView;
use webkit6::prelude::*;

fn terminate_webview(webview: &WebView) {
    webview.set_is_muted(true);
    webview.set_camera_capture_state(webkit6::MediaCaptureState::None);
    webview.set_microphone_capture_state(webkit6::MediaCaptureState::None);
    webview.set_display_capture_state(webkit6::MediaCaptureState::None);
    webview.stop_loading();
    webview.terminate_web_process();
}

/// Vendored from shell/src/supervisor.rs's `install_webview_close_teardown`
/// (same rationale as webview_config.rs: no shared crate, this repo has no
/// Cargo workspace). This is the exact close-teardown sequence spec §13's
/// zero-resident requirement calls for: mute -> revoke device capture ->
/// bounded JS teardown hook -> terminate_web_process() -> destroy -> (caller
/// exits the process once the last window is gone, via `on_last_window`).
///
/// A hard `std::process::exit()` instead of this sequence is confirmed (by
/// shell's own overlay.rs/login.rs comments, from live 2026-09-02 debugging)
/// to crash WebKit's sandboxed WebProcess child (SIGSEGV/SIGABRT) and add
/// kernel-side reap-delay -- do not shortcut this for a "simpler" Phase 0.
pub fn install_close_teardown(window: &ApplicationWindow, webview: &WebView, on_last_window: impl Fn() + 'static) {
    let terminated = std::rc::Rc::new(std::cell::Cell::new(false));
    let closing = std::rc::Rc::new(std::cell::Cell::new(false));
    let terminated_on_close = terminated.clone();
    let closing_on_close = closing.clone();
    let webview_on_close = webview.clone();
    let on_last_window = std::rc::Rc::new(on_last_window);
    window.connect_close_request(move |win| {
        if closing_on_close.replace(true) {
            return gtk4::glib::Propagation::Stop;
        }
        webview_on_close.evaluate_javascript(
            "window.AppMageExperienceHost?.prepareClose?.()",
            None,
            None,
            None::<&gtk4::gio::Cancellable>,
            |_| {},
        );
        let win = win.clone();
        let view = webview_on_close.clone();
        let terminated = terminated_on_close.clone();
        let on_last_window = on_last_window.clone();
        gtk4::glib::timeout_add_local_once(std::time::Duration::from_millis(250), move || {
            if !terminated.replace(true) {
                terminate_webview(&view);
            }
            win.destroy();
            on_last_window();
        });
        gtk4::glib::Propagation::Stop
    });
    webview.connect_destroy(move |view| {
        if !terminated.replace(true) {
            terminate_webview(view);
        }
    });
}
