//! App window options for web apps and installed apps (2026-12-08): the same choices a native
//! app has. A tray icon in the panel, minimize or close to the tray, start at login, and start
//! hidden in the tray.
//!
//! The server decides what applies. It merges the manifest defaults (Electron config names:
//! `tray`, `closeToTray`, `startMinimized`) with the person's choices
//! (apps/system-ui-server/src/server/desktop/AppWindowOptions.js) and sends the result as
//! `create_window.appOptions`. This module applies it to the window:
//! - close (the frame's button, Alt+F4) hides the window into the tray when `closeToTray`;
//! - the frame's minimize button hides it into the tray when `minimizeToTray`;
//! - the frame's menu sets each option (the desktop saves it through AppWindowOptionsRpc.set);
//! - the window's state (open / hidden / closed) goes to the desktop, which shows the tray icon.
//! Hiding needs a way back, so the hide options only apply with a tray icon.

use gtk4::prelude::*;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Options {
    pub tray: bool,
    pub close_to_tray: bool,
    pub minimize_to_tray: bool,
    pub start_minimized: bool,
    pub autostart: bool,
}

/// The option names (the server's and the menu's), with each field.
pub const NAMES: [&str; 5] = ["tray", "closeToTray", "minimizeToTray", "autostart", "startMinimized"];

impl Options {
    pub fn from_json(value: &Value) -> Self {
        let flag = |name: &str| value.get(name).and_then(Value::as_bool).unwrap_or(false);
        Options {
            tray: flag("tray"),
            close_to_tray: flag("closeToTray"),
            minimize_to_tray: flag("minimizeToTray"),
            start_minimized: flag("startMinimized"),
            autostart: flag("autostart"),
        }
    }

    pub fn to_json(self) -> Value {
        json!({ "tray": self.tray, "closeToTray": self.close_to_tray, "minimizeToTray": self.minimize_to_tray, "startMinimized": self.start_minimized, "autostart": self.autostart })
    }

    pub fn get(self, name: &str) -> bool {
        match name {
            "tray" => self.tray,
            "closeToTray" => self.close_to_tray,
            "minimizeToTray" => self.minimize_to_tray,
            "startMinimized" => self.start_minimized,
            "autostart" => self.autostart,
            _ => false,
        }
    }

    pub fn with(mut self, name: &str, value: bool) -> Self {
        match name {
            "tray" => self.tray = value,
            "closeToTray" => self.close_to_tray = value,
            "minimizeToTray" => self.minimize_to_tray = value,
            "startMinimized" => self.start_minimized = value,
            "autostart" => self.autostart = value,
            _ => {}
        }
        self
    }

    /// Hiding into the tray only with a tray icon to come back from.
    pub fn hides_on_close(self) -> bool {
        self.tray && self.close_to_tray
    }

    pub fn hides_on_minimize(self) -> bool {
        self.tray && self.minimize_to_tray
    }
}

struct Entry {
    app_id: String,
    options: Options,
    window: gtk4::glib::WeakRef<gtk4::ApplicationWindow>,
    actions: Option<gtk4::gio::SimpleActionGroup>,
}

thread_local! {
    static WINDOWS: RefCell<HashMap<String, Entry>> = RefCell::new(HashMap::new());
}

fn label(labels: &Value, name: &str) -> String {
    let fallback = match name {
        "tray" => "Show in tray",
        "closeToTray" => "Close to tray",
        "minimizeToTray" => "Minimize to tray",
        "autostart" => "Start at login",
        "startMinimized" => "Start minimized",
        _ => name,
    };
    labels.get(name).and_then(Value::as_str).filter(|text| !text.is_empty() && text.len() <= 80).unwrap_or(fallback).to_string()
}

/// The desktop event carrying a window's state to the tray (AppWindowOptionsBridge.js).
pub fn state_script(app_id: &str, window_id: &str, state: &str) -> String {
    let detail = crate::page_text::js(&json!({ "appId": app_id, "windowId": window_id, "state": state }));
    format!("window.dispatchEvent(new CustomEvent('appmage-app-window', {{ detail: {detail} }}));")
}

/// The desktop event saving an option the person changed in the window's menu.
pub fn options_script(app_id: &str, options: Options) -> String {
    let detail = crate::page_text::js(&json!({ "appId": app_id, "options": options.to_json() }));
    format!("window.dispatchEvent(new CustomEvent('appmage-app-options', {{ detail: {detail} }}));")
}

