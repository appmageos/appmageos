//! Which monitor each shell surface is on, and the wallpaper on the others.
//!
//! A layer surface without a monitor goes to whichever one the compositor has active, so a second
//! monitor had no surface at all and showed the compositor's black background. Here:
//!   - the surface with the page (desktop, sign-in) and the panels are pinned to the main monitor;
//!   - every other monitor gets a backdrop: a window with one picture and no web page. The page that
//!     draws the wallpaper also draws it at each backdrop's size and sends it ("backdrops" messages);
//!   - both follow monitors that come, go or change size, at once.
//! The lock screen has its own window on every monitor (lock.rs) and shares only the pictures.
//!
//! The main monitor is the one chosen in Settings > Display (`mainMonitor` in display.json) while it is
//! connected, else the built-in screen, else the one at the start of the layout.

use gtk4::gdk::Monitor;
use gtk4::prelude::*;
use gtk4::{Application, ApplicationWindow};
use gtk4_layer_shell::LayerShell;
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::path::PathBuf;
use std::rc::Rc;
use webkit6::prelude::*;
use webkit6::{UserContentManager, WebView};

/// Larger than any encoded screen picture (a 5K JPEG is about 6 MB).
const MAX_PICTURE_BASE64: usize = 48 * 1024 * 1024;
const MAX_FADE_MS: u64 = 3000;

#[derive(Clone, Debug, PartialEq)]
pub struct Output {
    pub name: String,
    /// Make, model and serial number, as the compositor says them.
    pub description: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub scale: f64,
}

/// Built-in screens first; the compositor's stand-in while no monitor is connected last.
fn rank(name: &str) -> u8 {
    if ["eDP", "LVDS", "DSI"].iter().any(|kind| name.starts_with(kind)) {
        0
    } else if name.starts_with("HEADLESS") || name.starts_with("NOOP") {
        2
    } else {
        1
    }
}

/// The main monitor: the chosen one while connected, else the default described above.
pub fn main_output<'a>(outputs: &'a [Output], chosen: Option<&str>) -> Option<&'a Output> {
    outputs
        .iter()
        .find(|output| chosen.is_some_and(|name| !name.is_empty() && output.name == name))
        .or_else(|| outputs.iter().min_by_key(|output| (rank(&output.name), output.x, output.y, output.name.clone())))
}

/// `mainMonitor` in the display settings; None when never chosen or not readable.
pub fn chosen_main(settings: &str) -> Option<String> {
    let settings = serde_json::from_str::<Value>(settings).ok()?;
    settings["mainMonitor"].as_str().filter(|name| !name.is_empty()).map(str::to_string)
}

#[derive(Debug, Default, PartialEq)]
pub struct Plan {
    /// Monitors that need a backdrop and have none.
    pub open: Vec<String>,
    /// Backdrops whose monitor is gone or became the main one.
    pub close: Vec<String>,
}

pub fn plan(outputs: &[Output], main: &str, covered: &[String]) -> Plan {
    let wanted: Vec<&String> = outputs.iter().map(|output| &output.name).filter(|name| *name != main).collect();
    Plan {
        open: wanted.iter().filter(|name| !covered.contains(name)).map(|name| name.to_string()).collect(),
        close: covered.iter().filter(|name| !wanted.contains(name)).cloned().collect(),
    }
}

/// A shell surface that is not the page's own: the monitor it moves to, None when it stays. One that was `given` a
/// monitor (the sign of a remote session, one on each) belongs to that one while it is connected. Panels follow the
/// main one. An overlay opens where it was called from, so it moves only when its monitor is gone.
pub fn moves_to<'a>(is_overlay: bool, on: Option<&str>, monitor_alive: bool, given: Option<&'a str>, connected: &[String], main: &'a str) -> Option<&'a str> {
    if is_overlay {
        return (!monitor_alive).then_some(main);
    }
    let home = given.filter(|name| connected.iter().any(|other| other == name)).unwrap_or(main);
    (!monitor_alive || on != Some(home)).then_some(home)
}

/// Surfaces that belong to one monitor (a panel on a second monitor), by window id: they never move to the main one,
/// and end when their monitor goes.
#[derive(Default)]
struct OwnMonitors(HashMap<String, String>);

