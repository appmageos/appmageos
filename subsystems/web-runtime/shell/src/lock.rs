//! The lock screen (`shell --lock-mode`, os-shell-lock.service). It holds the compositor's session lock
//! (session_lock.rs): every monitor has a window of its own with the wallpaper, and the one with the keyboard
//! also has the page with the password field. The page is one WebView that moves between the windows, so what is
//! typed is never lost and never goes anywhere else.
//!
//! How it ends decides what follows (os-shell-lock.service): `UNLOCKED` after the right password, anything else
//! is a lock screen that stopped. The compositor keeps every monitor covered and the service starts it again.
//!
//! On a compositor without the protocol (a session started before an update) it covers the monitors with layer
//! surfaces instead, and says so in the journal.

use crate::lock_mark;
use crate::outputs::{self, Output, Wallpaper};
use crate::session_lock::{self, SessionLock};
use gtk4::gdk::Monitor;
use gtk4::prelude::*;
use gtk4::{Application, ApplicationWindow};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::{Duration, Instant};
use webkit6::prelude::*;
use webkit6::{UserContentManager, WebView};

const PAGE: &str = "http://localhost:7070/lock";
const TITLE: &str = "AppMageOS Session Locked";
/// The exit status that means "unlocked" (RestartPreventExitStatus of the unit).
pub const UNLOCKED: i32 = 0;

/// How long being ready waits for the pictures. logind lets the lock hold a suspend for 5 s.
const SHOWN_WITHIN: Duration = Duration::from_secs(2);

thread_local! {
    static WAS_UNLOCKED: Cell<bool> = const { Cell::new(false) };
}

/// How this process ends: `UNLOCKED` only after the right password, also when it ends in good order.
pub fn exit_status() -> i32 {
    if WAS_UNLOCKED.with(Cell::get) { UNLOCKED } else { 1 }
}

pub fn run(app: &Application) {
    load_styles();
    if session_lock::is_supported() {
        Screen::lock(app);
    } else {
        eprintln!("[Lock Shell] This compositor has no session lock (plugin session-lock): covering the monitors with layer surfaces.");
        cover_with_layers(app);
    }
}

/// The page with the password field. `unlock` runs when it reports the right password.
fn page(unlock: impl Fn() + 'static) -> (UserContentManager, WebView) {
    let content_manager = UserContentManager::new();
    crate::session_cookie::provide(&content_manager);
    crate::native_bridge::register(&content_manager, "lock", &crate::native_bridge::system_origins(), move |message| {
        let asked = serde_json::from_str::<serde_json::Value>(message).is_ok_and(|data| data["action"].as_str() == Some("unlock"));
        if asked && !WAS_UNLOCKED.with(|done| done.replace(true)) {
            println!("[Lock Shell] Unlocked.");
            unlock();
        }
    });
    let webview = WebView::builder().user_content_manager(&content_manager).build();
    crate::bridge::configure_app_webview(&content_manager, &webview, crate::view_profile::Profile::Lock);
    crate::bridge_policy::lock_to_first_party(&webview);
    // Black until the page has painted, whatever the theme: the light color would flash on every lock.
    webview.set_background_color(&gtk4::gdk::RGBA::BLACK);
    crate::bridge::setup_webview_logging(&webview);
    // No dialog can show over the lock, so a question is answered at once and never leaves the page waiting.
    webview.connect_script_dialog(|_, dialog| {
        dialog.close();
        true
    });
    // The page reloads by itself if it freezes or crashes (the lock stays).
    crate::responsiveness::watch(&webview, "lock", "org.appmage.Lock", crate::responsiveness::Kind::Shell);
    // The session's server may be restarting. Without this page nobody can unlock.
    webview.connect_load_failed(|view, _, _, error| {
        if !error.matches(webkit6::NetworkError::Cancelled) {
            let view = view.downgrade();
            gtk4::glib::timeout_add_local_once(Duration::from_secs(1), move || {
                if let Some(view) = view.upgrade() {
                    view.load_uri(PAGE);
                }
            });
        }
        true
    });
    webview.load_uri(PAGE);
    (content_manager, webview)
}

/// One monitor's window: the wallpaper, and over it the page when the keyboard is here.
struct Cover {
    monitor: Monitor,
    body: gtk4::Overlay,
    wallpaper: Wallpaper,
}

struct Screen {
    app: Application,
    lock: SessionLock,
    webview: RefCell<Option<WebView>>,
    covers: RefCell<Vec<Cover>>,
    told: RefCell<String>,
    /// Keeps the process running while no window exists (the last monitor unplugged).
    _hold: gtk4::gio::ApplicationHoldGuard,
}

