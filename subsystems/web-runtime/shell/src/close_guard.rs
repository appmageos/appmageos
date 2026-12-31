//! Closing a window never loses work: the native half of the shared guard (app-spec.md,
//! "Closing never loses work"; the page's half is core/UnsavedWorkGuard.js).
//!
//! Every close of an app window ends in GTK's close-request (Alt+F4, the dock, close all, the
//! Assistant, the page's own Close) or in `destroy_window`. Both come here first. The page is asked
//! through `__appmageConfirmClose`, which shows its Save / Don't Save / Cancel question; the window
//! goes only when it says yes. A page that does not answer is not allowed to lose work silently:
//! when it had said something is unsaved, the person is asked here instead.

use gtk4::prelude::*;
use gtk4::ApplicationWindow;
use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;
use webkit6::prelude::*;
use webkit6::WebView;

/// What to do next with a window somebody wants closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// Let it close.
    Close,
    /// Ask the page; the number names this question.
    AskPage(u64),
    /// Ask the person here: the page did not answer (`true`), or refused twice without asking.
    AskHere(u64, bool),
    /// A question is already open: bring the window forward.
    Show,
    /// Keep the window.
    Keep,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    Close,
    Keep,
    /// The page could not run the question.
    Failed,
}

#[derive(Debug, Default)]
pub struct State {
    unsaved: bool,
    approved: bool,
    asking: Option<u64>,
    question_open: bool,
    refused_silently: bool,
    last: u64,
}

impl State {
    pub fn requested(&mut self) -> Step {
        if self.approved {
            return Step::Close;
        }
        if self.asking.is_some() {
            return Step::Show;
        }
        Step::AskPage(self.ask(false))
    }

    /// The page shows its question: no time limit from here, a person is reading.
    pub fn question_opened(&mut self) {
        if self.asking.is_some() {
            self.question_open = true;
        }
    }

    pub fn answered(&mut self, question: u64, answer: Answer) -> Step {
        if self.asking != Some(question) {
            return Step::Keep; // an older question, or a page that is gone
        }
        let asked_person = self.question_open;
        self.asking = None;
        match answer {
            Answer::Close => self.approve(),
            Answer::Keep if asked_person => {
                self.refused_silently = false;
                Step::Keep
            }
            // An app may refuse once without a word (it is saving); a window nobody can close is not allowed.
            Answer::Keep if self.refused_silently => Step::AskHere(self.ask(true), false),
            Answer::Keep => {
                self.refused_silently = true;
                Step::Keep
            }
            Answer::Failed if self.unsaved => Step::AskHere(self.ask(true), true),
            Answer::Failed => self.approve(),
        }
    }

    /// The page had its time and neither answered nor showed a question.
    pub fn waited(&mut self, question: u64) -> Step {
        if self.asking != Some(question) || self.question_open {
            return Step::Keep;
        }
        self.answered(question, Answer::Failed)
    }

    /// How long a page may take to answer or to show its question.
    pub fn patience(&self) -> Duration {
        Duration::from_millis(if self.unsaved { 3000 } else { 1000 })
    }

    pub fn set_unsaved(&mut self, unsaved: bool) {
        self.unsaved = unsaved;
    }

    pub fn unsaved(&self) -> bool {
        self.unsaved
    }

    /// Another page is in the window now (a reload, a crash): nothing said before counts.
    pub fn page_gone(&mut self) {
        *self = State { last: self.last, ..State::default() };
    }

    /// One approval is for one close: a window that hides instead (tray) asks again next time.
    pub fn close_done(&mut self) {
        self.approved = false;
    }

    fn approve(&mut self) -> Step {
        self.approved = true;
        Step::Close
    }

    fn ask(&mut self, question_open: bool) -> u64 {
        self.last += 1;
        self.asking = Some(self.last);
        self.question_open = question_open;
        self.last
    }
}

struct Guard {
    window: gtk4::glib::WeakRef<ApplicationWindow>,
    webview: RefCell<gtk4::glib::WeakRef<WebView>>,
    state: RefCell<State>,
    /// What an approved close does; the window's own close unless `destroy` asked.
    action: RefCell<Option<Rc<dyn Fn()>>>,
}

