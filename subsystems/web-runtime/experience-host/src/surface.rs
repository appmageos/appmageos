use gtk4::prelude::*;
use gtk4::{Application, ApplicationWindow};
use gtk4_layer_shell::LayerShell;
use webkit6::UserContentManager;

/// Spec §14's five surface modes. `Overlay` is the only one backed by a
/// gtk4-layer-shell surface (transparent, always-mapped, anchored
/// full-screen); the other four are a normal top-level `ApplicationWindow`.
///
/// Crossing between `Overlay` and any of the other four on one running
/// session is NOT implemented in this Phase 0 spike: gtk4-layer-shell has no
/// supported "un-initialize" call once a window is realized as a layer-shell
/// surface, so a true overlay<->window transition needs native window
/// replacement (destroy + recreate, with Babylon/WebView state preserved
/// across it) -- that's Runtime Bridge/state-preservation work, tracked for
/// Phase 2/3, not something to fake here. `Bounded`/`Window`/`Presentation`/
/// `Fullscreen` DO fully support dynamic transitions among themselves (spec
/// §14.3's example minus the overlay leg), since they're all the same
/// top-level window just resized/fullscreened.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SurfaceMode {
    Overlay,
    Bounded,
    Window,
    Presentation,
    Fullscreen,
}

impl SurfaceMode {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "overlay" => Some(Self::Overlay),
            "bounded" => Some(Self::Bounded),
            "window" => Some(Self::Window),
            "presentation" => Some(Self::Presentation),
            "fullscreen" => Some(Self::Fullscreen),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Overlay => "overlay",
            Self::Bounded => "bounded",
            Self::Window => "window",
            Self::Presentation => "presentation",
            Self::Fullscreen => "fullscreen",
        }
    }

    fn is_layer_shell(self) -> bool {
        matches!(self, Self::Overlay)
    }
}

/// Spec §14.1's three input modes. Only meaningful on an `Overlay` surface --
/// a normal windowed surface (`Bounded`/`Window`/`Presentation`/`Fullscreen`)
/// always behaves like `Exclusive` (it's a real top-level window; there's no
/// "click-through a normal app window" concept in Wayland). Calls to change
/// input mode on a non-overlay surface are accepted but are no-ops, mirroring
/// how desktop.rs guards its own input-region handling to `id ==
/// "system_overlay"` only.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InputMode {
    Passthrough,
    Regions,
    Exclusive,
}

impl InputMode {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "passthrough" => Some(Self::Passthrough),
            "regions" => Some(Self::Regions),
            "exclusive" => Some(Self::Exclusive),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// Builds the native window for the requested surface mode. Does not attach
/// a WebView or set any WebKit-specific state -- that stays in main.rs so
/// this module is purely about the native surface (window vs. layer-shell,
/// transparency, anchoring, initial bounds).
pub fn build_window(app: &Application, mode: SurfaceMode, bounds: Bounds, decorated: bool) -> ApplicationWindow {
    let window = ApplicationWindow::builder()
        .application(app)
        .title("AppMage Experience Host")
        .decorated(decorated)
        .build();

    if mode.is_layer_shell() {
        window.init_layer_shell();
        window.set_layer(gtk4_layer_shell::Layer::Overlay);
        window.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::None);
        window.set_anchor(gtk4_layer_shell::Edge::Top, true);
        window.set_anchor(gtk4_layer_shell::Edge::Bottom, true);
        window.set_anchor(gtk4_layer_shell::Edge::Left, true);
        window.set_anchor(gtk4_layer_shell::Edge::Right, true);
        // GTK4's default theme paints an opaque background on every
        // top-level window -- the WebView-level alpha (set_background_color
        // in webview_config.rs) is not sufficient on its own. Confirmed live
        // on a test laptop (2026-09-15): without this, the overlay rendered as an
        // opaque dark-gray rectangle over the real desktop despite the
        // WebKit side being fully configured for transparency. A dedicated
        // CSS class scoped to just this window (not applied to
        // bounded/window/presentation/fullscreen, which must stay opaque)
        // is what actually lets the Wayland compositor see per-pixel alpha.
        let provider = gtk4::CssProvider::new();
        provider.load_from_data("window.appmage-experience-overlay { background-color: transparent; }");
        if let Some(display) = gtk4::gdk::Display::default() {
            gtk4::style_context_add_provider_for_display(
                &display,
                &provider,
                gtk4::STYLE_PROVIDER_PRIORITY_APPLICATION,
            );
        }
        window.add_css_class("appmage-experience-overlay");
        // Overlay always starts in passthrough (spec §14.1: "This is the
        // default for purely visual overlays"). Applied once the surface
        // actually exists -- see apply_input_mode's realize-time handling.
    } else {
        window.set_default_size(
            if bounds.width > 0 { bounds.width } else { 1024 },
            if bounds.height > 0 { bounds.height } else { 720 },
        );
        if matches!(mode, SurfaceMode::Fullscreen) {
            window.fullscreen();
        }
    }

    window
}

/// Spec §14.1's `regions`/`passthrough`/`exclusive` input modes, ported from
/// the exact technique proven live in shell/src/desktop.rs's `system_overlay`
/// handling (`configure_window`'s `inputRegions` branch): an empty
/// `cairo::Region` makes the whole surface click-through, a full-rect region
/// makes it fully interactive, and a unioned set of rectangles makes only
/// those sub-areas interactive while the rest stays click-through -- all
/// without unmapping the surface (desktop.rs's own comment on why: toggling
/// `wl_pointer.enter` via hide/show breaks pointer-event delivery on next
/// show until the cursor moves).
pub fn set_passthrough(window: &ApplicationWindow) {
    if let Some(surface) = window.surface() {
        surface.set_input_region(&cairo::Region::create());
        window.queue_draw();
    }
}