impl OwnMonitors {
    /// The surfaces whose monitor is gone; they are no longer known afterwards.
    fn take_unplugged(&mut self, connected: impl Fn(&str) -> bool) -> Vec<String> {
        let mut gone: Vec<String> = self.0.iter().filter(|(_, output)| !connected(output)).map(|(id, _)| id.clone()).collect();
        gone.sort();
        self.0.retain(|_, output| connected(output));
        gone
    }
}

thread_local! {
    static OWN: RefCell<OwnMonitors> = RefCell::default();
}

pub fn set_own_monitor(id: &str, output: &str) {
    OWN.with_borrow_mut(|own| own.0.insert(id.to_string(), output.to_string()));
}

pub fn forget_own_monitor(id: &str) {
    OWN.with_borrow_mut(|own| own.0.remove(id));
}

pub fn has_own_monitor(id: &str) -> bool {
    OWN.with_borrow(|own| own.0.contains_key(id))
}

pub fn take_unplugged(connected: impl Fn(&str) -> bool) -> Vec<String> {
    OWN.with_borrow_mut(|own| own.take_unplugged(connected))
}

/// Told to the page, which draws the wallpaper for every monitor that is not `main`.
pub fn outputs_script(outputs: &[Output], main: &str) -> String {
    let list: Vec<Value> = outputs
        .iter()
        .map(|o| json!({ "name": o.name, "description": o.description, "width": o.width, "height": o.height, "scale": o.scale, "main": o.name == main }))
        .collect();
    let list = crate::page_text::js(&list);
    format!("window.__appmageOutputs={list};window.dispatchEvent(new CustomEvent('appmage-outputs',{{detail:{list}}}));")
}

/// A colour or gradient for a backdrop's stylesheet: nothing that ends the rule or names a file.
pub fn safe_paint(css: &str) -> Option<&str> {
    let css = css.trim();
    let plain = css.chars().all(|c| c.is_ascii_alphanumeric() || " #(),.%-".contains(c));
    (!css.is_empty() && css.len() <= 2000 && plain && !css.to_ascii_lowercase().contains("url")).then_some(css)
}

pub fn describe(monitor: &Monitor) -> Output {
    let area = monitor.geometry();
    Output {
        name: monitor.connector().map(|name| name.to_string()).unwrap_or_default(),
        description: monitor.description().map(|text| text.to_string()).unwrap_or_default(),
        x: area.x(),
        y: area.y(),
        width: area.width(),
        height: area.height(),
        scale: monitor.scale(),
    }
}

fn connected() -> Vec<Monitor> {
    let Some(display) = gtk4::gdk::Display::default() else { return Vec::new() };
    let monitors = display.monitors();
    (0..monitors.n_items())
        .filter_map(|i| monitors.item(i).and_then(|item| item.downcast::<Monitor>().ok()))
        // A monitor is listed a moment before its name is known; `watch` tells when it is.
        .filter(|monitor| monitor.is_valid() && monitor.connector().is_some_and(|name| !name.is_empty()))
        .collect()
}

fn settings_file() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))?;
    Some(base.join("desktop-config/display.json"))
}

fn read_chosen() -> Option<String> {
    chosen_main(&std::fs::read_to_string(settings_file()?).ok()?)
}

/// The names of the monitors connected now.
pub fn connected_names() -> Vec<String> {
    connected().iter().map(|monitor| describe(monitor).name).collect()
}

/// The main monitor now, for a surface about to be created.
pub fn main_monitor() -> Option<Monitor> {
    let monitors = connected();
    let outputs: Vec<Output> = monitors.iter().map(describe).collect();
    let main = main_output(&outputs, read_chosen().as_deref())?.name.clone();
    monitors.into_iter().zip(outputs).find(|(_, output)| output.name == main).map(|(monitor, _)| monitor)
}

struct Backdrop {
    window: ApplicationWindow,
    wallpaper: Wallpaper,
    monitor: Monitor,
}