impl Screen {
    fn lock(app: &Application) {
        let screen = Rc::new(Self {
            app: app.clone(),
            lock: SessionLock::new(),
            webview: RefCell::default(),
            covers: RefCell::default(),
            told: RefCell::default(),
            _hold: app.hold(),
        });
        // The monitors are covered first; the page loads behind the lock.
        let for_monitors = screen.clone();
        screen.lock.on_monitor(move |monitor| {
            if !for_monitors.lock.is_locked() {
                return for_monitors.cover(monitor);
            }
            // A monitor plugged in: not inside the change of the monitor list. Showing a window reads what else the
            // compositor sent, and when that is another change WebKit gets the two in the wrong order and aborts.
            // Until then the compositor shows nothing there.
            let (screen, monitor) = (for_monitors.clone(), monitor.clone());
            gtk4::glib::idle_add_local_once(move || {
                if monitor.is_valid() {
                    screen.cover(&monitor);
                }
            });
        });
        let for_ready = Rc::downgrade(&screen);
        screen.lock.on_locked(move || {
            println!("[Lock Shell] Locked.");
            if let Err(error) = lock_mark::set() {
                eprintln!("[Lock Shell] The lock was not marked: {error}");
            }
            // The compositor says "locked" before it has shown anything of ours.
            let screen = for_ready.clone();
            ready_when_shown(move || screen.upgrade().map(|screen| screen.windows()).unwrap_or_default());
        });
        let for_lost = app.clone();
        screen.lock.on_lost(move || {
            if !WAS_UNLOCKED.with(Cell::get) {
                eprintln!("[Lock Shell] The compositor refused or ended the lock; the service starts this again.");
                for_lost.quit();
            }
        });
        if !screen.lock.lock() {
            return;
        }

        let for_unlock = screen.clone();
        let (content_manager, webview) = page(move || for_unlock.unlock());
        let for_pictures = screen.clone();
        crate::native_bridge::register(&content_manager, "backdrops", &crate::native_bridge::system_origins(), move |message| for_pictures.picture(message));
        screen.webview.replace(Some(webview));
        screen.place_page(None);
        screen.tell();
    }

    fn windows(&self) -> Vec<Option<ApplicationWindow>> {
        self.covers.borrow().iter().map(|cover| cover.body.root().and_downcast()).collect()
    }

    fn cover(self: &Rc<Self>, monitor: &Monitor) {
        if self.covers.borrow().iter().any(|cover| &cover.monitor == monitor) {
            return;
        }
        let window = ApplicationWindow::builder().application(&self.app).title(TITLE).decorated(false).build();
        window.add_css_class("os-desktop-window");
        let body = gtk4::Overlay::new();
        let wallpaper = Wallpaper::new();
        body.set_child(Some(&wallpaper.stack));
        window.set_child(Some(&body));
        self.covers.borrow_mut().push(Cover { monitor: monitor.clone(), body, wallpaper });

        // Before `assign`: the library destroys the window in its own handler of the same signal, and the page
        // must have left it by then.
        let screen = Rc::downgrade(self);
        monitor.connect_invalidate(move |monitor| {
            if let Some(screen) = screen.upgrade() {
                screen.uncover(monitor);
            }
        });
        for property in ["connector", "geometry", "scale"] {
            let screen = Rc::downgrade(self);
            monitor.connect_notify_local(Some(property), move |_, _| {
                if let Some(screen) = screen.upgrade() {
                    screen.tell();
                }
            });
        }
        // The compositor gives the keyboard to the window of the monitor in use. The password field goes there.
        let screen = Rc::downgrade(self);
        let here = monitor.clone();
        window.connect_is_active_notify(move |window| {
            if window.is_active() {
                if let Some(screen) = screen.upgrade() {
                    screen.place_page(Some(&here));
                }
            }
        });
        self.lock.assign(&window, monitor);
        self.place_page(None);
        self.tell();
    }

    fn uncover(&self, monitor: &Monitor) {
        let gone = {
            let mut covers = self.covers.borrow_mut();
            covers.iter().position(|cover| &cover.monitor == monitor).map(|i| covers.remove(i))
        };
        if let (Some(gone), Some(page)) = (gone, self.webview.borrow().as_ref()) {
            if page.parent().as_ref() == Some(gone.body.upcast_ref()) {
                gone.body.remove_overlay(page);
            }
        }
        self.place_page(None);
        self.tell();
    }

