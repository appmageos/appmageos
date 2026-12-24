//! One spare, hidden app WebView kept ready for the next app launch.
//!
//! A cold app open spent 0.5-1.1 s between the launch and the page starting to load:
//! the shell built a WebView and WebKit started a fresh web process for it. WebKitGTK
//! no longer pre-starts web processes (r243490, bug 196208), so the shell does it.
//!
//! The spare is a WebView that was never put in a window (so it cannot flash, take
//! focus, or appear in the dock or task switcher) and that has loaded a tiny page on
//! the app origin. That starts its web process and fills that process's memory cache
//! with the shared stylesheets and bootstrap modules. `create_window` takes it for the
//! next ordinary app window on the same origin, adds that window's scripts and handlers
//! to its still-empty content manager, and navigates it. Same-site navigation keeps the
//! already-running process. A replacement is prepared at idle a few seconds later.
//!
//! Isolation: every app window already shares the default web context and network
//! session; the spare uses the same, and is only handed to a URL on its own origin.
//! The Browser, Experience and layer-shell surfaces never take it.
//!
//! Memory: at most one spare; none when the machine has under 3 GiB of RAM or under
//! 768 MiB available; dropped when available memory falls below that while it waits.
//! `APPMAGE_SHELL_SPARE_VIEW=0` turns it off.

use gtk4::glib;
use gtk4::prelude::*;
use std::cell::{Cell, RefCell};
use std::time::Duration;
use webkit6::prelude::*;
use webkit6::{UserContentManager, WebView};

/// The origin app windows load from (DesktopAppRegistryService.resolveAppRoute).
pub const SPARE_ORIGIN: &str = "http://localhost:7070/";

const MIN_TOTAL_KB: u64 = 3 * 1024 * 1024;
const MIN_AVAILABLE_KB: u64 = 768 * 1024;
const WATCH_SECS: u32 = 30;

/// Shared resources every app page loads first (src/client/index.html). Stylesheets are
/// applied, modules are fetched and compiled without running (modulepreload).
const PREWARM_HTML: &str = r#"<!DOCTYPE html><html><head><meta charset="UTF-8"><title>spare</title>
<link rel="stylesheet" href="/assets/framework-base.css">
<link rel="stylesheet" href="/assets/framework-layout.css">
<link rel="stylesheet" href="/assets/styles.css">
<link rel="stylesheet" href="/assets/themes.css">
<link rel="stylesheet" href="/assets/matugen-themes.css">
<link rel="stylesheet" href="/assets/theme-ux.css">
<link rel="stylesheet" href="/assets/bootstrap-icons.css">
<link rel="preload" as="script" href="/vendor/purify.min.js">
<link rel="modulepreload" href="/core/ApplicationClient.js">
<link rel="modulepreload" href="/core/application-packages.generated.js">
<link rel="modulepreload" href="/core/ApplicationComponents.js">
</head><body></body></html>"#;

struct Spare {
    webview: WebView,
    content_manager: UserContentManager,
    crash_handler: Option<glib::SignalHandlerId>,
}

thread_local! {
    static SPARE: RefCell<Option<Spare>> = const { RefCell::new(None) };
    static SCHEDULED: Cell<bool> = const { Cell::new(false) };
    static WATCHING: Cell<bool> = const { Cell::new(false) };
}

/// Whether `url` may be given the spare: the same scheme, host and port it was warmed on.
pub fn matches_origin(url: &str) -> bool {
    url.starts_with(SPARE_ORIGIN)
}

/// (MemTotal, MemAvailable) in kB from /proc/meminfo text.
fn parse_meminfo(text: &str) -> (Option<u64>, Option<u64>) {
    let field = |name: &str| {
        text.lines()
            .find(|line| line.starts_with(name))
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|value| value.parse::<u64>().ok())
    };
    (field("MemTotal:"), field("MemAvailable:"))
}

/// A spare is worth its memory only on a machine with room for it.
fn memory_allows(total_kb: Option<u64>, available_kb: Option<u64>) -> bool {
    matches!((total_kb, available_kb), (Some(total), Some(available)) if total >= MIN_TOTAL_KB && available >= MIN_AVAILABLE_KB)
}

fn memory_ok() -> bool {
    let text = std::fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let (total, available) = parse_meminfo(&text);
    memory_allows(total, available)
}

fn enabled() -> bool {
    std::env::var("APPMAGE_SHELL_SPARE_VIEW").map(|v| v != "0").unwrap_or(true)
}

