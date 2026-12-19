use cairo;
use gtk4::prelude::*;
use gtk4::{Align, Application, ApplicationWindow, Box as GtkBox, Label, Orientation, Overlay, Spinner};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use webkit6::prelude::*;
use webkit6::{UserContentManager, WebView};

pub(crate) fn app_window_title(title: &str, app_id: &str, instance_id: &str) -> String {
    let identity = format!(" | {}", instance_id);
    let label = title.strip_suffix(&identity).unwrap_or(title);
    format!("{}{} - AppMageOS - {}", label, identity, app_id)
}

/// What a screen reader announces for an app window: the visible label only. The native
/// title also carries the instance id and app id so the compositor can match the window;
/// GTK copies the title into the accessible label, so this is set again after each title.
pub(crate) fn accessible_window_name(title: &str, instance_id: &str) -> String {
    let identity = format!(" | {}", instance_id);
    let label = title.split(&identity).next().unwrap_or(title).trim();
    let label = label.split(" - AppMageOS - ").next().unwrap_or(label).trim();
    if label.is_empty() { "AppMageOS".to_string() } else { label.to_string() }
}

pub(crate) fn set_accessible_window_name(win: &impl IsA<gtk4::Accessible>, name: &str) {
    win.update_property(&[gtk4::accessible::Property::Label(name)]);
}

#[cfg(test)]
mod title_tests {
    use super::{accessible_window_name, app_window_title};

    #[test]
    fn screen_readers_hear_the_app_not_the_matching_identity() {
        let id = "singleton-org.appmage.Settings";
        let full = app_window_title("Settings", "org.appmage.Settings", id);
        assert_eq!(accessible_window_name(&full, id), "Settings");
        assert_eq!(accessible_window_name("Inbox - Mail", "mail-1"), "Inbox - Mail");
        assert_eq!(accessible_window_name(" | x - AppMageOS - y", "x"), "AppMageOS");
    }

    #[test]
    fn native_identity_survives_clean_singleton_title_and_renaming() {
        let id = "singleton-org.appmage.TaskManager";
        assert_eq!(app_window_title("Tasks", "org.appmage.TaskManager", id),
            "Tasks | singleton-org.appmage.TaskManager - AppMageOS - org.appmage.TaskManager");
        assert_eq!(app_window_title(&format!("Renamed | {}", id), "org.appmage.TaskManager", id),
            "Renamed | singleton-org.appmage.TaskManager - AppMageOS - org.appmage.TaskManager");
    }
}

#[cfg(test)]
mod overlay_output_tests {
    use super::overlay_output_script;

    #[test]
    fn the_overlay_page_hears_its_output_as_a_quoted_string() {
        let script = overlay_output_script("HDMI-A-1");
        assert!(script.contains("window.__appmageOverlayOutput=\"HDMI-A-1\";"));
        assert!(script.contains("new CustomEvent('appmage-overlay-output',{detail:{output:\"HDMI-A-1\"}})"));
        // A connector name never breaks out of the string.
        assert!(overlay_output_script("a\");alert(1);//").contains("\"a\\\");alert(1);//\""));
    }
}

#[derive(Clone)]
struct LoaderWidgets {
    container: GtkBox,
    spinner: Spinner,
    label: Label,
}

/// Surfaces that get the always-mapped, transparent, full-screen layer-shell
/// treatment (never hidden -- input region toggled instead, per the
/// `system_overlay` comment elsewhere in this file about `wl_pointer.enter`
/// delivery breaking across hide/show) plus `inputRegion`/`inputRegions`
/// support. Originally hardcoded to the literal string `"system_overlay"` at
/// 9 call sites; generalized (2026-09-15, Experience Host Phase 0B) so a
/// second such surface -- `experience_overlay`, the Experience Runtime's
/// native host -- can reuse the exact same proven mechanism without
/// duplicating it or touching `system_overlay`'s own behavior. Add future
/// overlay surfaces here, not as new scattered `id == "..."` checks.
fn is_transparent_overlay_surface(id: &str) -> bool {
    matches!(id, "system_overlay" | "experience_overlay")
}

/// The overlay page learns which output it is on. A full-screen overlay is not pinned at creation, so on
/// two outputs it lands where the compositor puts it; the page needs that output's geometry (work area, logical
/// size) to place menus, mirrors and input regions. Sent when the surface enters an output and on request.
fn overlay_output_script(connector: &str) -> String {
    let name = serde_json::to_string(connector).unwrap_or_else(|_| "\"\"".to_string());
    format!("window.__appmageOverlayOutput={name};window.dispatchEvent(new CustomEvent('appmage-overlay-output',{{detail:{{output:{name}}}}}));")
}

fn monitor_named(name: &str) -> Option<gtk4::gdk::Monitor> {
    let display = gtk4::gdk::Display::default()?;
    let monitors = display.monitors();
    (0..monitors.n_items())
        .filter_map(|i| monitors.item(i).and_then(|m| m.downcast::<gtk4::gdk::Monitor>().ok()))
        .find(|m| m.connector().is_some_and(|c| c.as_str() == name))
}

fn monitor_of(win: &ApplicationWindow) -> Option<gtk4::gdk::Monitor> {
    let surface = win.surface()?;
    surface.display().monitor_at_surface(&surface)
}

fn send_overlay_output(webview: &WebView, monitor: &gtk4::gdk::Monitor) {
    let connector = monitor.connector().map(|c| c.to_string()).unwrap_or_default();
    webview.evaluate_javascript(&overlay_output_script(&connector), None, None, None::<&gtk4::gio::Cancellable>, |_| {});
}

/// Reports every output the overlay's surface enters. A monitor change remaps the layer surface, which realizes a
/// new GdkSurface, so the hook is attached on every realize.
fn report_overlay_output(win: &ApplicationWindow, webview: &WebView) {
    let attach = {
        let web = webview.downgrade();
        move |w: &ApplicationWindow| {
            if let Some(surface) = w.surface() {
                let web = web.clone();
                surface.connect_enter_monitor(move |_, monitor| {
                    if let Some(web) = web.upgrade() {
                        send_overlay_output(&web, monitor);
                    }
                });
            }
        }
    };
    let realized = Rc::new(std::cell::Cell::new(win.is_realized()));
    if win.is_realized() {
        attach(win);
    }
    win.connect_realize(move |w| {
        // A remap onto another output: start click-through (a new surface takes every click by default) until the
        // page, told its new output, re-asserts its own input region.
        if realized.replace(true) {
            if let Some(surface) = w.surface() {
                surface.set_input_region(&cairo::Region::create());
            }
        }
        attach(w);
    });
}

/// Writes a journal-backed boot-timing marker (appmage-boot-mark), never fatal.
pub(crate) fn boot_mark(name: &str) {
    let _ = std::process::Command::new("/usr/lib/appmage/appmage-boot-mark")
        .arg(name)
        .spawn();
}

