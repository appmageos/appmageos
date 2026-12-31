//! The keyboard goes back to the desktop after a menu that was opened from it.
//!
//! When a layer surface lets go of the keyboard, the compositor gives it to the window that was used last. It passes
//! over the desktop, because that is a layer surface too (wayfire, layer-shell-node.cpp). So after a menu of the
//! desktop closed, a key such as Delete reached a window the person had not touched.
//!
//! The one rule: whoever the person used last, the desktop or a window, gets the keys. If that was the desktop, it asks
//! for the keyboard alone just before the other surface lets go, and stops asking as soon as it has it. Every surface
//! of the desktop shell lets go through `set_mode`; the test below refuses another way.
//!
//! How the shell knows that a window was used: the compositor keeps the last window marked active while a surface of the
//! shell has the keyboard, so it tells nothing when the person returns to that same window. Our own surfaces tell: one
//! of them lost the keyboard and no other got it. And who brings a window forward says so (`window_raised`), because
//! under an open menu that window gets no keyboard yet.

use gtk4::prelude::*;
use gtk4_layer_shell::{KeyboardMode, LayerShell};
use std::cell::RefCell;
use std::time::Duration;

/// The desktop never asks alone for longer than this; other windows would get no key.
const ASK_AT_MOST: Duration = Duration::from_millis(500);
/// Between two modes, so the compositor sees both; and from one surface to the next.
const BETWEEN: Duration = Duration::from_millis(50);

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct Keys {
    /// The desktop was used after every window.
    desktop_last: bool,
    desktop_active: bool,
    asking: bool,
    /// Counts the times it asked, so an old time limit ends no newer one.
    asked: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Event {
    /// The desktop got or lost the keyboard.
    DesktopActive(bool),
    /// None of our surfaces has the keyboard.
    NoneOfOurs,
    /// A window became the active one.
    WindowActive,
    /// A window was brought forward; it may not have the keyboard yet.
    WindowRaised,
    /// A surface lets go; `had`: it has the keyboard now.
    LetGo { had: bool },
    AskedLongEnough(u32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Desktop {
    Nothing,
    /// Ask for the keyboard alone.
    Ask,
    /// Take it only when clicked, as always.
    Rest,
    /// Give the keyboard to the window that was brought forward.
    GiveUp,
}

impl Keys {
    fn on(&mut self, event: Event) -> Desktop {
        match event {
            Event::DesktopActive(true) => {
                (self.desktop_last, self.desktop_active) = (true, true);
                if std::mem::take(&mut self.asking) { Desktop::Rest } else { Desktop::Nothing }
            }
            Event::DesktopActive(false) => {
                self.desktop_active = false;
                Desktop::Nothing
            }
            Event::NoneOfOurs => {
                self.desktop_last &= self.asking;
                Desktop::Nothing
            }
            Event::WindowActive | Event::WindowRaised => {
                self.desktop_last = false;
                let has = event == Event::WindowRaised && self.desktop_active;
                if std::mem::take(&mut self.asking) || has { Desktop::GiveUp } else { Desktop::Nothing }
            }
            Event::LetGo { had } if had && self.desktop_last && !self.asking => {
                self.asking = true;
                self.asked = self.asked.wrapping_add(1);
                Desktop::Ask
            }
            Event::LetGo { .. } => Desktop::Nothing,
            Event::AskedLongEnough(which) if self.asking && which == self.asked => {
                self.asking = false;
                Desktop::Rest
            }
            Event::AskedLongEnough(_) => Desktop::Nothing,
        }
    }
}

thread_local! {
    static KEYS: RefCell<Keys> = RefCell::default();
    static DESKTOP: RefCell<Option<gtk4::glib::WeakRef<gtk4::ApplicationWindow>>> = const { RefCell::new(None) };
}

fn feed(event: Event) {
    let (step, asked) = KEYS.with(|keys| {
        let mut keys = keys.borrow_mut();
        (keys.on(event), keys.asked)
    });
    let Some(desktop) = DESKTOP.with(|d| d.borrow().as_ref().and_then(|w| w.upgrade())) else { return };
    match step {
        Desktop::Nothing => {}
        Desktop::Ask => {
            desktop.set_keyboard_mode(KeyboardMode::Exclusive);
            gtk4::glib::timeout_add_local_once(ASK_AT_MOST, move || feed(Event::AskedLongEnough(asked)));
        }
        Desktop::Rest => desktop.set_keyboard_mode(KeyboardMode::OnDemand),
        Desktop::GiveUp => {
            desktop.set_keyboard_mode(KeyboardMode::None);
            gtk4::glib::timeout_add_local_once(BETWEEN, move || {
                // It may ask again by now.
                if !KEYS.with(|keys| keys.borrow().asking) {
                    desktop.set_keyboard_mode(KeyboardMode::OnDemand);
                }
            });
        }
    }
}

fn one_of_ours_has_it() -> bool {
    gtk4::Window::list_toplevels().iter().filter_map(|w| w.downcast_ref::<gtk4::Window>()).any(|w| w.is_active() && w.is_layer_window())
}

/// Every surface of the shell that can have the keyboard: the panel, menus, the launcher.
pub fn watch_surface(window: &gtk4::ApplicationWindow) {
    window.connect_is_active_notify(|window| {
        if !window.is_active() {
            gtk4::glib::timeout_add_local_once(BETWEEN, || if !one_of_ours_has_it() { feed(Event::NoneOfOurs) });
        }
    });
}

/// The desktop's own window.
pub fn watch(desktop: &gtk4::ApplicationWindow) {
    DESKTOP.with(|d| *d.borrow_mut() = Some(desktop.downgrade()));
    desktop.connect_is_active_notify(|window| feed(Event::DesktopActive(window.is_active())));
    watch_surface(desktop);
}

/// A window became active (toplevel.rs, on its own thread).
pub fn window_active() {
    gtk4::glib::MainContext::default().invoke(|| feed(Event::WindowActive));
}

/// A window was brought forward, by whom ever; from any thread. The session server tells the shell after the
/// compositor's `appmage/focus-view` (AppMageCompositorService.js).
pub fn window_raised() {
    gtk4::glib::MainContext::default().invoke(|| feed(Event::WindowRaised));
}

/// Changes how a surface over the desktop takes the keyboard.
pub fn set_mode(window: &gtk4::ApplicationWindow, mode: KeyboardMode) {
    if mode == KeyboardMode::None {
        feed(Event::LetGo { had: window.is_active() });
    }
    window.set_keyboard_mode(mode);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_menu_of_the_desktop_gives_the_keys_back_to_the_desktop() {
        let mut keys = Keys::default();
        keys.on(Event::WindowActive);
        assert_eq!(keys.on(Event::DesktopActive(true)), Desktop::Nothing);
        assert_eq!(keys.on(Event::LetGo { had: true }), Desktop::Ask);
        assert_eq!(keys.on(Event::LetGo { had: true }), Desktop::Nothing, "a close is told twice");
        assert_eq!(keys.on(Event::DesktopActive(true)), Desktop::Rest);
        assert_eq!(keys.on(Event::AskedLongEnough(1)), Desktop::Nothing);
    }

    #[test]
    fn a_window_used_last_keeps_the_keys() {
        let mut keys = Keys::default();
        assert_eq!(keys.on(Event::LetGo { had: true }), Desktop::Nothing, "nothing was used yet");
        keys.on(Event::DesktopActive(true));
        keys.on(Event::WindowActive);
        assert_eq!(keys.on(Event::LetGo { had: true }), Desktop::Nothing);
    }

    #[test]
    fn a_window_that_opens_from_the_menu_gets_the_keys() {
        let mut keys = Keys::default();
        keys.on(Event::DesktopActive(true));
        keys.on(Event::LetGo { had: true });
        assert_eq!(keys.on(Event::WindowActive), Desktop::GiveUp, "it came up while the menu closed");
        assert_eq!(keys.on(Event::AskedLongEnough(1)), Desktop::Nothing);
        assert!(!keys.desktop_last);
    }

    #[test]
    fn a_surface_without_the_keyboard_takes_it_from_nobody_and_asking_ends() {
        let mut keys = Keys::default();
        keys.on(Event::DesktopActive(true));
        assert_eq!(keys.on(Event::LetGo { had: false }), Desktop::Nothing);
        assert_eq!(keys.on(Event::LetGo { had: true }), Desktop::Ask);
        assert_eq!(keys.on(Event::AskedLongEnough(1)), Desktop::Rest);
    }

    /// The compositor tells nothing here: that window stayed marked active the whole time.
    #[test]
    fn a_return_to_the_same_window_counts() {
        let mut keys = Keys::default();
        keys.on(Event::WindowActive);
        keys.on(Event::DesktopActive(true));
        keys.on(Event::DesktopActive(false));
        keys.on(Event::NoneOfOurs);
        assert_eq!(keys.on(Event::LetGo { had: true }), Desktop::Nothing, "the launcher over that window");
    }

    #[test]
    fn a_window_brought_forward_by_the_menu_gets_the_keys() {
        let menu = || {
            let mut keys = Keys::default();
            keys.on(Event::DesktopActive(true));
            keys.on(Event::DesktopActive(false));
            keys
        };
        let mut before = menu();
        assert_eq!(before.on(Event::WindowRaised), Desktop::Nothing, "the menu is still open");
        assert_eq!(before.on(Event::LetGo { had: true }), Desktop::Nothing);
        let mut between = menu();
        between.on(Event::LetGo { had: true });
        assert_eq!(between.on(Event::NoneOfOurs), Desktop::Nothing);
        assert_eq!(between.on(Event::WindowRaised), Desktop::GiveUp);
        let mut after = menu();
        after.on(Event::LetGo { had: true });
        assert_eq!(after.on(Event::DesktopActive(true)), Desktop::Rest);
        assert_eq!(after.on(Event::WindowRaised), Desktop::GiveUp);
    }

    #[test]
    fn an_old_time_limit_ends_no_newer_ask() {
        let mut keys = Keys::default();
        keys.on(Event::DesktopActive(true));
        keys.on(Event::LetGo { had: true });
        keys.on(Event::DesktopActive(true));
        keys.on(Event::LetGo { had: true });
        assert_eq!(keys.on(Event::AskedLongEnough(1)), Desktop::Nothing);
        assert_eq!(keys.on(Event::AskedLongEnough(2)), Desktop::Rest);
    }

    /// A surface that lets go by itself sends the keys to the last window again.
    #[test]
    fn every_surface_of_the_desktop_shell_lets_go_here() {
        for (name, text) in [("desktop.rs", include_str!("desktop.rs")), ("bridge.rs", include_str!("bridge.rs")), ("experience_bridge.rs", include_str!("experience_bridge.rs"))] {
            for line in text.lines().filter(|line| line.contains(".set_keyboard_mode(")) {
                assert!(line.contains("KeyboardMode::Exclusive)") || line.contains("KeyboardMode::OnDemand)"), "{name}: use desktop_keys::set_mode: {}", line.trim());
            }
        }
        assert!(include_str!("desktop.rs").contains("crate::desktop_keys::watch(&window)"));
        assert!(include_str!("desktop.rs").contains("crate::desktop_keys::watch_surface(&win)"));
        let windows = include_str!("toplevel.rs");
        assert!(windows.contains("crate::desktop_keys::window_active()"));
        assert_eq!(windows.matches("crate::desktop_keys::window_raised()").count(), 2, "the window actions and the server's word");
    }
}