fn report(app_id: &str, window_id: &str, state: &str) {
    if !crate::web_app::run_on_desktop(&state_script(app_id, window_id, state)) {
        eprintln!("[app-options] no desktop page for the state of {window_id}");
    }
}

fn hide_into_tray(window: &gtk4::ApplicationWindow, app_id: &str, window_id: &str) {
    window.set_visible(false);
    report(app_id, window_id, "hidden");
}

/// Sets each menu toggle to the options; the hide toggles need the tray icon.
fn sync_actions(actions: &gtk4::gio::SimpleActionGroup, options: Options) {
    for name in NAMES {
        if let Some(action) = actions.lookup_action(name).and_then(|a| a.downcast::<gtk4::gio::SimpleAction>().ok()) {
            action.set_state(&options.get(name).to_variant());
            if name == "closeToTray" || name == "minimizeToTray" {
                action.set_enabled(options.tray);
            }
        }
    }
}

/// Applies the options to a web app's or installed app's window. Must run before
/// supervisor::install_webview_close_teardown: a close that hides stops there.
pub fn install(window: &gtk4::ApplicationWindow, header: Option<&gtk4::HeaderBar>, window_id: &str, app_id: &str, data: &Value) {
    let options = Options::from_json(&data["appOptions"]);
    let labels = data["appOptionLabels"].clone();

    // The frame's menu: one toggle per option.
    let actions = header.map(|header| {
        let group = gtk4::gio::SimpleActionGroup::new();
        let menu = gtk4::gio::Menu::new();
        for name in NAMES {
            let action = gtk4::gio::SimpleAction::new_stateful(name, None, &options.get(name).to_variant());
            let window_key = window_id.to_string();
            let option = name.to_string();
            action.connect_change_state(move |_, value| {
                let Some(on) = value.and_then(|v| v.get::<bool>()) else { return };
                changed(&window_key, &option, on);
            });
            group.add_action(&action);
            menu.append(Some(&label(&labels, name)), Some(&format!("appopts.{name}")));
        }
        sync_actions(&group, options);
        let button = gtk4::MenuButton::new();
        button.set_icon_name("open-menu-symbolic");
        button.set_menu_model(Some(&menu));
        button.set_tooltip_text(Some(labels.get("menu").and_then(Value::as_str).unwrap_or("App options")));
        button.add_css_class("flat");
        button.add_css_class("appmage-trusted-frame-menu");
        button.set_valign(gtk4::Align::Center);
        header.pack_end(&button);
        window.insert_action_group("appopts", Some(&group));

        // The frame's own window buttons: minimize can hide into the tray. Close goes through
        // close-request below; maximize keeps its usual behaviour.
        let controls = gtk4::gio::SimpleActionGroup::new();
        let minimize = gtk4::gio::SimpleAction::new("minimize", None);
        let win_weak = window.downgrade();
        let key = window_id.to_string();
        minimize.connect_activate(move |_, _| {
            let Some(win) = win_weak.upgrade() else { return };
            let entry = WINDOWS.with(|all| all.borrow().get(&key).map(|e| (e.app_id.clone(), e.options)));
            match entry {
                Some((app, options)) if options.hides_on_minimize() => hide_into_tray(&win, &app, &key),
                _ => win.minimize(),
            }
        });
        controls.add_action(&minimize);
        let close = gtk4::gio::SimpleAction::new("close", None);
        let win_weak = window.downgrade();
        close.connect_activate(move |_, _| {
            if let Some(win) = win_weak.upgrade() {
                win.close();
            }
        });
        controls.add_action(&close);
        let maximize = gtk4::gio::SimpleAction::new("toggle-maximized", None);
        let win_weak = window.downgrade();
        maximize.connect_activate(move |_, _| {
            if let Some(win) = win_weak.upgrade() {
                if win.is_maximized() { win.unmaximize() } else { win.maximize() }
            }
        });
        controls.add_action(&maximize);
        header.insert_action_group("window", Some(&controls));
        group
    });

    WINDOWS.with(|all| {
        all.borrow_mut().insert(window_id.to_string(), Entry { app_id: app_id.to_string(), options, window: window.downgrade(), actions });
    });

    let key = window_id.to_string();
    window.connect_close_request(move |win| {
        let entry = WINDOWS.with(|all| all.borrow().get(&key).map(|e| (e.app_id.clone(), e.options)));
        match entry {
            Some((app, options)) if options.hides_on_close() => {
                hide_into_tray(win, &app, &key);
                gtk4::glib::Propagation::Stop
            }
            _ => gtk4::glib::Propagation::Proceed,
        }
    });
    let key = window_id.to_string();
    let app = app_id.to_string();
    window.connect_destroy(move |_| {
        WINDOWS.with(|all| all.borrow_mut().remove(&key));
        report(&app, &key, "closed");
    });

    let visible = data["visible"].as_bool().unwrap_or(true);
    report(app_id, window_id, if visible { "open" } else { "hidden" });
}