    /// Puts the page on `wanted`; without one, on the main monitor when it is on none.
    fn place_page(&self, wanted: Option<&Monitor>) {
        let Some(page) = self.webview.borrow().clone() else { return };
        let parent = page.parent().and_downcast::<gtk4::Overlay>();
        if wanted.is_none() && parent.is_some() {
            return;
        }
        let body = {
            let covers = self.covers.borrow();
            let main = outputs::main_monitor();
            let on = |monitor: Option<&Monitor>| covers.iter().find(|cover| Some(&cover.monitor) == monitor);
            // The one with the keyboard already, else the main one, else any.
            let active = || covers.iter().find(|cover| cover.body.root().and_downcast::<ApplicationWindow>().is_some_and(|window| window.is_active()));
            let cover = if wanted.is_some() { on(wanted) } else { active().or_else(|| on(main.as_ref())).or_else(|| covers.first()) };
            cover.map(|cover| cover.body.clone())
        };
        let Some(body) = body.filter(|body| Some(body) != parent.as_ref()) else { return };
        if let Some(parent) = parent {
            parent.remove_overlay(&page);
        }
        body.add_overlay(&page);
        page.grab_focus();
    }

    /// The page draws every monitor's wallpaper, its own too: the picture is there when the page moves away.
    fn tell(&self) {
        let list: Vec<Output> = self.covers.borrow().iter().map(|cover| outputs::describe(&cover.monitor)).filter(|output| !output.name.is_empty()).collect();
        let only = if list.len() == 1 { list[0].name.as_str() } else { "" };
        let script = outputs::outputs_script(&list, only);
        if *self.told.borrow() != script {
            self.told.replace(script);
            self.send_told();
        }
    }

    fn send_told(&self) {
        if let Some(page) = self.webview.borrow().as_ref() {
            page.evaluate_javascript(&self.told.borrow(), None, None, None::<&gtk4::gio::Cancellable>, |_| {});
        }
    }

    fn picture(&self, message: &str) {
        let Ok(message) = serde_json::from_str::<serde_json::Value>(message) else { return };
        match message["action"].as_str() {
            Some("list") => self.send_told(),
            Some("paint") => {
                let name = message["output"].as_str().unwrap_or_default();
                let covers = self.covers.borrow();
                if let Some(cover) = covers.iter().find(|cover| cover.monitor.connector().as_deref() == Some(name)) {
                    if let Err(error) = cover.wallpaper.paint(&message) {
                        eprintln!("[outputs] {name}: wallpaper not shown: {error}");
                    }
                }
            }
            _ => {}
        }
    }

    fn unlock(self: &Rc<Self>) {
        // A lock that is not held yet cannot be given back, and leaving then would leave the session covered.
        if !self.lock.is_locked() {
            let screen = self.clone();
            gtk4::glib::timeout_add_local_once(Duration::from_millis(100), move || screen.unlock());
            return;
        }
        let page = self.webview.borrow().clone();
        // The library destroys the windows; the page ends in its own way.
        if let Some(page) = page.as_ref() {
            if let Some(body) = page.parent().and_downcast::<gtk4::Overlay>() {
                body.remove_overlay(page);
            }
            page.evaluate_javascript("window.AppMageWindow?.prepareClose?.()", None, None, None::<&gtk4::gio::Cancellable>, |_| {});
        }
        if let Err(error) = lock_mark::clear() {
            eprintln!("[Lock Shell] The lock's mark stays: {error}");
        }
        self.lock.unlock();
        let app = self.app.clone();
        gtk4::glib::timeout_add_local_once(Duration::from_millis(100), move || {
            if let Some(page) = page {
                crate::supervisor::terminate_webview(&page);
            }
            app.quit();
        });
    }
}

/// Without the protocol: a layer surface over everything on the main monitor, and backdrops on the others.
fn cover_with_layers(app: &Application) {
    use gtk4_layer_shell::LayerShell;

    let window = ApplicationWindow::builder().application(app).title(TITLE).decorated(false).build();
    window.init_layer_shell();
    window.set_layer(gtk4_layer_shell::Layer::Overlay);
    window.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::Exclusive);
    for edge in [gtk4_layer_shell::Edge::Top, gtk4_layer_shell::Edge::Bottom, gtk4_layer_shell::Edge::Left, gtk4_layer_shell::Edge::Right] {
        window.set_anchor(edge, true);
    }
    window.set_exclusive_zone(-1);

    let covers = Rc::new(RefCell::new(None::<outputs::Outputs>));
    let for_unlock = covers.clone();
    let unlocked = window.clone();
    let (content_manager, webview) = page(move || {
        unlocked.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::None);
        unlocked.set_exclusive_zone(0);
        unlocked.set_visible(false);
        if let Some(covers) = for_unlock.borrow().as_ref() {
            covers.close();
        }
        // close(), not app.quit(): it runs the WebKit teardown installed below.
        let window = unlocked.clone();
        gtk4::glib::timeout_add_local_once(Duration::from_millis(75), move || window.close());
    });
    crate::supervisor::install_webview_close_teardown(&window, &webview, None);
    window.set_child(Some(&webview));
    covers.replace(Some(outputs::Outputs::install(app, &window, &webview, &content_manager, |_| {})));
    window.connect_map(|window| {
        let window = window.downgrade();
        ready_when_shown(move || vec![window.upgrade()]);
    });
    window.present();
}

