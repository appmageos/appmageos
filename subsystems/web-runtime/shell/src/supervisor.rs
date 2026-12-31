use gtk4::prelude::*;
use gtk4::{Application, ApplicationWindow};
use webkit6::prelude::*;
use webkit6::{UserContentInjectedFrames, UserContentManager, UserScript, UserScriptInjectionTime, WebView};

/// What a person should see for a window whose native title carries the
/// window-matching identity, `"<title> | <instance-id> - AppMageOS - <app-id>"`
/// (see OsAppShellBase.setWindowTitle and appmage-remote's focus-view). The
/// identity must stay in the real Wayland title; only the label drops it.
pub fn display_title(full: &str) -> String {
    let Some(marker) = full.rfind(" - AppMageOS - ") else {
        return full.to_string();
    };
    let label = &full[..marker];
    let label = match label.rfind(" | ") {
        Some(pos) => &label[..pos],
        None => label,
    };
    if label.trim().is_empty() { "AppMageOS".to_string() } else { label.to_string() }
}

/// Keep the visible label of an explicit header bar in step with the window title.
fn set_header_label(window: &ApplicationWindow, full_title: &str) {
    if let Some(label) = window
        .titlebar()
        .and_then(|bar| bar.downcast::<gtk4::HeaderBar>().ok())
        .and_then(|bar| bar.title_widget())
        .and_then(|widget| widget.downcast::<gtk4::Label>().ok())
    {
        label.set_text(&display_title(full_title));
    }
}

#[cfg(test)]
mod display_title_tests {
    use super::display_title;

    #[test]
    fn identity_is_hidden_from_people() {
        assert_eq!(display_title("Install AppMageOS | singleton-org.appmage.Installer - AppMageOS - org.appmage.Installer"), "Install AppMageOS");
        assert_eq!(display_title("Files | 3f2a - AppMageOS - org.appmage.Files"), "Files");
        assert_eq!(display_title("Report | Q3 | 3f2a - AppMageOS - org.appmage.Office"), "Report | Q3");
        assert_eq!(display_title("Settings - AppMageOS - org.appmage.Settings"), "Settings");
        assert_eq!(display_title("AppMageOS - org.appmage.Installer"), "AppMageOS - org.appmage.Installer");
        assert_eq!(display_title(" - AppMageOS - org.appmage.Installer"), "AppMageOS");
        assert_eq!(display_title("Calculator"), "Calculator");
    }
}

/// Views whose pages live in one web process (a panel and its copies on other monitors), one group each.
#[derive(Default)]
struct SharedProcesses<V>(Vec<Vec<V>>);

impl<V: PartialEq> SharedProcesses<V> {
    fn share(&mut self, view: V, with: V) {
        match self.0.iter_mut().find(|group| group.contains(&with)) {
            Some(group) => group.push(view),
            None => self.0.push(vec![with, view]),
        }
    }

    /// Do both views live in one process?
    fn together(&self, view: &V, other: &V) -> bool {
        view == other || self.0.iter().any(|group| group.contains(view) && group.contains(other))
    }

    /// The view closes: true when another one still needs its process.
    fn leave(&mut self, view: &V) -> bool {
        let Some(index) = self.0.iter().position(|group| group.contains(view)) else { return false };
        self.0[index].retain(|other| other != view);
        let needed = !self.0[index].is_empty();
        if !needed {
            self.0.remove(index);
        }
        needed
    }
}

thread_local! {
    static SHARED: std::cell::RefCell<SharedProcesses<usize>> = std::cell::RefCell::default();
}

/// A view's identity: every view leaves its group when it is destroyed, so no address outlives its view here.
fn address(view: &WebView) -> usize {
    view.as_ptr() as usize
}

/// `view` was made with `with` as its related view: closing one of them leaves the other's page alone.
pub fn share_process(view: &WebView, with: &WebView) {
    SHARED.with_borrow_mut(|shared| shared.share(address(view), address(with)));
}

/// Does ending the process of `view` take the page of `other` with it?
pub fn same_process(view: &WebView, other: &WebView) -> bool {
    SHARED.with_borrow(|shared| shared.together(&address(view), &address(other)))
}

pub(crate) fn terminate_webview(webview: &WebView) {
    webview.set_is_muted(true);
    webview.set_camera_capture_state(webkit6::MediaCaptureState::None);
    webview.set_microphone_capture_state(webkit6::MediaCaptureState::None);
    webview.set_display_capture_state(webkit6::MediaCaptureState::None);
    webview.stop_loading();
    if !SHARED.with_borrow_mut(|shared| shared.leave(&address(webview))) {
        webview.terminate_web_process();
    }
}

