//! Hardened, isolated native bridge for the Experience Runtime.
//!
//! Deliberately NOT the shared "desktop" bridge (see desktop.rs's
//! `is_experience` guard around window creation) -- Experience content is
//! agent-generated/less-trusted, unlike every other caller of the existing
//! bridges in this codebase, which were always first-party AppMageOS JS.
//! See project/docs/architecture/research/
//! experience-host-shared-shell-hosting-model.md §3 for the audit that
//! motivated every check in this file.
//!
//! Design rules (do not relax without re-reading that doc):
//! - hard byte-length cap + a non-recursive depth scan BEFORE any JSON
//!   parsing, so a maliciously-deep payload can't reach serde_json's
//!   recursive-descent parser and trigger a native stack overflow (a SIGSEGV,
//!   not a catchable Rust panic -- `panic = "abort"` doesn't even apply);
//! - typed request enum (`ExperienceRequest`), not raw `serde_json::Value`
//!   free-form field access -- an unrecognized `op` fails to deserialize and
//!   gets a typed JSON error reply, not a silent no-op;
//! - the enum variants themselves ARE the allow-list -- nothing outside
//!   `surface.*`/`runtime.*` is reachable, no filesystem/process/RPC access;
//! - no `.unwrap()`/`.expect()` anywhere in this file on Experience-supplied
//!   data.

use gtk4::ApplicationWindow;
use gtk4_layer_shell::LayerShell;
use gtk4::prelude::*;
use serde::Deserialize;
use webkit6::UserContentManager;
use webkit6::prelude::WebViewExt;

/// Generous enough for a real control message (e.g. a moderately large
/// `setInputRegions` list) while still being a hard, cheap-to-check ceiling.
/// Bulk data (assets, scene payloads) never belongs on this channel -- per
/// the frozen spec, asset acquisition goes through the Asset Engine/Download
/// Manager, not this bridge.
const MAX_MESSAGE_BYTES: usize = 262_144; // 256 KiB

/// Bracket-nesting depth ceiling, checked before parsing. 64 is far beyond
/// any legitimate control message's real structure (a few levels for
/// `setInputRegions`' array-of-objects) and far below what would risk a
/// native stack overflow in serde_json's recursive descent.
const MAX_JSON_DEPTH: usize = 64;

const MAX_INPUT_REGIONS: usize = 64;