/// The class of the shade that `ready_when_shown` puts over a window for one picture.
const SHADE: &str = "lock-shade";

/// This process loads its own rules: a class without its rule leaves GTK's white window on the screen until the
/// wallpaper and the page are there.
fn styles() -> String {
    format!("window {{ background-color: #000000; }} .{SHADE} {{ background-color: rgba(0, 0, 0, 0.01); }}")
}

fn load_styles() {
    let Some(display) = gtk4::gdk::Display::default() else { return };
    let provider = gtk4::CssProvider::new();
    provider.load_from_data(&styles());
    gtk4::style_context_add_provider_for_display(&display, &provider, gtk4::STYLE_PROVIDER_PRIORITY_APPLICATION);
}

/// Reports ready once a picture of every window has been on its monitor, so a suspend that waits for this service
/// begins with the lock screen on every monitor and not with the last picture of the desktop. A monitor that is off
/// shows nothing: after `SHOWN_WITHIN` it reports ready without it.
fn ready_when_shown(windows: impl Fn() -> Vec<Option<ApplicationWindow>> + 'static) {
    let began = Instant::now();
    gtk4::glib::timeout_add_local(Duration::from_millis(16), move || {
        let windows = windows();
        let shown: Vec<bool> = windows.iter().map(|window| window.as_ref().is_some_and(was_shown)).collect();
        // Wayfire 0.11 puts a window that fills its monitor straight on the display and tells us so only with the
        // window's next picture. The next one can be the wallpaper seconds later, so each window sends one more at
        // once: a shade that nobody sees, on and off until the answer is there.
        let done = ready(&shown, began.elapsed());
        for (window, shown) in windows.iter().zip(&shown) {
            if let Some(body) = window.as_ref().and_then(|window| window.child()) {
                if done || *shown || body.has_css_class(SHADE) {
                    body.remove_css_class(SHADE);
                } else {
                    body.add_css_class(SHADE);
                }
            }
        }
        if !done {
            return gtk4::glib::ControlFlow::Continue;
        }
        println!("[Lock Shell] Ready after {} ms, shown on {} of {} monitors.", began.elapsed().as_millis(), shown.iter().filter(|shown| **shown).count(), shown.len());
        notify_ready();
        gtk4::glib::ControlFlow::Break
    });
}

fn ready(shown: &[bool], waited: Duration) -> bool {
    waited >= SHOWN_WITHIN || shown.iter().all(|shown| *shown)
}

/// Whether the compositor has put a picture of `window` on the monitor. It answers for a frame only when it showed
/// that frame; the time it gives can lie one refresh ahead.
fn was_shown(window: &ApplicationWindow) -> bool {
    let Some(clock) = window.frame_clock() else { return false };
    let now = gtk4::glib::monotonic_time();
    (clock.history_start()..=clock.frame_counter())
        .filter_map(|frame| clock.timings(frame))
        .any(|frame| frame.is_complete() && frame.presentation_time() != 0 && frame.presentation_time() <= now)
}

/// Tells the service manager that the screen is locked: `systemctl start` returns now, and a suspend that waits
/// for it goes on.
fn notify_ready() {
    use std::os::linux::net::SocketAddrExt;
    use std::os::unix::net::{SocketAddr, UnixDatagram};
    let Ok(path) = std::env::var("NOTIFY_SOCKET") else { return };
    let address = match path.strip_prefix('@') {
        Some(name) => SocketAddr::from_abstract_name(name),
        None => SocketAddr::from_pathname(&path),
    };
    if let Err(error) = address.and_then(|address| UnixDatagram::unbound()?.send_to_addr(b"READY=1", &address)) {
        eprintln!("[Lock Shell] The service manager was not told: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_is_black_before_anything_is_painted() {
        assert!(styles().contains("window { background-color: #000000; }"));
        assert!(!include_str!("lock.rs").split("mod tests").next().unwrap().contains("set_initial_background"));
    }

    #[test]
    fn ready_waits_for_every_monitor_but_not_for_ever() {
        let soon = Duration::from_millis(500);
        assert!(!ready(&[true, false], soon));
        assert!(ready(&[true, true], soon));
        assert!(ready(&[], soon), "no monitor, nothing to see");
        assert!(ready(&[true, false], SHOWN_WITHIN));
        assert!(SHOWN_WITHIN < Duration::from_secs(4), "logind waits 5 s");
    }
}
