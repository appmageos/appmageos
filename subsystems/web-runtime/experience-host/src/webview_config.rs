use webkit6::WebView;
use webkit6::prelude::*;

/// Vendored (not shared-crate-imported) from shell/src/bridge.rs's
/// `configure_app_webview` -- this crate deliberately does not depend on the
/// `shell` crate (they're independent binaries, no Cargo workspace exists in
/// this repo, see experience-host/Cargo.toml's own header comment). Kept to
/// exactly the settings the Experience Host actually needs: WebGL always on
/// (Babylon requires it), hardware acceleration forced on, no context menu
/// (trusted first-party bootstrap content only, not arbitrary web pages).
pub fn configure_webview(webview: &WebView) {
    if let Some(settings) = webkit6::prelude::WebViewExt::settings(webview) {
        settings.set_hardware_acceleration_policy(webkit6::HardwareAccelerationPolicy::Always);
        settings.set_enable_webgl(true);
        let _ = settings.set_property("media-playback-requires-user-gesture", false);
        let _ = settings.set_property("media-playback-allows-inline", true);
        let _ = settings.set_property("enable-webaudio", true);
        // Phase 0 measurement only (spec §43's "Babylon startup latency"
        // metric) -- routes bootstrap.html's console.log timing markers to
        // this process's stdout so cold-start latency can be read directly
        // out of the systemd/shell log instead of eyeballing a screenshot.
        let _ = settings.set_property("enable-write-console-messages-to-stdout", true);
    }
    webview.connect_context_menu(|_, _, _| true);
}

/// Sets a deterministic pre-navigation background so WebKit never paints its
/// default white backing surface while the bootstrap page loads. `transparent`
/// must be true for overlay mode (spec §14's "only rendered objects are
/// visible" requirement) and false for every windowed mode.
pub fn set_initial_background(webview: &WebView, transparent: bool) {
    let color = if transparent {
        gtk4::gdk::RGBA::new(0.0, 0.0, 0.0, 0.0)
    } else {
        gtk4::gdk::RGBA::new(0.0, 0.0, 0.0, 1.0)
    };
    webview.set_background_color(&color);
}