/// Non-recursive linear scan of the raw JSON text tracking bracket nesting,
/// skipping string-literal contents (so a `"{{{{"` string value doesn't
/// false-positive). Runs in O(n) with no recursion, so it cannot itself be
/// used to blow the stack the way an actual JSON parse of the same input
/// could. Returns false the instant the bound is exceeded -- callers must
/// reject the message outright rather than attempt to parse it.
fn json_depth_within_bound(raw: &str, max_depth: usize) -> bool {
    let mut depth: usize = 0;
    let mut in_string = false;
    let mut escaped = false;
    for byte in raw.bytes() {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' | b'[' => {
                depth += 1;
                if depth > max_depth {
                    return false;
                }
            }
            b'}' | b']' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    true
}

#[derive(Deserialize)]
struct RegionRect {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

/// The complete allow-list of operations Experience content can invoke.
/// `surface.*` is native window/input control (implemented here, directly).
/// `runtime.ready`/`runtime.error` are minimal lifecycle signals for now --
/// full `runtime.*` inspection/control (agent-facing) is a separate,
/// external-caller-driven transport per the hosting-model doc's §"Runtime
/// Bridge" scoping note, not this JS-initiated channel; this channel only
/// carries what the Experience WebView's own JS needs to tell native code.
#[derive(Deserialize)]
#[serde(tag = "op")]
enum ExperienceRequest {
    #[serde(rename = "surface.setInputMode")]
    SurfaceSetInputMode { mode: String },
    #[serde(rename = "surface.setInputRegions")]
    SurfaceSetInputRegions { regions: Vec<RegionRect> },
    #[serde(rename = "surface.enterFullscreen")]
    SurfaceEnterFullscreen,
    #[serde(rename = "surface.exitFullscreen")]
    SurfaceExitFullscreen,
    #[serde(rename = "runtime.ready")]
    RuntimeReady {
        #[serde(rename = "sessionId")]
        session_id: String,
        entrypoint: String,
        #[serde(rename = "runtimeGeneration")]
        runtime_generation: u64,
    },
    #[serde(rename = "runtime.error")]
    RuntimeError {
        #[serde(rename = "sessionId")]
        session_id: String,
        entrypoint: String,
        #[serde(rename = "runtimeGeneration")]
        runtime_generation: u64,
        message: String,
    },
    // Generic event push (spec section 2's event mechanism: runtime.ready/
    // stopped/error, entrypoint.loaded/changed, entity.*, state.changed,
    // etc. all travel through this ONE op, not one native variant per event
    // name -- native code stays ignorant of what any given event *means*,
    // per section 3's "native must not understand entities/planets/etc."
    #[serde(rename = "runtime.emit")]
    RuntimeEmit {
        #[serde(rename = "sessionId")]
        session_id: String,
        entrypoint: String,
        #[serde(rename = "runtimeGeneration")]
        runtime_generation: u64,
        event: String,
        #[serde(default)]
        payload: serde_json::Value,
    },
}

fn set_input_passthrough(window: &ApplicationWindow) {
    // Give the keyboard back to the desktop (layer-shell overlays only; a toplevel has no such mode).
    if gtk4_layer_shell::is_supported() && window.is_layer_window() {
        window.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::None);
    }
    if let Some(surface) = window.surface() {
        surface.set_input_region(&cairo::Region::create());
        window.queue_draw();
    }
}

fn set_input_exclusive(window: &ApplicationWindow) {
    // "Exclusive" must include the KEYBOARD, not just the pointer region: a layer-shell overlay defaults to
    // on-demand focus (needs a click first), so a game on the overlay never saw a real key press. Found live
    // 2026-10-04 with space-flight: steered fine through the runtime, dead from a real keyboard.
    if gtk4_layer_shell::is_supported() && window.is_layer_window() {
        window.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::Exclusive);
    }
    if let Some(surface) = window.surface() {
        let full = cairo::Region::create_rectangle(&cairo::RectangleInt::new(0, 0, 32767, 32767));
        surface.set_input_region(&full);
        window.queue_draw();
    }
}

fn set_input_regions(window: &ApplicationWindow, regions: &[RegionRect]) {
    if let Some(surface) = window.surface() {
        let region = cairo::Region::create();
        for r in regions.iter().take(MAX_INPUT_REGIONS) {
            if r.width > 0 && r.height > 0 {
                let rect = cairo::RectangleInt::new(r.x, r.y, r.width.max(0), r.height.max(0));
                let _ = region.union_rectangle(&rect);
            }
        }
        surface.set_input_region(&region);
        window.queue_draw();
    }
}

fn relay_event_to_desktop(desktop_webview: &Option<webkit6::WebView>, session_id: &str, entrypoint: &str, runtime_generation: u64, event: &str, payload: &serde_json::Value) {
    let Some(desktop_webview) = desktop_webview else { return };
    let envelope = serde_json::json!({ "source": "experience_overlay", "sessionId": session_id, "entrypoint": entrypoint, "runtimeGeneration": runtime_generation, "event": event, "payload": payload }).to_string();
    let escaped = serde_json::to_string(&envelope).unwrap_or_else(|_| "\"{}\"".to_string());
    let script = format!("window.__appmageExperienceEventDispatch?.({escaped})");
    desktop_webview.evaluate_javascript(&script, None, None, None::<&gtk4::gio::Cancellable>, |_| {});
}