thread_local! {
    static GUARDS: RefCell<Vec<Rc<Guard>>> = const { RefCell::new(Vec::new()) };
}

fn of(window: &ApplicationWindow) -> Option<Rc<Guard>> {
    GUARDS.with(|all| all.borrow().iter().find(|g| g.window.upgrade().as_ref() == Some(window)).cloned())
}

/// A window whose page has the window bridge: its closes are guarded from now on.
pub fn register(window: &ApplicationWindow) {
    if of(window).is_some() {
        return;
    }
    GUARDS.with(|all| {
        let mut all = all.borrow_mut();
        all.retain(|g| g.window.upgrade().is_some());
        all.push(Rc::new(Guard {
            window: window.downgrade(),
            webview: RefCell::new(gtk4::glib::WeakRef::new()),
            state: RefCell::new(State::default()),
            action: RefCell::new(None),
        }));
    });
}

/// The page that answers for this window.
pub fn watch_page(window: &ApplicationWindow, webview: &WebView) {
    let Some(guard) = of(window) else { return };
    guard.webview.replace(webview.downgrade());
    let on_load = Rc::downgrade(&guard);
    webview.connect_load_changed(move |_, event| {
        if event == webkit6::LoadEvent::Committed {
            if let Some(guard) = on_load.upgrade() {
                guard.state.borrow_mut().page_gone();
            }
        }
    });
    let on_crash = Rc::downgrade(&guard);
    webview.connect_web_process_terminated(move |_, _| {
        if let Some(guard) = on_crash.upgrade() {
            guard.state.borrow_mut().page_gone();
        }
    });
}

/// GTK asks to close: true lets it. False means the page (or the person) is being asked; the close
/// comes back by itself when they agree.
pub fn may_close(window: &ApplicationWindow) -> bool {
    let Some(guard) = of(window) else { return true };
    let step = guard.state.borrow_mut().requested();
    if step != Step::Close {
        if !matches!(step, Step::Show) {
            guard.action.replace(None);
        }
        run(&guard, step);
    }
    step == Step::Close
}

/// Removes a window for good (tray Quit, memory pressure): at once when nothing is unsaved,
/// otherwise `destroy` runs only after the question.
pub fn destroy(window: &ApplicationWindow, destroy: Rc<dyn Fn()>) {
    let guard = of(window).filter(|g| g.state.borrow().unsaved());
    let Some(guard) = guard else { return destroy() };
    let step = guard.state.borrow_mut().requested();
    guard.action.replace(Some(destroy));
    run(&guard, step);
}

/// The page closes its own window; `confirmed` when its guard already asked.
pub fn close_from_page(window: &ApplicationWindow, confirmed: bool) {
    match of(window) {
        Some(guard) if confirmed => {
            guard.action.replace(None);
            guard.state.borrow_mut().approve();
            finish(&guard);
        }
        _ => window.close(),
    }
}

pub fn set_unsaved(window: &ApplicationWindow, unsaved: bool) {
    if let Some(guard) = of(window) {
        guard.state.borrow_mut().set_unsaved(unsaved);
    }
}

pub fn question_opened(window: &ApplicationWindow) {
    if let Some(guard) = of(window) {
        guard.state.borrow_mut().question_opened();
    }
}

fn run(guard: &Rc<Guard>, step: Step) {
    match step {
        Step::Close => finish(guard),
        Step::Keep => {}
        Step::Show => {
            if let Some(window) = guard.window.upgrade() {
                window.present();
            }
        }
        Step::AskPage(question) => ask_page(guard, question),
        Step::AskHere(question, silent) => ask_here(guard, question, silent),
    }
}

fn finish(guard: &Rc<Guard>) {
    let action = guard.action.borrow_mut().take();
    match action {
        Some(action) => action(),
        None => {
            if let Some(window) = guard.window.upgrade() {
                window.close();
            }
        }
    }
    guard.state.borrow_mut().close_done();
}