/// Prepare a spare after `delay_ms`, at idle. Does nothing when one exists or is coming.
pub fn schedule(delay_ms: u64) {
    if !enabled() || SCHEDULED.with(Cell::get) || SPARE.with(|s| s.borrow().is_some()) {
        return;
    }
    SCHEDULED.with(|s| s.set(true));
    glib::timeout_add_local_once(Duration::from_millis(delay_ms), || {
        glib::idle_add_local_once(|| {
            SCHEDULED.with(|s| s.set(false));
            prepare();
        });
    });
}

fn prepare() {
    if SPARE.with(|s| s.borrow().is_some()) {
        return;
    }
    if !memory_ok() {
        println!("[Gtk Shell] spare app view: skipped, not enough memory");
        return;
    }
    let content_manager = UserContentManager::new();
    let policies = crate::bridge::default_website_policies();
    let webview = WebView::builder()
        .user_content_manager(&content_manager)
        .website_policies(&policies)
        .build();
    // Settings only: the style sheet and signal handlers are added by create_window's
    // configure_app_webview when the spare is taken, so they are never doubled.
    crate::view_profile::apply(&webview, crate::view_profile::Profile::System);
    let crash_handler = webview.connect_web_process_terminated(|_, reason| {
        println!("[Gtk Shell] spare app view: web process ended ({:?}); preparing another later", reason);
        if let Some(spare) = SPARE.with(|s| s.borrow_mut().take()) {
            drop(spare);
        }
        schedule(10_000);
    });
    webview.load_html(PREWARM_HTML, Some(SPARE_ORIGIN));
    SPARE.with(|s| {
        *s.borrow_mut() = Some(Spare { webview, content_manager, crash_handler: Some(crash_handler) })
    });
    println!("[Gtk Shell] spare app view: prepared");
    watch_memory();
}

/// While a spare waits, give its memory back when the machine runs short.
fn watch_memory() {
    if WATCHING.with(Cell::get) {
        return;
    }
    WATCHING.with(|w| w.set(true));
    glib::timeout_add_seconds_local(WATCH_SECS, || {
        if SPARE.with(|s| s.borrow().is_none()) {
            WATCHING.with(|w| w.set(false));
            return glib::ControlFlow::Break;
        }
        if !memory_ok() {
            println!("[Gtk Shell] spare app view: dropped, memory is short");
            discard();
            WATCHING.with(|w| w.set(false));
            return glib::ControlFlow::Break;
        }
        glib::ControlFlow::Continue
    });
}

fn discard() {
    if let Some(mut spare) = SPARE.with(|s| s.borrow_mut().take()) {
        if let Some(id) = spare.crash_handler.take() {
            spare.webview.disconnect(id);
        }
        spare.webview.terminate_web_process();
    }
}

/// Take the spare for an app window, if there is one, and prepare its replacement.
/// The content manager is empty: the caller adds the window's scripts and handlers,
/// which apply from its navigation on.
pub fn take() -> Option<(WebView, UserContentManager)> {
    let mut spare = SPARE.with(|s| s.borrow_mut().take())?;
    if let Some(id) = spare.crash_handler.take() {
        spare.webview.disconnect(id);
    }
    println!("[Gtk Shell] spare app view: taken");
    schedule(3_000);
    Some((spare.webview, spare.content_manager))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_urls_on_the_warmed_origin_take_the_spare() {
        assert!(matches_origin("http://localhost:7070/settings?windowInstanceId=a"));
        assert!(matches_origin("http://localhost:7070/apps/org.appmage.Calculator/"));
        assert!(!matches_origin("http://localhost:70701/settings"));
        assert!(!matches_origin("http://127.0.0.1:7070/settings"));
        assert!(!matches_origin("https://example.org/"));
        assert!(!matches_origin("file:///usr/share/appmage/experience-host/index.html"));
    }

    #[test]
    fn meminfo_is_read_in_kilobytes() {
        let text = "MemTotal:        8030000 kB\nMemFree:  100 kB\nMemAvailable:    2048000 kB\n";
        assert_eq!(parse_meminfo(text), (Some(8_030_000), Some(2_048_000)));
        assert_eq!(parse_meminfo(""), (None, None));
    }

    #[test]
    fn no_spare_on_small_or_short_machines() {
        assert!(memory_allows(Some(8_000_000), Some(2_000_000)));
        assert!(!memory_allows(Some(2_000_000), Some(1_500_000)), "under 3 GiB of RAM");
        assert!(!memory_allows(Some(8_000_000), Some(500_000)), "under 768 MiB available");
        assert!(!memory_allows(None, Some(2_000_000)), "unreadable meminfo");
    }
}