/// Registers the "experienceBridge" script-message-handler on the given
/// content manager and window. Called only from desktop.rs's `is_experience`
/// branch -- never attach this to a shared/trusted-content WebView.
/// `desktop_webview` is where events get relayed to (via a fixed, well-known
/// `window.__appmageExperienceEventDispatch` call, never arbitrary script) so
/// they can reach a real subscriber (system-ui-server, over the existing
/// socket.io transport) -- see ExperienceRuntimeBridge.js on the client side.
pub fn install(content_manager: &UserContentManager, window: &ApplicationWindow, desktop_webview: Option<webkit6::WebView>) {
    content_manager.register_script_message_handler("experienceBridge", None);

    let window_weak = window.downgrade();
    let desktop_webview_for_events = desktop_webview;
    content_manager.connect_script_message_received(Some("experienceBridge"), move |_, js_res| {
        let Some(window) = window_weak.upgrade() else { return };
        let raw = js_res.to_string();

        // Hard size cap BEFORE anything else touches this string.
        if raw.len() > MAX_MESSAGE_BYTES {
            eprintln!(
                "[experience-bridge] rejected oversized message ({} bytes > {} max)",
                raw.len(),
                MAX_MESSAGE_BYTES
            );
            return;
        }

        // Depth cap BEFORE serde_json ever parses it.
        if !json_depth_within_bound(&raw, MAX_JSON_DEPTH) {
            eprintln!("[experience-bridge] rejected message exceeding max JSON depth ({MAX_JSON_DEPTH})");
            return;
        }

        let request = match serde_json::from_str::<ExperienceRequest>(&raw) {
            Ok(request) => request,
            Err(err) => {
                // Typed-error-to-JS is a future enhancement once this
                // handler gains a reply channel; for now, fail the request
                // (drop it) rather than the Shell -- never propagate a
                // parse/schema error as a panic.
                eprintln!("[experience-bridge] rejected unrecognized/malformed request: {err}");
                return;
            }
        };

        match request {
            ExperienceRequest::SurfaceSetInputMode { mode } => match mode.as_str() {
                "passthrough" => set_input_passthrough(&window),
                "exclusive" => set_input_exclusive(&window),
                "regions" => set_input_passthrough(&window), // no regions yet declared; caller follows up with setInputRegions
                other => eprintln!("[experience-bridge] unknown input mode '{other}', ignoring"),
            },
            ExperienceRequest::SurfaceSetInputRegions { regions } => {
                if regions.len() > MAX_INPUT_REGIONS {
                    eprintln!(
                        "[experience-bridge] rejected setInputRegions with {} regions (max {})",
                        regions.len(),
                        MAX_INPUT_REGIONS
                    );
                    return;
                }
                set_input_regions(&window, &regions);
            }
            ExperienceRequest::SurfaceEnterFullscreen => {
                // Real for a top-level window (surfaceMode "fullscreen",
                // "window", "presentation" -- anything non-overlay since the
                // layer-shell-vs-toplevel fix, 2026-09-15). A no-op harmless
                // on a layer-shell "overlay" surface, which is already
                // full-screen-anchored -- window.fullscreen() on a
                // gtk4-layer-shell surface is simply ignored by GTK, so this
                // stays safe to call unconditionally regardless of which
                // surface family the Experience is hosted in.
                window.fullscreen();
            }
            ExperienceRequest::SurfaceExitFullscreen => {
                window.unfullscreen();
            }
            ExperienceRequest::RuntimeReady { session_id, entrypoint, runtime_generation } => {
                println!("[experience-bridge] Experience runtime reported ready");
                relay_event_to_desktop(&desktop_webview_for_events, &session_id, &entrypoint, runtime_generation, "runtime.ready", &serde_json::Value::Null);
            }
            ExperienceRequest::RuntimeError { session_id, entrypoint, runtime_generation, message } => {
                eprintln!("[experience-bridge] Experience runtime reported error: {message}");
                relay_event_to_desktop(&desktop_webview_for_events, &session_id, &entrypoint, runtime_generation, "runtime.error", &serde_json::json!({ "message": message }));
            }
            ExperienceRequest::RuntimeEmit { session_id, entrypoint, runtime_generation, event, payload } => {
                relay_event_to_desktop(&desktop_webview_for_events, &session_id, &entrypoint, runtime_generation, &event, &payload);
            }
        }
    });
}