fn settle(guard: &Rc<Guard>, step: impl FnOnce(&mut State) -> Step) {
    let step = step(&mut guard.state.borrow_mut());
    run(guard, step);
}

fn ask_page(guard: &Rc<Guard>, question: u64) {
    let Some(webview) = guard.webview.borrow().upgrade() else {
        // Not at once: GTK ignores a close made while it is still asking about this one.
        let guard = guard.clone();
        gtk4::glib::idle_add_local_once(move || settle(&guard, |s| s.answered(question, Answer::Failed)));
        return;
    };
    let answered = guard.clone();
    webview.call_async_javascript_function(
        "const ask = window.__appmageConfirmClose; return typeof ask !== 'function' || (await ask('close')) !== false;",
        None,
        None,
        None,
        None::<&gtk4::gio::Cancellable>,
        move |result| {
            let answer = match result {
                Ok(value) if value.to_boolean() => Answer::Close,
                Ok(_) => Answer::Keep,
                Err(_) => Answer::Failed,
            };
            settle(&answered, |s| s.answered(question, answer));
        },
    );
    let waiting = guard.clone();
    let patience = guard.state.borrow().patience();
    gtk4::glib::timeout_add_local_once(patience, move || settle(&waiting, |s| s.waited(question)));
}

struct Words {
    silent: &'static str,
    refused: &'static str,
    detail: &'static str,
    keep: &'static str,
    close: &'static str,
}

fn words() -> Words {
    let lang = std::env::var("LANG").unwrap_or_default();
    match lang.split('.').next().unwrap_or("").split('_').next().unwrap_or("") {
        "es" => Words {
            silent: "Esta ventana no responde y tiene cambios sin guardar",
            refused: "Esta ventana no quiere cerrarse",
            detail: "Si la cierras ahora, se perderá lo que no esté guardado.",
            keep: "Mantener abierta",
            close: "Cerrar de todos modos",
        },
        "ar" => Words {
            silent: "هذه النافذة لا تستجيب وفيها تغييرات غير محفوظة",
            refused: "هذه النافذة ترفض الإغلاق",
            detail: "إذا أغلقتها الآن فسيضيع كل ما لم يُحفظ.",
            keep: "إبقاؤها مفتوحة",
            close: "إغلاق على أي حال",
        },
        "hi" => Words {
            silent: "यह विंडो जवाब नहीं दे रही है और इसमें बिना सहेजे बदलाव हैं",
            refused: "यह विंडो बंद नहीं होना चाहती",
            detail: "अभी बंद करने पर जो सहेजा नहीं गया है वह खो जाएगा।",
            keep: "खुला रखें",
            close: "फिर भी बंद करें",
        },
        "ta" => Words {
            silent: "இந்தச் சாளரம் பதிலளிக்கவில்லை, இதில் சேமிக்காத மாற்றங்கள் உள்ளன",
            refused: "இந்தச் சாளரம் மூட மறுக்கிறது",
            detail: "இப்போது மூடினால் சேமிக்காதவை இழக்கப்படும்.",
            keep: "திறந்தே வைத்திரு",
            close: "எப்படியும் மூடு",
        },
        _ => Words {
            silent: "This window isn't responding and has unsaved changes",
            refused: "This window doesn't want to close",
            detail: "If you close it now, anything not saved will be lost.",
            keep: "Keep open",
            close: "Close anyway",
        },
    }
}

