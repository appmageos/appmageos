//! Browser fullscreen: F11 (the window) and a page's own fullscreen (a video).
//!
//! As in Epiphany, the window's real state is the only truth: the tab strip and toolbar follow
//! `notify::fullscreened`, so any way out (Escape, Super+F, a window command, a tab switch)
//! brings them back. WebKit makes the window fullscreen for a page and restores it, and it
//! remembers whether F11 had already done so; the shell only reports what happened.
use gtk4::prelude::*;
use gtk4::{glib, ApplicationWindow, Widget};
use std::cell::{Cell, RefCell};
use std::rc::Rc;

pub struct BrowserFullscreen {
    window: glib::WeakRef<ApplicationWindow>,
    /// The tab whose page asked for fullscreen, until it leaves.
    page_tab: RefCell<Option<String>>,
    /// The last window state reported, so a page's own event is not sent twice.
    reported: Cell<bool>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum EscapeAction {
    /// A page is fullscreen: the key goes straight to WebKit, past the Browser's own shortcuts.
    Page,
    LeaveWindow,
    /// Not fullscreen: Escape is the toolbar's shortcut (it closes menus and find).
    Toolbar,
}

/// WebKit ends a page's fullscreen on Escape itself. Taking the key here would leave the window
/// and the page disagreeing, so only F11 fullscreen is ours to end.
pub fn escape_action(window_fullscreen: bool, page_fullscreen: bool) -> EscapeAction {
    match (window_fullscreen, page_fullscreen) {
        (_, true) => EscapeAction::Page,
        (true, false) => EscapeAction::LeaveWindow,
        (false, false) => EscapeAction::Toolbar,
    }
}

impl BrowserFullscreen {
    /// `on_change` hears every change of the window's state with the page's tab, if a page asked.
    pub fn install(
        window: &ApplicationWindow,
        header: &impl IsA<Widget>,
        on_change: impl Fn(bool, Option<String>) + 'static,
    ) -> Rc<Self> {
        let this = Rc::new(Self {
            window: window.downgrade(),
            page_tab: RefCell::new(None),
            reported: Cell::new(false),
        });
        let state = Rc::downgrade(&this);
        let header = header.upcast_ref::<Widget>().downgrade();
        window.connect_fullscreened_notify(move |window| {
            let active = window.is_fullscreen();
            if let Some(header) = header.upgrade() {
                header.set_visible(!active);
            }
            let Some(state) = state.upgrade() else { return };
            if state.reported.replace(active) == active {
                return;
            }
            let tab = state.page_tab.borrow().clone();
            if !active {
                state.page_tab.take();
            }
            on_change(active, tab);
        });
        this
    }

    pub fn is_active(&self) -> bool {
        self.window.upgrade().is_some_and(|window| window.is_fullscreen())
    }

    pub fn page_active(&self) -> bool {
        self.page_tab.borrow().is_some()
    }

    pub fn page_entered(&self, tab_id: &str) {
        self.page_tab.replace(Some(tab_id.to_string()));
    }

    pub fn page_left(&self, tab_id: &str) {
        let mut tab = self.page_tab.borrow_mut();
        if tab.as_deref() == Some(tab_id) {
            *tab = None;
        }
    }

    /// The page crashed or its tab closed. WebKit does not restore the window then, and Escape
    /// would go to a page that cannot answer.
    pub fn page_gone(&self, tab_id: &str) {
        if self.page_tab.borrow().as_deref() == Some(tab_id) {
            self.page_tab.take();
            self.leave();
        }
    }

    /// F11 and the menu command.
    pub fn toggle(&self) {
        let Some(window) = self.window.upgrade() else { return };
        if window.is_fullscreen() { window.unfullscreen() } else { window.fullscreen() }
    }