/// Bind a disposable WebView's process lifetime to its native window.
/// Persistent shell surfaces may be hidden without closing; this runs only
/// for an actual close request or eventual widget destruction. A window with the window bridge
/// first asks about unsaved work (close_guard.rs); nothing below runs until that says yes.
pub fn install_webview_close_teardown(
    window: &ApplicationWindow,
    webview: &WebView,
    on_close: Option<std::rc::Rc<dyn Fn()>>,
) {
    let terminated = std::rc::Rc::new(std::cell::Cell::new(false));
    let closing = std::rc::Rc::new(std::cell::Cell::new(false));
    let terminated_on_close = terminated.clone();
    let closing_on_close = closing.clone();
    let webview_on_close = webview.clone();
    crate::close_guard::watch_page(window, webview);
    window.connect_close_request(move |win| {
        if !closing_on_close.get() && !crate::close_guard::may_close(win) {
            return gtk4::glib::Propagation::Stop;
        }
        if closing_on_close.replace(true) {
            return gtk4::glib::Propagation::Stop;
        }
        // Invalidate application registries synchronously. Waiting for widget
        // destruction leaves a closing window discoverable and prevents an
        // immediate relaunch during the bounded JavaScript cleanup period.
        if let Some(on_close) = on_close.as_ref() {
            on_close();
        }
        // Give trusted app chrome a short, bounded opportunity to stop its own
        // subscriptions/workers/sockets and persist state. Native teardown is
        // still authoritative even if JavaScript hangs or throws.
        webview_on_close.evaluate_javascript(
            "window.AppMageWindow?.prepareClose?.()",
            None,
            None,
            None::<&gtk4::gio::Cancellable>,
            |_| {},
        );
        let win = win.clone();
        let view = webview_on_close.clone();
        let terminated = terminated_on_close.clone();
        gtk4::glib::timeout_add_local_once(std::time::Duration::from_millis(250), move || {
            if !terminated.replace(true) {
                terminate_webview(&view);
            }
            win.destroy();
        });
        gtk4::glib::Propagation::Stop
    });
    webview.connect_destroy(move |view| {
        if !terminated.replace(true) {
            terminate_webview(view);
        }
    });
}

/// Lowers any descendant's size request above (min_w, min_h) so the window can shrink to it.
fn relax_size_requests(widget: &gtk4::Widget, min_w: i32, min_h: i32) {
    let mut child = widget.first_child();
    while let Some(c) = child {
        let (rw, rh) = c.size_request();
        if rw > min_w || rh > min_h {
            c.set_size_request(if rw > min_w { -1 } else { rw }, if rh > min_h { -1 } else { rh });
        }
        relax_size_requests(&c, min_w, min_h);
        child = c.next_sibling();
    }
}