impl Backdrop {
    fn open(app: &Application, monitor: &Monitor, layer: gtk4_layer_shell::Layer) -> Self {
        let window = ApplicationWindow::builder().application(app).title("AppMageOS Backdrop").decorated(false).build();
        window.add_css_class("os-desktop-window");
        window.init_layer_shell();
        window.set_layer(layer);
        window.set_namespace("appmage-backdrop");
        window.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::None);
        for edge in [gtk4_layer_shell::Edge::Top, gtk4_layer_shell::Edge::Bottom, gtk4_layer_shell::Edge::Left, gtk4_layer_shell::Edge::Right] {
            window.set_anchor(edge, true);
        }
        window.set_exclusive_zone(-1);
        window.set_monitor(monitor);
        // A first commit without a size is a compositor error (see desktop.rs); the anchors size it afterwards.
        let area = monitor.geometry();
        window.set_default_size(area.width().max(1), area.height().max(1));
        let wallpaper = Wallpaper::new();
        window.set_child(Some(&wallpaper.stack));
        window.present();
        Self { window, wallpaper, monitor: monitor.clone() }
    }
}

/// The picture or colour a page sent for one monitor.
pub struct Wallpaper {
    pub stack: gtk4::Stack,
}

impl Wallpaper {
    pub fn new() -> Self {
        let stack = gtk4::Stack::new();
        stack.set_transition_type(gtk4::StackTransitionType::Crossfade);
        Self { stack }
    }

    fn show(&self, content: &impl IsA<gtk4::Widget>, fade_ms: u64) {
        let previous = self.stack.visible_child();
        self.stack.set_transition_duration(fade_ms as u32);
        self.stack.add_child(content);
        self.stack.set_visible_child(content);
        // The old picture is released as soon as it is covered.
        if let Some(previous) = previous {
            let stack = self.stack.clone();
            gtk4::glib::timeout_add_local_once(std::time::Duration::from_millis(fade_ms + 100), move || {
                if previous.parent().as_ref() == Some(stack.upcast_ref()) {
                    stack.remove(&previous);
                }
            });
        }
    }

    pub fn paint(&self, message: &Value) -> Result<(), String> {
        let fade_ms = message["fadeMs"].as_u64().unwrap_or(0).min(MAX_FADE_MS);
        if let Some(data) = message["picture"].as_str() {
            if data.len() > MAX_PICTURE_BASE64 {
                return Err("the picture is too large".to_string());
            }
            let bytes = gtk4::glib::base64_decode(data);
            let texture = gtk4::gdk::Texture::from_bytes(&gtk4::glib::Bytes::from_owned(bytes)).map_err(|error| error.to_string())?;
            let picture = gtk4::Picture::for_paintable(&texture);
            picture.set_content_fit(gtk4::ContentFit::Fill);
            picture.set_can_shrink(true);
            self.show(&picture, fade_ms);
            return Ok(());
        }
        let css = message["css"].as_str().and_then(safe_paint).ok_or("neither a picture nor a plain colour")?;
        let fill = gtk4::Box::new(gtk4::Orientation::Horizontal, 0);
        fill.add_css_class("appmage-backdrop-paint");
        let provider = gtk4::CssProvider::new();
        provider.load_from_data(&format!(".appmage-backdrop-paint {{ background: {css}; }}"));
        #[allow(deprecated)] // the only way to style one widget
        fill.style_context().add_provider(&provider, gtk4::STYLE_PROVIDER_PRIORITY_APPLICATION);
        self.show(&fill, fade_ms);
        Ok(())
    }
}

type OnChange = Box<dyn Fn(&Monitor)>;

struct Inner {
    app: Application,
    layer: gtk4_layer_shell::Layer,
    window: gtk4::glib::WeakRef<ApplicationWindow>,
    webview: gtk4::glib::WeakRef<WebView>,
    backdrops: RefCell<HashMap<String, Backdrop>>,
    chosen: RefCell<Option<String>>,
    told: RefCell<String>,
    closed: Cell<bool>,
    on_change: OnChange,
    settings_watch: RefCell<Option<gtk4::gio::FileMonitor>>,
}

/// The monitors of one shell process (desktop, sign-in or lock).
#[derive(Clone)]
pub struct Outputs(Rc<Inner>);