pub fn run(app: &Application, token: &str) {
    // Bisects "compositor/systemd slow to launch this process" (the gap
    // between this mark and appmage-start-session's login-session-start)
    // from "this process is slow internally before anything paints" (the
    // gap between this mark and shell-desktop-loader-html-set below).
    boot_mark("shell-desktop-run-start");
    // 1. Initialize a global CSS provider to make all native parent window containers
    // fully transparent so that WebKit's CSS opacity and blur blend natively with Wayland.
    let provider = gtk4::CssProvider::new();
    provider.load_from_data("window { background: transparent; background-color: rgba(0,0,0,0); } .os-desktop-window { background-color: #000000; } .appmage-panel-loader { background: #000000; } .appmage-panel-loader-label { color: rgba(255,255,255,0.6); font-size: 11px; } .appmage-desktop-loader-label { color: hsl(230,15%,70%); font-size: 15px; }");
    gtk4::style_context_add_provider_for_display(
        &gtk4::gdk::Display::default().expect("Failed to initialize GDK display"),
        &provider,
        gtk4::STYLE_PROVIDER_PRIORITY_APPLICATION,
    );

    let window = ApplicationWindow::builder()
        .application(app)
        .title("AppMageOS Desktop Shell")
        .decorated(false)
        .build();
    window.add_css_class("os-desktop-window");

    // Layer shell setup for desktop canvas background
    use gtk4_layer_shell::LayerShell;

    let display = gtk4::gdk::Display::default().expect("Failed to get default display");
    let monitors = display.monitors();
    let mut width = 1920;
    let mut height = 1080;
    if let Some(monitor) = monitors.item(0) {
        if let Some(monitor) = monitor.downcast_ref::<gtk4::gdk::Monitor>() {
            let geometry = monitor.geometry();
            width = geometry.width();
            height = geometry.height();

            // Dynamically update window size on resolution changes.
            // Guarded against no-op re-application (bisection,
            // 2026-08-23): calling set_size_request unconditionally on every
            // "geometry" notify, with no check that the size actually
            // changed, is a real feedback-loop risk if applying the size
            // itself can cause the compositor/layer-shell negotiation to
            // re-emit a geometry notification -- confirmed live that this
            // window is the one common factor across every reproduction of
            // sustained ~100% Wayfire CPU in this investigation, and only
            // configurations that trigger at least one geometry-adjacent
            // event (panel exclusive-zone changes, dynamic canvas layout)
            // reproduce it; a fully static page never does.
            let window_weak = window.downgrade();
            let last_size = Rc::new(RefCell::new((width, height)));
            monitor.connect_notify_local(Some("geometry"), move |mon, _| {
                if let Some(win) = window_weak.upgrade() {
                    let geom = mon.geometry();
                    let new_size = (geom.width(), geom.height());
                    let mut last = last_size.borrow_mut();
                    if *last != new_size {
                        *last = new_size;
                        win.set_size_request(new_size.0, new_size.1);
                    }
                }
            });
        }
    }

    window.init_layer_shell();
    window.set_layer(gtk4_layer_shell::Layer::Background);
    window.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::OnDemand);

    // Anchor to all edges and set exclusive zone to -1 so the compositor draws
    // the background underneath all other layer shell windows without resizing it
    // or pushing it when panels request exclusive zones.
    window.set_anchor(gtk4_layer_shell::Edge::Top, true);
    window.set_anchor(gtk4_layer_shell::Edge::Left, true);
    window.set_anchor(gtk4_layer_shell::Edge::Bottom, true);
    window.set_anchor(gtk4_layer_shell::Edge::Right, true);
    window.set_exclusive_zone(-1);

    // Anchoring to all 4 edges makes the COMPOSITOR stretch this surface to
    // fill the output once its configure event arrives -- but that does not
    // supply an initial size for GTK's OWN first surface commit, which still
    // happens before that configure event lands. Without an explicit default
    // size here, that first commit falls back to the WebView child's natural
    // size (0 before its first layout/paint), producing the same
    // "gdk_wayland_toplevel_compute_size: runtime check failed:
    // (size.width > 0)" class of bug fixed for panel windows elsewhere in
    // this file (see create_window's sizing block) -- except this is the
    // PRIMARY desktop background window, present in every session from the
    // moment the shell starts, well before the geometry-change listener
    // above would ever fire (confirmed live 2026-08-23: this
    // was the one window common to every reproduction of the sustained
    // ~100% Wayfire CPU regression, including sessions with zero other
    // native panel/dock surfaces created).
    window.set_default_width(width);
    window.set_default_height(height);

    let content_manager = UserContentManager::new();
    crate::bridge::inject_token(&content_manager, token);
    crate::bridge::inject_dialog_api(&content_manager);
    crate::bridge::inject_loader_api(&content_manager);
    crate::bridge::inject_memory_api(&content_manager);
    content_manager.register_script_message_handler("loader", None);

    // Keep track of dynamically created standalone panel/dock/overlay windows under the same process
    let window_map = Rc::new(RefCell::new(
        HashMap::<String, (ApplicationWindow, WebView)>::new(),
    ));
    let app_clone = app.clone();
    let token_str = token.to_string();

    content_manager.register_script_message_handler("desktop", None);

    let window_map_clone = window_map.clone();
    content_manager.connect_script_message_received(Some("desktop"), move |_, js_res| {
        handle_desktop_message(
            &app_clone,
            &token_str,
            &window_map_clone,
            &crate::external_app::Sender { id: "desktop".to_string(), kind: crate::external_app::SenderKind::Desktop },
            &js_res.to_string(),
        );
    });

    let policies = crate::bridge::default_website_policies();
    let webview = WebView::builder()
        .user_content_manager(&content_manager)
        .website_policies(&policies)
        .build();
    crate::bridge::configure_app_webview(&content_manager, &webview);
    crate::bridge::set_initial_background(&webview, false);

    crate::bridge::setup_webview_logging(&webview);
    crate::bridge::setup_dialog_bridge(app, &content_manager, &webview);

    // Enable WebKitGTK local file access to load the offline logo image
    if let Some(settings) = webkit6::prelude::WebViewExt::settings(&webview) {
        let _ = settings.set_property("allow-file-access-from-file-urls", true);
        let _ = settings.set_property("allow-universal-access-from-file-urls", true);
        let _ = settings.set_property("media-playback-requires-user-gesture", false);
        let _ = settings.set_property("media-playback-allows-inline", true);
        let _ = settings.set_property("enable-webaudio", true);
    }

    let dark_color = gtk4::gdk::RGBA::builder()
        .red(0.0)
        .green(0.0)
        .blue(0.0)
        .alpha(1.0)
        .build();
    webview.set_background_color(&dark_color);

    let desktop_overlay = Overlay::new();
    desktop_overlay.set_child(Some(&webview));

    let loader = crate::loader::ShellLoader::new("Starting Desktop\u{2026}", height);
    desktop_overlay.add_overlay(&loader.container);

    let loader_for_msg = loader.clone();
    let revealed = std::cell::Cell::new(false);
    content_manager.connect_script_message_received(Some("loader"), move |_, js_res| {
        let Ok(msg) = serde_json::from_str::<Value>(&js_res.to_string()) else { return; };
        match msg["action"].as_str() {
            Some("hide") => {
                // The desktop page has replaced the native loader on screen.
                if !revealed.replace(true) {
                    boot_mark("shell-desktop-revealed");
                }
                loader_for_msg.hide()
            }
            Some("show") => loader_for_msg.show(),
            Some("configure") => {
                if let Some(err) = msg["error"].as_str() {
                    loader_for_msg.set_error(err);
                } else if let Some(text) = msg["message"].as_str() {
                    loader_for_msg.set_message(text);
                }
            }
            _ => {}
        }
    });

    crate::loader::wait_and_load_url(
        &webview,
        &loader,
        "http://localhost:7070/desktop",
        "http://localhost:7070/desktop",
        false,
    );

    window.set_child(Some(&desktop_overlay));
    // The first frame of this background surface (the native loader on
    // black) is the first thing this session draws over the compositor's
    // own background. Boot timing only; the splash handoff waits for the
    // page's own first paint (desktop-first-paint, OSDesktopInitService).
    window.add_tick_callback(|_, _| {
        boot_mark("shell-desktop-first-frame");
        gtk4::glib::ControlFlow::Break
    });
    window.present();

    // Bug fixed 2026-09-15 (caught live during Experience Runtime Bridge
    // testing): the primary desktop window/webview was created here but
    // never added to window_map -- only dynamically-created sub-windows
    // (panel, launcher, system_overlay, experience_overlay, ...) were ever
    // inserted. Any native code doing `window_map.get("desktop")` (the
    // "experience_request"/event-relay code in this file and
    // experience_bridge.rs) silently found nothing and no-op'd/timed-out.
    // The primary desktop webview needs a window_map entry like everything
    // else for that lookup to work.
    window_map.borrow_mut().insert("desktop".to_string(), (window.clone(), webview.clone()));
    crate::web_app::set_desktop_view(&webview);
    // The desktop forwards "window not responding" reports to the server, and is
    // itself a shell surface that recovers by itself.
    crate::responsiveness::set_reporter(&webview);
    crate::responsiveness::watch(&webview, "desktop", "org.appmage.Desktop", crate::responsiveness::Kind::Shell);

    // Keep one warmed app WebView ready once the desktop has settled after login.
    crate::spare_view::schedule(12_000);
    // Under a global OOM, a web page is killed instead of the session's own plumbing.
    crate::web_process_oom::start();
}