/// `origins`: whose pages the window shows (the system's own, or the installed app's origin).
pub fn setup_window_bridge(content_manager: &UserContentManager, window: &ApplicationWindow, origins: &[String]) {
    crate::close_guard::register(window);
    let script = UserScript::new(
        r#"(() => {
const closeHandlers = new Set();
const maximizeHandlers = new Set();
const geometryHandlers = new Set();
let lastMaximized = false;
let lastGeometry = null;
let closePromise = null;
const prepareClose = () => closePromise ||= Promise.race([
  Promise.allSettled([...closeHandlers].map(handler => Promise.resolve().then(handler))),
  new Promise(resolve => setTimeout(resolve, 200))
]);
window.AppMageWindow = Object.freeze({
  control(action, params = {}) {
    const handler = window.webkit?.messageHandlers?.appmageWindow;
    if (handler) handler.postMessage(JSON.stringify({ action, ...params }));
  },
  onClose(handler) {
    if (typeof handler !== "function") throw new TypeError("Close handler must be a function");
    closeHandlers.add(handler);
    return () => closeHandlers.delete(handler);
  },
  // Notified whenever the native window's maximized state changes (button
  // click, double-click titlebar, keyboard shortcut, or any other native
  // trigger). Called immediately with the last-known state on registration
  // so subscribers never render a stale icon while waiting for the first
  // native event.
  onMaximizeChange(handler) {
    if (typeof handler !== "function") throw new TypeError("Maximize handler must be a function");
    maximizeHandlers.add(handler);
    try { handler(lastMaximized); } catch (e) {}
    return () => maximizeHandlers.delete(handler);
  },
  isMaximized() { return lastMaximized; },
  onGeometryChange(handler) {
    if (typeof handler !== "function") throw new TypeError("Geometry handler must be a function");
    geometryHandlers.add(handler);
    if (lastGeometry) { try { handler(lastGeometry); } catch (e) {} }
    return () => geometryHandlers.delete(handler);
  },
  prepareClose,
  // The native side asks about unsaved work, then runs prepareClose() itself: closing here
  // first would stop an app the person then decides to keep.
  close() {
    const handler = window.webkit?.messageHandlers?.appmageWindow;
    if (handler) handler.postMessage(JSON.stringify({ action: "close" }));
    return Promise.resolve();
  },
  setTitle(title) {
    const handler = window.webkit?.messageHandlers?.appmageWindow;
    if (handler) handler.postMessage(JSON.stringify({ action: "set-title", title: String(title || "") }));
  }
});
// Invoked from the native side (see bind_maximize_state in supervisor.rs)
// whenever the GTK window's "maximized" property changes.
window.__appmageDispatchMaximize = (maximized) => {
  lastMaximized = Boolean(maximized);
  maximizeHandlers.forEach(handler => { try { handler(lastMaximized); } catch (e) {} });
};
window.__appmageDispatchGeometry = (width, height, maximized) => {
  lastGeometry = Object.freeze({
    width: Number(width) || 0,
    height: Number(height) || 0,
    maximized: Boolean(maximized)
  });
  geometryHandlers.forEach(handler => { try { handler(lastGeometry); } catch (e) {} });
  window.dispatchEvent(new CustomEvent('appmage:host-window-geometry-changed', {
    detail: lastGeometry
  }));
};
})();"#,
        UserContentInjectedFrames::TopFrame,
        UserScriptInjectionTime::Start,
        &[],
        &[],
    );
    content_manager.add_script(&script);
    let win_weak = window.downgrade();
    crate::native_bridge::register(content_manager, "appmageWindow", origins, move |message| {
        let Ok(request) = serde_json::from_str::<serde_json::Value>(message) else { return; };
        if let Some(window) = win_weak.upgrade() {
            match request["action"].as_str() {
                Some("minimize") => window.minimize(),
                Some("toggle-maximize") if window.is_maximized() => window.unmaximize(),
                Some("toggle-maximize") => window.maximize(),
                Some("begin-move") => {
                    if let (Some(surface), Some(device)) = (
                        window.surface(),
                        WidgetExt::display(&window).default_seat().and_then(|seat| seat.pointer()),
                    ) {
                        if let Ok(toplevel) = surface.downcast::<gtk4::gdk::Toplevel>() {
                            toplevel.begin_move(&device, 1, 0.0, 0.0, gtk4::gdk::CURRENT_TIME);
                        }
                    }
                }
                Some("begin-resize") => {
                    let edge = match request["edge"].as_str() {
                        Some("north") | Some("top") => gtk4::gdk::SurfaceEdge::North,
                        Some("south") | Some("bottom") => gtk4::gdk::SurfaceEdge::South,
                        Some("west") | Some("left") => gtk4::gdk::SurfaceEdge::West,
                        Some("east") | Some("right") => gtk4::gdk::SurfaceEdge::East,
                        Some("north-west") | Some("top-left") => gtk4::gdk::SurfaceEdge::NorthWest,
                        Some("north-east") | Some("top-right") => gtk4::gdk::SurfaceEdge::NorthEast,
                        Some("south-west") | Some("bottom-left") => gtk4::gdk::SurfaceEdge::SouthWest,
                        Some("south-east") | Some("bottom-right") => gtk4::gdk::SurfaceEdge::SouthEast,
                        _ => return,
                    };
                    if let (Some(surface), Some(device)) = (
                        window.surface(),
                        WidgetExt::display(&window).default_seat().and_then(|seat| seat.pointer()),
                    ) {
                        if let Ok(toplevel) = surface.downcast::<gtk4::gdk::Toplevel>() {
                            toplevel.begin_resize(edge, Some(&device), 1, 0.0, 0.0, gtk4::gdk::CURRENT_TIME);
                        }
                    }
                }
                Some("set-title") => {
                    let title = request["title"].as_str().unwrap_or("AppMageOS");
                    let title = title.chars().take(256).collect::<String>();
                    window.set_title(Some(&title));
                    set_header_label(&window, &title);
                }
                // The window resizes itself (a Wayland client cannot move
                // itself; placement is the compositor's, see DesktopWindowService.setWindowMode).
                // minWidth/minHeight become the new minimum; every child's larger size request
                // is relaxed so the window can actually shrink. Same window, same webview.
                Some("set-size") => {
                    let w = request["width"].as_i64().unwrap_or(0) as i32;
                    let h = request["height"].as_i64().unwrap_or(0) as i32;
                    if !(160..=8192).contains(&w) || !(120..=8192).contains(&h) { return; }
                    let min_w = request["minWidth"].as_i64().map(|v| v as i32).unwrap_or(w).clamp(160, w);
                    let min_h = request["minHeight"].as_i64().map(|v| v as i32).unwrap_or(h).clamp(120, h);
                    if window.is_maximized() { window.unmaximize(); }
                    relax_size_requests(window.upcast_ref::<gtk4::Widget>(), min_w, min_h);
                    window.set_size_request(min_w, min_h);
                    window.set_default_size(w, h);
                }
                // confirmed: the page's guard has asked (UnsavedWorkGuard.js).
                Some("close") => crate::close_guard::close_from_page(&window, request["confirmed"].as_bool() == Some(true)),
                Some("set-unsaved") => crate::close_guard::set_unsaved(&window, request["unsaved"].as_bool() == Some(true)),
                Some("close-question-open") => crate::close_guard::question_opened(&window),
                // Settings records a shortcut: keys the compositor acts on reach the page instead
                // (wayfire.ini [shortcuts-inhibit] allows it for the Settings window alone).
                Some("record-shortcut") => {
                    if let Some(toplevel) = window.surface().and_then(|surface| surface.downcast::<gtk4::gdk::Toplevel>().ok()) {
                        if request["on"].as_bool() == Some(true) {
                            toplevel.inhibit_system_shortcuts(None::<&gtk4::gdk::Event>);
                        } else {
                            toplevel.restore_system_shortcuts();
                        }
                    }
                }
                Some("set-theme") => {
                    let is_dark = request["isDark"].as_bool().unwrap_or(true);
                    crate::bridge::set_app_window_theme(is_dark);
                }
                _ => {}
            }
        }
    });
}