impl Outputs {
    /// Pins `window` to the main monitor and covers the others on the window's own layer. `on_change` runs
    /// after every change, with the main monitor. Call before the window is shown.
    pub fn install(
        app: &Application,
        window: &ApplicationWindow,
        webview: &WebView,
        content_manager: &UserContentManager,
        on_change: impl Fn(&Monitor) + 'static,
    ) -> Self {
        let outputs = Self(Rc::new(Inner {
            app: app.clone(),
            layer: window.layer(),
            window: window.downgrade(),
            webview: webview.downgrade(),
            backdrops: RefCell::default(),
            chosen: RefCell::new(read_chosen()),
            told: RefCell::default(),
            closed: Cell::new(false),
            on_change: Box::new(on_change),
            settings_watch: RefCell::default(),
        }));

        // The pages send the wallpaper pictures here.
        let for_messages = outputs.clone();
        crate::native_bridge::register(content_manager, "backdrops", &crate::native_bridge::system_origins(), move |message| for_messages.handle(message));

        // Not deferred: a surface whose monitor is gone is off the screen until it is moved, and on the lock
        // screen a new monitor shows the desktop until it is covered.
        if let Some(display) = gtk4::gdk::Display::default() {
            let monitors = display.monitors();
            for monitor in (0..monitors.n_items()).filter_map(|i| monitors.item(i)?.downcast::<Monitor>().ok()) {
                outputs.watch(&monitor);
            }
            let for_monitors = outputs.clone();
            monitors.connect_items_changed(move |list, position, _, added| {
                for i in position..position + added {
                    if let Some(monitor) = list.item(i).and_then(|item| item.downcast::<Monitor>().ok()) {
                        for_monitors.watch(&monitor);
                    }
                }
                for_monitors.refresh();
            });
        }
        outputs.watch_settings();
        // Backdrops would keep the application running after its page's window is gone.
        let for_close = outputs.clone();
        window.connect_destroy(move |_| for_close.close());
        outputs.refresh();
        outputs
    }

    fn watch(&self, monitor: &Monitor) {
        for property in ["connector", "geometry", "scale"] {
            let outputs = Rc::downgrade(&self.0);
            monitor.connect_notify_local(Some(property), move |_, _| {
                if let Some(inner) = outputs.upgrade() {
                    Outputs(inner).refresh();
                }
            });
        }
    }

    fn watch_settings(&self) {
        let Some(path) = settings_file() else { return };
        let file = gtk4::gio::File::for_path(path);
        let Ok(watch) = file.monitor_file(gtk4::gio::FileMonitorFlags::WATCH_MOVES, None::<&gtk4::gio::Cancellable>) else { return };
        let outputs = Rc::downgrade(&self.0);
        watch.connect_changed(move |_, _, _, _| {
            let Some(inner) = outputs.upgrade() else { return };
            let chosen = read_chosen();
            if *inner.chosen.borrow() != chosen {
                inner.chosen.replace(chosen);
                Outputs(inner).refresh();
            }
        });
        self.0.settings_watch.replace(Some(watch));
    }

    /// Puts every surface where it belongs for the monitors connected now. Changes nothing when all are.
    pub fn refresh(&self) {
        let inner = &self.0;
        if inner.closed.get() {
            return;
        }
        let monitors = connected();
        let outputs: Vec<Output> = monitors.iter().map(describe).collect();
        // No monitor at all: the compositor's stand-in arrives next, and this runs again.
        let Some(main) = main_output(&outputs, inner.chosen.borrow().as_deref()).map(|output| output.name.clone()) else { return };
        let find = |name: &str| outputs.iter().position(|output| output.name == name).map(|i| &monitors[i]);
        let Some(main_monitor) = find(&main) else { return };

        let opened;
        // Backdrops first, so a monitor the page leaves is covered before the page has moved.
        {
            let mut backdrops = inner.backdrops.borrow_mut();
            // The same connector plugged in again is another monitor object: its old surface is gone.
            let covered: Vec<String> = backdrops.iter().filter(|(name, b)| find(name) == Some(&b.monitor)).map(|(name, _)| name.clone()).collect();
            let plan = plan(&outputs, &main, &covered);
            opened = !plan.open.is_empty(); // a new one is empty, also when the list reads the same as before
            let stale: Vec<String> = backdrops.keys().filter(|name| !covered.contains(name)).cloned().collect();
            for name in &plan.open {
                if let Some(monitor) = find(name) {
                    println!("[outputs] {name}: wallpaper backdrop");
                    if let Some(old) = backdrops.insert(name.clone(), Backdrop::open(&inner.app, monitor, inner.layer)) {
                        old.window.close();
                    }
                }
            }
            if let Some(window) = inner.window.upgrade() {
                if window.monitor().as_ref() != Some(main_monitor) {
                    println!("[outputs] main monitor: {main}");
                    window.set_monitor(main_monitor);
                }
            }
            for name in plan.close.iter().chain(stale.iter().filter(|name| !plan.open.contains(name))) {
                if let Some(old) = backdrops.remove(name) {
                    old.window.close();
                }
            }
        }
        (inner.on_change)(main_monitor);

        let script = outputs_script(&outputs, &main);
        if opened || *inner.told.borrow() != script {
            inner.told.replace(script);
            self.tell();
        }
    }