fn handle_desktop_message(
    app: &Application,
    token: &str,
    window_map: &Rc<RefCell<HashMap<String, (ApplicationWindow, WebView)>>>,
    sender: &crate::external_app::Sender,
    json_str: &str,
) {
    let Ok(data) = serde_json::from_str::<Value>(json_str) else {
        return;
    };

    let Some(action) = data["action"].as_str() else {
        return;
    };

    use gtk4_layer_shell::LayerShell;

    match action {
        "create_window" => {
            let Some(id) = data["id"].as_str() else {
                return;
            };
            // Audit F3: inline-HTML windows and installed-app windows are made only by the desktop
            // and shell surfaces; an app-host page loads only with its app session.
            let external = crate::external_app::ExternalApp::from_message(&data);
            let external_url = data["url"].as_str().filter(|url| crate::external_app::is_external_app_url(url)).map(str::to_string);
            if !crate::external_app::may_create(sender, !data["html"].is_null(), external.is_some() || external_url.is_some()) {
                eprintln!("[Gtk Shell] create_window '{id}' refused: window '{}' may not create this kind of window.", sender.id);
                return;
            }
            if external.is_some() != external_url.is_some() || (external.is_some() && !data["html"].is_null()) {
                eprintln!("[Gtk Shell] create_window '{id}' refused: an installed app's page needs its app session and its own origin.");
                return;
            }
            if id == "experience_overlay" && !data["url"].as_str().is_some_and(crate::external_app::is_experience_url) {
                eprintln!("[Gtk Shell] create_window refused: the Experience loads only from its own origin.");
                return;
            }

            // Window creation is idempotent. A desktop WebView reload re-declares its
            // persistent panel/overlay surfaces; an omitted `visible` value must retain
            // the current state rather than toggling it on every reload -- that part is
            // correct and deliberate for those (launcher, context_menu, panel, etc).
            //
            // It was wrong for everything else: OsWindowManager.createWindow() (every
            // ordinary app relaunch -- Settings, Calculator, any "component" app) never
            // sends a `visible` field at all, so relaunching an already-open app hit
            // this same reuse branch, found `visible` absent, and matched neither the
            // show nor the hide arm -- doing nothing and silently returning. That's why
            // relaunching a singleton app never brought its window forward (confirmed
            // live 2026-08-16). A real Wayland toplevel window (`layer: "toplevel"`,
            // i.e. not a layer-shell surface) never gets passively "re-declared" the
            // way a panel surface does -- every create_window message for one is a
            // genuine "the user wants this app in front" request, so an omitted
            // `visible` there should default to showing it, not doing nothing.
            if let Some((win, webview)) = window_map.borrow().get(id) {
                let layer_str = data["layer"].as_str().unwrap_or("top");
                let is_layer_shell = layer_str != "toplevel" && layer_str != "none";
                let visible = data["visible"].as_bool().unwrap_or(!is_layer_shell);
                // Reusing a window must NOT reload its webview to reflect a
                // different context (e.g. Settings relaunched on a different
                // tab, or Files/Text Editor/Office/Draw/Photos/Terminal
                // relaunched with a different file). A full load_uri() here
                // would nuke every other open tab in a tabbed app's window,
                // not just switch to the new one. Every one of these apps'
                // components already listens for a JS-level "app:open-tab"
                // event and switches/opens the right tab in place (see
                // DesktopAppRegistryService.launchApp) -- the native layer's
                // only job on reuse is show/present/focus.
                if visible {
                    win.show();
                    // A web app hidden in the tray is back: its tray icon says so.
                    crate::app_window_options::shown(id);
                    if win.is_layer_window() && (id == "launcher" || id == "context_menu") {
                        win.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::Exclusive);
                    }
                    let webview_weak = webview.downgrade();
                    let win_weak = win.downgrade();
                    gtk4::glib::idle_add_local(move || {
                        if let (Some(w), Some(web)) = (win_weak.upgrade(), webview_weak.upgrade()) {
                            w.present();
                            web.grab_focus();
                        }
                        gtk4::glib::ControlFlow::Break
                    });
                } else if data["visible"].as_bool().is_some() {
                    if win.is_layer_window() && (id == "launcher" || id == "context_menu") {
                        win.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::None);
                    }
                    win.hide();
                }
                return;
            }

            let title = data["title"].as_str().unwrap_or("AppMageOS Subsurface");
            let layer_str = data["layer"].as_str().unwrap_or("top");
            let app_id_opt = data["appId"].as_str();

            // Determine if this window should run as a standard decorated draggable window
            // or as a Wayland pinned Layer Shell window
            let is_layer_shell = layer_str != "toplevel" && layer_str != "none";

            let final_title = if let Some(app_id) = app_id_opt {
                if !is_layer_shell { app_window_title(title, app_id, id) }
                else { format!("{} - AppMageOS - {}", title, app_id) }
            } else {
                title.to_string()
            };

            let decorated = data["decorated"].as_bool().unwrap_or(!is_layer_shell);

            let win = ApplicationWindow::builder()
                .application(app)
                .title(&final_title)
                .decorated(decorated) // Enable native Titlebar and SSD window controls (Minimize, Maximize, Close) for standard floating windows
                .build();
            if app_id_opt.is_some() && !is_layer_shell {
                set_accessible_window_name(&win, &accessible_window_name(&final_title, id));
            }



            if is_layer_shell {
                win.init_layer_shell();

                let layer = match layer_str {
                    "background" => gtk4_layer_shell::Layer::Background,
                    "bottom" => gtk4_layer_shell::Layer::Bottom,
                    "overlay" => gtk4_layer_shell::Layer::Overlay,
                    _ => gtk4_layer_shell::Layer::Top,
                };
                win.set_layer(layer);

                // Anchors configuration
                if let Some(anchors_str) = data["anchors"].as_str() {
                    for edge in anchors_str.split(',') {
                        match edge.trim().to_lowercase().as_str() {
                            "top" => win.set_anchor(gtk4_layer_shell::Edge::Top, true),
                            "bottom" => win.set_anchor(gtk4_layer_shell::Edge::Bottom, true),
                            "left" => win.set_anchor(gtk4_layer_shell::Edge::Left, true),
                            "right" => win.set_anchor(gtk4_layer_shell::Edge::Right, true),
                            _ => {}
                        }
                    }
                }

                // Margins
                if let Some(margins) = data["margins"].as_object() {
                    if let Some(t) = margins.get("top").and_then(|v| v.as_i64()) {
                        win.set_margin(gtk4_layer_shell::Edge::Top, t as i32);
                    }
                    if let Some(b) = margins.get("bottom").and_then(|v| v.as_i64()) {
                        win.set_margin(gtk4_layer_shell::Edge::Bottom, b as i32);
                    }
                    if let Some(l) = margins.get("left").and_then(|v| v.as_i64()) {
                        win.set_margin(gtk4_layer_shell::Edge::Left, l as i32);
                    }
                    if let Some(r) = margins.get("right").and_then(|v| v.as_i64()) {
                        win.set_margin(gtk4_layer_shell::Edge::Right, r as i32);
                    }
                }

                // Exclusive Zone (boundary reservation)
                if let Some(zone) = data["exclusiveZone"].as_i64() {
                    win.set_exclusive_zone(zone as i32);
                }

                win.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::OnDemand);

                // Focus-loss handler moved after WebView instantiation below.

            }

            // Sizing and dimensions
            let w = data["width"].as_i64().unwrap_or(-1) as i32;
            let h = data["height"].as_i64().unwrap_or(-1) as i32;
            let has_size = w > 0 || h > 0;

            if has_size {
                // A layer-shell panel anchored to both opposing edges (e.g. a
                // top/bottom dock) legitimately omits one axis, relying on
                // the compositor's anchor-driven stretch to size it -- but
                // set_size_request(-1, h) still leaves that axis at GTK's
                // "unconstrained" sentinel, so the surface's first commit
                // falls back to the WebView child's natural size, which is
                // 0 before its first layout/paint. That zero-width commit
                // is what produces wlroots'
                // "gdk_wayland_toplevel_compute_size: runtime check failed:
                // (size.width > 0)" and puts xwm/resize-plugin retry paths
                // into a sustained loop (confirmed live 2026-08-23).
                // A 1px placeholder is immediately superseded by
                // the anchor-driven configure event or a later JS resize
                // call, so it never affects the panel's real displayed size.
                let safe_w = if w > 0 { w } else { 1 };
                let safe_h = if h > 0 { h } else { 1 };
                if is_layer_shell {
                    win.set_size_request(safe_w, safe_h);
                } else {
                    // An app window's launch size is its default, not its minimum --
                    // pinning it stopped the user (and mini mode / arranged layouts) from ever
                    // making the window smaller than it opened.
                    let (min_w, min_h) = toplevel_min_size(w, h);
                    win.set_size_request(min_w, min_h);
                }
            }
            if w > 0 {
                win.set_default_width(w);
            } else if is_layer_shell {
                win.set_default_width(1);
            }
            if h > 0 {
                win.set_default_height(h);
            } else if is_layer_shell {
                win.set_default_height(1);
            }

            // Opacity
            if let Some(opacity) = data["opacity"].as_f64() {
                win.set_opacity(opacity);
            }

            // The Experience surface is deliberately NOT wired into the
            // normal trusted desktop bridge below (no token/dialog/loader/
            // memory injection, no "desktop"/"loader" message handlers --
            // those expose create_window/configure_window/dialog spawning/
            // etc., which Experience content must never reach). It gets its
            // own minimal, hardened handler instead
            // (crate::experience_bridge::install), registered further down.
            // See project/docs/architecture/research/
            // experience-host-shared-shell-hosting-model.md §3/§9.
            let is_experience = id == "experience_overlay";
            // A remote http(s) page (an installed web app) never gets the trusted
            // desktop bridge, the session token or shared storage; see web_app.rs.
            let is_external = external.is_some();
            let web_app_url = data["url"].as_str()
                .filter(|url| !is_experience && !is_external && data["html"].is_null() && crate::web_app::is_remote_page(url))
                .map(str::to_string);
            let is_web_app = web_app_url.is_some();

            // An ordinary app window on the app origin takes the spare WebView
            // (its web process already running and warmed; see spare_view.rs). Its content
            // manager is still empty, so everything below is added exactly as for a new one.
            let spare = if !is_layer_shell
                && !is_experience
                && !is_web_app
                && data["appId"].as_str() != Some("org.appmage.Browser")
                && data["html"].is_null()
                && data["url"].as_str().is_some_and(crate::spare_view::matches_origin)
            {
                crate::spare_view::take()
            } else {
                None
            };
            // The app scope (app_scope.rs): which pages stay in this window. The desktop sends it
            // normalised from the app's manifest; without one the whole origin stays.
            let frame_name = external.as_ref().map(|ext| ext.name.clone()).or_else(|| data["title"].as_str().map(str::to_string)).unwrap_or_else(|| "App".to_string());
            let frame_info = crate::web_app::FrameInfo {
                name: frame_name.clone(),
                icon: data["frameIcon"].as_str().map(str::to_string),
                permissions: crate::site_permissions::Subject {
                    app_id: data["appId"].as_str().unwrap_or(id).to_string(),
                    app_name: frame_name,
                    grants: external.as_ref().map(|ext| ext.grants.clone()).unwrap_or_default(),
                },
            };
            let app_scope = web_app_url.as_deref().or(external_url.as_deref()).and_then(|url| crate::app_scope::AppScope::from_message(url, data.get("scope")));
            let web_app_view = web_app_url.as_deref().zip(app_scope.clone()).map(|(_, scope)| crate::web_app::build_webview(data["trust"].as_str().unwrap_or("local"), scope, frame_info.clone()));
            // An installed app's view joins its trust group's pool (external_app.rs).
            let external_view = external.as_ref().map(|ext| {
                let content_manager = UserContentManager::new();
                let view = crate::external_app::pool_webview(crate::external_app::Pool::for_trust(&ext.trust), &content_manager);
                (content_manager, view)
            });
            let web_app_view = web_app_view.or(external_view);
            let sub_content_manager = web_app_view
                .as_ref()
                .map(|(content_manager, _)| content_manager.clone())
                .or_else(|| spare.as_ref().map(|(_, content_manager)| content_manager.clone()))
                .unwrap_or_else(UserContentManager::new);
            if is_external {
                // Only the dialog API: no token, loader or memory API (audit F3).
                crate::bridge::inject_dialog_api(&sub_content_manager);
            } else if !is_experience && !is_web_app {
                crate::bridge::inject_token(&sub_content_manager, token);
                crate::bridge::inject_dialog_api(&sub_content_manager);
                crate::bridge::inject_loader_api(&sub_content_manager);
                crate::bridge::inject_memory_api(&sub_content_manager);
            }

            if !is_layer_shell && !is_web_app {
                let app_id = data["appId"].as_str().unwrap_or("org.appmage.UnknownApp");
                crate::supervisor::setup_window_bridge(&sub_content_manager, &win, app_id);
            }

            // Register native message handlers on the subwindow webview!
            if is_web_app || is_external {
                // None: a web app's page reaches nothing of the OS (web_app.rs); an installed
                // app has only its own window, dialogs and picked files (external_app.rs).
            } else if !is_experience {
                sub_content_manager.register_script_message_handler("desktop", None);
                sub_content_manager.register_script_message_handler("overlay", None);
                sub_content_manager.register_script_message_handler("loader", None);
            } else {
                let desktop_webview = window_map.borrow().get("desktop").map(|(_, w)| w.clone());
                crate::experience_bridge::install(&sub_content_manager, &win, desktop_webview);
            }

            let loader_widgets = Rc::new(RefCell::new(None::<LoaderWidgets>));
            let loader_widgets_for_message = loader_widgets.clone();
            sub_content_manager.connect_script_message_received(Some("loader"), move |_, js_res| {
                let Ok(message) = serde_json::from_str::<Value>(&js_res.to_string()) else { return; };
                let Some(loader) = loader_widgets_for_message.borrow().as_ref().cloned() else { return; };
                match message["action"].as_str() {
                    Some("hide") => loader.container.set_visible(false),
                    Some("show") | Some("configure") => {
                        if let Some(text) = message["message"].as_str() {
                            loader.label.set_label(text);
                        }
                        if let Some(show_spinner) = message["spinner"].as_bool() {
                            loader.spinner.set_visible(show_spinner);
                        }
                        if let Some(size) = message["spinnerSize"].as_i64() {
                            let size = size.clamp(12, 64) as i32;
                            loader.spinner.set_size_request(size, size);
                        }
                        if message["action"].as_str() == Some("show") {
                            loader.spinner.start();
                            loader.container.set_visible(true);
                        }
                    }
                    _ => {}
                }
            });

            let app_clone = app.clone();
            let token_clone = token.to_string();
            let window_map_clone = window_map.clone();
            let window_sender = crate::external_app::Sender {
                id: id.to_string(),
                kind: if is_layer_shell { crate::external_app::SenderKind::Shell } else { crate::external_app::SenderKind::App },
            };
            sub_content_manager.connect_script_message_received(
                Some("desktop"),
                move |_, js_res| {
                    handle_desktop_message(
                        &app_clone,
                        &token_clone,
                        &window_map_clone,
                        &window_sender,
                        &js_res.to_string(),
                    );
                },
            );

            let win_weak = win.downgrade();
            let id_str = id.to_string();
            let is_layer_shell_for_close = is_layer_shell;
            // system_overlay must never be unmapped — toggling wl_pointer.enter via hide/show
            // causes the compositor to stop delivering pointer events on the next show until
            // the cursor moves. Use an empty input region instead so clicks pass through.
            let is_system_overlay_for_close = is_transparent_overlay_surface(id);
            sub_content_manager.connect_script_message_received(Some("overlay"), move |_, js_res| {
                let json_str = js_res.to_string();
                if let Ok(data) = serde_json::from_str::<Value>(&json_str) {
                    if data["action"].as_str() == Some("close") {
                        if let Some(w) = win_weak.upgrade() {
                            if is_layer_shell_for_close {
                                w.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::None);
                                if is_system_overlay_for_close {
                                    // Keep the Wayland surface mapped: clear the input region so all
                                    // pointer events pass through to the desktop below.
                                    // queue_draw() forces GDK to commit the pending surface state
                                    // immediately so no clicks are swallowed after the overlay closes.
                                    println!("[Gtk Shell] system_overlay close: clearing input region (staying mapped).");
                                    if let Some(surface) = w.surface() {
                                        surface.set_input_region(&cairo::Region::create());
                                        w.queue_draw();
                                    }
                                } else {
                                    println!("[Gtk Shell] Overlay '{}' close requested via script. Hiding window.", id_str);
                                    w.hide();
                                }
                            } else {
                                println!("[Gtk Shell] Window '{}' close requested via script. Closing/Destroying window.", id_str);
                                w.close();
                            }
                        }
                    }
                }
            });

            let webview = match (web_app_view, spare) {
                (Some((_, webview)), _) => webview,
                (None, Some((webview, _))) => webview,
                (None, None) => {
                    let policies = crate::bridge::default_website_policies();
                    WebView::builder()
                        .user_content_manager(&sub_content_manager)
                        .website_policies(&policies)
                        .build()
                }
            };
            if external.is_some() {
                crate::external_app::apply_settings(&webview);
                // Camera, location, notifications, ...: the install grants, else the person
                // (site_permissions.rs).
                crate::site_permissions::gate(&webview, frame_info.permissions.clone());
                if let Some(scope) = app_scope.clone() {
                    crate::web_app::lock_to_scope(&webview, scope, frame_info.clone());
                }
            } else if !is_web_app {
                crate::bridge::configure_app_webview(&sub_content_manager, &webview);
            }

            if is_experience {
                // Confirmed live 2026-09-15 (blank-window bug hunt, see
                // bridge.rs's disable_webgpu_for_reliable_webgl doc comment
                // for the full finding): configure_app_webview above enables
                // WebGPU for every trusted-chrome webview, which silently
                // breaks WebGL compositing entirely on this hardware -- the
                // Experience runtime never uses WebGPU (Babylon's Engine
                // here is the plain WebGL2 class), so this costs it nothing.
                crate::bridge::disable_webgpu_for_reliable_webgl(&webview);

                // Asset Engine hot-swap (environment-host-asset-engine.md
                // items 11/13): a downloaded asset lands under
                // /var/lib/appmage/assets/objects/sha256/<hash> -- a
                // DIFFERENT directory tree than this page's own
                // file:///usr/share/appmage/experience-host/assets/ origin.
                // WebKitGTK treats separate file:// paths as separate
                // origins by default and blocks cross-origin image/texture
                // loads ("Cannot load image ... due to access control
                // checks", confirmed live on a test laptop). Scoped to Experience
                // windows only -- the general app-webview path (bridge.rs's
                // browser.rs) deliberately leaves this false for arbitrary
                // web content; Experience content's WebProcess is still
                // sandboxed (bubblewrap) regardless of this setting, and the
                // only files reachable this way are project assets/the
                // shared asset cache, not the host filesystem at large.
                if let Some(settings) = webkit6::prelude::WebViewExt::settings(&webview) {
                    let _ = settings.set_property("allow-file-access-from-file-urls", true);
                    let _ = settings.set_property("allow-universal-access-from-file-urls", true);
                }
                // Crash-detection boundary for the Experience WebProcess
                // (section 5 of the shared-shell hosting deliverable):
                // `connect_web_process_terminated` was unused anywhere in
                // this codebase before this -- confirmed live via crate
                // source audit, see experience-host-shared-shell-hosting-
                // model.md §2. `TerminatedByAPI` is what our OWN
                // `terminate_web_process()` call (in
                // install_webview_close_teardown) produces on intentional
                // close, so it's excluded from the "unexpected" log/cleanup
                // path below -- only Crashed/ExceededMemoryLimit/other are
                // genuinely unexpected renderer failures.
                let window_map_for_crash = window_map.clone();
                let id_for_crash = id.to_string();
                webview.connect_web_process_terminated(move |_, reason| {
                    let expected = matches!(reason, webkit6::WebProcessTerminationReason::TerminatedByApi);
                    if expected {
                        println!("[experience-bridge] Experience WebProcess terminated by API (expected teardown)");
                    } else {
                        eprintln!(
                            "[experience-bridge] Experience WebProcess terminated unexpectedly: {:?} -- removing stale window_map entry so a fresh Experience can be created",
                            reason
                        );
                        window_map_for_crash.borrow_mut().remove(&id_for_crash);
                    }
                });
            }

            // An installed app gets no native filesystem bridge: its file calls go through
            // appmage.files (RPC), where the permission gate checks each one against what the
            // person picked, its granted folders and its own data folder.
            if !is_external && !is_layer_shell && !is_web_app {
                let app_id = data["appId"].as_str().unwrap_or("org.appmage.UnknownApp");
                crate::file_access::install(&sub_content_manager, &webview, app_id);
            }

            if is_layer_shell {
                win.set_focus_on_click(false);
                webview.set_focus_on_click(false);
                if id == "launcher" || id == "quick" || id == "calendar" || id == "context_menu" || is_transparent_overlay_surface(id) {
                    let id_str = id.to_string();
                    let was_active = std::rc::Rc::new(std::cell::Cell::new(false));

                    let was_active_clone = was_active.clone();
                    win.connect_visible_notify(move |w| {
                        if !w.is_visible() {
                            was_active_clone.set(false);
                        }
                    });

                    let was_active_clone2 = was_active.clone();
                    let id_str_clone = id_str.clone();
                    let webview_weak = webview.downgrade();
                    win.connect_is_active_notify(move |w| {
                        let active = w.is_active();
                        if active {
                            was_active_clone2.set(true);
                        } else if was_active_clone2.get() && w.is_visible() {
                            println!(
                                "[Gtk Shell] Overlay '{}' lost focus. Dispatching focus-loss event to webview.",
                                id_str_clone
                            );
                            was_active_clone2.set(false);

                            if let Some(web) = webview_weak.upgrade() {
                                println!("[Gtk Shell] Dispatching overlay-focus-lost event to webview.");
                                web.evaluate_javascript(
                                    "window.dispatchEvent(new CustomEvent('overlay-focus-lost'));",
                                    None,
                                    None,
                                    None::<&gtk4::gio::Cancellable>,
                                    |_| {},
                                );
                            }
                        }
                    });
                }
            }

            if !is_layer_shell {
                if let Some(app_id) = data["appId"].as_str() {
                    let app_id_clone = app_id.to_string();
                    let instance_id_clone = id.to_string();
                    let win_weak = win.downgrade();
                    // A web app's window is named after the app, not the page's own title, so the
                    // panel chip and switcher say "Omnix" rather than whatever the site sets.
                    let fixed_name = if is_web_app { data["title"].as_str().map(str::to_string) } else { None };
                    webview.connect_title_notify(move |web| {
                        if let Some(w) = win_weak.upgrade() {
                            if let Some(page_title) = web.title() {
                                let title = fixed_name.clone().unwrap_or_else(|| page_title.to_string());
                                let full_title = app_window_title(&title, &app_id_clone, &instance_id_clone);
                                w.set_title(Some(&full_title));
                                set_accessible_window_name(&w, &accessible_window_name(&full_title, &instance_id_clone));
                            }
                        }
                    });
                }
            }
            let is_browser = data["appId"].as_str() == Some("org.appmage.Browser");
            crate::bridge::set_initial_background(&webview, is_layer_shell || is_browser);

            // Every real app window (browser or any other "component" app --
            // Settings, Files, Contacts, ...) gets the same native frame here.
            // This is the actual window-creation path both take in ordinary
            // (non-elevated) use -- see create_window above; run_app_window in
            // supervisor.rs is a separate, elevated/forced-native-only path.
            // Previously only attach_browser_engine's own window called
            // install_app_window_chrome, which is why only the browser showed
            // a border/rounded corners and every other app window didn't.
            if !is_layer_shell && id != "panel" {
                crate::bridge::install_app_window_chrome(&win);
                // Same story as install_app_window_chrome above: this native
                // "maximized" GTK signal -> AppMageWindow.onMaximizeChange JS
                // bridge only existed in run_app_window/browser::run, neither
                // of which real (non-elevated) launches ever go through, so
                // the maximize/restore titlebar icon never actually updated.
                crate::supervisor::bind_maximize_state(&win, &webview);
            }
            // Trusted UI (app-spec §11.2 security 6): a native frame naming the app and where it
            // comes from, which the page cannot draw over or retitle.
            // While the window is off the app's origin (a sign-in page) the frame names that site
            // and offers the way back to the app's start page.
            let frame = if let Some(ext) = external.as_ref() {
                Some(crate::external_app::install_trusted_frame(&win, &ext.name, crate::external_app::trust_label(&ext.trust), data["frameIcon"].as_str()))
            } else if let Some(url) = web_app_url.as_deref() {
                let name = data["title"].as_str().unwrap_or("Web app");
                let domain = crate::web_app::origin_of(url).unwrap_or_default().replace("https://", "").replace("http://", "");
                Some(crate::external_app::install_trusted_frame(&win, name, &domain, data["frameIcon"].as_str()))
            } else {
                None
            };
            // Tray icon, close/minimize to the tray, start at login: the server's appOptions
            // (app_window_options.rs). Before the close teardown below, so a hiding close stops it.
            if is_web_app || is_external {
                let app_for_options = data["appId"].as_str().unwrap_or(id);
                crate::app_window_options::install(&win, frame.as_ref().map(|f| &f.bar), id, app_for_options, &data);
            }
            if let (Some(frame), Some(scope)) = (frame, app_scope.clone()) {
                let home = data["url"].as_str().map(str::to_string);
                crate::web_app::watch_site(&webview, scope, frame, home);
            }

            crate::bridge::setup_webview_logging(&webview);
            crate::bridge::setup_dialog_bridge(app, &sub_content_manager, &webview);

            // Every window the desktop creates is watched for "not responding".
            // App windows ask Wait / Reload; panels and overlays recover by themselves.
            {
                use crate::responsiveness::{watch, watch_window_activation, Kind};
                let app_for_watch = data["appId"].as_str().unwrap_or(id);
                watch(&webview, id, app_for_watch, if is_layer_shell { Kind::Shell } else { Kind::App });
                if !is_layer_shell {
                    watch_window_activation(&win, id);
                }
            }

            if has_size {
                if is_layer_shell {
                    webview.set_size_request(w, h);
                } else {
                    let (min_w, min_h) = toplevel_min_size(w, h);
                    webview.set_size_request(min_w, min_h);
                }
            }

            // Parse custom background color (supports rgba, hex, keywords, or transparent)
            let background_str = data["backgroundColor"].as_str().unwrap_or("transparent");
            let bg_color = match gtk4::gdk::RGBA::parse(background_str) {
                Ok(color) => color,
                Err(_) => gtk4::gdk::RGBA::builder()
                    .red(0.0)
                    .green(0.0)
                    .blue(0.0)
                    .alpha(0.0)
                    .build(),
            };
            if is_browser {
                let transparent = gtk4::gdk::RGBA::builder().red(0.0).green(0.0).blue(0.0).alpha(0.0).build();
                webview.set_background_color(&transparent);
            } else if (is_web_app || is_external) && bg_color.alpha() < 1.0 {
                // A website's window paints the OS theme's color until the page's own first
                // paint (2026-12-08: a dark-mode web app flashed light before its page drew).
                crate::bridge::set_initial_background(&webview, false);
            } else {
                webview.set_background_color(&bg_color);
            }

            let window_map_weak = Rc::downgrade(window_map);
            let close_id = id.to_string();
            let close_cleanup: Option<Rc<dyn Fn()>> = Some(Rc::new(move || {
                println!("[Gtk Shell] Window closing; removing registry entry: {}", close_id);
                crate::external_app::forget_window(&close_id);
                if let Some(map_rc) = window_map_weak.upgrade() {
                    map_rc.borrow_mut().remove(&close_id);
                }
            }));

            if id == "panel" {
                // Reserve the panel area with an intentional loading surface,
                // rather than exposing a black compositor gap during cold boot.
                let overlay = Overlay::new();
                overlay.set_child(Some(&webview));
                let loader = GtkBox::new(Orientation::Horizontal, 8);
                loader.set_halign(Align::Fill);
                loader.set_valign(Align::Fill);
                loader.set_homogeneous(false);
                loader.add_css_class("appmage-panel-loader");
                let spinner = Spinner::new();
                spinner.set_halign(Align::Center);
                spinner.set_valign(Align::Center);
                spinner.set_width_request(20);
                spinner.set_height_request(20);
                spinner.start();
                loader.append(&spinner);
                // Kept for AppMageLoader.configure() phase text -- invisible
                // unless a boot actually stalls, then it names the stuck phase.
                let label = Label::new(None);
                label.set_halign(Align::Start);
                label.set_valign(Align::Center);
                label.add_css_class("appmage-panel-loader-label");
                loader.append(&label);
                overlay.add_overlay(&loader);
                *loader_widgets.borrow_mut() = Some(LoaderWidgets {
                    container: loader,
                    spinner,
                    label,
                });
                win.set_child(Some(&overlay));
            } else if !is_layer_shell && data["appId"].as_str() == Some("org.appmage.Browser") {
                crate::browser_process::bind_controller(app, &win, &sub_content_manager, id);
                let browser_overlay = crate::browser::attach_browser_engine(
                    &win,
                    &webview,
                    &sub_content_manager,
                    data["url"].as_str().unwrap_or_default(),
                    close_cleanup.clone(),
                );
                win.set_child(Some(&browser_overlay));
            } else if !is_layer_shell && !is_experience && !is_web_app && !is_external {
                // Root cause found live (2026-09-15, blank-window bug hunt):
                // switching Experience's "bounded"/"window"/"presentation"
                // surface modes from a layer-shell surface to a real
                // top-level window (the actual fix for WebGL never
                // compositing inside a layer-shell surface on this hardware
                // -- see ExperienceRuntimeBridge.js's matching comment) made
                // them fall into this generic "Opening application…" loader
                // overlay, permanently hiding the webview underneath it --
                // is_experience windows deliberately never get the "loader"
                // message handler wired up (no trusted-API access for
                // less-trusted Experience content), so nothing ever hides
                // it. Experience content signals its own readiness via
                // experience_bridge.rs's RuntimeReady, not this API.
                let overlay = Overlay::new();
                overlay.set_child(Some(&webview));
                let loader = GtkBox::new(Orientation::Vertical, 12);
                loader.set_halign(Align::Center);
                loader.set_valign(Align::Center);
                let spinner = Spinner::new();
                spinner.set_width_request(32);
                spinner.set_height_request(32);
                spinner.start();
                let opening_label_text = match std::env::var("LANG").unwrap_or_default().split('.').next().unwrap_or("").split('_').next().unwrap_or("") {
                    "es" => "Abriendo aplicación…",
                    "ar" => "جاري فتح التطبيق…",
                    "hi" => "अनुप्रयोग खोला जा रहा है…",
                    "ta" => "பயன்பாடு திறக்கப்படுகிறது…",
                    _ => "Opening application…",
                };
                let label = Label::new(Some(opening_label_text));
                loader.append(&spinner);
                loader.append(&label);
                overlay.add_overlay(&loader);
                *loader_widgets.borrow_mut() = Some(LoaderWidgets { container: loader, spinner, label });
                win.set_child(Some(&overlay));
            } else {
                win.set_child(Some(&webview));
            }

            if !is_browser {
                crate::supervisor::install_webview_close_teardown(&win, &webview, close_cleanup);
            }

            // Connect loading UI before navigation so fast cached pages cannot
            // finish before the indicator observes the completion event.
            if let Some(html) = data["html"].as_str() {
                webview.load_html(html, None);
            } else if let (Some(ext), Some(url)) = (external.as_ref(), external_url.as_deref()) {
                // The app session cookie first, then the page, so its first request is signed in.
                let origin = crate::external_app::app_origin_of(url).unwrap_or_default();
                let view = webview.clone();
                let url = url.to_string();
                crate::external_app::set_app_cookie(crate::external_app::Pool::for_trust(&ext.trust), &origin, &ext.token, move || view.load_uri(&url));
            } else if let Some(url) = data["url"].as_str() {
                webview.load_uri(url);
            }

            // Show if visible is not explicitly false
            let visible = data["visible"].as_bool().unwrap_or(true);
            if visible {
                let mut kb_mode = if id == "launcher" || id == "context_menu" || is_transparent_overlay_surface(id) {
                    gtk4_layer_shell::KeyboardMode::Exclusive
                } else {
                    gtk4_layer_shell::KeyboardMode::OnDemand
                };
                if let Some(mode_str) = data["keyboardMode"].as_str() {
                    kb_mode = match mode_str.to_lowercase().as_str() {
                        "exclusive" => gtk4_layer_shell::KeyboardMode::Exclusive,
                        "on-demand" | "ondemand" => gtk4_layer_shell::KeyboardMode::OnDemand,
                        "none" => gtk4_layer_shell::KeyboardMode::None,
                        _ => kb_mode,
                    };
                }
                if is_layer_shell {
                    win.set_keyboard_mode(kb_mode);
                }
                win.show();
                let webview_weak = webview.downgrade();
                let win_weak = win.downgrade();
                gtk4::glib::idle_add_local(move || {
                    if let (Some(w), Some(web)) = (win_weak.upgrade(), webview_weak.upgrade()) {
                        w.present();
                        web.grab_focus();
                    }
                    gtk4::glib::ControlFlow::Break
                });
            } else {
                if is_layer_shell {
                    win.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::None);
                }
                win.hide();
            }

            if is_transparent_overlay_surface(id) {
                report_overlay_output(&win, &webview);
            }
            window_map
                .borrow_mut()
                .insert(id.to_string(), (win, webview));
            crate::external_app::note_created(id, sender);
        }
        "configure_window" => {
            let Some(id) = data["id"].as_str() else {
                return;
            };
            let borrowed = window_map.borrow();
            let Some((win, webview)) = borrowed.get(id) else {
                return;
            };

            if let Some(props) = data["properties"].as_object() {
                // Pin a layer surface to an output, by connector name (the compositor's output name) or
                // as the output another shell window is on (the tour: the panel's). Only a change remaps it.
                if win.is_layer_window() {
                    let wanted = if let Some(name) = props.get("output").and_then(|v| v.as_str()) {
                        monitor_named(name)
                    } else if let Some(other) = props.get("outputOf").and_then(|v| v.as_str()) {
                        borrowed.get(other).and_then(|(w, _)| monitor_of(w))
                    } else {
                        None
                    };
                    if let Some(monitor) = wanted {
                        if monitor_of(win).as_ref() != Some(&monitor) {
                            win.set_monitor(&monitor);
                        }
                    }
                }
                if props.get("reportOutput").and_then(|v| v.as_bool()) == Some(true) && is_transparent_overlay_surface(id) {
                    if let Some(monitor) = monitor_of(win) {
                        send_overlay_output(webview, &monitor);
                    }
                }
                if let Some(visible) = props.get("visible").and_then(|v| v.as_bool()) {
                    if visible {
                        let mut kb_mode = if id == "launcher" || id == "context_menu" || is_transparent_overlay_surface(id) {
                            gtk4_layer_shell::KeyboardMode::Exclusive
                        } else {
                            gtk4_layer_shell::KeyboardMode::OnDemand
                        };
                        if let Some(mode_str) = props.get("keyboardMode").and_then(|v| v.as_str()) {
                            kb_mode = match mode_str.to_lowercase().as_str() {
                                "exclusive" => gtk4_layer_shell::KeyboardMode::Exclusive,
                                "on-demand" | "ondemand" => gtk4_layer_shell::KeyboardMode::OnDemand,
                                "none" => gtk4_layer_shell::KeyboardMode::None,
                                _ => kb_mode,
                            };
                        }
                        if win.is_layer_window() {
                            win.set_keyboard_mode(kb_mode);
                        }
                        if is_transparent_overlay_surface(id) {
                            if !win.is_visible() {
                                win.show();
                            } else {
                                // Surface is already mapped — restore full input region so pointer events
                                // are captured again, then request compositor focus.
                                // queue_draw() forces GDK to commit the pending surface state immediately.
                                if let Some(surface) = win.surface() {
                                    let full_region = cairo::Region::create_rectangle(
                                        &cairo::RectangleInt::new(0, 0, 32767, 32767),
                                    );
                                    surface.set_input_region(&full_region);
                                    win.queue_draw();
                                }
                            }
                            // Passive surfaces (notably omnibox suggestions)
                            // must remain clickable without stealing keyboard
                            // focus from their owning application WebView.
                            if kb_mode != gtk4_layer_shell::KeyboardMode::None {
                                let webview_weak = webview.downgrade();
                                let win_weak = win.downgrade();
                                gtk4::glib::idle_add_local(move || {
                                    if let (Some(w), Some(web)) = (win_weak.upgrade(), webview_weak.upgrade()) {
                                        w.present();
                                        web.grab_focus();
                                    }
                                    gtk4::glib::ControlFlow::Break
                                });
                            }
                        } else {
                            win.show();
                            let webview_weak = webview.downgrade();
                            let win_weak = win.downgrade();
                            gtk4::glib::idle_add_local(move || {
                                if let (Some(w), Some(web)) = (win_weak.upgrade(), webview_weak.upgrade()) {
                                    w.present();
                                    web.grab_focus();
                                }
                                gtk4::glib::ControlFlow::Break
                            });
                        }
                    } else {
                        if win.is_layer_window() {
                            win.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::None);
                        }
                        if is_transparent_overlay_surface(id) {
                            // Keep the surface mapped; clear the input region so clicks pass through.
                            if let Some(surface) = win.surface() {
                                surface.set_input_region(&cairo::Region::create());
                                win.queue_draw();
                            }
                        } else {
                            win.hide();
                        }
                    }
                } else if let Some(regions) = props.get("inputRegions") {
                    if is_transparent_overlay_surface(id) {
                        if let Some(surface) = win.surface() {
                            let native_region = cairo::Region::create();
                            if let Some(items) = regions.as_array() {
                                for item in items {
                                    let x = item.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                                    let y = item.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                                    let w = item.get("width").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as i32;
                                    let h = item.get("height").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as i32;
                                    if w > 0 && h > 0 {
                                        let rect = cairo::RectangleInt::new(x, y, w, h);
                                        let _ = native_region.union_rectangle(&rect);
                                    }
                                }
                            }
                            surface.set_input_region(&native_region);
                            win.queue_draw();
                        }
                    }
                } else if let Some(region) = props.get("inputRegion") {
                    // system_overlay's input region was previously only ever
                    // full-rect (menus open) or empty (nothing open) -- this
                    // is the one exception, for the avatar: a specific
                    // sub-rectangle can be made hit-testable (for drag,
                    // click-to-cycle-animation, etc.) while the rest of the
                    // overlay stays click-through, without needing a real
                    // menu/popover to be active. `inputRegion: null` clears
                    // it back to empty; an {x,y,width,height} object sets
                    // exactly that rect. Only meaningful for "system_overlay"
                    // -- every other window's input region is just "does the
                    // whole window accept input," driven by `visible` above.
                    if is_transparent_overlay_surface(id) {
                        if let Some(surface) = win.surface() {
                            if region.is_null() {
                                surface.set_input_region(&cairo::Region::create());
                            } else {
                                let x = region.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                                let y = region.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                                let w = region.get("width").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as i32;
                                let h = region.get("height").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as i32;
                                let rect = cairo::Region::create_rectangle(
                                    &cairo::RectangleInt::new(x, y, w, h),
                                );
                                surface.set_input_region(&rect);
                            }
                            win.queue_draw();
                        }
                    }
                } else if let Some(mode_str) = props.get("keyboardMode").and_then(|v| v.as_str()) {
                    let kb_mode = match mode_str.to_lowercase().as_str() {
                        "exclusive" => gtk4_layer_shell::KeyboardMode::Exclusive,
                        "on-demand" | "ondemand" => gtk4_layer_shell::KeyboardMode::OnDemand,
                        "none" => gtk4_layer_shell::KeyboardMode::None,
                        _ => gtk4_layer_shell::KeyboardMode::OnDemand,
                    };
                    if win.is_layer_window() {
                        win.set_keyboard_mode(kb_mode);
                    }
                }

                let w = props.get("width").and_then(|v| v.as_i64()).unwrap_or(-1) as i32;
                let h = props.get("height").and_then(|v| v.as_i64()).unwrap_or(-1) as i32;
                if w > 0 || h > 0 {
                    // See create_window's sizing block above: never request
                    // a 0/unconstrained axis on a layer-shell surface.
                    let safe_w = if w > 0 { w } else { 1 };
                    let safe_h = if h > 0 { h } else { 1 };
                    if win.is_layer_window() {
                        win.set_size_request(safe_w, safe_h);
                        webview.set_size_request(safe_w, safe_h);
                    } else {
                        // An app window resizing itself (mini mode) sets its size, not
                        // a new minimum; the compositor applies the new default to the mapped window.
                        let (min_w, min_h) = toplevel_min_size(w, h);
                        win.set_size_request(min_w, min_h);
                        webview.set_size_request(min_w, min_h);
                        if win.is_maximized() {
                            win.unmaximize();
                        }
                    }
                    // A size request is only a minimum. The window keeps its
                    // create-time default otherwise, so a warm dialog host
                    // cannot shrink from its bootstrap geometry and leaves a
                    // transparent wrapper around smaller dialogs.
                    if w > 0 {
                        win.set_default_width(w);
                    }
                    if h > 0 {
                        win.set_default_height(h);
                    }
                }

                if win.is_layer_window() {
                    if let Some(zone) = props.get("exclusiveZone").and_then(|v| v.as_i64()) {
                        win.set_exclusive_zone(zone as i32);
                    }

                    if let Some(anchors_str) = props.get("anchors").and_then(|v| v.as_str()) {
                        // system_overlay anchors are fixed at create-time (top,bottom,left,right).
                        // Resetting them here causes a layer shell reconfigure that temporarily
                        // collapses the surface, triggers WebKit re-layouts, and races against the
                        // pending input-region commit — producing wrong button hit areas.
                        if id != "system_overlay" {
                            // Reset anchors first
                            win.set_anchor(gtk4_layer_shell::Edge::Top, false);
                            win.set_anchor(gtk4_layer_shell::Edge::Bottom, false);
                            win.set_anchor(gtk4_layer_shell::Edge::Left, false);
                            win.set_anchor(gtk4_layer_shell::Edge::Right, false);

                            for edge in anchors_str.split(',') {
                                match edge.trim().to_lowercase().as_str() {
                                    "top" => win.set_anchor(gtk4_layer_shell::Edge::Top, true),
                                    "bottom" => win.set_anchor(gtk4_layer_shell::Edge::Bottom, true),
                                    "left" => win.set_anchor(gtk4_layer_shell::Edge::Left, true),
                                    "right" => win.set_anchor(gtk4_layer_shell::Edge::Right, true),
                                    _ => {}
                                }
                            }
                        }
                    }

                    if let Some(margins) = props.get("margins").and_then(|v| v.as_object()) {
                        // Same reason: skip margin updates for system_overlay.
                        if id != "system_overlay" {
                            if let Some(t) = margins.get("top").and_then(|v| v.as_i64()) {
                                win.set_margin(gtk4_layer_shell::Edge::Top, t as i32);
                            }
                            if let Some(b) = margins.get("bottom").and_then(|v| v.as_i64()) {
                                win.set_margin(gtk4_layer_shell::Edge::Bottom, b as i32);
                            }
                            if let Some(l) = margins.get("left").and_then(|v| v.as_i64()) {
                                win.set_margin(gtk4_layer_shell::Edge::Left, l as i32);
                            }
                            if let Some(r) = margins.get("right").and_then(|v| v.as_i64()) {
                                win.set_margin(gtk4_layer_shell::Edge::Right, r as i32);
                            }
                        }
                    }
                }

                if let Some(opacity) = props.get("opacity").and_then(|v| v.as_f64()) {
                    win.set_opacity(opacity);
                }

                if let Some(background_str) = props.get("backgroundColor").and_then(|v| v.as_str())
                {
                    let bg_color = match gtk4::gdk::RGBA::parse(background_str) {
                        Ok(color) => color,
                        Err(_) => gtk4::gdk::RGBA::builder()
                            .red(0.0)
                            .green(0.0)
                            .blue(0.0)
                            .alpha(0.0)
                            .build(),
                    };
                    webview.set_background_color(&bg_color);
                }

                if let Some(html) = props.get("html").and_then(|v| v.as_str()) {
                    webview.load_html(html, None);
                } else if let Some(url) = props.get("url").and_then(|v| v.as_str()) {
                    // A window made with the desktop bridge never loads a remote page
                    // (it would hand that page the session token); web apps get their own window.
                    if crate::web_app::is_remote_page(url) {
                        eprintln!("[Gtk Shell] configure_window refused to load a remote page into a trusted window.");
                    } else {
                        webview.load_uri(url);
                    }
                }
            }
        }
        "destroy_window" => {
            let Some(id) = data["id"].as_str() else {
                return;
            };
            // Audit F3: an app window closes only itself or windows it made.
            if !crate::external_app::may_target(sender, id) {
                eprintln!("[Gtk Shell] destroy_window '{id}' refused for window '{}'.", sender.id);
                return;
            }
            crate::external_app::forget_window(id);
            if let Some((win, _)) = window_map.borrow_mut().remove(id) {
                win.destroy();
            }
        }
        // Development/debug ONLY (explicitly marked, per the shared-shell
        // hosting-model doc's Runtime Bridge scoping note) -- arbitrary
        // script eval into experience_overlay, fire-and-forget. Superseded
        // by "experience_request" below for anything that should be a real
        // caller-facing capability. Never expose this as an agent-
        // facing operation.
        "experience_eval" => {
            // Audit F2/F3: debug eval into the Experience comes only from the system desktop.
            if !crate::external_app::may_eval_experience(sender) {
                eprintln!("[Gtk Shell] experience_eval refused for window '{}'.", sender.id);
                return;
            }
            let Some(script) = data["script"].as_str() else {
                return;
            };
            if let Some((_, webview)) = window_map.borrow().get("experience_overlay") {
                webview.evaluate_javascript(script, None, None, None::<&gtk4::gio::Cancellable>, |result| {
                    match result {
                        Ok(value) => println!("[desktop] experience_eval result: {:?}", value.to_string()),
                        Err(err) => eprintln!("[desktop] experience_eval error: {err}"),
                    }
                });
            }
        }
        // The real, structured Runtime Bridge transport (section 2 of the
        // shared-shell hosting-model deliverable). `data` must already be
        // the full typed envelope {requestId, sessionId, operation, params}
        // -- this native layer does not interpret `operation`/`params` at
        // all, it only relays the envelope verbatim into the fixed,
        // well-known `window.__appmageRuntimeDispatch` entry point (never
        // an arbitrary script string) and relays the JSON string result
        // back to the calling desktop page's own
        // `window.__appmageExperienceBridgeResolve`. Native stays pure
        // transport -- it has no idea what "runtime.invoke" or "focusOn"
        // mean (section 3's requirement).
        "experience_request" => {
            let Some(request_id) = data["requestId"].as_str() else {
                return;
            };
            let envelope = data.to_string();
            let escaped = serde_json::to_string(&envelope).unwrap_or_else(|_| "\"{}\"".to_string());
            let request_id_owned = request_id.to_string();
            let window_map_for_reply = window_map.clone();

            let Some((_, target_webview)) = window_map.borrow().get("experience_overlay").cloned() else {
                // No active session -- reply immediately with a structured
                // session-gone error rather than silently dropping it.
                if let Some((_, desktop_webview)) = window_map.borrow().get("desktop") {
                    let error_envelope = serde_json::json!({
                        "requestId": request_id_owned,
                        "sessionId": data["sessionId"].as_str(),
                        "ok": false,
                        "error": { "code": "SESSION_NOT_FOUND", "message": "no active experience_overlay" }
                    }).to_string();
                    let escaped_error = serde_json::to_string(&error_envelope).unwrap_or_else(|_| "\"{}\"".to_string());
                    let script = format!("window.__appmageExperienceBridgeResolve?.({escaped_error})");
                    desktop_webview.evaluate_javascript(&script, None, None, None::<&gtk4::gio::Cancellable>, |_| {});
                }
                return;
            };

            // __appmageRuntimeDispatch is an async function (runtime.reloadModule
            // awaits module load/dispose/init) -- plain evaluate_javascript only
            // marshals synchronous JS values back to native and fails with
            // "Unsupported result type" on a returned Promise. call_async_
            // javascript_function is the WebKitGTK API that actually awaits a
            // returned Promise before invoking the callback (confirmed live on
            // a test laptop: evaluate_javascript broke EVERY runtime.* operation the
            // moment the dispatcher became async, not just reloadModule).
            let call_script = format!("return await window.__appmageRuntimeDispatch?.({escaped});");
            target_webview.call_async_javascript_function(&call_script, None, None, None, None::<&gtk4::gio::Cancellable>, move |result| {
                let response_json = match result {
                    Ok(value) => value.to_string(),
                    Err(err) => serde_json::json!({
                        "requestId": request_id_owned,
                        "ok": false,
                        "error": { "code": "EVAL_FAILED", "message": err.to_string() }
                    }).to_string(),
                };
                if let Some((_, desktop_webview)) = window_map_for_reply.borrow().get("desktop") {
                    let escaped_response = serde_json::to_string(&response_json).unwrap_or_else(|_| "\"{}\"".to_string());
                    let script = format!("window.__appmageExperienceBridgeResolve?.({escaped_response})");
                    desktop_webview.evaluate_javascript(&script, None, None, None::<&gtk4::gio::Cancellable>, |_| {});
                }
            });
        }
        "set_memory_pressure" => {
            let enabled = data["enabled"].as_bool().unwrap_or(true);
            if enabled {
                let limit_mb = data["limitMb"].as_u64().unwrap_or(300);
                let poll_interval = data["pollInterval"].as_f64().unwrap_or(2.0);
                let conservative = data["conservative"].as_f64().unwrap_or(0.70);
                let strict = data["strict"].as_f64().unwrap_or(0.85);
                let kill = data["kill"].as_f64().unwrap_or(0.0);

                let mut mps = webkit6::MemoryPressureSettings::new();
                mps.set_memory_limit(limit_mb as u32);
                mps.set_poll_interval(poll_interval);
                mps.set_kill_threshold(kill);
                mps.set_strict_threshold(strict);
                mps.set_conservative_threshold(conservative);

                webkit6::NetworkSession::set_memory_pressure_settings(&mut mps);
                println!(
                    "[Gtk Shell] Applied tuned WebKit MemoryPressureSettings: limit={}MB, poll={}s, cons={}, strict={}, kill={}",
                    limit_mb, poll_interval, conservative, strict, kill
                );
            } else {
                let mut mps = webkit6::MemoryPressureSettings::new();
                mps.set_memory_limit(3072);
                mps.set_poll_interval(30.0);
                mps.set_kill_threshold(0.0);
                mps.set_strict_threshold(0.50);
                mps.set_conservative_threshold(0.33);

                webkit6::NetworkSession::set_memory_pressure_settings(&mut mps);
                println!("[Gtk Shell] Restored default WebKit MemoryPressureSettings (3072MB ceiling).");
            }
        }
        // The person's answer to a page's permission request in an app window, and the place
        // for pages allowed to know it (site_permissions.rs; SitePermissionBridge.js). Only the
        // desktop page answers: an app page could otherwise allow itself.
        "set_app_options" => {
            // Options changed in Settings or by the Assistant (AppWindowOptionsRpc.set): only the
            // desktop page carries them.
            if sender.kind != crate::external_app::SenderKind::Desktop {
                eprintln!("[Gtk Shell] set_app_options refused from window '{}'.", sender.id);
                return;
            }
            crate::app_window_options::set_options(&data);
        }
        "site_permission_response" | "location_response" => {
            if sender.kind != crate::external_app::SenderKind::Desktop {
                eprintln!("[Gtk Shell] {action} refused from window '{}'.", sender.id);
                return;
            }
            if action == "location_response" {
                crate::site_permissions::location_response(&data);
            } else if let Some(request_id) = data["requestId"].as_str() {
                crate::site_permissions::respond(request_id, data["decision"].as_str().unwrap_or("deny"));
            }
        }
        // Downloads from app windows: the desktop page answers the free-space question, passes on the
        // person's Cancel and Try again, and says whether the computer is offline.
        "app_download" => {
            if sender.kind != crate::external_app::SenderKind::Desktop {
                eprintln!("[Gtk Shell] {action} refused from window '{}'.", sender.id);
                return;
            }
            use crate::browser_downloads as downloads;
            match (data["op"].as_str(), data["downloadId"].as_str()) {
                (Some("network"), _) => downloads::set_offline(data["offline"].as_bool() == Some(true)),
                (Some("start"), Some(id)) => downloads::start(id, None),
                (Some("cancel"), Some(id)) => downloads::cancel(id),
                (Some("retry"), Some(id)) => downloads::retry(id),
                _ => eprintln!("[Gtk Shell] {action}: unknown request"),
            }
        }
        "set_cache_model" => {
            if let Some(ctx) = webkit6::WebContext::default() {
                let model_str = data["model"].as_str().unwrap_or("document_viewer");
                let model = match model_str.to_lowercase().as_str() {
                    "document_viewer" | "documentviewer" => webkit6::CacheModel::DocumentViewer,
                    "document_browser" | "documentbrowser" => webkit6::CacheModel::DocumentBrowser,
                    _ => webkit6::CacheModel::WebBrowser,
                };
                ctx.set_cache_model(model);
                println!("[Gtk Shell] Set WebContext cache model to {:?}", model);
            }
        }
        // The desktop sends the person's settings (Settings > Windows) ...
        "set_responsiveness_policy" => {
            crate::responsiveness::set_policy(crate::responsiveness::Policy::from_json(&data));
        }
        // ... a check of one window or all (DesktopWindowRpc.checkFrozenWindows) ...
        "probe_window" => {
            let count = crate::responsiveness::probe_windows(data["id"].as_str());
            println!("[Gtk Shell] probe_window {:?}: {} watched", data["id"].as_str(), count);
        }
        // ... and Wait / Reload for a frozen window (the Assistant, via DesktopWindowRpc).
        "recover_window" => {
            if let Some(id) = data["id"].as_str() {
                let how = data["how"].as_str().unwrap_or("reload");
                let found = crate::responsiveness::recover(id, how);
                println!("[Gtk Shell] recover_window '{}' ({}): {}", id, how, if found { "done" } else { "not watched" });
            }
        }
        _ => {}
    }
}

/// The smallest an app (toplevel) window may become: small enough for mini mode
/// (360x250) and the work-along side panel (340 wide), never larger than what was asked for.
pub(crate) fn toplevel_min_size(w: i32, h: i32) -> (i32, i32) {
    const MIN_W: i32 = 320;
    const MIN_H: i32 = 200;
    (if w > 0 { w.min(MIN_W) } else { MIN_W }, if h > 0 { h.min(MIN_H) } else { MIN_H })
}

#[cfg(test)]
mod toplevel_min_size_tests {
    use super::toplevel_min_size;

    #[test]
    fn launch_size_is_not_the_minimum() {
        assert_eq!(toplevel_min_size(720, 680), (320, 200));
        assert_eq!(toplevel_min_size(300, 150), (300, 150));
        assert_eq!(toplevel_min_size(-1, -1), (320, 200));
    }
}