/// The person changed an option in the window's menu: apply it here and have the desktop save it.
fn changed(window_id: &str, name: &str, on: bool) {
    let Some((app_id, options)) = WINDOWS.with(|all| all.borrow().get(window_id).map(|e| (e.app_id.clone(), e.options.with(name, on)))) else { return };
    apply(&app_id, options);
    if !crate::web_app::run_on_desktop(&options_script(&app_id, options)) {
        eprintln!("[app-options] no desktop page to save {name} for {app_id}");
    }
}

fn apply(app_id: &str, options: Options) {
    WINDOWS.with(|all| {
        for entry in all.borrow_mut().values_mut().filter(|e| e.app_id == app_id) {
            entry.options = options;
            if let Some(actions) = entry.actions.as_ref() {
                sync_actions(actions, options);
            }
        }
    });
}

/// The options changed elsewhere (Settings, the Assistant): `set_app_options` from the desktop.
/// A window hidden in the tray comes back when its tray icon is turned off.
pub fn set_options(data: &Value) {
    let Some(app_id) = data["appId"].as_str() else { return };
    let options = Options::from_json(&data["options"]);
    apply(app_id, options);
    if !options.tray {
        let hidden: Vec<(String, gtk4::ApplicationWindow)> = WINDOWS.with(|all| {
            all.borrow().iter().filter(|(_, e)| e.app_id == app_id).filter_map(|(id, e)| e.window.upgrade().map(|w| (id.clone(), w))).filter(|(_, w)| !w.is_visible()).collect()
        });
        for (id, window) in hidden {
            window.present();
            report(app_id, &id, "open");
        }
    }
}

/// A hidden window was shown again (its tray icon, its launcher icon).
pub fn shown(window_id: &str) {
    if let Some(app_id) = WINDOWS.with(|all| all.borrow().get(window_id).map(|e| e.app_id.clone())) {
        report(&app_id, window_id, "open");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hiding_into_the_tray_needs_the_tray_icon() {
        let options = Options::from_json(&json!({ "closeToTray": true, "minimizeToTray": true }));
        assert!(!options.hides_on_close(), "no icon to come back from: close closes");
        assert!(!options.hides_on_minimize());
        let options = options.with("tray", true);
        assert!(options.hides_on_close());
        assert!(options.hides_on_minimize());
        assert!(!Options::from_json(&json!({ "tray": true })).hides_on_close(), "closing quits unless asked");
    }

    #[test]
    fn options_round_trip_with_the_server_names() {
        let value = json!({ "tray": true, "closeToTray": true, "minimizeToTray": false, "startMinimized": true, "autostart": true });
        assert_eq!(Options::from_json(&value).to_json(), value);
        for name in NAMES {
            assert!(Options::default().with(name, true).get(name), "{name}");
        }
        assert_eq!(Options::from_json(&Value::Null), Options::default());
    }

    #[test]
    fn the_desktop_gets_window_states_and_changed_options() {
        let script = state_script("web.omnix", "web-web.omnix", "hidden");
        assert!(script.starts_with("window.dispatchEvent(new CustomEvent('appmage-app-window', { detail: {"));
        assert!(script.contains("\"state\":\"hidden\""));
        let script = options_script("web.omnix", Options::default().with("tray", true));
        assert!(script.contains("'appmage-app-options'") && script.contains("\"tray\":true"));
    }

    #[test]
    fn menu_labels_come_from_the_desktop_with_english_fallbacks() {
        assert_eq!(label(&json!({ "tray": "Mostrar en la bandeja" }), "tray"), "Mostrar en la bandeja");
        assert_eq!(label(&Value::Null, "closeToTray"), "Close to tray");
    }

    #[test]
    fn the_close_that_hides_runs_before_the_window_is_torn_down() {
        // close-request stops at the first handler that returns Stop, so the hide must be
        // connected before supervisor::install_webview_close_teardown (which destroys).
        let desktop = include_str!("desktop.rs");
        let install = desktop.find("crate::app_window_options::install(").expect("installed for app windows");
        let teardown = desktop.find("crate::supervisor::install_webview_close_teardown(&win, &webview, close_cleanup)").expect("teardown");
        assert!(install < teardown);
    }
}
