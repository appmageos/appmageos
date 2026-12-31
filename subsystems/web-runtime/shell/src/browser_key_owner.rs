//! A key belongs to the view it was pressed in.
//!
//! Enter in the address bar, or the answer to a page's question, hands the keyboard to the page while the key is still
//! down. Its repetitions, its release and an unhandled press that WebKit gives back would then reach the page and press
//! what has the focus there: a form is sent a second time. The page gets only keys that were pressed in it.
use gtk4::glib::Propagation;
use gtk4::prelude::*;
use std::cell::RefCell;
use std::collections::HashMap;
use webkit6::WebView;

struct Key<V> {
    /// The view that had the keyboard at the press.
    owner: Option<V>,
    pressed_at: u32,
    released_at: Option<u32>,
}

/// The keys of one window and the view each was pressed in.
struct KeyOwners<V>(HashMap<u32, Key<V>>);

impl<V: PartialEq> KeyOwners<V> {
    /// Whether `now`, the view with the keyboard, gets this press. `time` tells a repetition or a press that WebKit gave
    /// back from a new one: both carry the time of the first. Some typing tools give every key the time 0, which tells
    /// nothing, so there a press after a release is a new one.
    fn press(&mut self, code: u32, time: u32, now: Option<V>) -> bool {
        match self.0.get_mut(&code) {
            Some(key) if key.pressed_at == time && (time != 0 || key.released_at.is_none()) => key.owner == now,
            Some(key) if key.released_at.is_none() => {
                key.pressed_at = time;
                key.owner == now
            }
            _ => {
                self.0.insert(code, Key { owner: now, pressed_at: time, released_at: None });
                true
            }
        }
    }

    /// Whether `now` gets this release. One without a press here was pressed in another window, such as a question's.
    fn release(&mut self, code: u32, time: u32, now: Option<V>) -> bool {
        match self.0.get_mut(&code) {
            Some(key) if key.released_at.is_none() || (time != 0 && key.released_at == Some(time)) => {
                key.released_at = Some(time);
                key.owner == now
            }
            _ => false,
        }
    }
}

/// Keeps keys that were pressed elsewhere from the pages of `window`. `is_page` says whether a view shows a page.
pub fn install(window: &gtk4::ApplicationWindow, is_page: impl Fn(&WebView) -> bool + 'static) {
    let keys = std::rc::Rc::new(RefCell::new(KeyOwners(HashMap::new())));
    let controller = gtk4::EventControllerLegacy::new();
    controller.set_propagation_phase(gtk4::PropagationPhase::Capture);
    let keys_event = keys.clone();
    let window_weak = window.downgrade();
    controller.connect_event(move |_, event| {
        let Some(key) = event.downcast_ref::<gtk4::gdk::KeyEvent>() else { return Propagation::Proceed };
        let Some(window) = window_weak.upgrade() else { return Propagation::Proceed };
        let view = gtk4::prelude::GtkWindowExt::focus(&window).and_then(|widget| widget.downcast::<WebView>().ok());
        let page = view.as_ref().is_some_and(&is_page);
        // Only its address is kept: a remembered key must not keep a closed page alive.
        let view = view.map(|view| view.as_ptr() as usize);
        let (code, time) = (key.keycode(), event.time());
        let own = match event.event_type() {
            gtk4::gdk::EventType::KeyPress => keys_event.borrow_mut().press(code, time, view),
            gtk4::gdk::EventType::KeyRelease => keys_event.borrow_mut().release(code, time, view),
            _ => true,
        };
        if page && !own { Propagation::Stop } else { Propagation::Proceed }
    });
    window.add_controller(controller);
    // The release of a key that is down when the window loses the keyboard goes elsewhere.
    window.connect_is_active_notify(move |window| {
        if !window.is_active() {
            keys.borrow_mut().0.clear();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    const ENTER: u32 = 36;
    fn keys() -> KeyOwners<&'static str> { KeyOwners(HashMap::new()) }

    #[test]
    fn enter_in_the_address_bar_never_reaches_the_page_that_gets_the_keyboard() {
        let mut keys = keys();
        assert!(keys.press(ENTER, 10, Some("bar")));
        assert!(!keys.press(ENTER, 10, Some("page")), "a press that WebKit gave back, or a repetition");
        assert!(!keys.press(ENTER, 40, Some("page")), "a repetition with a time of its own");
        assert!(!keys.release(ENTER, 90, Some("page")));
        assert!(!keys.press(ENTER, 40, Some("page")), "a press given back after the release");
        assert!(keys.press(ENTER, 200, Some("page")), "the next press is the page's");
        assert!(keys.release(ENTER, 230, Some("page")));
    }

    #[test]
    fn the_release_of_a_key_that_answered_a_question_is_not_the_pages() {
        let mut keys = keys();
        assert!(!keys.release(ENTER, 90, Some("page")));
        assert!(keys.press(ENTER, 200, Some("page")));
    }

    #[test]
    fn keys_without_a_time_reach_the_page_after_the_bar_had_them() {
        let mut keys = keys();
        assert!(keys.press(ENTER, 0, Some("bar")));
        assert!(!keys.press(ENTER, 0, Some("page")), "a repetition while it is still down");
        assert!(!keys.release(ENTER, 0, Some("page")));
        assert!(!keys.release(ENTER, 0, Some("page")), "a release without a press here");
        assert!(keys.press(ENTER, 0, Some("page")), "the next press is the page's");
        assert!(keys.press(ENTER, 0, Some("page")) && keys.release(ENTER, 0, Some("page")));
        assert!(keys.press(ENTER, 0, Some("page")) && keys.release(ENTER, 0, Some("page")));
    }

    #[test]
    fn a_page_gets_all_of_its_own_keys() {
        let mut keys = keys();
        assert!(keys.press(ENTER, 10, Some("page")) && keys.press(38, 12, Some("page")));
        assert!(keys.press(ENTER, 10, Some("page")) && keys.press(ENTER, 50, Some("page")));
        assert!(keys.release(38, 60, Some("page")) && keys.release(ENTER, 61, Some("page")));
        assert!(keys.release(ENTER, 61, Some("page")), "a release that WebKit gave back");
    }
}