/// Only pressing "Close anyway" closes; Escape and a dialog that could not open keep the window.
fn ask_here(guard: &Rc<Guard>, question: u64, silent: bool) {
    let w = words();
    let dialog = gtk4::AlertDialog::builder()
        .modal(true)
        .message(if silent { w.silent } else { w.refused })
        .detail(w.detail)
        .buttons([w.keep, w.close])
        .cancel_button(0)
        .default_button(0)
        .build();
    let guard = guard.clone();
    let window = guard.window.upgrade();
    dialog.choose(window.as_ref(), None::<&gtk4::gio::Cancellable>, move |choice| {
        let answer = if matches!(choice, Ok(1)) { Answer::Close } else { Answer::Keep };
        settle(&guard, |s| s.answered(question, answer));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(state: &mut State) -> u64 {
        match state.requested() {
            Step::AskPage(question) => question,
            other => panic!("expected a question, got {other:?}"),
        }
    }

    #[test]
    fn a_window_closes_only_when_the_page_agrees() {
        let mut s = State::default();
        let q = asked(&mut s);
        assert_eq!(s.answered(q, Answer::Close), Step::Close);
        assert_eq!(s.requested(), Step::Close, "the approved close goes through");
        s.close_done();
        assert!(matches!(s.requested(), Step::AskPage(_)), "one approval is one close");
    }

    #[test]
    fn cancel_keeps_the_window_and_the_next_close_asks_again() {
        let mut s = State::default();
        s.set_unsaved(true);
        for _ in 0..3 {
            let q = asked(&mut s);
            s.question_opened();
            assert_eq!(s.answered(q, Answer::Keep), Step::Keep);
        }
    }

    #[test]
    fn a_second_close_while_asking_shows_the_window() {
        let mut s = State::default();
        let q = asked(&mut s);
        s.question_opened();
        assert_eq!(s.requested(), Step::Show);
        assert_eq!(s.waited(q), Step::Keep, "a person may take their time");
        assert_eq!(s.answered(q, Answer::Close), Step::Close);
    }

    #[test]
    fn a_silent_page_with_unsaved_work_is_never_closed_without_the_person() {
        let mut s = State::default();
        s.set_unsaved(true);
        let q = asked(&mut s);
        let Step::AskHere(here, true) = s.waited(q) else { panic!("the person is asked") };
        assert_eq!(s.answered(q, Answer::Close), Step::Keep, "the page's late answer is for an old question");
        assert_eq!(s.answered(here, Answer::Keep), Step::Keep);
        let q = asked(&mut s);
        let Step::AskHere(here, true) = s.answered(q, Answer::Failed) else { panic!("the person is asked") };
        assert_eq!(s.answered(here, Answer::Close), Step::Close);
    }

    #[test]
    fn a_silent_page_with_nothing_unsaved_closes() {
        let mut s = State::default();
        let q = asked(&mut s);
        assert_eq!(s.waited(q), Step::Close);
    }

    #[test]
    fn an_app_that_keeps_refusing_without_a_question_can_still_be_closed() {
        let mut s = State::default();
        let q = asked(&mut s);
        assert_eq!(s.answered(q, Answer::Keep), Step::Keep);
        let q = asked(&mut s);
        assert!(matches!(s.answered(q, Answer::Keep), Step::AskHere(_, false)));
    }

    #[test]
    fn a_new_page_starts_clean() {
        let mut s = State::default();
        s.set_unsaved(true);
        let q = asked(&mut s);
        s.page_gone();
        assert!(!s.unsaved());
        assert_eq!(s.answered(q, Answer::Close), Step::Keep);
    }

    /// Every close goes through the guard: nothing else lets a guarded window go.
    #[test]
    fn the_close_paths_ask_first() {
        let supervisor = include_str!("supervisor.rs");
        let teardown = &supervisor[supervisor.find("pub fn install_webview_close_teardown").unwrap()..];
        let asks = teardown.find("close_guard::may_close(win)").expect("the close request asks");
        assert!(asks < teardown.find("on_close()").unwrap(), "asked before anything is torn down");
        assert!(asks < teardown.find("prepareClose").unwrap());
        assert!(supervisor.contains("crate::close_guard::register(window)"));
        let desktop = include_str!("desktop.rs");
        let destroy = &desktop[desktop.find("\"destroy_window\" => {").unwrap()..];
        let destroy = &destroy[..destroy.find("\"experience_eval\"").unwrap()];
        assert!(destroy.contains("close_guard::destroy("));
        let browser = include_str!("browser.rs");
        assert!(!browser.contains("connect_close_request"), "the Browser ends its tabs after the guard, in on_close");
    }
}