/// Pushes native GTK "maximized" property changes into the `AppMageWindow`
/// JS bridge (`window.__appmageDispatchMaximize`) so titlebar chrome can
/// reflect real window state (maximize/restore icon) instead of a static
/// glyph. Mirrors the `dispatch_browser_event` CustomEvent pattern already
/// used in browser.rs for other native-property-to-JS plumbing (title, uri,
/// favicon, etc.) -- here calling a plain global function instead, since
/// this needs to reach every subscriber registered on `AppMageWindow`
/// (see `onMaximizeChange` in `setup_window_bridge`'s injected script)
/// rather than dispatch a single DOM event.
///
/// Must be called with the actual webview hosting the `AppMageWindow`
/// bridge script (the same content manager passed to `setup_window_bridge`
/// for this window) -- for `run_app_window` and the browser chrome window,
/// not for generic desktop sub-windows/dialogs which don't render titlebar
/// maximize controls.
pub fn bind_maximize_state(window: &ApplicationWindow, webview: &WebView) {
    let webview_weak = webview.downgrade();
    window.connect_notify_local(Some("maximized"), move |win, _| {
        if let Some(webview) = webview_weak.upgrade() {
            let script = format!(
                "window.__appmageDispatchMaximize?.({})",
                crate::page_text::js(&win.is_maximized())
            );
            webview.evaluate_javascript(&script, None, None, None::<&gtk4::gio::Cancellable>, |_| {});
        }
    });

    let dispatch_geometry = |win: &ApplicationWindow, webview: &WebView| {
        let script = format!(
            "window.__appmageDispatchGeometry?.({}, {}, {})",
            crate::page_text::js(&win.width()), crate::page_text::js(&win.height()), crate::page_text::js(&win.is_maximized())
        );
        webview.evaluate_javascript(&script, None, None, None::<&gtk4::gio::Cancellable>, |_| {});
    };

    let webview_weak = webview.downgrade();
    window.connect_notify_local(Some("width"), move |win, _| {
        if let Some(webview) = webview_weak.upgrade() {
            dispatch_geometry(win, &webview);
        }
    });
    let webview_weak = webview.downgrade();
    window.connect_notify_local(Some("height"), move |win, _| {
        if let Some(webview) = webview_weak.upgrade() {
            dispatch_geometry(win, &webview);
        }
    });
}