pub fn set_exclusive(window: &ApplicationWindow) {
    if let Some(surface) = window.surface() {
        let full = cairo::Region::create_rectangle(&cairo::RectangleInt::new(0, 0, 32767, 32767));
        surface.set_input_region(&full);
        window.queue_draw();
    }
}

pub fn set_regions(window: &ApplicationWindow, rects: &[Bounds]) {
    if let Some(surface) = window.surface() {
        let region = cairo::Region::create();
        for r in rects {
            if r.width > 0 && r.height > 0 {
                let rect = cairo::RectangleInt::new(r.x, r.y, r.width, r.height);
                let _ = region.union_rectangle(&rect);
            }
        }
        surface.set_input_region(&region);
        window.queue_draw();
    }
}

pub fn apply_input_mode(window: &ApplicationWindow, mode: SurfaceMode, input_mode: InputMode) {
    if !mode.is_layer_shell() {
        // Windowed modes: always effectively exclusive, per this module's
        // doc comment above -- nothing to do.
        return;
    }
    // Pointer input is only half of "exclusive": a layer-shell overlay is created with KeyboardMode::None, so
    // without this a game on an overlay never receives a single key press (found live 2026-10-04: space-flight
    // steered fine through the runtime but not from a real keyboard). Exclusive takes the keyboard; every other
    // mode gives it back to the desktop.
    window.set_keyboard_mode(match input_mode {
        InputMode::Exclusive => gtk4_layer_shell::KeyboardMode::Exclusive,
        InputMode::Passthrough | InputMode::Regions => gtk4_layer_shell::KeyboardMode::None,
    });
    match input_mode {
        InputMode::Passthrough => set_passthrough(window),
        InputMode::Exclusive => set_exclusive(window),
        InputMode::Regions => {
            // Caller must follow up with an explicit `set_regions` call
            // (the actual rectangle list comes from the JS-side
            // `surface.setInputRegions` action, see main.rs's dispatch) --
            // switching *into* regions mode with no regions yet declared
            // is equivalent to passthrough until the first region arrives.
            set_passthrough(window);
        }
    }
}

/// Registers the native `surface.*` control bridge (spec §14.2) as a WebKit
/// script-message-handler named "surface", mirroring the exact
/// postMessage-JSON-action pattern shell/src/bridge.rs and supervisor.rs
/// already use for "desktop"/"appmageWindow"/"overlay". Also injects
/// `window.AppMageExperienceHost` so bootstrap page JS has a typed surface
/// to call instead of raw `window.webkit.messageHandlers` access.
pub fn install_surface_bridge(content_manager: &UserContentManager, window: &ApplicationWindow, mode: SurfaceMode) {
    let script = webkit6::UserScript::new(
        r#"(() => {
window.AppMageExperienceHost = Object.freeze({
  surface: {
    setInputMode(mode) {
      window.webkit?.messageHandlers?.surface?.postMessage(JSON.stringify({ action: "setInputMode", mode }));
    },
    setInputRegions(regions) {
      window.webkit?.messageHandlers?.surface?.postMessage(JSON.stringify({ action: "setInputRegions", regions }));
    },
    enterFullscreen() {
      window.webkit?.messageHandlers?.surface?.postMessage(JSON.stringify({ action: "enterFullscreen" }));
    },
    exitFullscreen() {
      window.webkit?.messageHandlers?.surface?.postMessage(JSON.stringify({ action: "exitFullscreen" }));
    }
  },
  prepareClose() {}
});
})();"#,
        webkit6::UserContentInjectedFrames::AllFrames,
        webkit6::UserScriptInjectionTime::Start,
        &[],
        &[],
    );
    content_manager.add_script(&script);
    content_manager.register_script_message_handler("surface", None);

    let win_weak = window.downgrade();
    content_manager.connect_script_message_received(Some("surface"), move |_, js_res| {
        let Some(win) = win_weak.upgrade() else { return };
        let Ok(request) = serde_json::from_str::<serde_json::Value>(&js_res.to_string()) else { return };
        match request["action"].as_str() {
            Some("setInputMode") => {
                if let Some(mode_str) = request["mode"].as_str() {
                    if let Some(input_mode) = InputMode::parse(mode_str) {
                        apply_input_mode(&win, mode, input_mode);
                    }
                }
            }
            Some("setInputRegions") => {
                if let Some(items) = request["regions"].as_array() {
                    let rects: Vec<Bounds> = items
                        .iter()
                        .map(|item| Bounds {
                            x: item["x"].as_i64().unwrap_or(0) as i32,
                            y: item["y"].as_i64().unwrap_or(0) as i32,
                            width: item["width"].as_i64().unwrap_or(0).max(0) as i32,
                            height: item["height"].as_i64().unwrap_or(0).max(0) as i32,
                        })
                        .collect();
                    set_regions(&win, &rects);
                }
            }
            Some("enterFullscreen") => {
                if !mode.is_layer_shell() {
                    win.fullscreen();
                }
            }
            Some("exitFullscreen") => {
                if !mode.is_layer_shell() {
                    win.unfullscreen();
                }
            }
            _ => {}
        }
    });
}