    fn tell(&self) {
        if let Some(webview) = self.0.webview.upgrade() {
            webview.evaluate_javascript(&self.0.told.borrow(), None, None, None::<&gtk4::gio::Cancellable>, |_| {});
        }
    }

    fn handle(&self, message: &str) {
        let Ok(message) = serde_json::from_str::<Value>(message) else { return };
        match message["action"].as_str() {
            // A page that just loaded (or reloaded) asks which monitors there are.
            Some("list") => self.tell(),
            Some("paint") => {
                let name = message["output"].as_str().unwrap_or_default();
                if let Some(Err(error)) = self.0.backdrops.borrow().get(name).map(|backdrop| backdrop.wallpaper.paint(&message)) {
                    eprintln!("[outputs] {name}: wallpaper not shown: {error}");
                }
            }
            _ => {}
        }
    }

    /// Takes every backdrop off the screen (signed in, unlocked).
    pub fn close(&self) {
        self.0.closed.set(true);
        for (_, backdrop) in self.0.backdrops.borrow_mut().drain() {
            backdrop.window.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn output(name: &str, x: i32) -> Output {
        Output { name: name.to_string(), description: String::new(), x, y: 0, width: 1920, height: 1080, scale: 1.0 }
    }

    fn main_name(outputs: &[Output], chosen: Option<&str>) -> Option<String> {
        main_output(outputs, chosen).map(|output| output.name.clone())
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn the_main_monitor_is_the_chosen_one_while_connected_else_the_built_in_screen() {
        let laptop = [output("HDMI-A-1", 0), output("eDP-1", 1920)];
        assert_eq!(main_name(&laptop, None).as_deref(), Some("eDP-1"), "built in, wherever it is in the layout");
        assert_eq!(main_name(&laptop, Some("HDMI-A-1")).as_deref(), Some("HDMI-A-1"));
        assert_eq!(main_name(&laptop, Some("DP-9")).as_deref(), Some("eDP-1"), "the chosen one is unplugged");
        assert_eq!(main_name(&laptop, Some("")).as_deref(), Some("eDP-1"));
        let desktop = [output("DP-2", 1920), output("DP-1", 0)];
        assert_eq!(main_name(&desktop, None).as_deref(), Some("DP-1"), "the start of the layout");
        assert_eq!(main_name(&[output("HEADLESS-1", 0), output("DP-1", 1280)], None).as_deref(), Some("DP-1"), "a real one before the stand-in");
        assert_eq!(main_name(&[output("HEADLESS-1", 0)], None).as_deref(), Some("HEADLESS-1"));
        assert_eq!(main_name(&[], Some("eDP-1")), None);
    }

    #[test]
    fn every_other_monitor_gets_a_backdrop_as_monitors_come_and_go() {
        let both = [output("eDP-1", 0), output("HDMI-A-1", 1920)];
        assert_eq!(plan(&both[..1], "eDP-1", &[]), Plan::default(), "one monitor: nothing extra");
        assert_eq!(plan(&both, "eDP-1", &[]), Plan { open: names(&["HDMI-A-1"]), close: vec![] }, "plugged in");
        assert_eq!(plan(&both, "eDP-1", &names(&["HDMI-A-1"])), Plan::default(), "a size change opens nothing new");
        assert_eq!(plan(&both[..1], "eDP-1", &names(&["HDMI-A-1"])), Plan { open: vec![], close: names(&["HDMI-A-1"]) }, "unplugged");
        assert_eq!(
            plan(&both, "HDMI-A-1", &names(&["HDMI-A-1"])),
            Plan { open: names(&["eDP-1"]), close: names(&["HDMI-A-1"]) },
            "another main monitor swaps them"
        );
        assert_eq!(plan(&both[1..], "HDMI-A-1", &names(&["HDMI-A-1"])), Plan { open: vec![], close: names(&["HDMI-A-1"]) }, "the main one unplugged");
    }

    #[test]
    fn panels_follow_the_main_monitor_and_overlays_only_leave_a_gone_one() {
        let both = names(&["eDP-1", "HDMI-A-1"]);
        let to = |overlay, on, alive| moves_to(overlay, on, alive, None, &both, "eDP-1");
        assert_eq!(to(false, Some("HDMI-A-1"), true), Some("eDP-1"));
        assert_eq!(to(false, None, true), Some("eDP-1"), "a panel never placed");
        assert_eq!(to(false, Some("eDP-1"), true), None);
        assert_eq!(to(true, Some("HDMI-A-1"), true), None, "an overlay stays where it was called");
        assert_eq!(to(true, Some("HDMI-A-1"), false), Some("eDP-1"), "its monitor was unplugged");
    }

    #[test]
    fn a_surface_given_a_monitor_stays_with_it() {
        let both = names(&["eDP-1", "HDMI-A-1"]);
        let to = |on, alive, connected: &[String], main| moves_to(false, on, alive, Some("HDMI-A-1"), connected, main).map(str::to_string);
        assert_eq!(to(Some("HDMI-A-1"), true, &both, "eDP-1"), None, "another scale, or another monitor came");
        assert_eq!(to(Some("HDMI-A-1"), true, &both, "HDMI-A-1"), None, "its monitor became the main one");
        assert_eq!(to(Some("HDMI-A-1"), false, &both, "eDP-1").as_deref(), Some("HDMI-A-1"), "plugged in again at once");
        assert_eq!(to(Some("HDMI-A-1"), false, &both[..1], "eDP-1").as_deref(), Some("eDP-1"), "unplugged: on the screen somewhere until the page closes it");
        assert_eq!(to(Some("eDP-1"), true, &both, "eDP-1").as_deref(), Some("HDMI-A-1"), "and back");
    }

    #[test]
    fn a_surface_with_its_own_monitor_ends_with_it_and_only_then() {
        let mut own = OwnMonitors::default();
        for (id, output) in [("panel_top@DP-1", "DP-1"), ("panel_dock@DP-1", "DP-1"), ("panel_top@DP-2", "DP-2")] {
            own.0.insert(id.to_string(), output.to_string());
        }
        assert!(own.take_unplugged(|_| true).is_empty(), "nothing was unplugged");
        assert_eq!(own.take_unplugged(|name| name != "DP-1"), ["panel_dock@DP-1", "panel_top@DP-1"]);
        assert!(own.take_unplugged(|name| name != "DP-1").is_empty(), "each ends once");
        assert!(own.0.contains_key("panel_top@DP-2"));
    }

    #[test]
    fn the_choice_is_read_from_the_display_settings() {
        assert_eq!(chosen_main(r#"{"mainMonitor":"DP-1","monitors":[]}"#).as_deref(), Some("DP-1"));
        for none in [r#"{"mainMonitor":""}"#, r#"{"mainMonitor":3}"#, "{}", "", "[]"] {
            assert_eq!(chosen_main(none), None, "{none}");
        }
    }

    #[test]
    fn the_page_is_told_every_monitor_and_a_name_cannot_leave_the_string() {
        let script = outputs_script(&[output("eDP-1", 0), output("x\"</", 1920)], "eDP-1");
        assert!(script.contains(r#""main":true,"name":"eDP-1""#), "{script}");
        assert!(script.contains(r#""main":false,"name":"x\"\u003c/""#), "{script}");
    }

    #[test]
    fn a_backdrop_paint_is_a_plain_colour_or_gradient() {
        for ok in ["#102030", "rgb(1, 2, 3)", "linear-gradient(135deg, #111 0%, rgba(0,0,0,0.5) 100%)"] {
            assert_eq!(safe_paint(ok), Some(ok));
        }
        for bad in ["", "red; } window { opacity: 0", "url(file:///etc/passwd)", "image(\"x\")", "/* */"] {
            assert_eq!(safe_paint(bad), None, "{bad}");
        }
    }
}