    /// Leaves fullscreen however it began; WebKit then ends the page's own fullscreen.
    pub fn leave(&self) {
        if let Some(window) = self.window.upgrade() {
            if window.is_fullscreen() {
                window.unfullscreen();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gtk4::{Box as GtkBox, Orientation};
    use webkit6::prelude::*;

    #[test]
    fn escape_is_the_pages_unless_only_f11_is_on() {
        assert_eq!(escape_action(true, false), EscapeAction::LeaveWindow);
        assert_eq!(escape_action(true, true), EscapeAction::Page);
        assert_eq!(escape_action(false, true), EscapeAction::Page);
        assert_eq!(escape_action(false, false), EscapeAction::Toolbar);
    }

    fn settle(ms: u64) {
        let done = Rc::new(Cell::new(false));
        let flag = done.clone();
        glib::timeout_add_local_once(std::time::Duration::from_millis(ms), move || flag.set(true));
        while !done.get() {
            glib::MainContext::default().iteration(true);
        }
    }

    fn run(view: &webkit6::WebView, script: &str) -> String {
        let out = Rc::new(RefCell::new(None));
        let slot = out.clone();
        view.evaluate_javascript(script, None, None, None::<&gtk4::gio::Cancellable>, move |r| {
            slot.replace(Some(r.map(|v| v.to_string()).unwrap_or_else(|e| e.to_string())));
        });
        while out.borrow().is_none() {
            glib::MainContext::default().iteration(true);
        }
        let value = out.borrow_mut().take();
        value.unwrap_or_default()
    }

    /// Needs a Wayland compositor: run inside Wayfire with APPMAGE_FULLSCREEN_PAGE set to a
    /// page with a <video> and APPMAGE_FULLSCREEN_SIZE to the output's logical size ("1536x864").
    #[test]
    #[ignore]
    fn live_video_f11_and_outside_exits() {
        let page = std::env::var("APPMAGE_FULLSCREEN_PAGE").expect("page");
        let size = std::env::var("APPMAGE_FULLSCREEN_SIZE").expect("size");
        gtk4::init().expect("gtk");
        let window: ApplicationWindow = ApplicationWindow::builder().build();
        window.set_decorated(false);
        window.set_default_size(1000, 700);
        crate::bridge::install_app_window_chrome(&window);
        let rows = GtkBox::new(Orientation::Vertical, 0);
        let header = GtkBox::new(Orientation::Horizontal, 0);
        header.set_size_request(-1, 90);
        let view = webkit6::WebView::new();
        view.set_vexpand(true);
        rows.append(&header);
        rows.append(&view);
        window.set_child(Some(&rows));
        let events = Rc::new(RefCell::new(Vec::new()));
        let log = events.clone();
        let fullscreen = BrowserFullscreen::install(&window, &header, move |on, tab| log.borrow_mut().push((on, tab)));
        let (enter, leave) = (fullscreen.clone(), fullscreen.clone());
        view.connect_enter_fullscreen(move |_| { enter.page_entered("t1"); false });
        view.connect_leave_fullscreen(move |_| { leave.page_left("t1"); false });
        view.load_uri(&page);
        window.present();
        settle(3000);

        let state = |label: &str, window_on: bool, page_on: bool| {
            settle(1500);
            let rect = run(&view, "(()=>{const r=document.querySelector('video').getBoundingClientRect();return [!!document.fullscreenElement,r.x,r.y,Math.round(r.width)+'x'+Math.round(r.height)].join()})()");
            eprintln!("{label}: window={} header={} page={rect}", window.is_fullscreen(), header.is_visible());
            assert_eq!(window.is_fullscreen(), window_on, "{label}");
            assert_eq!(header.is_visible(), !window_on, "{label}");
            assert_eq!(fullscreen.page_active(), page_on, "{label}");
            if page_on {
                assert_eq!(rect, format!("true,0,0,{size}"), "{label}: the video covers the output");
            } else {
                assert!(rect.starts_with("false"), "{label}");
            }
        };
        let enter_video = || run(&view, "document.querySelector('video').webkitEnterFullscreen();1");
        state("windowed", false, false);
        enter_video();
        state("video", true, true);
        run(&view, "document.exitFullscreen();1");
        state("video left", false, false);
        enter_video();
        state("video again", true, true);
        window.unfullscreen();
        state("left from outside", false, false);
        fullscreen.toggle();
        state("F11", true, false);
        enter_video();
        state("video inside F11", true, true);
        run(&view, "document.exitFullscreen();1");
        state("back to F11", true, false);
        fullscreen.leave();
        state("end", false, false);
        let gone = fullscreen.clone();
        view.connect_web_process_terminated(move |_, _| gone.page_gone("t1"));
        enter_video();
        state("video before crash", true, true);
        view.terminate_web_process();
        settle(1500);
        eprintln!("page crashed: window={} header={}", window.is_fullscreen(), header.is_visible());
        assert!(!window.is_fullscreen() && header.is_visible() && !fullscreen.page_active());
        assert_eq!(events.borrow().len(), 8, "one event per window change: {:?}", events.borrow());
    }
}
