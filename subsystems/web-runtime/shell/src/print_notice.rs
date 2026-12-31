//! A print that failed says so. WebKit closes its dialog and tells only the program.
//!
//! The page that carries the shell's reports (the desktop, or the Browser in its own process) sends it on, and the
//! person sees a notification with what to do (system-ui-server, helpers/failed-print.js).

use gtk4::glib;
use gtk4::prelude::*;
use std::cell::RefCell;
use webkit6::prelude::*;
use webkit6::{PrintError, PrintOperation, WebView};

pub const EVENT: &str = "appmage-print-failed";

thread_local! {
    static WATCHED: RefCell<Vec<glib::WeakRef<WebView>>> = const { RefCell::new(Vec::new()) };
}

/// Why, as one of three words. WebKit's own message goes to the log only.
fn reason(error: &glib::Error) -> &'static str {
    match error.kind::<PrintError>() {
        Some(PrintError::PrinterNotFound) => "printer",
        Some(PrintError::InvalidPageRange) => "pages",
        _ => "other",
    }
}

/// One print of ours.
pub fn on(operation: &PrintOperation) {
    operation.connect_failed(|_, error| {
        eprintln!("[Gtk Shell] a print failed: {error}");
        crate::responsiveness::tell_reporter(EVENT, &serde_json::json!({ "reason": reason(error) }));
    });
}

/// Every print a page starts (`window.print()`). Safe to call twice for a view.
pub fn watch(view: &WebView) {
    let known = WATCHED.with(|list| {
        let mut list = list.borrow_mut();
        list.retain(|v| v.upgrade().is_some());
        let known = list.iter().any(|v| v.upgrade().as_ref() == Some(view));
        if !known {
            list.push(view.downgrade());
        }
        known
    });
    if !known {
        view.connect_print(|_, operation| {
            on(operation);
            false
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_reason_is_one_of_three_words() {
        assert_eq!(reason(&glib::Error::new(PrintError::PrinterNotFound, "x")), "printer");
        assert_eq!(reason(&glib::Error::new(PrintError::InvalidPageRange, "x")), "pages");
        assert_eq!(reason(&glib::Error::new(PrintError::General, "x")), "other");
        assert_eq!(reason(&glib::Error::new(gtk4::gio::IOErrorEnum::Failed, "x")), "other");
    }

    /// Every view gets it where it gets its profile, a tab where it keeps its menu key; the Browser's Print command makes its own operation.
    #[test]
    fn no_print_fails_in_silence() {
        let profile = include_str!("view_profile.rs");
        let keep = &profile[profile.find("pub fn keep_menu_key").unwrap()..];
        assert!(keep[..keep.find("\n}").unwrap()].contains("crate::print_notice::watch(webview)"));
        let browser = include_str!("browser.rs");
        assert_eq!(browser.matches("PrintOperation::new(").count(), browser.matches("crate::print_notice::on(&print_op)").count());
    }
}