/**
 * Spawns a window via the shared app host socket.
 */
#[allow(dead_code)]
pub fn spawn_app_window(_app: &Application, app_id: &str, _token: &str) {
    let app_id_str = app_id.to_string();
    tokio::spawn(async move {
        let runtime_dir = std::env::var("XDG_RUNTIME_DIR")
            .unwrap_or_else(|_| format!("/run/user/{}", nix::unistd::Uid::current().as_raw()));
        let socket_path = format!("{}/appmage/app-host.sock", runtime_dir);
        let url = format!("http://localhost:7070/apps/{}/", app_id_str);
        let instance_id = format!("win-{}", uuid::Uuid::new_v4());

        if let Ok(mut stream) = tokio::net::UnixStream::connect(&socket_path).await {
            let request = serde_json::json!({
                "action": "open",
                "app_id": app_id_str,
                "url": url,
                "instance_id": instance_id
            });
            let _ = tokio::io::AsyncWriteExt::write_all(&mut stream, format!("{}\n", request.to_string()).as_bytes()).await;
        }
    });
}

pub fn run_app_window(app: &Application, app_id: &str, app_url: &str, client_decorated: bool, fullscreen: bool) {
    crate::bridge::apply_theme_from_env();
    let window = ApplicationWindow::builder()
        .application(app)
        .title(&format!("AppMageOS - {}", app_id))
        .default_width(1080)
        .default_height(720)
        .decorated(!client_decorated)
        .build();

    crate::bridge::install_app_window_chrome(&window);
    if !client_decorated {
        // GTK's default title bar prints the raw window title, which carries
        // the window-matching identity. Show a clean label instead.
        let label = gtk4::Label::new(Some("AppMageOS"));
        label.add_css_class("title");
        label.set_ellipsize(gtk4::pango::EllipsizeMode::End);
        let header = gtk4::HeaderBar::new();
        header.set_title_widget(Some(&label));
        window.set_titlebar(Some(&header));
    }

    let content_manager = UserContentManager::new();
    crate::session_cookie::provide(&content_manager);
    crate::bridge::inject_dialog_api(&content_manager);
    setup_window_bridge(&content_manager, &window, &crate::native_bridge::system_origins());

    let policies = crate::bridge::default_website_policies();
    let webview = WebView::builder()
        .user_content_manager(&content_manager)
        .website_policies(&policies)
        .build();
    crate::bridge::configure_app_webview(&content_manager, &webview, crate::view_profile::Profile::System);
    crate::bridge_policy::lock_to_first_party(&webview);
    crate::file_access::install(&content_manager, &webview, app_id);
    crate::bridge::set_initial_background(&webview, false);
    crate::bridge::setup_webview_logging(&webview);
    crate::bridge::setup_dialog_bridge(app, &content_manager, &webview, &crate::native_bridge::system_origins(), crate::bridge::Requester::System);
    install_webview_close_teardown(&window, &webview, None);
    bind_maximize_state(&window, &webview);
    // A frozen page offers Wait / Reload.
    crate::responsiveness::watch(&webview, &format!("native-{}", app_id), app_id, crate::responsiveness::Kind::App);
    crate::responsiveness::watch_window_activation(&window, &format!("native-{}", app_id));
    webview.load_uri(app_url);

    window.set_child(Some(&webview));
    if fullscreen {
        window.fullscreen();
    }
    window.present();
}

#[cfg(test)]
mod shared_process_tests {
    use super::SharedProcesses;

    #[test]
    fn a_process_ends_with_the_last_view_that_uses_it() {
        let mut shared = SharedProcesses::default();
        assert!(!shared.leave(&"alone"), "a view that shares nothing takes its process with it");
        shared.share("copy 1", "panel");
        shared.share("copy 2", "panel");
        shared.share("other copy", "other panel");
        assert!(shared.together(&"copy 1", &"copy 2") && shared.together(&"alone", &"alone"));
        assert!(!shared.together(&"copy 1", &"other copy"));
        assert!(shared.leave(&"copy 1"), "the panel is still there");
        assert!(shared.leave(&"panel"), "a copy is still there");
        assert!(!shared.leave(&"copy 2"), "nobody is left");
        assert!(!shared.leave(&"copy 2"), "closed twice");
        assert!(shared.leave(&"other panel"));
    }
}
