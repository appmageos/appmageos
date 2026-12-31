use crate::browser_fullscreen::{escape_action, BrowserFullscreen, EscapeAction};
use crate::browser_profile::BrowserProfile;
use crate::network_notice::PageEnd;
use crate::tab_policy::{is_app_link, is_gateway_address, is_new_tab, tab_answer, LoadStart, TabAnswer};
use gtk4::prelude::*;
use gtk4::{ApplicationWindow, Box as GtkBox, Label, Orientation, Overlay, Stack};
use serde_json::Value;
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use webkit6::prelude::*;
use webkit6::{UserContentManager, WebView};

/// The private JavaScript world for the Browser's own scripts and message handlers in
/// content tabs; web pages run in the default world and cannot reach it.
const PAGE_WORLD: &str = "appmage-browser";

/// The Browser's speed switches (DNS prefetch, preconnect, prewarm) are on in every
/// process mode, the in-shell Browser included; set one to "0" to turn it off for comparison.
fn browser_switch(name: &str) -> bool {
    switch_enabled(std::env::var(name).ok().as_deref())
}

fn switch_enabled(value: Option<&str>) -> bool {
    value != Some("0")
}

fn hint_host(origin: &str, private: bool, active: bool) -> Option<String> {
    if private || !active || origin.len() > 270 {
        return None;
    }
    let url = url::Url::parse(origin).ok()?;
    if url.scheme() != "https" || url.origin().ascii_serialization() != origin {
        return None;
    }
    Some(url.host_str()?.to_owned())
}

// The stock rollback lacks the two optional 1.6 exports. Resolve them at
// call time, without a hard link dependency: a missing export is a no-op.
fn warm_browser_process(view: &WebView) {
    use nix::libc::{RTLD_DEFAULT, dlsym};
    // SAFETY: the candidate exports this exact C ABI. The view is live
    // on the GTK thread and WebKit stays loaded for the process lifetime.
    unsafe {
        let symbol = dlsym(RTLD_DEFAULT, c"webkit_web_view_appmage_prewarm".as_ptr());
        if !symbol.is_null() {
            let call: unsafe extern "C" fn(*mut webkit6::ffi::WebKitWebView) = std::mem::transmute(symbol);
            call(view.as_ptr());
        }
    }
}

fn hint_browser_origin(view: &WebView, host: &str, origin: &str) {
    use nix::libc::{RTLD_DEFAULT, dlsym};
    let Some(session) = view.network_session() else { return };
    if session.is_ephemeral() {
        return;
    }
    if browser_switch("APPMAGE_BROWSER_DNS") {
        session.prefetch_dns(host);
    }
    if !browser_switch("APPMAGE_BROWSER_PRECONNECT") {
        return;
    }
    let Ok(uri) = std::ffi::CString::new(origin) else { return };
    // SAFETY: the candidate's optional export copies the URI synchronously
    // while the WebView and CString are both alive on the GTK thread.
    unsafe {
        let symbol = dlsym(RTLD_DEFAULT, c"webkit_web_view_appmage_preconnect".as_ptr());
        if !symbol.is_null() {
            let call: unsafe extern "C" fn(*mut webkit6::ffi::WebKitWebView, *const std::ffi::c_char) =
                std::mem::transmute(symbol);
            call(view.as_ptr(), uri.as_ptr());
        }
    }
}

struct BrowserTab {
    popup_handler: gtk4::glib::SignalHandlerId,
    _id: String,
    webview: WebView,
    _url: String,
    _title: String,
    _is_incognito: bool,
    /// Tabs sharing one web process. A window.open() popup is created as a related
    /// view of its opener and runs in the opener's process, so it inherits the opener's group;
    /// every other tab is its own group. Closing a tab terminates its process only when no open
    /// tab is left in the group (an OAuth popup's window.close() blanked the opener before).
    process_group: String,
    /// Set just before the Browser itself ends this tab's web process (tab or window closed,
    /// discarded for memory). The tab's crash page must not load then: loading it started a
    /// fresh web process for a page nobody can see, one per closed tab, until the machine ran
    /// out of memory (test-laptop corpus run 2026-12-07: 30+ orphaned "Aw, snap" processes).
    stopped_by_browser: Rc<Cell<bool>>,
    retain_document: Rc<Cell<bool>>,
    /// Set while the Browser itself opens this tab's New Tab page (tab_policy.rs).
    own_page: Rc<Cell<bool>>,
    /// Set just before one of our error pages is loaded for a failed address.
    error_page_commit: Rc<Cell<bool>>,
    /// The navigator.language override script, replaced on a language change. Only this one is
    /// swapped: the tab's other scripts (TLS proceed, passwords, tab lifecycle) must stay.
    language_script: RefCell<webkit6::UserScript>,
}

/// Why to show the "This page stopped working" page when a tab's web process ends, or None when
/// the Browser ended it itself: nobody sees that tab any more, and loading a page into it would
/// start another web process.
fn page_end(reason: webkit6::WebProcessTerminationReason, stopped_by_browser: bool) -> Option<PageEnd> {
    if stopped_by_browser {
        return None;
    }
    Some(match reason {
        webkit6::WebProcessTerminationReason::ExceededMemoryLimit => PageEnd::Memory,
        _ => PageEnd::Crashed,
    })
}

/// Reloads every tab still showing a load-failed page for the address that failed.
/// `reload()` on the error page loads the failed address again in place (WebKit reloads the
/// unreachable URL of alternate content), so no history entry is added. Certificate pages are
/// kept: only the person decides there.
fn reload_failed_tabs(state: &BrowserState) {
    let waiting: Vec<(String, String)> = state
        .failed_loads
        .borrow()
        .iter()
        .filter(|(_, (_, reload))| *reload)
        .map(|(tab_id, (uri, _))| (tab_id.clone(), uri.clone()))
        .collect();
    let tabs = state.tabs.borrow();
    for (tab_id, uri) in waiting {
        match tabs.get(&tab_id) {
            Some(tab) if tab.webview.uri().as_deref() == Some(uri.as_str()) => tab.webview.reload(),
            _ => {
                state.failed_loads.borrow_mut().remove(&tab_id);
            }
        }
    }
}

struct BrowserState {
    recent_hints: RefCell<HashMap<String, std::time::Instant>>,
    profile: BrowserProfile,
    local_pages: crate::local_pages::LocalPages,
    tabs: RefCell<HashMap<String, BrowserTab>>,
    _active_tab_id: RefCell<Option<String>>,
    session: RefCell<Option<webkit6::NetworkSession>>,
    download_handler: RefCell<Option<gtk4::glib::SignalHandlerId>>,
    downloads_dir: RefCell<Option<std::path::PathBuf>>,
    is_dark_theme: Cell<bool>,
    current_language: RefCell<String>,
    // The connectivity signal and translated texts for the error pages, pushed by the
    // chrome (`set_network_notice`, BrowserNetworkNotice.js).
    network_notice: RefCell<crate::network_notice::NetworkNotice>,
    // Tabs showing an error page, by tab id: (failed address, reload on reconnect).
    // A load-failed page reloads once when the signal changes to available; a certificate page
    // never does. The entry goes when the tab commits a real page (`tab:load-recovered`).
    failed_loads: RefCell<HashMap<String, (String, bool)>>,
    // The theme's surface colour, sent by the chrome with `set_theme` (browser_background.rs):
    // the view background of our own pages from their first frame.
    theme_background: Cell<Option<crate::browser_background::Rgb>>,
    is_closing: Cell<bool>,
    // A single explicit WebContext, attached to every content WebView we
    // build via `.web_context(&state.web_context)`. Matches Epiphany's own
    // pattern (`ephy_embed_shell_get_web_context()`, one shared context
    // reused for every WebView it ever creates) -- confirmed by reading
    // Epiphany's `embed/ephy-embed-prefs.c` that this is exactly how it
    // wires `webkit_web_context_set_preferred_languages()` successfully.
    // Our own two prior attempts at that same API both called
    // `WebContext::default()` from wherever they happened to run, while
    // every WebView here was built with `.web_context()` never called at
    // all -- leaving it genuinely unverified whether those views end up
    // sharing that "default" context in this WebKitGTK generation, or a
    // private one of their own. Storing and explicitly attaching one
    // instance removes that ambiguity entirely rather than relying on an
    // implicit fallback.
    web_context: webkit6::WebContext,
    // One shared WebKitSettings for every content tab, matching Epiphany's
    // `ephy_embed_prefs_get_settings()` (a single `g_once`-built Settings
    // object attached to every WebView it creates). Previously every tab
    // got its own private Settings object (WebKit's default when a
    // WebView's `.settings()` builder call is never made) and the same
    // handful of properties (hardware acceleration, WebGL, page cache,
    // etc.) were reapplied individually per tab -- functionally
    // equivalent today, but the wrong shape for anything meant to be
    // live-configurable later (a font-size or "disable JavaScript" toggle
    // would need to walk every open tab instead of just setting one
    // shared object).
    settings: webkit6::Settings,
    // Settings-page-configurable, applied to whichever session(s) already
    // exist when changed and consulted by window_session/the
    // ephemeral-session branch for any created afterward. Defaults to
    // enabled, matching Epiphany's own default.
    itp_enabled: Cell<bool>,
    /// Whether the person wants spell check; the language decides if there is one.
    spelling: Cell<bool>,
    // The status readout overlays the page, outside the measured header.
    link_status_label: Label,
    // Permission/script-dialog requests wait here for a chrome-side answer.
    // Keyed globally (not per-tab) by request_id since the chrome WebView's
    // "browser" message handler is the only bridge JS in the chrome content
    // can actually reach -- each tab's own content_cm handlers aren't
    // addressable from there, unlike this shared top-level action dispatch.
    pending_permissions: RefCell<HashMap<String, webkit6::PermissionRequest>>,
    pending_resubmission: RefCell<Option<(String, String, webkit6::PolicyDecision)>>,
    pending_script_dialogs: RefCell<HashMap<String, webkit6::ScriptDialog>>,
    pending_file_choosers: RefCell<HashMap<String, webkit6::FileChooserRequest>>,
    pending_auth_requests: RefCell<HashMap<String, webkit6::AuthenticationRequest>>,
    pending_permission_queries: RefCell<HashMap<String, webkit6::PermissionStateQuery>>,
}

thread_local! {
    // A single cookie database writer per persistent profile in this process. The
    // session is kept for the process lifetime, so a window opened after the last one closed
    // starts with warm memory caches, connections and DNS. Only the profile-removal path
    // (`release_profile` -> release_profile_session) drops it.
    static PROFILE_SESSIONS: RefCell<HashMap<std::path::PathBuf, webkit6::NetworkSession>> =
        RefCell::new(HashMap::new());
}

/// Removes `key` from the pool unless `in_use` says something besides the pool holds it.
/// Returns false when it is still in use (the caller reports the profile as busy).
fn release_unused<K: std::hash::Hash + Eq, V>(pool: &mut HashMap<K, V>, key: &K, in_use: impl Fn(&V) -> bool) -> bool {
    if pool.get(key).is_some_and(in_use) {
        return false;
    }
    pool.remove(key);
    true
}

/// Profile removal (development.md, "Wait for WebKit to release profile files"): drops this
/// process's pooled session for the profile once no window or view holds it, so WebKit can close
/// the profile's files. False while a window of the profile is still open.
fn release_profile_session(data_dir: &std::path::Path) -> bool {
    PROFILE_SESSIONS.with(|pool| {
        release_unused(&mut pool.borrow_mut(), &data_dir.to_path_buf(), |session| session.ref_count() > 1)
    })
}

fn window_session(state: &Rc<BrowserState>, chrome: &WebView) -> webkit6::NetworkSession {
    if let Some(existing) = state.session.borrow().as_ref() {
        return existing.clone();
    }
    let session = if state.profile.private {
        webkit6::NetworkSession::new_ephemeral()
    } else {
        let path = state.profile.data_dir(&gtk4::glib::user_data_dir()).expect("normal profile");
        PROFILE_SESSIONS.with(|pool| {
            let mut pool = pool.borrow_mut();
            if let Some(session) = pool.get(&path) {
                return session.clone();
            }
            let cache = state.profile.data_dir(&gtk4::glib::user_cache_dir()).expect("normal profile");
            let session = persistent_session(&path, &cache);
            pool.insert(path, session.clone());
            session
        })
    };
    if let Some(manager) = session.website_data_manager() {
        manager.set_favicons_enabled(true);
    }
    session.set_itp_enabled(state.itp_enabled.get());
    state.download_handler.replace(Some(wire_download_manager(&session, chrome, state)));
    state.session.replace(Some(session.clone()));
    session
}

/// The HTTP disk cache, HSTS and Cache Storage go to the cache tier
/// (`$XDG_CACHE_HOME/appmage/browser[/profiles/<id>]`): persistent, No_COW, size-trimmed and under
/// the slow-device write policy, and inside the encrypted home for LUKS accounts (the resolver sets
/// XDG_CACHE_HOME). Until 0.3 the cache shared the profile's data directory. The old copy there
/// (`WebKitCache`, `CacheStorage`) is removed once, off the UI thread.
fn persistent_session(data_dir: &std::path::Path, cache_dir: &std::path::Path) -> webkit6::NetworkSession {
    for dir in [data_dir, cache_dir] {
        if let Err(err) = std::fs::create_dir_all(dir) {
            eprintln!("[Browser] Failed to create browser directory {:?}: {err}", dir);
        }
    }
    if data_dir != cache_dir {
        let stale: Vec<_> = ["WebKitCache", "CacheStorage"]
            .iter()
            .map(|name| data_dir.join(name))
            .filter(|path| path.is_dir())
            .collect();
        if !stale.is_empty() {
            std::thread::spawn(move || {
                for path in stale {
                    let _ = std::fs::remove_dir_all(path);
                }
            });
        }
    }

    let data_dir_str = data_dir.to_string_lossy().to_string();
    let cache_dir_str = cache_dir.to_string_lossy().to_string();
    let session = webkit6::NetworkSession::new(Some(&data_dir_str), Some(&cache_dir_str));

    if let Some(cookie_manager) = session.cookie_manager() {
        let cookie_path = data_dir.join("cookies.sqlite");
        cookie_manager.set_persistent_storage(
            &cookie_path.to_string_lossy(),
            webkit6::CookiePersistentStorage::Sqlite,
        );
    } else {
        eprintln!("[Browser] Normal NetworkSession has no CookieManager; cookies will not persist.");
    }

    session
}

fn wire_download_manager(
    session: &webkit6::NetworkSession,
    chrome_wv: &WebView,
    state: &Rc<BrowserState>,
) -> gtk4::glib::SignalHandlerId {
    let owner = Rc::downgrade(state);
    let profile = state.profile.shared_key();
    crate::browser_downloads::watch_from(chrome_wv, profile.clone());
    let chrome = chrome_wv.downgrade();
    session.connect_download_started(move |session, download| {
        let Some(state) = owner.upgrade() else { return };
        let Some(source) = download.web_view() else { return };
        if !state.tabs.borrow().values().any(|tab| tab.webview == source) {
            return;
        }
        if download.request().and_then(|request| request.uri()).is_some_and(|uri| is_gateway_address(&uri)) {
            download.cancel();
            return;
        }
        let dir = state.downloads_dir.borrow().clone().unwrap_or_else(crate::browser_downloads::default_dir);
        let chrome = chrome.clone();
        let window_profile = profile.clone();
        crate::browser_downloads::track(download, session, dir, profile.clone(), "Browser", move |status| {
            // Its window may be closed while the file is still being saved (B-DL-7).
            let window = chrome.upgrade().filter(|view| view.root().is_some()).or_else(|| crate::browser_downloads::open_window(window_profile.as_deref()));
            let Some(window) = window else { return false };
            dispatch_browser_event(&window, "download:progress", status);
            true
        });
    })
}

/// Whether a WebKit site-data record named `name` holds data of `origin` (B-CLEAR-1). WebKit
/// names a record by the site's registrable domain (`example.com` for `https://www.example.com:8443`),
/// or by the bare host for `localhost` and IP addresses; never with a scheme or port.
fn website_data_belongs_to(origin: &str, name: &str) -> bool {
    let Ok(url) = url::Url::parse(origin) else { return false };
    let Some(host) = url.host_str() else { return false };
    let host = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    let name = name.trim().to_ascii_lowercase();
    !name.is_empty() && (host == name || host.ends_with(&format!(".{name}")))
}

/// Whether a page at `source` may have the Browser open `target` in a new tab or window
/// (B-SEC-2). A page cannot navigate its own tab to these either; WebKit refuses that itself.
fn page_may_open_in_new_tab(source: &str, target: &str) -> bool {
    if is_gateway_address(target) {
        return false;
    }
    let scheme = |url: &str| url.trim_start().split(':').next().unwrap_or_default().to_ascii_lowercase();
    match scheme(target).as_str() {
        "data" | "javascript" | "vbscript" => false,
        "file" => scheme(source) == "file",
        _ => true,
    }
}

/// Tells the Browser's own page that the person used a link of another app (BrowserAppLinks.js).
fn report_app_link(chrome: Option<&WebView>, tab_id: &str, uri: &str, gesture: bool) {
    let Some(chrome) = chrome.filter(|_| gesture) else {
        eprintln!("[Browser] a page tried to open another app by itself; ignored");
        return;
    };
    dispatch_browser_event(chrome, "tab:app-link", serde_json::json!({ "tabId": tab_id, "url": uri }));
}

/// Who started a navigation, for tab_policy.rs. `own_page`: the Browser announced its New Tab page.
/// `on_error_page`: the tab shows one of our error pages, whose "Back to safety" is our own link.
fn load_start(own_page: bool, kind: webkit6::NavigationType, redirect: bool, on_error_page: bool) -> LoadStart {
    match kind {
        _ if redirect => LoadStart::Page,
        webkit6::NavigationType::BackForward | webkit6::NavigationType::Reload => LoadStart::History,
        webkit6::NavigationType::LinkClicked if on_error_page => LoadStart::ErrorPageLink,
        _ if own_page => LoadStart::Browser,
        _ => LoadStart::Page,
    }
}

/// Explicitly restores GTK/Wayland input focus to the active tab's content
/// WebView and presents the browser window itself. WebKit's own modal
/// keyboard-exclusive overlay (system_overlay, used for the permission/
/// script-dialog/file-chooser prompts) releases its own grab correctly on
/// close (KeyboardMode::None + cleared input region, in desktop.rs), but
/// confirmed live 2026-08-26 ("once alert pops up, i am not able to click
/// in the page again even after it disappears") that releasing an
/// exclusive keyboard grab does not by itself hand focus back to whichever
/// window/widget had it before the grab -- it can leave nothing focused at
/// all. Called right after any respond_permission/respond_script_dialog/
/// respond_file_chooser action, since those are exactly the moments a
/// keyboard-exclusive prompt has just closed.
fn refocus_active_tab(state: &BrowserState, window: &ApplicationWindow) {
    window.present();
    if let Some(tab_id) = state._active_tab_id.borrow().as_ref() {
        if let Some(tab) = state.tabs.borrow().get(tab_id) {
            tab.webview.grab_focus();
        }
    }
}

/// Minimal dependency-free base64 (standard alphabet, padded) encoder, used
/// only to turn a small favicon PNG into a `data:` URL for the chrome
/// WebView. Avoids pulling in an extra crate for one small conversion.
fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        let n = ((b0 as u32) << 16) | ((b1 as u32) << 8) | (b2 as u32);
        out.push(ALPHABET[((n >> 18) & 0x3f) as usize] as char);
        out.push(ALPHABET[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 { ALPHABET[((n >> 6) & 0x3f) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { ALPHABET[(n & 0x3f) as usize] as char } else { '=' });
    }
    out
}

/// High-frequency, per-tab events where only the *latest* value matters --
/// safe to coalesce (see `dispatch_browser_event` below). Anything not in
/// this list (acks, one-shot signals like `browser:context-menu` or
/// `browser:new-tab-request`) must never be merged or dropped, so it always
/// dispatches immediately, unbatched, exactly as before.
const COALESCED_EVENTS: &[&str] = &[
    "tab:progress", "tab:loading", "tab:title", "tab:url",
    "tab:media", "tab:capture", "tab:favicon", "tab:discarded",
    "tab:link-hover",
];

// One short batch per chrome window. A newer value moves to the end:
// loading(true), url, loading(false) must flush as url, loading(false).
fn queue_latest<T>(batch: &mut Vec<(String, T)>, key: String, value: T) {
    if let Some(previous) = batch.iter().position(|(queued, _)| queued == &key) {
        batch.remove(previous);
    }
    batch.push((key, value));
}

#[cfg(test)]
#[test]
fn browser_batch_keeps_order_of_last_occurrence_across_tabs() {
    let mut batch = Vec::new();
    for (key, value) in [
        ("loading:a", 1), ("url:a", 2), ("loading:b", 3),
        ("url:a", 4), ("loading:a", 5), ("url:b", 6),
    ] {
        queue_latest(&mut batch, key.into(), value);
    }
    assert_eq!(batch.into_iter().map(|(_, n)| n).collect::<Vec<_>>(), [3, 4, 5, 6]);
}

type PendingTabBatch = Vec<(String, (WebView, String, Value))>;

thread_local! {
    static PENDING_TAB_EVENTS: RefCell<HashMap<usize, PendingTabBatch>> =
        RefCell::new(HashMap::new());
}

/// Every native WebKit signal handler in this file (title/url/favicon/
/// progress/media/capture-state/etc.) calls this once per property change,
/// each historically triggering its own immediate `evaluate_javascript`
/// round-trip into the chrome WebView with no batching.
/// `estimated-load-progress` in particular can fire many times per
/// navigation. For the high-frequency, "only the latest value matters"
/// subset in `COALESCED_EVENTS`, this now merges same (event, tab) updates
/// and flushes at most once per ~16ms (one animation frame) as a single
/// batched script, instead of one IPC round-trip per property change.
/// Everything else keeps the original immediate, unbatched behavior.
fn dispatch_browser_event(chrome: &WebView, event: &str, detail: Value) {
    if !COALESCED_EVENTS.contains(&event) {
        dispatch_browser_event_now(chrome, &[(event.to_string(), detail)]);
        return;
    }

    let tab_id = detail.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
    let key = format!("{event}:{tab_id}");
    let chrome_ptr = chrome.as_ptr() as usize;

    let should_schedule = PENDING_TAB_EVENTS.with(|pending| {
        let mut pending = pending.borrow_mut();
        let per_chrome = pending.entry(chrome_ptr).or_default();
        let was_empty = per_chrome.is_empty();
        queue_latest(per_chrome, key, (chrome.clone(), event.to_string(), detail));
        was_empty
    });

    if should_schedule {
        gtk4::glib::source::timeout_add_local_once(std::time::Duration::from_millis(16), move || {
            flush_pending_tab_events(chrome_ptr);
        });
    }
}

fn flush_pending_tab_events(chrome_ptr: usize) {
    let entries: Vec<(WebView, String, Value)> = PENDING_TAB_EVENTS.with(|pending| {
        pending
            .borrow_mut()
            .remove(&chrome_ptr)
            .map(|by_key| by_key.into_iter().map(|(_, entry)| entry).collect())
            .unwrap_or_default()
    });
    let Some((chrome, _, _)) = entries.first() else { return };
    let chrome = chrome.clone();
    let batch: Vec<(String, Value)> = entries.into_iter().map(|(_, event, detail)| (event, detail)).collect();
    dispatch_browser_event_now(&chrome, &batch);
}

/// What `navigator.language` and `navigator.languages` say in every frame of a tab.
fn language_script(language: &str) -> String {
    let language = crate::page_text::js(language);
    format!(
        r#"(() => {{
  try {{
    const lang = {language};
    const languages = [...new Set([lang, lang.split("-")[0], "en-US", "en"])];
    Object.defineProperty(navigator, 'language', {{ get: () => lang, configurable: true }});
    Object.defineProperty(navigator, 'languages', {{ get: () => languages, configurable: true }});
  }} catch (e) {{}}
}})();"#
    )
}

fn dispatch_browser_event_now(chrome: &WebView, events: &[(String, Value)]) {
    let mut script = String::new();
    for (event, detail) in events {
        let event_json = crate::page_text::js(event);
        let detail_json = crate::page_text::js(detail);
        script.push_str(&format!(
            "window.dispatchEvent(new CustomEvent({event_json}, {{ detail: {detail_json} }}));"
        ));
    }
    if script.is_empty() { return; }
    chrome.evaluate_javascript(
        &script,
        None,
        None,
        None::<&gtk4::gio::Cancellable>,
        |result| {
            // Kept permanently, not diagnostic-only: this previously
            // discarded every evaluation error silently, which made batched
            // chrome-event dispatch failures invisible.
            if let Err(e) = result {
                eprintln!("[Browser] chrome evaluate_javascript error: {e}");
            }
        },
    );
}

/// Stops a closed tab. Its web process is terminated only when `process_shared` is false: a
/// popup and its opener share one process, and terminating it would blank the other.
fn terminate_tab(tab: BrowserTab, process_shared: bool) {
    tab.webview.disconnect(tab.popup_handler);
    tab.stopped_by_browser.set(true);
    tab.webview.set_is_muted(true);
    tab.webview
        .set_camera_capture_state(webkit6::MediaCaptureState::None);
    tab.webview
        .set_microphone_capture_state(webkit6::MediaCaptureState::None);
    tab.webview
        .set_display_capture_state(webkit6::MediaCaptureState::None);
    tab.webview.stop_loading();
    if !process_shared {
        tab.webview.terminate_web_process();
    }
}

/// Whether an open tab still runs in this closed tab's web process.
fn process_still_used(state: &BrowserState, tab: &BrowserTab) -> bool {
    state
        .tabs
        .borrow()
        .values()
        .any(|other| other.process_group == tab.process_group)
}

fn take_resubmission<T>(
    pending: &mut Option<(String, String, T)>,
    request: &str,
    tab: &str,
) -> Option<T> {
    if matches!(pending, Some((key, owner, _)) if key == request && owner == tab) {
        return pending.take().map(|(_, _, decision)| decision);
    }
    None
}

fn cancel_resubmission(state: &BrowserState) {
    if let Some((_, _, decision)) = state.pending_resubmission.take() {
        decision.ignore();
    }
}

fn terminate_browser_tabs(state: &BrowserState) {
    if state.is_closing.replace(true) {
        return;
    }
    cancel_resubmission(state);
    *state._active_tab_id.borrow_mut() = None;
    let tab_count = state.tabs.borrow().len();
    println!("[Gtk Shell] Browser close: terminating {tab_count} content WebView(s).");
    // A retained chrome callback can keep the stack alive past window close.
    // Its children hold their NetworkSession even after process termination.
    // Release the map borrow before GTK fires any removal notifications.
    for (_, tab) in state.tabs.take() {
        if let Some(stack) = tab.webview.parent().and_downcast::<Stack>() {
            stack.remove(&tab.webview);
        }
        terminate_tab(tab, false);
    }
    release_idle_session(state);
}

fn release_idle_session(state: &BrowserState) {
    if !state.tabs.borrow().is_empty() {
        return;
    }
    // No page can answer these requests now. Take the maps before calling
    // WebKit so synchronous callbacks cannot re-enter a borrowed map.
    for request in state.pending_permissions.take().into_values() {
        request.deny();
    }
    for dialog in state.pending_script_dialogs.take().into_values() {
        dialog.close();
    }
    for request in state.pending_file_choosers.take().into_values() {
        request.cancel();
    }
    for request in state.pending_auth_requests.take().into_values() {
        request.cancel();
    }
    for query in state.pending_permission_queries.take().into_values() {
        query.finish(webkit6::PermissionState::Denied);
    }
    // Discarding the last loaded private tab must not erase window cookies.
    if !state.tabs.borrow().is_empty() || (state.profile.private && !state.is_closing.get()) {
        return;
    }
    if let (Some(session), Some(handler)) = (state.session.take(), state.download_handler.take()) {
        session.disconnect(handler);
    }
}

/// Paints the view background a load of `uri` needs before its first frame: the theme surface for
/// our own pages (New Tab, error pages), the white canvas for web pages (browser_background.rs).
fn paint_page_background(state: &BrowserState, webview: &WebView, uri: &str, error_page: bool) {
    use crate::browser_background::{background_for, theme_surface};
    let theme = theme_surface(state.theme_background.get(), state.is_dark_theme.get());
    let color = background_for(uri, error_page, theme);
    webview.set_background_color(&gtk4::gdk::RGBA::builder().red(color.0).green(color.1).blue(color.2).alpha(1.0).build());
}

/// After a theme change: our pages that are showing take the new surface colour at once.
fn repaint_browser_pages(state: &BrowserState) {
    let views: Vec<(String, WebView)> = state.tabs.borrow().iter().map(|(id, tab)| (id.clone(), tab.webview.clone())).collect();
    for (id, view) in views {
        let uri = view.uri().map(|u| u.to_string()).unwrap_or_default();
        let error_page = state.failed_loads.borrow().get(&id).is_some_and(|(failed, _)| *failed == uri);
        if error_page || crate::browser_background::is_browser_page(&uri) {
            paint_page_background(state, &view, &uri, error_page);
        }
    }
}

/// Opens an address the Browser itself chose (typed, restored, a bookmark, a new tab) in a tab:
/// the only way browser.rs starts a load. The New Tab page is announced to the navigation policy;
/// any other address of the gateway shows the "can't open in a tab" page instead (tab_policy.rs).
fn open_in_tab(state: &BrowserState, chrome: &WebView, tab_id: &str, view: &WebView, own_page: &Cell<bool>, error_page_commit: &Cell<bool>, address: &str) {
    let new_tab = state.profile.new_tab_url();
    let blank = matches!(address, "" | "about:newtab" | "about:blank");
    let address = if blank { new_tab.as_str() } else { address };
    let ours = is_new_tab(address, &new_tab);
    if !ours && is_gateway_address(address) {
        show_reserved_page(state, chrome, tab_id, view, error_page_commit, address);
        return;
    }
    own_page.set(ours);
    state.local_pages.chosen.replace(Some(address.to_string()));
    view.load_uri(address);
}

/// Puts the filter for pages from files (local_pages.rs) on this window's tabs, then runs `done`.
fn refresh_local_pages(state: &Rc<BrowserState>, done: impl FnOnce(&BrowserState) + 'static) {
    let weak = Rc::downgrade(state);
    state.local_pages.compile(move |compiled| {
        let Some(state) = weak.upgrade() else { return };
        let tabs: Vec<_> = state.tabs.borrow().values().filter_map(|tab| tab.webview.user_content_manager()).collect();
        state.local_pages.apply(compiled, &tabs);
        done(&state);
    });
}

/// Asks the person whether the file shown in this tab may load content from the web.
fn ask_for_web_content(state: &BrowserState, chrome: &WebView, tab_id: &str, uri: &str, hosts: &[String]) {
    let Some(request_id) = state.local_pages.ask(tab_id, uri) else { return };
    dispatch_browser_event(chrome, "tab:permission-request", serde_json::json!({
        "tabId": tab_id, "requestId": request_id, "kind": "web-content",
        "origin": crate::local_pages::page_of(uri), "hosts": hosts
    }));
}

/// The page for an address that belongs to the system. Its content has no address of its own, so it
/// is never part of the system origin; the address bar and Back keep the address that was asked for.
fn show_reserved_page(state: &BrowserState, chrome: &WebView, tab_id: &str, view: &WebView, error_page_commit: &Cell<bool>, address: &str) {
    let html = crate::network_notice::reserved_page(&state.network_notice.borrow(), address, &state.profile.new_tab_url());
    state.failed_loads.borrow_mut().insert(tab_id.to_string(), (address.to_string(), false));
    error_page_commit.set(true);
    paint_page_background(state, view, address, true);
    view.load_alternate_html(&html, address, Some("about:blank"));
    dispatch_browser_event(chrome, "tab:load-error", serde_json::json!({ "tabId": tab_id, "url": address, "cause": crate::network_notice::Cause::Reserved.as_str() }));
}

fn create_content_tab(
    state_clone: &Rc<BrowserState>,
    chrome_wv_clone: &WebView,
    tab_stack_clone: &Stack,
    browser_window_clone: &ApplicationWindow,
    fullscreen: &Rc<BrowserFullscreen>,
    tab_id: String,
    raw_url: String,
    is_incognito: bool,
    activate: bool,
    related_view: Option<&WebView>,
) -> WebView {

                let content_cm = UserContentManager::new();
                // Never a session token here: a tab shows websites. The New Tab page needs none (it
                // skips the ApplicationClient bootstrap, index.html).
                let own_page: Rc<Cell<bool>> = Rc::new(Cell::new(false));

                // Chrome/Firefox let a user click through a bad-certificate
                // warning ("Advanced" -> "Proceed anyway"); WebKitGTK gives
                // no such UI itself -- confirmed live 2026-08-26 that a TLS
                // error was falling through to the generic "can't reach"
                // error page (Retry only, no bypass option at all). This
                // per-tab pending-certificate slot plus the "tls_bypass"
                // script message handler below implement the same click-
                // through flow: the interstitial (rendered in
                // connect_load_failed_with_tls_errors) posts here on
                // "Proceed anyway", and this trusts the certificate for that
                // host on the tab's own NetworkSession before reloading.
                // (uri, certificate, nonce): the interstitial's Proceed button carries the nonce,
                // so only that page's button -- relayed from the private world -- trusts the cert.
                let pending_tls_bypass: Rc<RefCell<Option<(String, gtk4::gio::TlsCertificate, String)>>> = Rc::new(RefCell::new(None));
                // Set just before an error page is loaded for a failed address, so the
                // next commit is known to be that page and not the real one.
                let error_page_commit: Rc<Cell<bool>> = Rc::new(Cell::new(false));
                // Every Browser message handler and helper lives in a private script
                // world (as Epiphany does with its guid world): pages see no
                // window.webkit.messageHandlers and no AppMage globals -- the classic marks of an
                // embedded webview, which sign-in providers refuse.
                let _ = content_cm.register_script_message_handler("tls_bypass", Some(PAGE_WORLD));
                content_cm.add_script(&webkit6::UserScript::for_world(
                    r##"document.addEventListener("click", (event) => {
                        if (!event.isTrusted) return;
                        const button = event.target && event.target.closest && event.target.closest("#appmage-tls-proceed");
                        if (button) window.webkit.messageHandlers.tls_bypass.postMessage(String(button.dataset.nonce || ""));
                    }, true);"##,
                    webkit6::UserContentInjectedFrames::TopFrame,
                    webkit6::UserScriptInjectionTime::End,
                    PAGE_WORLD,
                    &[],
                    &[],
                ));
                // The offline page's "Open Wi-Fi settings" (network_notice.rs): relayed from the
                // private world to the chrome, which runs the availability resolver's action.
                let _ = content_cm.register_script_message_handler("network_action", Some(PAGE_WORLD));
                content_cm.add_script(&webkit6::UserScript::for_world(
                    r##"document.addEventListener("click", (event) => {
                        const button = event.target && event.target.closest && event.target.closest("#appmage-error-wifi");
                        if (button) window.webkit.messageHandlers.network_action.postMessage("wifi-settings");
                    }, true);"##,
                    webkit6::UserContentInjectedFrames::TopFrame,
                    webkit6::UserScriptInjectionTime::End,
                    PAGE_WORLD,
                    &[],
                    &[],
                ));

                state_clone.local_pages.attach(&content_cm);
                {
                    let (state, chrome, tab) = (Rc::downgrade(state_clone), chrome_wv_clone.downgrade(), tab_id.clone());
                    content_cm.connect_script_message_received(Some("web_content"), move |_, message| {
                        let (Some(state), Some(chrome)) = (state.upgrade(), chrome.upgrade()) else { return };
                        let Some(uri) = state.tabs.borrow().get(&tab).and_then(|tab| tab.webview.uri()) else { return };
                        let hosts: Vec<String> = serde_json::from_str(&message.to_string()).unwrap_or_default();
                        ask_for_web_content(&state, &chrome, &tab, &uri, &hosts);
                    });
                }
                let _ = content_cm.register_script_message_handler("web_content", Some(PAGE_WORLD));
                content_cm.add_script(&webkit6::UserScript::for_world(
                    crate::local_pages::REMOTE_CONTENT_SCRIPT,
                    webkit6::UserContentInjectedFrames::TopFrame,
                    webkit6::UserScriptInjectionTime::End,
                    PAGE_WORLD,
                    &[],
                    &[],
                ));

                let lang = state_clone.current_language.borrow().clone();
                let override_js = language_script(&lang);
                let user_script = webkit6::UserScript::new(
                    &override_js,
                    webkit6::UserContentInjectedFrames::AllFrames,
                    webkit6::UserScriptInjectionTime::Start,
                    &[],
                    &[],
                );
                content_cm.add_script(&user_script);
                // All frames of this tab share one isolated-world veto. Never accept
                // a tab id or a request to clear the bit from page content.
                let retain_document = Rc::new(Cell::new(false));
                let frame_veto = retain_document.clone();
                content_cm.connect_script_message_received(Some("retain_tab"), move |_, _| {
                    frame_veto.set(true);
                });
                let veto_registered = content_cm.register_script_message_handler("retain_tab", Some(PAGE_WORLD));
                retain_document.set(!veto_registered);
                // Somebody typed into the page: a bit, never what or where (BrowserTabClosing.js).
                let (edited_chrome, edited_tab) = (chrome_wv_clone.downgrade(), tab_id.clone());
                let page_edited = Rc::new(Cell::new(false));
                let edited_now = page_edited.clone();
                content_cm.connect_script_message_received(Some("tab_edited"), move |_, _| {
                    if edited_now.replace(true) { return; }
                    if let Some(chrome) = edited_chrome.upgrade() {
                        dispatch_browser_event(&chrome, "tab:edited", serde_json::json!({ "tabId": edited_tab, "edited": true }));
                    }
                });
                let _ = content_cm.register_script_message_handler("tab_edited", Some(PAGE_WORLD));
                // Silent media pauses while the page is hidden; typed input is recorded so a
                // discard never loses it (tab_lifecycle.rs).
                content_cm.add_script(&webkit6::UserScript::for_world(
                    crate::tab_lifecycle::TAB_LIFECYCLE_SCRIPT,
                    webkit6::UserContentInjectedFrames::AllFrames,
                    webkit6::UserScriptInjectionTime::Start,
                    PAGE_WORLD,
                    &[],
                    &[],
                ));

                content_cm.add_script(&webkit6::UserScript::new(
                    crate::tab_lifecycle::RTC_GUARD_SCRIPT,
                    webkit6::UserContentInjectedFrames::AllFrames,
                    webkit6::UserScriptInjectionTime::Start,
                    &[],
                    &[],
                ));

                // Offers are bound to a visible login target in this top-frame private world.
                // Only Browser chrome can choose an account. A page never receives a keyring API.
                let _ = content_cm.register_script_message_handler("password_manager", Some(PAGE_WORLD));
                let password_script = webkit6::UserScript::for_world(
                    r#"
                    (() => {
                        const post = (msg) => { try { window.webkit.messageHandlers.password_manager.postMessage(JSON.stringify(msg)); } catch (e) {} };
                        const visible = el => el && !el.disabled && !el.readOnly &&
                            el.getClientRects().length > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
                        const eligible = pw => {
                            if (pw?.type !== "password" || !visible(pw) || !pw.form ||
                                /new-password|one-time-code/.test(pw.autocomplete)) return false;
                            try {
                                return new URL(pw.form.action || location.href).origin === location.origin &&
                                    pw.form.querySelectorAll('input[type="password"]').length === 1;
                            } catch { return false; }
                        };
                        const findUsernameField = pw => {
                            const fields = Array.from(pw.form.querySelectorAll('input[type="text"], input[type="email"], input:not([type])'))
                                .filter(el => visible(el) && !/one-time-code|cc-/.test(el.autocomplete));
                            return fields.find(el => el.autocomplete === "username") || (fields.length === 1 ? fields[0] : null);
                        };
                        let offered, documentId;
                        const setValue = (el, val) => {
                            if (!el) return;
                            const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
                            desc.set.call(el, val);
                            el.dispatchEvent(new Event('input', { bubbles: true }));
                            el.dispatchEvent(new Event('change', { bubbles: true }));
                        };
                        // B-SEC-4: only into the site the credential was saved for, checked now.
                        window.__appmageFillCredentials = (username, password, origin, choice) => {
                            const pw = offered;
                            if (!choice || choice !== documentId || location.origin !== origin || !eligible(pw) || pw.value) return false;
                            const user = findUsernameField(pw);
                            if (user?.value && user.value !== username) return false;
                            offered = documentId = null;
                            if (user && !user.value) setValue(user, username);
                            if (!eligible(pw) || pw.value || location.origin !== origin) return false;
                            pw.setAttribute("data-appmage-secret", "1");
                            setValue(pw, password);
                            return true;
                        };
                        const forms = new WeakMap();
                        const formId = form => {
                            if (!forms.has(form)) forms.set(form, crypto.randomUUID());
                            return forms.get(form);
                        };
                        const offer = (pw, explicit = false) => {
                            if (!eligible(pw) || pw.value || !crypto.randomUUID) return;
                            if (offered !== pw) documentId = crypto.randomUUID();
                            offered = pw;
                            post({ type: 'request_autofill', origin: location.origin, documentId, formId: formId(pw.form), explicit });
                        };
                        // Delegation covers forms mounted or replaced after DOMContentLoaded.
                        document.addEventListener('focusin', event => {
                            if (event.isTrusted && event.target.type === "password") offer(event.target);
                        }, true);
                        const loginField = target => {
                            const pw = target?.form?.querySelectorAll('input[type="password"]')[0];
                            return eligible(pw) && (pw === target || findUsernameField(pw) === target) ? pw : null;
                        };
                        document.addEventListener('keydown', event => {
                            if (!event.isTrusted || event.repeat || !event.altKey || event.key !== 'ArrowDown') return;
                            const pw = loginField(event.target);
                            if (!pw || pw.value) return;
                            event.preventDefault();
                            offer(pw, true);
                        }, true);
                        document.addEventListener('submit', event => {
                            if (!event.isTrusted || !event.target?.querySelector) return;
                            const pw = event.target.querySelector('input[type="password"]');
                            if (!eligible(pw) || !pw.value || event.defaultPrevented) return;
                            const user = findUsernameField(pw);
                            post({ type: 'submit', origin: location.origin, formId: formId(pw.form), username: user ? user.value : '', password: pw.value });
                        }, true);
                        const retire = () => {
                            if (documentId) post({ type: 'request_autofill', origin: location.origin, documentId, invalidated: true });
                            offered = documentId = null;
                        };
                        const scan = (refresh = false) => {
                            const fields = Array.from(document.querySelectorAll('input[type="password"]')).filter(eligible);
                            const target = fields.length === 1 && !fields[0].value ? fields[0] : null;
                            if (!refresh && target === offered) return;
                            if (target !== offered) retire();
                            if (target) offer(target);
                        };
                        window.__appmageScanLogin = explicit => {
                            if (!explicit) return scan(true);
                            const pw = loginField(document.activeElement);
                            const fields = Array.from(document.querySelectorAll('input[type="password"]')).filter(eligible);
                            offer(pw || (fields.length === 1 ? fields[0] : null), true);
                        };
                        const restore = () => {
                            retire();
                            scan();
                        };
                        window.addEventListener('pageshow', event => { if (event.persisted) restore(); });
                        window.addEventListener('popstate', restore);
                        const onReady = () => {
                            let scheduled = false;
                            new MutationObserver(() => {
                                if (scheduled) return;
                                scheduled = true;
                                requestAnimationFrame(() => { scheduled = false; scan(); });
                            }).observe(document, { childList: true, subtree: true, attributes: true,
                                attributeFilter: ['type', 'autocomplete', 'disabled', 'readonly', 'hidden', 'form', 'action'] });
                            scan();
                        };
                        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onReady);
                        else onReady();
                    })();
                    "#,
                    webkit6::UserContentInjectedFrames::TopFrame,
                    webkit6::UserScriptInjectionTime::Start,
                    PAGE_WORLD,
                    &[],
                    &[],
                );
                content_cm.add_script(&password_script);

                {
                    let tab_id_pw = tab_id.clone();
                    let chrome_weak_pw = chrome_wv_clone.downgrade();
                    content_cm.connect_script_message_received(Some("password_manager"), move |_, js_res| {
                        let Some(chrome) = chrome_weak_pw.upgrade() else { return };
                        let raw = js_res.to_string();
                        let Ok(data) = serde_json::from_str::<Value>(&raw) else { return };
                        let Some(kind) = data["type"].as_str() else { return };
                        let event_name = match kind {
                            "request_autofill" => "tab:autofill-requested",
                            "submit" => "tab:password-submitted",
                            _ => return,
                        };
                        let mut payload = data.clone();
                        payload["tabId"] = serde_json::json!(tab_id_pw);
                        dispatch_browser_event(&chrome, event_name, payload);
                    });
                }

                // One shared WebKitSettings object for every tab (see
                // `state.settings`, built once in attach_browser_engine),
                // matching Epiphany's own `ephy_embed_prefs_get_settings()`
                // pattern -- previously every tab got its own private
                // Settings object (WebKit's default when `.settings()` is
                // never specified) and we re-applied the same handful of
                // properties individually per tab.
                let mut wv_builder = WebView::builder()
                    .user_content_manager(&content_cm)
                    .web_context(&state_clone.web_context)
                    .settings(&state_clone.settings);
                // Shares process/JS-realm lineage with the opener, exactly
                // like Epiphany's ephy_web_view_new_with_related_view() --
                // required for window.open()-created popups so the opener
                // keeps a live, scriptable window.opener/postMessage handle
                // (unlike a plain new tab opened by clicking a link, which
                // intentionally stays fully independent -- confirmed live
                // 2026-08-26 that using this for *every* tab, not just real
                // popups, both provided no measurable benefit and was a
                // strong suspect for a real bug: closing one tab corrupting
                // the title of other, unrelated same-origin tabs).
                if let Some(rv) = related_view {
                    wv_builder = wv_builder.related_view(rv);
                }
                let process_group = related_view
                    .and_then(|rv| {
                        state_clone
                            .tabs
                            .borrow()
                            .values()
                            .find(|t| &t.webview == rv)
                            .map(|t| t.process_group.clone())
                    })
                    .unwrap_or_else(|| tab_id.clone());

                let session = window_session(state_clone, chrome_wv_clone);
                wv_builder = wv_builder.network_session(&session);
                let content_wv = wv_builder.build();
                crate::view_profile::keep_menu_key(&content_wv); // the settings come from state.settings
                content_wv.set_vexpand(true);
                content_wv.set_hexpand(true);
                content_wv.set_visible(true);
                content_wv.add_css_class("browser-content-view");
                crate::bridge::set_initial_background(&content_wv, false);

                {
                    let pending = pending_tls_bypass.clone();
                    let content_wv_weak = content_wv.downgrade();
                    content_cm.connect_script_message_received(Some("tls_bypass"), move |_, js_res| {
                        let nonce = js_res.to_string();
                        let matches = pending.borrow().as_ref().is_some_and(|(_, _, expected)| !expected.is_empty() && *expected == nonce);
                        if !matches { return; }
                        let Some((url, cert, _)) = pending.borrow_mut().take() else { return };
                        let Some(wv) = content_wv_weak.upgrade() else { return };
                        let Some(session) = wv.network_session() else { return };
                        let host = url
                            .split_once("://")
                            .map(|(_, rest)| rest)
                            .unwrap_or(&url)
                            .split(['/', '?', '#'])
                            .next()
                            .unwrap_or(&url)
                            .split(':')
                            .next()
                            .unwrap_or(&url)
                            .to_string();
                        session.allow_tls_certificate_for_host(&cert, &host);
                        wv.load_uri(&url);
                    });
                }
                {
                    // Only while this tab shows one of our error pages, so a site that copies
                    // the button's id can't open Settings.
                    let action_state = Rc::downgrade(state_clone);
                    let action_chrome = chrome_wv_clone.downgrade();
                    let action_tab = tab_id.clone();
                    let action_view = content_wv.downgrade();
                    content_cm.connect_script_message_received(Some("network_action"), move |_, js_res| {
                        if js_res.to_string() != "wifi-settings" { return; }
                        let (Some(state), Some(chrome), Some(view)) = (action_state.upgrade(), action_chrome.upgrade(), action_view.upgrade()) else { return };
                        let uri = view.uri().map(|u| u.to_string()).unwrap_or_default();
                        let showing_error = state.failed_loads.borrow().get(&action_tab).is_some_and(|(failed, _)| *failed == uri);
                        if !showing_error { return; }
                        dispatch_browser_event(&chrome, "tab:network-action", serde_json::json!({ "tabId": action_tab, "action": "wifi-settings" }));
                    });
                }

                // Always light, never tied to this app's own dark/light
                // chrome preference. Confirmed live 2026-08-26 (screenshot:
                // workspace.google.com rendering with a black background
                // behind its own light-themed hero content) that painting
                // this dark whenever our shell theme was dark broke any
                // page that doesn't explicitly paint 100% of its own
                // viewport opaque -- exactly the scenario a page assuming
                // the browser's ordinary white default runs into. Real
                // browsers' content area is white by default regardless of
                // the browser's own UI theme; only a page's own CSS
                // (`prefers-color-scheme`-aware or not) should ever make
                // its background dark.
                // 2026-12-16 (a new tab flashed white): our own pages -- New Tab, the
                // error pages -- paint the theme surface from the first frame; a web page
                // keeps the white canvas above, switched on each commit (browser_background.rs).
                paint_page_background(state_clone, &content_wv, &raw_url, false);

                // Hardware acceleration, page cache, WebGL, etc. are all
                // set once on `state.settings` (attach_browser_engine),
                // shared by every tab via `.settings()` on the builder
                // above -- no per-tab mutation needed here anymore.

                let tab_id_str = tab_id.clone();
                let chrome_weak = chrome_wv_clone.downgrade();
                content_wv.connect_notify_local(Some("title"), move |wv, _| {
                    if let Some(chrome) = chrome_weak.upgrade() {
                        let mut title = wv.title().unwrap_or_default().to_string();
                        if let Some(uri) = wv.uri() {
                            if crate::browser_background::is_browser_page(&uri) {
                                title = "New Tab".to_string();
                            }
                        }
                        dispatch_browser_event(
                            &chrome,
                            "tab:title",
                            serde_json::json!({ "tabId": tab_id_str, "title": title }),
                        );
                    }
                });

                let tab_id_str2 = tab_id.clone();
                let chrome_weak2 = chrome_wv_clone.downgrade();
                content_wv.connect_notify_local(Some("uri"), move |wv, _| {
                    if let Some(chrome) = chrome_weak2.upgrade() {
                        let uri = wv.uri().unwrap_or_default().to_string();
                        dispatch_browser_event(
                            &chrome,
                            "tab:url",
                            serde_json::json!({ "tabId": tab_id_str2, "url": uri }),
                        );
                    }
                });

                // Real favicon plumbing: WebKit reports the page's actual
                // favicon as a `gdk::Texture` on the "favicon" property. This
                // replaces the previous behavior of constructing a
                // third-party icons.duckduckgo.com URL for every navigation,
                // which leaked visited domains to a third party and was
                // fetched directly by the chrome WebView as an <img>.
                //
                // Cross-checked against Epiphany (embed/ephy-web-view.c):
                // it does NOT rely solely on the "favicon" property's own
                // change-notify -- `_ephy_web_view_update_icon()` is also
                // called explicitly on every WEBKIT_LOAD_FINISHED. A GObject
                // property only notifies on an actual value *change*; if
                // WebKit's FaviconDatabase already had this site's icon
                // cached from an earlier visit, the property can already
                // hold the right texture by the time a listener is attached
                // (or hold the *same* texture object across a same-tab
                // reload/re-navigation to a site with an unchanged icon),
                // so no notify ever fires and the icon silently never
                // reaches the chrome UI. Confirmed live 2026-08-26 as the
                // actual cause of "favicons work for some sites, and for
                // Gmail sometimes shows and sometimes doesn't" -- this is
                // exactly the same double-check Epiphany's own comment
                // there calls out ("Ensure we load the icon for this web
                // view, if available"), not a one-off inconsistency.
                let tab_id_str_fav = tab_id.clone();
                let chrome_weak_fav = chrome_wv_clone.downgrade();
                let emit_favicon: Rc<dyn Fn(&WebView)> = Rc::new(move |wv: &WebView| {
                    let Some(texture) = webkit6::prelude::WebViewExt::favicon(wv) else { return };
                    // PNG-encode off the shared GTK main thread (browser engine
                    // review Phase 1). A prior revision (and, before that, one
                    // round-tripping through a scratch file on disk) did the
                    // actual PNG encoding synchronously inline in this signal
                    // handler. Since this shell process hosts every app
                    // window's native side on ONE thread, that encode work
                    // blocked the *entire desktop* -- not just this tab --
                    // once per favicon update per tab. GTK/GDK objects
                    // (Pixbuf, Texture, WebView) are not Send and must not be
                    // touched off the main thread, so only the raw pixel
                    // bytes (a plain Vec<u8>) cross to the background thread;
                    // the actual encode uses a pure-Rust `png` encoder, not
                    // gdk_pixbuf, so no GTK/GDK call happens there at all.
                    // The result is posted back via `glib::source::idle_add_once`,
                    // which (like `g_idle_add_full` underneath it) is safe to
                    // call from any thread and schedules the closure onto the
                    // main loop that owns it. Its closure must be `Send`,
                    // which a plain `WeakRef<WebView>` is not (`WebView`
                    // itself isn't `Send`/`Sync`) -- `glib::SendWeakRef` is
                    // the purpose-built wrapper for exactly this: safe to
                    // carry across threads, only ever upgraded back on the
                    // main thread inside the idle callback below.
                    let Some(pixbuf) = gtk4::gdk::pixbuf_get_from_texture(&texture) else { return };
                    let width = pixbuf.width();
                    let height = pixbuf.height();
                    if width <= 0 || height <= 0 { return; }
                    let rowstride = pixbuf.rowstride() as usize;
                    let has_alpha = pixbuf.has_alpha();
                    // Safe here: `pixels()` is unsafe only because it hands
                    // back a slice that aliases the Pixbuf's internal buffer
                    // and stays valid only as long as the Pixbuf isn't
                    // mutated concurrently; `pixbuf` is a fresh, exclusively
                    // owned local with no other reference, and this is
                    // copied into an owned `Vec` immediately, so no aliasing
                    // or use-after-free is possible.
                    let pixels = unsafe { pixbuf.pixels() }.to_vec();

                    let tab_id_for_thread = tab_id_str_fav.clone();
                    let chrome_weak_for_thread = gtk4::glib::SendWeakRef::from(chrome_weak_fav.clone());
                    std::thread::spawn(move || {
                        let channels = if has_alpha { 4 } else { 3 };
                        let color_type = if has_alpha { png::ColorType::Rgba } else { png::ColorType::Rgb };
                        let mut row_major = Vec::with_capacity((width as usize) * (height as usize) * channels);
                        for row in 0..height as usize {
                            let start = row * rowstride;
                            row_major.extend_from_slice(&pixels[start..start + width as usize * channels]);
                        }
                        let mut png_bytes = Vec::new();
                        let encoded = {
                            let mut encoder = png::Encoder::new(&mut png_bytes, width as u32, height as u32);
                            encoder.set_color(color_type);
                            encoder.set_depth(png::BitDepth::Eight);
                            match encoder.write_header().and_then(|mut w| w.write_image_data(&row_major)) {
                                Ok(()) => true,
                                Err(_) => false,
                            }
                        };
                        if !encoded { return; }
                        let data_url = format!("data:image/png;base64,{}", base64_encode(&png_bytes));
                        gtk4::glib::source::idle_add_once(move || {
                            let Some(chrome) = chrome_weak_for_thread.upgrade() else { return };
                            dispatch_browser_event(
                                &chrome,
                                "tab:favicon",
                                serde_json::json!({ "tabId": tab_id_for_thread, "faviconUrl": data_url }),
                            );
                        });
                    });
                });
                {
                    let emit_favicon = emit_favicon.clone();
                    content_wv.connect_notify_local(Some("favicon"), move |wv, _| emit_favicon(wv));
                }

                let tab_id_str4 = tab_id.clone();
                let chrome_weak4 = chrome_wv_clone.downgrade();
                content_wv.connect_notify_local(Some("is-loading"), move |wv, _| {
                    if let Some(chrome) = chrome_weak4.upgrade() {
                        let is_loading = wv.is_loading();
                        let can_back = wv.can_go_back();
                        let can_forward = wv.can_go_forward();
                        dispatch_browser_event(
                            &chrome,
                            "tab:loading",
                            serde_json::json!({
                                "tabId": tab_id_str4,
                                "isLoading": is_loading,
                                "canGoBack": can_back,
                                "canGoForward": can_forward
                            }),
                        );
                    }
                });

                let tab_id_progress = tab_id.clone();
                let chrome_weak_progress = chrome_wv_clone.downgrade();
                content_wv.connect_notify_local(Some("estimated-load-progress"), move |wv, _| {
                    if let Some(chrome) = chrome_weak_progress.upgrade() {
                        dispatch_browser_event(
                            &chrome,
                            "tab:progress",
                            serde_json::json!({
                                "tabId": tab_id_progress,
                                "progress": wv.estimated_load_progress()
                            }),
                        );
                    }
                });

                // Permission broker: WebKit's own permission-request signal
                // covers camera/mic (UserMediaPermissionRequest),
                // geolocation, notifications, clipboard, pointer-lock, etc,
                // but ships with NO prompt UI at all -- unhandled, requests
                // just silently deny. This dispatches a request to the
                // chrome UI (tab:permission-request) and keeps the request
                // object alive in `state.pending_permissions`, keyed by a
                // fresh request_id, until the chrome side answers via a
                // "respond_permission" browser action (see the big action
                // match below) -- routed through the *chrome* WebView's
                // "browser" message handler rather than a per-tab content_cm
                // handler, since that's the only bridge JS running in the
                // chrome UI can actually reach; a per-tab handler on
                // content_cm is only reachable from script running inside
                // that tab's own page content. WebKitPermissionRequest
                // supports exactly this: allow()/deny() can be called at
                // any later time, the signal handler returning `true` just
                // means "don't auto-deny, I'm handling it."
                let tab_id_perm = tab_id.clone();
                let chrome_weak_perm = chrome_wv_clone.downgrade();
                let state_perm = state_clone.clone();
                content_wv.connect_permission_request(move |wv, request| {
                    let Some(chrome) = chrome_weak_perm.upgrade() else { return false };
                    // The site's origin, not the page's URL: a decision holds for the whole site
                    // (until 2026-12-08 each path was its own entry and asked again).
                    let origin = page_permission_origin(&wv.uri().unwrap_or_default());
                    let kind = if let Some(media) = request.downcast_ref::<webkit6::UserMediaPermissionRequest>() {
                        // is_for_display_device() (screen/window/tab capture
                        // via getDisplayMedia) has no safe wrapper in the
                        // webkit6 0.3.0 crate -- confirmed present in
                        // webkit6-sys's raw FFI bindings and in Epiphany's
                        // own permission_request_cb (EPHY_PERMISSION_TYPE_ACCESS_DISPLAY),
                        // just not exposed on the safe UserMediaPermissionRequest
                        // type here. Called directly via the sys symbol.
                        let is_display = unsafe {
                            webkit6::ffi::webkit_user_media_permission_is_for_display_device(
                                gtk4::glib::translate::ToGlibPtr::to_glib_none(media).0
                            )
                        } != 0;
                        if is_display {
                            "screen-share"
                        } else if media.is_for_audio_device() && media.is_for_video_device() {
                            "camera-microphone"
                        } else if media.is_for_video_device() {
                            "camera"
                        } else {
                            "microphone"
                        }
                    } else if request.downcast_ref::<webkit6::GeolocationPermissionRequest>().is_some() {
                        "geolocation"
                    } else if request.downcast_ref::<webkit6::NotificationPermissionRequest>().is_some() {
                        "notifications"
                    } else if request.downcast_ref::<webkit6::ClipboardPermissionRequest>().is_some() {
                        "clipboard"
                    } else if request.downcast_ref::<webkit6::PointerLockPermissionRequest>().is_some() {
                        "pointer-lock"
                    } else {
                        "unknown"
                    };
                    let request_id = format!("perm_{}", uuid::Uuid::new_v4());
                    state_perm.pending_permissions.borrow_mut().insert(request_id.clone(), request.clone());
                    dispatch_browser_event(&chrome, "tab:permission-request", serde_json::json!({
                        "tabId": tab_id_perm,
                        "requestId": request_id,
                        "kind": kind,
                        "origin": origin
                    }));
                    true
                });

                // alert()/confirm()/prompt(): WebKitGTK ships its own
                // native modal GTK dialog for these automatically when
                // "script-dialog" is left unhandled (confirmed by
                // researching Epiphany, the reference WebKitGTK browser,
                // locally) -- but that dialog is unstyled default GTK, out
                // of place next to this desktop's own custom theming (every
                // other native-triggered prompt in this browser -- the TLS
                // interstitial, the permission prompt above -- is rendered
                // as a themed in-page overlay instead). Rendered the same
                // way here for visual consistency; the ScriptDialog is kept
                // alive in `state.pending_script_dialogs`, answered via a
                // "respond_script_dialog" browser action for the same
                // chrome-can-only-reach-the-chrome-handler reason as above.
                let tab_id_dlg = tab_id.clone();
                let chrome_weak_dlg = chrome_wv_clone.downgrade();
                let state_dlg = state_clone.clone();
                content_wv.connect_script_dialog(move |wv, dialog| {
                    let Some(chrome) = chrome_weak_dlg.upgrade() else { return false };
                    let origin = wv.uri().unwrap_or_default().to_string();
                    let kind = match dialog.dialog_type() {
                        webkit6::ScriptDialogType::Alert => "alert",
                        webkit6::ScriptDialogType::Confirm => "confirm",
                        webkit6::ScriptDialogType::Prompt => "prompt",
                        webkit6::ScriptDialogType::BeforeUnloadConfirm => "beforeunload",
                        _ => "alert",
                    };
                    let request_id = format!("dlg_{}", uuid::Uuid::new_v4());
                    state_dlg.pending_script_dialogs.borrow_mut().insert(request_id.clone(), dialog.clone());
                    // prompt_get_default_text() asserts dialog->type == PROMPT
                    // internally (confirmed live 2026-08-26 as a real
                    // CRITICAL-logged assertion failure on every single
                    // alert/confirm) -- only valid to call for Prompt dialogs.
                    let default_text = if kind == "prompt" {
                        dialog.prompt_get_default_text().unwrap_or_default().to_string()
                    } else {
                        String::new()
                    };
                    dispatch_browser_event(&chrome, "tab:script-dialog", serde_json::json!({
                        "tabId": tab_id_dlg,
                        "requestId": request_id,
                        "kind": kind,
                        "origin": origin,
                        "message": dialog.message().unwrap_or_default().to_string(),
                        "defaultText": default_text
                    }));
                    true
                });

                // Web Notification API (`new Notification(...)`): WebKit
                // ships a `Notification` object via "show-notification" but
                // no OS notification-center integration of its own -- this
                // forwards it to the chrome UI, which posts it into the
                // same desktop OSNotificationService every other app's
                // notifications go through (see NotificationRpc.receiveNotification),
                // rather than building a separate native notification path.
                let tab_id_notif = tab_id.clone();
                let chrome_weak_notif = chrome_wv_clone.downgrade();
                content_wv.connect_show_notification(move |wv, notification| {
                    let Some(chrome) = chrome_weak_notif.upgrade() else { return false };
                    let origin = wv.uri().unwrap_or_default().to_string();
                    dispatch_browser_event(&chrome, "tab:notification", serde_json::json!({
                        "tabId": tab_id_notif,
                        "origin": origin,
                        "title": notification.title().unwrap_or_default().to_string(),
                        "body": notification.body().unwrap_or_default().to_string()
                    }));
                    true
                });

                // window.close(): WebKit's "close" signal fires when a
                // page (almost always one opened via window.open()/target=_blank,
                // per spec -- calling it on a tab the user opened directly
                // is a no-op in every real browser too) calls
                // `window.close()` on itself. Left unhandled, this silently
                // does nothing at all -- a real gap once popups can call it
                // to close themselves after finishing their job. Just asks
                // the chrome UI to close this tab the same way a user
                // clicking the tab's own close button would.
                let tab_id_close = tab_id.clone();
                let chrome_weak_close = chrome_wv_clone.downgrade();
                content_wv.connect_close(move |_wv| {
                    let Some(chrome) = chrome_weak_close.upgrade() else { return };
                    dispatch_browser_event(&chrome, "tab:close-requested", serde_json::json!({
                        "tabId": tab_id_close
                    }));
                });

                // WebKit shows nothing when a tab's web process crashes or is stopped for
                // memory: the tab would stay blank. Show the shared error page with Reload,
                // loaded for the page's own address so Back and the address bar keep it.
                let tab_id_crash = tab_id.clone();
                let stopped_by_browser = Rc::new(Cell::new(false));
                let stopped_crash = stopped_by_browser.clone();
                let crash_fullscreen = fullscreen.clone();
                let crash_state = Rc::downgrade(state_clone);
                let crash_commit = error_page_commit.clone();
                let crash_chrome = chrome_wv_clone.downgrade();
                content_wv.connect_web_process_terminated(move |wv, reason| {
                    crash_fullscreen.page_gone(&tab_id_crash);
                    let Some(end) = page_end(reason, stopped_crash.get()) else { return };
                    let Some(state) = crash_state.upgrade() else { return };
                    let uri = wv.uri().map(|u| u.to_string()).filter(|u| !u.is_empty()).unwrap_or_else(|| "about:blank".to_string());
                    let html = crate::network_notice::page_stopped_page(&state.network_notice.borrow(), end, &uri);
                    eprintln!("[Browser] A page's process ended ({}): {reason:?}", end.as_str());
                    // false: coming back online doesn't reload it, only the person does.
                    state.failed_loads.borrow_mut().insert(tab_id_crash.clone(), (uri.clone(), false));
                    crash_commit.set(true);
                    paint_page_background(&state, wv, &uri, true);
                    wv.load_alternate_html(&html, &uri, Some(&uri));
                    if let Some(chrome) = crash_chrome.upgrade() {
                        dispatch_browser_event(&chrome, "tab:load-error", serde_json::json!({ "tabId": tab_id_crash, "url": uri, "cause": end.as_str() }));
                    }
                });

                // HTTP Basic/Digest auth (login-protected sites/resources):
                // WebKit's "authenticate" signal has no prompt UI of its own
                // either -- unhandled, the request is auto-cancelled and the
                // page just fails to load. Same pending-request/respond-via-action
                // pattern as the permission broker above.
                let tab_id_auth = tab_id.clone();
                let chrome_weak_auth = chrome_wv_clone.downgrade();
                let state_auth = state_clone.clone();
                content_wv.connect_authenticate(move |_wv, request| {
                    let Some(chrome) = chrome_weak_auth.upgrade() else { return false };
                    let request_id = format!("auth_{}", uuid::Uuid::new_v4());
                    state_auth.pending_auth_requests.borrow_mut().insert(request_id.clone(), request.clone());
                    dispatch_browser_event(&chrome, "tab:auth-request", serde_json::json!({
                        "tabId": tab_id_auth,
                        "requestId": request_id,
                        "host": request.host().unwrap_or_default().to_string(),
                        "realm": request.realm().unwrap_or_default().to_string(),
                        "isRetry": request.is_retry()
                    }));
                    true
                });

                // navigator.permissions.query(): without this, WebKit has no
                // way to answer a state *query* (as opposed to a request) at
                // all, so `Permissions API` calls from a page would report
                // an incorrect/default state regardless of what's actually
                // been decided. Answered from the same per-origin decision
                // store the permission-request panel already persists to
                // (localStorage on the chrome side), round-tripped the same
                // async way as an actual permission request.
                let tab_id_query = tab_id.clone();
                let chrome_weak_query = chrome_wv_clone.downgrade();
                let state_query = state_clone.clone();
                content_wv.connect_query_permission_state(move |wv, query| {
                    let Some(chrome) = chrome_weak_query.upgrade() else { return false };
                    let origin = page_permission_origin(&wv.uri().unwrap_or_default());
                    let request_id = format!("permq_{}", uuid::Uuid::new_v4());
                    state_query.pending_permission_queries.borrow_mut().insert(request_id.clone(), query.clone());
                    dispatch_browser_event(&chrome, "tab:permission-query", serde_json::json!({
                        "tabId": tab_id_query,
                        "requestId": request_id,
                        "name": query.name().unwrap_or_default().to_string(),
                        "origin": origin
                    }));
                    true
                });

                // File picker for `<input type="file">`. WebKitGTK hands us
                // a `FileChooserRequest` and expects either `select_files()`
                // or `cancel()` -- there is no built-in picker UI at all.
                // Routed to the chrome UI's own themed "resource_picker" /
                // FileSelectorDialog (the same custom picker every other
                // AppMageOS app uses, e.g. Text Editor's Ctrl+O) instead of
                // gtk4's raw native FileDialog -- per explicit correction:
                // this desktop has its own file-picker look or every app
                // and the browser should match it, not the vanilla GTK
                // dialog. Same pending-request-in-state, respond-via-action
                // pattern as the permission broker/script dialogs above.
                let tab_id_chooser = tab_id.clone();
                let chrome_weak_chooser = chrome_wv_clone.downgrade();
                let state_chooser = state_clone.clone();
                content_wv.connect_run_file_chooser(move |_wv, request| {
                    let Some(chrome) = chrome_weak_chooser.upgrade() else { return false };
                    let request_id = format!("file_{}", uuid::Uuid::new_v4());
                    state_chooser.pending_file_choosers.borrow_mut().insert(request_id.clone(), request.clone());
                    dispatch_browser_event(&chrome, "tab:file-chooser", serde_json::json!({
                        "tabId": tab_id_chooser,
                        "requestId": request_id,
                        "multiple": request.selects_multiple(),
                        "mimeTypes": request.mime_types().iter().map(|s| s.to_string()).collect::<Vec<_>>()
                    }));
                    true
                });

                let tab_id_load = tab_id.clone();
                let chrome_weak_load = chrome_wv_clone.downgrade();
                let emit_favicon_on_finish = emit_favicon.clone();
                let navigation_veto = retain_document.clone();
                let committed_error_page = error_page_commit.clone();
                let committed_own_page = own_page.clone();
                let committed_state = Rc::downgrade(state_clone);
                content_wv.connect_load_changed(move |wv, event| {
                    if event == webkit6::LoadEvent::Committed {
                        committed_own_page.set(false);
                        navigation_veto.set(!veto_registered);
                        if page_edited.replace(false) {
                            if let Some(chrome) = chrome_weak_load.upgrade() {
                                dispatch_browser_event(&chrome, "tab:edited", serde_json::json!({ "tabId": tab_id_load, "edited": false }));
                            }
                        }
                        let error_commit = committed_error_page.replace(false);
                        // The background this page needs before its first frame: theme for our
                        // pages and error pages, white for a web page (browser_background.rs).
                        if let Some(state) = committed_state.upgrade() {
                            paint_page_background(&state, wv, wv.uri().as_deref().unwrap_or(""), error_commit);
                        }
                        // A real page after an error page (Try again, back online, or
                        // Proceed): the chrome records the visit it held back for the failure.
                        if !error_commit {
                            let recovered = committed_state.upgrade().and_then(|state| state.failed_loads.borrow_mut().remove(&tab_id_load));
                            if let (Some(_), Some(chrome)) = (recovered, chrome_weak_load.upgrade()) {
                                dispatch_browser_event(&chrome, "tab:load-recovered", serde_json::json!({
                                    "tabId": tab_id_load, "url": wv.uri().map(|u| u.to_string()).unwrap_or_default()
                                }));
                            }
                        }
                    }
                    if event != webkit6::LoadEvent::Finished { return; }
                    // WebKit may skip favicon notifications on repeat loads.
                    emit_favicon_on_finish(wv);
                    // No WebKit icon (always so for SVG-only sites): use the page's declared one.
                    let (icon_chrome, icon_tab) = (chrome_weak_load.clone(), tab_id_load.clone());
                    crate::browser_favicon::fetch_declared_icon(wv, PAGE_WORLD, move |favicon_url| {
                        let Some(chrome) = icon_chrome.upgrade() else { return };
                        dispatch_browser_event(&chrome, "tab:favicon", serde_json::json!({ "tabId": icon_tab, "faviconUrl": favicon_url }));
                    });
                    if let Some(chrome) = chrome_weak_load.upgrade() {
                        dispatch_browser_event(&chrome, "tab:progress", serde_json::json!({
                            "tabId": tab_id_load, "progress": 1.0
                        }));
                        dispatch_browser_event(&chrome, "tab:loading", serde_json::json!({
                            "tabId": tab_id_load,
                            "isLoading": false,
                            "canGoBack": wv.can_go_back(),
                            "canGoForward": wv.can_go_forward()
                        }));
                        // Real TLS state instead of a URL-prefix guess: an
                        // https:// page with no certificate errors at all
                        // (`tls_info()`'s flags empty) is secure; https with
                        // any flag set (self-signed, expired, hostname
                        // mismatch, etc.) is not, even though the omnibox
                        // previously showed a plain lock icon for any
                        // `https://` URL regardless. Plain http:// (no TLS
                        // session at all) is always insecure.
                        let is_https = wv.uri().map(|u| u.starts_with("https://")).unwrap_or(false);
                        let secure = is_https
                            && wv.tls_info().map(|(_, flags)| flags.is_empty()).unwrap_or(false);
                        dispatch_browser_event(&chrome, "tab:tls", serde_json::json!({
                            "tabId": tab_id_load,
                            "secure": secure,
                            "isHttps": is_https
                        }));
                    }
                });

                let tab_id_media = tab_id.clone();
                let chrome_weak_media = chrome_wv_clone.downgrade();
                content_wv.connect_notify_local(Some("is-playing-audio"), move |wv, _| {
                    if let Some(chrome) = chrome_weak_media.upgrade() {
                        dispatch_browser_event(
                            &chrome,
                            "tab:media",
                            serde_json::json!({
                                "tabId": tab_id_media,
                                "isPlayingAudio": wv.is_playing_audio(),
                                "isMuted": wv.is_muted()
                            }),
                        );
                    }
                });

                let dispatch_capture_state = |wv: &WebView, chrome: &WebView, tab_id: &str| {
                    dispatch_browser_event(
                        chrome,
                        "tab:capture",
                        serde_json::json!({
                            "tabId": tab_id,
                            "camera": format!("{:?}", wv.camera_capture_state()).to_lowercase(),
                            "microphone": format!("{:?}", wv.microphone_capture_state()).to_lowercase(),
                            "display": format!("{:?}", wv.display_capture_state()).to_lowercase()
                        }),
                    );
                };

                let capture_tab_id = tab_id.clone();
                let capture_chrome = chrome_wv_clone.downgrade();
                content_wv.connect_camera_capture_state_notify(move |wv| {
                    if let Some(chrome) = capture_chrome.upgrade() {
                        dispatch_capture_state(wv, &chrome, &capture_tab_id);
                    }
                });
                let capture_tab_id = tab_id.clone();
                let capture_chrome = chrome_wv_clone.downgrade();
                content_wv.connect_microphone_capture_state_notify(move |wv| {
                    if let Some(chrome) = capture_chrome.upgrade() {
                        dispatch_capture_state(wv, &chrome, &capture_tab_id);
                    }
                });
                let capture_tab_id = tab_id.clone();
                let capture_chrome = chrome_wv_clone.downgrade();
                content_wv.connect_display_capture_state_notify(move |wv| {
                    if let Some(chrome) = capture_chrome.upgrade() {
                        dispatch_capture_state(wv, &chrome, &capture_tab_id);
                    }
                });

                // Both handlers return false: WebKit itself makes the window fullscreen and
                // restores it (browser_fullscreen.rs).
                let enter_fullscreen = fullscreen.clone();
                let enter_browser_state = state_clone.clone();
                let enter_tab_id = tab_id.clone();
                content_wv.connect_enter_fullscreen(move |view| {
                    if enter_browser_state._active_tab_id.borrow().as_deref()
                        != Some(enter_tab_id.as_str())
                    {
                        return true;
                    }
                    enter_fullscreen.page_entered(&enter_tab_id);
                    // Escape must reach WebKit even when the toolbar had the keyboard.
                    view.grab_focus();
                    false
                });
                let leave_fullscreen = fullscreen.clone();
                let leave_tab_id = tab_id.clone();
                content_wv.connect_leave_fullscreen(move |_| {
                    leave_fullscreen.page_left(&leave_tab_id);
                    false
                });

                // WebKit delegates link disposition to the embedding browser.
                // Route modifier/middle clicks and target=_blank through the
                // authoritative chrome tab/window model instead of allowing
                // an unmanaged WebView or silently dropping the navigation.
                let chrome_weak_policy = chrome_wv_clone.downgrade();
                let state_policy = state_clone.clone();
                let tab_policy = tab_id.clone();
                let own_page_policy = own_page.clone();
                let error_commit_policy = error_page_commit.clone();
                content_wv.connect_decide_policy(move |_wv, decision, decision_type| {
                    // What a tab may show from this computer's gateway (tab_policy.rs), for every
                    // frame, redirect and new window, before anything else can let the load through.
                    let new_tab = state_policy.profile.new_tab_url();
                    let answer = if let Some(response) = decision.downcast_ref::<webkit6::ResponsePolicyDecision>() {
                        // The navigation was allowed already; a page must still be the one that was.
                        let uri = response.request().and_then(|request| request.uri()).unwrap_or_default();
                        tab_answer(&uri, &new_tab, LoadStart::History)
                    } else if let Some(mut action) = decision.downcast_ref::<webkit6::NavigationPolicyDecision>().and_then(|navigation| navigation.navigation_action()) {
                        let uri = action.request().and_then(|request| request.uri()).unwrap_or_default();
                        let current = _wv.uri().unwrap_or_default();
                        let on_error_page = state_policy.failed_loads.borrow().get(&tab_policy).is_some_and(|(failed, _)| *failed == current);
                        let start = load_start(own_page_policy.get(), action.navigation_type(), action.is_redirect(), on_error_page);
                        tab_answer(&uri, &new_tab, start)
                    } else {
                        TabAnswer::Load
                    };
                    match answer {
                        TabAnswer::Load => {}
                        TabAnswer::OpenNewTab => {
                            decision.ignore();
                            let (state, chrome, view) = (Rc::downgrade(&state_policy), chrome_weak_policy.clone(), _wv.downgrade());
                            let (tab, own_page, error_commit) = (tab_policy.clone(), own_page_policy.clone(), error_commit_policy.clone());
                            // After this answer: WebKit is still inside the refused load here.
                            gtk4::glib::idle_add_local_once(move || {
                                let (Some(state), Some(chrome), Some(view)) = (state.upgrade(), chrome.upgrade(), view.upgrade()) else { return };
                                open_in_tab(&state, &chrome, &tab, &view, &own_page, &error_commit, &new_tab);
                            });
                            return true;
                        }
                        TabAnswer::Refuse => {
                            eprintln!("[Browser] refused a page's load of a system address");
                            decision.ignore();
                            return true;
                        }
                    }
                    if let Some(mut action) = decision.downcast_ref::<webkit6::NavigationPolicyDecision>().and_then(|navigation| navigation.navigation_action()) {
                        let target = action.request().and_then(|request| request.uri()).unwrap_or_default();
                        // A link of another app never loads here, where it would replace the page with an
                        // error. The person's own click goes to that app; a page cannot open one by itself.
                        if is_app_link(&target) {
                            decision.ignore();
                            report_app_link(chrome_weak_policy.upgrade().as_ref(), &tab_policy, &target, action.is_user_gesture());
                            return true;
                        }
                        if state_policy.local_pages.hold(&target, decision) { return true; }
                        let shown = _wv.uri().unwrap_or_default();
                        let history = matches!(action.navigation_type(), webkit6::NavigationType::BackForward | webkit6::NavigationType::Reload);
                        let chosen = state_policy.local_pages.chosen.borrow().clone();
                        if !state_policy.local_pages.is_allowed(&shown)
                            && crate::local_pages::leaves_by_itself(&shown, &target, action.is_user_gesture(), action.is_redirect(), history, chosen.as_deref())
                        {
                            decision.ignore();
                            if let Some(chrome) = chrome_weak_policy.upgrade() {
                                let host = url::Url::parse(&target).ok().and_then(|url| url.host_str().map(str::to_string));
                                ask_for_web_content(&state_policy, &chrome, &tab_policy, &shown, host.as_slice());
                            }
                            return true;
                        }
                    }
                    if let Some(handled) = crate::browser_downloads::decide_response(decision) {
                        return handled;
                    }
                    if !matches!(
                        decision_type,
                        webkit6::PolicyDecisionType::NavigationAction
                            | webkit6::PolicyDecisionType::NewWindowAction
                    ) {
                        return false;
                    }
                    let Ok(nav_decision) = decision
                        .clone()
                        .downcast::<webkit6::NavigationPolicyDecision>()
                    else {
                        return false;
                    };
                    let Some(mut nav_action) = nav_decision.navigation_action() else {
                        return false;
                    };
                    let active = state_policy._active_tab_id.borrow().as_deref() == Some(tab_policy.as_str());
                    if active && decision_type == webkit6::PolicyDecisionType::NavigationAction {
                        cancel_resubmission(&state_policy);
                    }
                    if nav_action.navigation_type() == webkit6::NavigationType::FormResubmitted {
                        let origin = nav_action.request().and_then(|r| r.uri())
                            .and_then(|uri| crate::app_scope::origin_of(&uri));
                        let (true, Some(chrome), Some(origin)) = (active, chrome_weak_policy.upgrade(), origin) else {
                            decision.ignore();
                            return true;
                        };
                        // WebKit owns the POST body. Keep only its pending decision in this window.
                        cancel_resubmission(&state_policy);
                        let key = uuid::Uuid::new_v4().to_string();
                        state_policy.pending_resubmission.replace(Some((key.clone(), tab_policy.clone(), decision.clone())));
                        dispatch_browser_event(&chrome, "tab:resubmit", serde_json::json!({
                            "tabId": tab_policy, "requestId": key, "origin": origin
                        }));
                        let weak = Rc::downgrade(&state_policy);
                        let owner = tab_policy.clone();
                        gtk4::glib::source::timeout_add_local_once(std::time::Duration::from_secs(60), move || {
                            if let Some(state) = weak.upgrade() {
                                let pending = take_resubmission(&mut state.pending_resubmission.borrow_mut(), &key, &owner);
                                if let Some(expired) = pending { expired.ignore(); }
                            }
                        });
                        return true;
                    }
                    let Some(request) = nav_action.request() else {
                        return false;
                    };
                    // Accept-Language: confirmed live 2026-08-26 (A/B test via
                    // a header-echo endpoint, before/after set_language plus a
                    // brand-new tab to rule out a stale-process theory) that
                    // `WebContext::set_preferred_languages()` -- the
                    // documented, otherwise-correct API for this -- has zero
                    // effect on requests made through any of this browser's
                    // explicit (non-default) `NetworkSession`s, which is
                    // every real tab we create. No per-NetworkSession
                    // equivalent exists in webkit6 0.3.0's bindings. Since
                    // `decide-policy` for a NavigationAction fires with the
                    // real `URIRequest` before it's actually dispatched,
                    // mutating its headers here still reaches the real
                    // request -- the same technique older WebKitGTK embedders
                    // used before `set_preferred_languages` existed at all.
                    // Covers the main-document navigation (what a user
                    // actually notices -- the page's own language), not
                    // subresource requests within that page, which still
                    // depend on the (currently non-functional for us)
                    // WebContext-level setting.
                    if let Some(headers) = request.http_headers() {
                        let lang = state_policy.current_language.borrow().clone();
                        let base = lang.split('-').next().unwrap_or(&lang).to_string();
                        let accept_language = if base == "en" {
                            format!("{lang},en;q=0.9")
                        } else {
                            format!("{lang},{base};q=0.9,en-US;q=0.8,en;q=0.7")
                        };
                        headers.replace("Accept-Language", &accept_language);
                    }
                    let Some(uri) = request.uri() else {
                        return false;
                    };
                    let modifiers = gtk4::gdk::ModifierType::from_bits_truncate(nav_action.modifiers());
                    let ctrl = modifiers.contains(gtk4::gdk::ModifierType::CONTROL_MASK)
                        || modifiers.contains(gtk4::gdk::ModifierType::META_MASK);
                    let shift = modifiers.contains(gtk4::gdk::ModifierType::SHIFT_MASK);
                    let middle = nav_action.mouse_button() == 2;
                    let disposition = if shift && !ctrl {
                        "new_window"
                    } else if ctrl && shift {
                        "foreground_tab"
                    } else if ctrl || middle {
                        "background_tab"
                    } else if decision_type == webkit6::PolicyDecisionType::NewWindowAction {
                        "foreground_tab"
                    } else {
                        return false;
                    };

                    decision.ignore();
                    // B-SEC-2: the page asked for this tab, so it gets WebKit's own top-level rule
                    // (no data:, javascript: or, from a web page, file:), which a chrome-made tab
                    // would otherwise skip.
                    if !page_may_open_in_new_tab(&_wv.uri().unwrap_or_default(), &uri) {
                        eprintln!("[Browser] refused a page's new tab for a {} address", uri.split(':').next().unwrap_or_default());
                        return true;
                    }
                    if let Some(chrome) = chrome_weak_policy.upgrade() {
                        dispatch_browser_event(
                            &chrome,
                            "browser:new-tab-request",
                            serde_json::json!({ "url": uri.to_string(), "disposition": disposition }),
                        );
                    }
                    true
                });

                // `window.open()` (as opposed to a plain target=_blank
                // anchor click, which decide-policy's NewWindowAction
                // branch above already handles as a plain unrelated new
                // tab): WebKit's own "create" signal fires *before* any
                // navigation happens and requires synchronously returning
                // a real WebView, or the calling page's `window.open()`
                // returns null and any window.opener/postMessage-based flow
                // (the overwhelmingly common real-world reason a site uses
                // window.open() at all -- OAuth/payment popups) breaks
                // outright. `related_view: Some(opener)` mirrors Epiphany's
                // ephy_web_view_new_with_related_view(): the new tab shares
                // process/JS-realm lineage with its opener, which is what
                // keeps that relationship alive. The resulting tab is
                // otherwise a completely ordinary tab -- same tab strip,
                // same lifecycle -- registered here natively and announced
                // to the chrome UI via "browser:popup-opened" (distinct
                // from "browser:new-tab-request", which the UI would
                // otherwise answer by asking native to create *another*,
                // unrelated tab).
                let create_state = state_clone.clone();
                let create_tab_id = tab_id.clone();
                let create_chrome = chrome_wv_clone.clone();
                let create_tab_stack = tab_stack_clone.clone();
                let create_window = browser_window_clone.clone();
                let create_fullscreen = fullscreen.clone();
                // connect_local, not connect_create: only that can answer "no window"
                // (`window.open` then returns null, as with a pop-up blocker).
                let popup_handler = content_wv.connect_local("create", false, move |values| {
                    let opener = values.first()?.get::<WebView>().ok()?;
                    let opener_wv = &opener;
                    let mut action = values.get(1).and_then(|value| value.get::<webkit6::NavigationAction>().ok());
                    let gesture = action.as_mut().is_some_and(|action| action.is_user_gesture());
                    let url = action
                        .and_then(|mut action| action.request())
                        .and_then(|request| request.uri())
                        .map(|uri| uri.to_string());
                    let target = url.as_deref().unwrap_or_default();
                    if is_app_link(target) {
                        report_app_link(Some(&create_chrome), &create_tab_id, target, gesture);
                        return Some(None::<gtk4::Widget>.to_value());
                    }
                    if is_gateway_address(target) || !page_may_open_in_new_tab(&opener.uri().unwrap_or_default(), target) {
                        eprintln!("[Browser] refused a page's new window");
                        return Some(None::<gtk4::Widget>.to_value());
                    }
                    let popup_tab_id = format!("tab_popup_{}", uuid::Uuid::new_v4());
                    let popup_is_incognito = opener_wv
                        .network_session()
                        .is_some_and(|s| s.is_ephemeral());
                    let new_wv = create_content_tab(
                        &create_state,
                        &create_chrome,
                        &create_tab_stack,
                        &create_window,
                        &create_fullscreen,
                        popup_tab_id.clone(),
                        url.clone().unwrap_or_default(),
                        popup_is_incognito,
                        true,
                        Some(opener_wv),
                    );
                    dispatch_browser_event(
                        &create_chrome,
                        "browser:popup-opened",
                        serde_json::json!({
                            "tabId": popup_tab_id,
                            "url": url,
                            "disposition": "foreground_tab"
                        }),
                    );
                    Some(new_wv.upcast::<gtk4::Widget>().to_value())
                });

                // Native WebKit/GTK context menus are never shown. Capture the
                // click point and serializable hit-test data, then let browser
                // chrome open the shared system-overlay menu.
                let context_x = Rc::new(Cell::new(0.0));
                let context_y = Rc::new(Cell::new(0.0));
                let click = gtk4::GestureClick::new();
                click.set_button(3);
                let click_x = context_x.clone();
                let click_y = context_y.clone();
                click.connect_pressed(move |_, _, x, y| {
                    click_x.set(x);
                    click_y.set(y);
                });
                content_wv.add_controller(click);

                // Chrome/Firefox-style "Your connection is not private"
                // click-through interstitial. Distinct from the generic
                // connect_load_failed below: this signal fires specifically
                // for a bad certificate and carries the certificate itself,
                // which is what allow_tls_certificate_for_host() (used by
                // the "tls_bypass" message handler above) needs. Returning
                // `true` marks the failure handled, which suppresses
                // WebKit's follow-up generic "load-failed" emission for the
                // same navigation -- otherwise the plain error page would
                // immediately replace this interstitial.
                {
                    let pending = pending_tls_bypass.clone();
                    let new_tab = state_clone.profile.new_tab_url();
                    let notice_state = Rc::downgrade(state_clone);
                    let error_commit = error_page_commit.clone();
                    let tls_chrome = chrome_wv_clone.downgrade();
                    let tls_tab_id = tab_id.clone();
                    content_wv.connect_load_failed_with_tls_errors(move |wv, uri, cert, flags| {
                        let Some(state) = notice_state.upgrade() else { return false };
                        // Behind a network sign-in page the certificate is the portal's;
                        // offer its sign-in page, never "Proceed anyway". A certificate that is
                        // expired or not yet valid while the clock looks wrong: the clock message.
                        let time_invalid = flags.intersects(gtk4::gio::TlsCertificateFlags::EXPIRED | gtk4::gio::TlsCertificateFlags::NOT_ACTIVATED);
                        let notice = state.network_notice.borrow().clone();
                        let html = match crate::network_notice::error_page(&notice, crate::network_notice::Failure::Certificate { time_invalid }, uri, &new_tab) {
                            Some(html) => {
                                pending.replace(None);
                                html
                            }
                            None => {
                                // The certificate warning, translated. The choices are
                                // unchanged: Back to safety, or Proceed, which trusts this
                                // certificate for the host until the Browser closes; only this
                                // page's nonce is accepted by the tls_bypass handler.
                                let nonce = uuid::Uuid::new_v4().simple().to_string();
                                pending.replace(Some((uri.to_string(), cert.clone(), nonce.clone())));
                                crate::network_notice::certificate_page(&notice, uri, &new_tab, &nonce)
                            }
                        };
                        // load_alternate_html for the failed address (as Epiphany does): no extra
                        // history entry; the address bar and Back keep the real address.
                        state.failed_loads.borrow_mut().insert(tls_tab_id.clone(), (uri.to_string(), false));
                        error_commit.set(true);
                        paint_page_background(&state, wv, uri, true);
                        wv.load_alternate_html(&html, uri, Some(uri));
                        if let Some(chrome) = tls_chrome.upgrade() {
                            dispatch_browser_event(&chrome, "tab:load-error", serde_json::json!({ "tabId": tls_tab_id, "url": uri, "cause": "certificate" }));
                        }
                        true
                    });
                }

                // WebKitGTK has no built-in "can't be reached" error page the
                // way Chrome/Firefox do: a load-failed signal (DNS failure,
                // connection refused, TLS error) just leaves the WebView
                // blank unless the embedding app renders something itself.
                // HTTP-level errors (404/403/etc with a real response body)
                // need no handling here -- WebKit already renders whatever
                // HTML the server sent for those; this is only for failures
                // that never got a response at all.
                let notice_state = Rc::downgrade(state_clone);
                let notice_new_tab = state_clone.profile.new_tab_url();
                let failed_commit = error_page_commit.clone();
                let failed_own_page = own_page.clone();
                let failed_chrome = chrome_wv_clone.downgrade();
                let failed_tab_id = tab_id.clone();
                content_wv.connect_load_failed(move |wv, _event, uri, error| {
                    if error.matches(webkit6::NetworkError::Cancelled) {
                        // A real in-progress load was superseded by another
                        // navigation (new URL typed, link clicked, tab
                        // closed) -- not a user-facing failure.
                        return true;
                    }
                    failed_own_page.set(false);
                    if error.matches(webkit6::PolicyError::FrameLoadInterruptedByPolicyChange) && is_gateway_address(uri) {
                        // A redirect to a system address, refused by the policy above.
                        if let (Some(state), Some(chrome)) = (notice_state.upgrade(), failed_chrome.upgrade()) {
                            show_reserved_page(&state, &chrome, &failed_tab_id, wv, &failed_commit, uri);
                        }
                        return true;
                    }
                    if error.matches(webkit6::PolicyError::FrameLoadInterruptedByPolicyChange) {
                        // WebKit's own way of saying "this navigation turned
                        // into a download" (Content-Disposition: attachment,
                        // or a MIME type it can't render inline) -- not a
                        // real page-load failure. Confirmed live 2026-08-26:
                        // clicking a direct image/file download link (e.g.
                        // Pexels' "Download" button) showed the scary "This
                        // site can't be reached / Frame load interrupted"
                        // error page here, even though wire_download_manager's
                        // connect_download_started was already handling the
                        // actual download correctly via the Downloads UI.
                        // Whatever was on-screen before this navigation
                        // attempt (the previous page, since it was never
                        // replaced -- or a blank new tab) is exactly what a
                        // real browser leaves visible in this situation, so
                        // there's nothing to render here at all.
                        return true;
                    }
                    let Some(state) = notice_state.upgrade() else { return false };
                    let notice = state.network_notice.borrow().clone();
                    // Blocked by a network sign-in page: say so and link to it.
                    // Otherwise the cause in plain words, translated, and Try again;
                    // offline when the connectivity signal says so. The raw library message names
                    // the site, so it goes nowhere (First-Run spec §4).
                    let cause = notice.cause_for(crate::network_notice::classify(error), uri);
                    let html = crate::network_notice::error_page(&notice, crate::network_notice::Failure::Load, uri, &notice_new_tab)
                        .unwrap_or_else(|| crate::network_notice::load_failed_page(&notice, cause, uri));
                    let cause_name = if notice.blocked && notice.portal_url.is_some() { "network-sign-in" } else { cause.as_str() };
                    eprintln!("[Browser] Load failed ({cause_name})");
                    // load_alternate_html for the failed address, as Epiphany does: Back/Forward
                    // and the address bar keep the real address; Try again and the reload on
                    // reconnect load it again in place.
                    state.failed_loads.borrow_mut().insert(failed_tab_id.clone(), (uri.to_string(), true));
                    failed_commit.set(true);
                    // Our page, in the theme from its first frame (no white flash before it).
                    paint_page_background(&state, wv, uri, true);
                    wv.load_alternate_html(&html, uri, Some(uri));
                    if let Some(chrome) = failed_chrome.upgrade() {
                        dispatch_browser_event(&chrome, "tab:load-error", serde_json::json!({ "tabId": failed_tab_id, "url": uri, "cause": cause_name }));
                    }
                    true
                });

                // Chrome/Firefox show the URL a link points to in a small
                // bottom-left status readout while hovering it -- WebKitGTK
                // has no such UI of its own, so this only forwards the raw
                // hover-target signal; the readout itself (position, when to
                // show/hide, formatting) is entirely JS-side (OsBrowserApp),
                // matching this file's "Rust dispatches raw events, chrome
                // decides what to do with them" convention throughout.
                let chrome_weak_hover = chrome_wv_clone.downgrade();
                let hover_tab_id = tab_id.clone();
                content_wv.connect_mouse_target_changed(move |_wv, hit_test, _modifiers| {
                    let Some(chrome) = chrome_weak_hover.upgrade() else { return };
                    let link = hit_test.context_is_link().then(|| hit_test.link_uri()).flatten();
                    dispatch_browser_event(&chrome, "tab:link-hover", serde_json::json!({
                        "tabId": hover_tab_id,
                        "url": link.map(|u| u.to_string())
                    }));
                });

                // Find-in-page match count -- confirmed live 2026-08-27
                // ("find shows 0/0 irrespective of matches") that the
                // "find" action below only ever called
                // find_controller().search(), never anything that reports
                // a count back to chrome; the panel's "0 / 0" was its own
                // static initial value, never updated. WebKitFindController
                // reports results via signals, not a return value:
                // found_text/failed_to_find_text fire per search() call
                // (telling us the CURRENT query matched something at all),
                // and counted_matches fires only in response to an
                // explicit count_matches() call (the "find" handler below
                // now makes one alongside every search()) with the total
                // match count for that query. Registered once per tab here
                // rather than per search call.
                if let Some(finder) = content_wv.find_controller() {
                    let chrome_weak_found = chrome_wv_clone.downgrade();
                    let found_tab_id = tab_id.clone();
                    finder.connect_found_text(move |_, count| {
                        let Some(chrome) = chrome_weak_found.upgrade() else { return };
                        dispatch_browser_event(&chrome, "tab:find-result", serde_json::json!({
                            "tabId": found_tab_id, "found": true, "count": count
                        }));
                    });
                    let chrome_weak_failed = chrome_wv_clone.downgrade();
                    let failed_tab_id = tab_id.clone();
                    finder.connect_failed_to_find_text(move |_| {
                        let Some(chrome) = chrome_weak_failed.upgrade() else { return };
                        dispatch_browser_event(&chrome, "tab:find-result", serde_json::json!({
                            "tabId": failed_tab_id, "found": false, "count": 0
                        }));
                    });
                    let chrome_weak_counted = chrome_wv_clone.downgrade();
                    let counted_tab_id = tab_id.clone();
                    finder.connect_counted_matches(move |_, count| {
                        let Some(chrome) = chrome_weak_counted.upgrade() else { return };
                        dispatch_browser_event(&chrome, "tab:find-match-count", serde_json::json!({
                            "tabId": counted_tab_id, "total": count
                        }));
                    });
                }

                let chrome_weak_menu = chrome_wv_clone.downgrade();
                let context_tab_id = tab_id.clone();
                content_wv.connect_context_menu(move |_wv, _menu, hit_test| {
                    if let Some(chrome) = chrome_weak_menu.upgrade() {
                        dispatch_browser_event(
                            &chrome,
                            "browser:context-menu",
                            serde_json::json!({
                                "tabId": context_tab_id,
                                "x": context_x.get(),
                                "y": context_y.get(),
                                "linkUri": hit_test.link_uri().map(|v| v.to_string()),
                                "linkLabel": hit_test.link_label().map(|v| v.to_string()),
                                "imageUri": hit_test.image_uri().map(|v| v.to_string()),
                                "mediaUri": hit_test.media_uri().map(|v| v.to_string()),
                                "editable": hit_test.context_is_editable(),
                                "selection": hit_test.context_is_selection()
                            }),
                        );
                    }
                    true
                });

                // Reverted lazy-loading of background tabs (2026-08-26 per
                // direct instruction): deferring the real navigation until
                // first activation broke content for background-opened tabs
                // (ctrl+click, "Open Link in New Tab") in ways that were
                // still being tracked down when the decision was made to
                // drop it outright -- tab lifecycle/loading strategy is to
                // be left to the memory-pressure/discard system, not a
                // separate ad hoc deferred-load mechanism. Every tab always
                // eagerly loads its real URL at creation again, regardless
                // of `activate`.
                if related_view.is_some() && matches!(raw_url.as_str(), "" | "about:blank") {
                    // `window.open()` without an address: the opener's script fills the window.
                } else {
                    open_in_tab(state_clone, chrome_wv_clone, &tab_id, &content_wv, &own_page, &error_page_commit, &raw_url);
                }

                tab_stack_clone.add_named(&content_wv, Some(&tab_id));
                if !is_incognito && browser_switch("APPMAGE_BROWSER_PREWARM") && state_clone.tabs.borrow().is_empty() {
                    let weak = content_wv.downgrade();
                    gtk4::glib::idle_add_local_once(move || {
                        if let Some(view) = weak.upgrade() {
                            warm_browser_process(&view);
                        }
                    });
                }
                if activate {
                    tab_stack_clone.set_visible_child_name(&tab_id);
                }
                // Background tabs (activate == false) are deliberately left
                // with GTK's own `visible` flag untouched (true) here --
                // confirmed live 2026-08-26: explicitly calling
                // `content_wv.set_visible(false)` on a freshly-added child
                // left GtkStack's crossfade transition stuck the first time
                // it was later switched to via "switch_tab" (ctrl+click a
                // link -> background tab -> click that tab required a
                // *second* click to actually show its content). GtkStack
                // already only paints its active child regardless of each
                // child widget's own visible flag, so manually hiding it here
                // was both redundant and the actual cause of the bug.

                let content_wv_return = content_wv.clone();
                let tab = BrowserTab {
                    popup_handler,
                    _id: tab_id.clone(),
                    webview: content_wv,
                    _url: raw_url,
                    _title: "New Tab".to_string(),
                    _is_incognito: is_incognito,
                    process_group,
                    stopped_by_browser,
                    retain_document,
                    own_page,
                    error_page_commit,
                    language_script: RefCell::new(user_script),
                };

                state_clone.tabs.borrow_mut().insert(tab_id.clone(), tab);
                if activate {
                    cancel_resubmission(state_clone);
                    *state_clone._active_tab_id.borrow_mut() = Some(tab_id);
                }
                content_wv_return
}

thread_local! {
    /// The Browser process's own WebKitWebContext (browser_process.rs), with
    /// its per-tab memory limits. Unset in the desktop process, whose Browser windows (setting
    /// `browserProcess: "shell"`) keep using the default context as before.
    static OWN_WEB_CONTEXT: RefCell<Option<webkit6::WebContext>> = const { RefCell::new(None) };
}

/// One profile's saved notification answers: sites allowed, sites blocked.
type NotificationAnswers = (HashSet<String>, HashSet<String>);

thread_local! {
    /// The answers of each profile opened in this process, sent by its window (`set_notification_answers`).
    static NOTIFICATION_ANSWERS: RefCell<HashMap<String, NotificationAnswers>> = RefCell::new(HashMap::new());
}

/// What every page process may know. All profiles share the context, so only an answer that every
/// opened profile gave counts: a site must not learn from one profile what was decided in another.
fn shared_notification_answers(all: &HashMap<String, NotificationAnswers>) -> (Vec<String>, Vec<String>) {
    let common = |pick: fn(&NotificationAnswers) -> &HashSet<String>| {
        let mut sets = all.values().map(pick);
        let Some(first) = sets.next() else { return Vec::new() };
        let rest: Vec<_> = sets.collect();
        let mut origins: Vec<String> = first.iter().filter(|origin| rest.iter().all(|set| set.contains(*origin))).cloned().collect();
        origins.sort();
        origins
    };
    (common(|answers| &answers.0), common(|answers| &answers.1))
}

/// WebKit asks for the saved answers each time it starts a page process.
fn answer_saved_notifications(context: &webkit6::WebContext) {
    context.connect_initialize_notification_permissions(|context| {
        let (allowed, blocked) = NOTIFICATION_ANSWERS.with(|all| shared_notification_answers(&all.borrow()));
        let origins = |list: &[String]| list.iter().map(|origin| webkit6::SecurityOrigin::for_uri(origin)).collect::<Vec<_>>();
        let (allowed, blocked) = (origins(&allowed), origins(&blocked));
        context.initialize_notification_permissions(&allowed.iter().collect::<Vec<_>>(), &blocked.iter().collect::<Vec<_>>());
    });
}

pub fn set_own_web_context(context: webkit6::WebContext) {
    answer_saved_notifications(&context);
    OWN_WEB_CONTEXT.with(|slot| *slot.borrow_mut() = Some(context));
}

/// The context every content tab is built against: the Browser process's own, else the default.
fn browser_web_context() -> webkit6::WebContext {
    OWN_WEB_CONTEXT.with(|slot| slot.borrow().clone())
        .or_else(webkit6::WebContext::default)
        .unwrap_or_else(webkit6::WebContext::new)
}

/// The key a site's permission decisions are kept under: its origin (`https://host[:port]`);
/// anything that is not an http(s) page keeps its URL, so it can never match a website.
pub fn page_permission_origin(uri: &str) -> String {
    crate::app_scope::origin_of(uri).unwrap_or_else(|| uri.to_string())
}

/// Shortcuts after which the person types in the address bar. Focusing the field in the toolbar's page
/// is not enough: while a web page has GTK's focus, every key still goes to that page.
fn types_in_address_bar(key_name: &str, ctrl: bool, shift: bool, alt: bool) -> bool {
    match (ctrl, shift, alt) {
        (true, false, false) => matches!(key_name, "l" | "L" | "t" | "T"),
        (false, false, true) => matches!(key_name, "d" | "D"),
        (false, false, false) => key_name == "F6",
        _ => false,
    }
}

/// The chrome-side script a browser shortcut runs while the page has keyboard focus, or None when
/// the key belongs to the page. Every shortcut in docs/usage.md works from the page too (B-KEYS).
fn chrome_shortcut_script(key_name: &str, ctrl: bool, shift: bool, alt: bool) -> Option<String> {
    let mut handled = false;
    let mut js_to_eval = String::new();

    if ctrl && !shift && !alt {
        match key_name {
            "t" | "T" => {
                js_to_eval = "document.querySelector('.oas-add-tab-button')?.click()".to_string();
                handled = true;
            }
            "n" | "N" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "w" | "W" => {
                js_to_eval = "document.querySelector('.oas-tab[aria-selected=\"true\"]')?.parentElement?.querySelector('.oas-tab-close')?.click()".to_string();
                handled = true;
            }
            "l" | "L" => {
                js_to_eval = "document.querySelector('.oba-url-input')?.focus(); document.querySelector('.oba-url-input')?.select();".to_string();
                handled = true;
            }
            "r" | "R" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "f" | "F" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            // B-KEYS: History and Print reach the chrome while the page has focus too.
            "h" | "H" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', ctrlKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "p" | "P" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "j" | "J" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "d" | "D" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "Tab" | "Page_Down" => {
                js_to_eval = "(()=>{const t=[...document.querySelectorAll('.oas-tab')],i=t.findIndex(x=>x.getAttribute('aria-selected')==='true');if(t.length)t[(i+1+t.length)%t.length].click()})()".to_string();
                handled = true;
            }
            "plus" | "equal" | "KP_Add" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: '+', ctrlKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "minus" | "KP_Subtract" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: '-', ctrlKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "0" | "KP_0" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', ctrlKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" => {
                js_to_eval = format!("window.dispatchEvent(new KeyboardEvent('keydown', {{ key: {}, ctrlKey: true, bubbles: true }}))", crate::page_text::js(&key_name));
                handled = true;
            }
            _ => {}
        }
    } else if ctrl && shift && !alt {
        match key_name {
            "t" | "T" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, shiftKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "n" | "N" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'N', ctrlKey: true, shiftKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            // B-KEYS: the Bookmark Manager as well.
            "o" | "O" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'O', ctrlKey: true, shiftKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "b" | "B" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, shiftKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "Delete" | "BackSpace" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', ctrlKey: true, shiftKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "Tab" | "ISO_Left_Tab" | "Page_Up" => {
                js_to_eval = "(()=>{const t=[...document.querySelectorAll('.oas-tab')],i=t.findIndex(x=>x.getAttribute('aria-selected')==='true');if(t.length)t[(i-1+t.length)%t.length].click()})()".to_string();
                handled = true;
            }
            "r" | "R" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, shiftKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            // Where + is on the = key, Shift is held for it.
            "plus" | "equal" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: '+', ctrlKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            // Search Tabs: the app shell listens for it on the document.
            "f" | "F" => {
                js_to_eval = "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            _ => {}
        }
    } else if alt && !ctrl && !shift {
        match key_name {
            "Left" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "Right" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }))".to_string();
                handled = true;
            }
            "d" | "D" => {
                js_to_eval = "document.querySelector('.oba-url-input')?.focus(); document.querySelector('.oba-url-input')?.select();".to_string();
                handled = true;
            }
            _ => {}
        }
    } else if !ctrl && !shift && !alt {
        match key_name {
            "F5" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true }))".to_string();
                handled = true;
            }
            "F6" => {
                js_to_eval = "document.querySelector('.oba-url-input')?.focus(); document.querySelector('.oba-url-input')?.select();".to_string();
                handled = true;
            }
            "Escape" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))".to_string();
                handled = true;
            }
            "F12" => {
                js_to_eval = "window.dispatchEvent(new KeyboardEvent('keydown',{key:'F12',bubbles:true}));".to_string();
                handled = true;
            }
            _ => {}
        }
    }

    handled.then_some(js_to_eval)
}

// GTK windows share a main thread. Keep only heights, never a profile URL.
thread_local! {
    static NORMAL_HEADER: Cell<Option<i32>> = const { Cell::new(None) };
    static PRIVATE_HEADER: Cell<Option<i32>> = const { Cell::new(None) };
}

fn private_header(uri: &str) -> Option<bool> {
    let url = url::Url::parse(uri).ok()?;
    if url.path() != "/browser" {
        return None;
    }
    Some(url.query_pairs().find(|(key, _)| key == "incognito")
        .is_some_and(|(_, value)| value == "true"))
}

fn header_seed(private: bool) -> Option<i32> {
    if private { PRIVATE_HEADER.get() } else { NORMAL_HEADER.get() }
}

fn remember_header_height(private: bool, height: i32, first: bool) {
    if !private {
        NORMAL_HEADER.set(Some(height));
    } else if first {
        // Each private window starts with bookmarks shown regardless of toggles.
        PRIVATE_HEADER.set(Some(height));
    }
}

#[cfg(test)]
mod header_tests {
    use super::*;

    #[test]
    fn a_page_learns_only_notification_answers_all_open_profiles_share() {
        let set = |list: &[&str]| list.iter().map(|origin| origin.to_string()).collect::<HashSet<_>>();
        let mut all = HashMap::new();
        assert_eq!(shared_notification_answers(&all), (vec![], vec![]));
        all.insert("default".to_string(), (set(&["https://mail.example", "https://chat.example"]), set(&["https://news.example"])));
        assert_eq!(shared_notification_answers(&all), (vec!["https://chat.example".into(), "https://mail.example".into()], vec!["https://news.example".into()]));
        all.insert("work".to_string(), (set(&["https://mail.example"]), set(&[])));
        assert_eq!(shared_notification_answers(&all), (vec!["https://mail.example".into()], vec![]));
    }

    #[test]
    fn browser_hints_require_a_public_profile_and_canonical_https_origin() {
        let valid = "https://example.org:9443";
        assert_eq!(hint_host(valid, false, true).as_deref(), Some("example.org"));
        assert_eq!(hint_host(valid, true, true), None);
        assert_eq!(hint_host(valid, false, false), None);
        for invalid in ["https://user@example.org", "http://example.org", "https://example.org/path",
                        "https://example.org?key", "https://example.org#id", "data:,hello", ""] {
            assert_eq!(hint_host(invalid, false, true), None);
        }
    }

    #[test]
    fn browser_profile_adopts_the_existing_path_and_isolates_other_windows() {
        let home = std::path::Path::new("/test/data");
        let default = BrowserProfile::parse("http://localhost:7070/browser?initialUrl=incognito%3Dtrue").unwrap();
        assert!(!default.private);
        assert_eq!(default.data_dir(home).unwrap(), home.join("appmage/browser"));
        let id = "2809be2e-3c97-448a-90dc-11bf3b86c2dd";
        let url = format!("http://localhost:7070/browser?browserProfileId={id}");
        let named = BrowserProfile::parse(&url).unwrap();
        assert_eq!(named.data_dir(home).unwrap(), home.join("appmage/browser/profiles").join(id));
        let private = BrowserProfile::parse(&format!("{url}&incognito=true")).unwrap();
        assert_eq!(private.data_dir(home), None);
        assert!(private.new_tab_url().contains("incognito=true"));
        assert!(named.new_tab_url().contains(id));
        assert_eq!(default.new_tab_url(), "http://localhost:7070/desktop?overlay=OsBrowserNewTab");
        for bad in ["", "../x", "DEFAULT", "00000000-0000-0000-0000-000000000000", "default&browserProfileId=default"] {
            assert!(BrowserProfile::parse(&format!("http://localhost:7070/browser?browserProfileId={bad}")).is_none());
        }
    }

    #[test]
    fn normal_and_private_seeds_are_separate_and_private_toggles_do_not_persist() {
        assert_eq!(header_seed(false), None);
        assert_eq!(header_seed(true), None);
        remember_header_height(false, 125, true);
        remember_header_height(false, 97, false);
        assert_eq!(header_seed(true), None);
        remember_header_height(true, 125, true);
        remember_header_height(true, 97, false);
        assert_eq!(header_seed(false), Some(97));
        assert_eq!(header_seed(true), Some(125));
    }

    #[test]
    fn only_the_chrome_query_selects_the_profile() {
        assert_eq!(private_header("https://example.invalid/browser?initialUrl=incognito%3Dtrue"), Some(false));
        assert_eq!(private_header("https://example.invalid/browser?incognito=true"), Some(true));
        assert_eq!(private_header(""), None);
    }
}

pub fn attach_browser_engine(
    window: &ApplicationWindow,
    chrome_webview: &WebView,
    chrome_cm: &UserContentManager,
    route: &str,
    on_close: Option<Rc<dyn Fn()>>,
) -> Overlay {
    let Some(profile) = BrowserProfile::parse(route) else {
        return Overlay::new();
    };
    crate::bridge::configure_app_webview(chrome_cm, chrome_webview, crate::view_profile::Profile::System);
    window.set_default_size(1200, 800);
    window.set_size_request(640, 450);

    // WEBKIT_CACHE_MODEL_WEB_BROWSER: WebKitGTK defaults to
    // DocumentViewer (tuned for a single mostly-static document, e.g. an
    // embedded help viewer), which caps how much it caches across
    // navigations/tabs -- never explicitly set before now. WebBrowser is
    // the model actual browsers use: larger back/forward and shared
    // resource caches across tabs, sized for typical multi-tab browsing.
    browser_web_context().set_cache_model(webkit6::CacheModel::WebBrowser);

    // Window-frame border/radius/shadow now comes from the shared app-window
    // style (see install_app_window_chrome in bridge.rs) so the browser
    // matches every other app window's frame and reacts to theme changes;
    // only the browser-internal background rules stay local here.
    let provider = gtk4::CssProvider::new();
    provider.load_from_data(
        ".browser-root { background-color: #101216; }
         .browser-tab-stack { background-color: #101216; border-radius: 0 0 10px 10px; }
         window.fullscreen .browser-tab-stack { border-radius: 0; }
         .browser-content-view { background-color: #101216; }
         .browser-chrome { background: transparent; background-color: rgba(0,0,0,0); }
         .browser-link-status {
           background-color: rgba(26,29,36,0.92);
           color: #e6e8eb;
           padding: 3px 10px;
           font-size: 11.5px;
           border-top-right-radius: 6px;
         }"
    );
    if let Some(display) = gtk4::gdk::Display::default() {
        gtk4::style_context_add_provider_for_display(
            &display,
            &provider,
            gtk4::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
    }
    crate::bridge::install_app_window_chrome(window);

    // The header and content share one GTK layout. Transient panels live
    // in system_overlay and the link status remains a non-input overlay.
    let root = Overlay::new();
    root.set_vexpand(true);
    root.set_hexpand(true);
    let content_box = GtkBox::new(Orientation::Vertical, 0);
    content_box.set_vexpand(true);
    content_box.set_hexpand(true);
    content_box.add_css_class("browser-root");
    chrome_webview.set_halign(gtk4::Align::Fill);
    // WebKit reports its previous allocation as a natural height. Keep it
    // out of measurement so hiding the bookmarks bar can shrink this row.
    let header_row = Overlay::new();
    header_row.set_vexpand(false);
    header_row.set_size_request(-1, 40);
    chrome_webview.set_valign(gtk4::Align::Fill);
    header_row.add_overlay(chrome_webview);
    header_row.set_measure_overlay(chrome_webview, false);
    header_row.set_clip_overlay(chrome_webview, true);
    chrome_webview.set_vexpand(false);
    chrome_webview.add_css_class("browser-chrome");
    // A cold window needs a mapped WebView for measurement. Warm windows
    // can show both rows immediately using their own profile's last height.
    content_box.set_opacity(0.0);
    let browser_rows = content_box.downgrade();
    let mapped_at = Rc::new(Cell::new(None));
    let first_map = mapped_at.clone();
    let map_rows = browser_rows.clone();
    let map_header = header_row.downgrade();
    let map_view = chrome_webview.downgrade();
    let seeded = Rc::new(Cell::new(None));
    let map_seed = seeded.clone();
    let mapped = Cell::new(false);
    window.connect_map(move |_| {
        if mapped.replace(true) {
            return;
        }
        let start = std::time::Instant::now();
        first_map.set(Some(start));
        let Some(rows) = map_rows.upgrade() else { return };
        let Some(header) = map_header.upgrade() else { return };
        let Some(uri) = map_view.upgrade().and_then(|view| view.uri()) else { return };
        if let Some(seed) = private_header(&uri).and_then(|private| header_seed(private)) {
            header.set_size_request(-1, seed);
            map_seed.set(Some(seed));
            rows.set_opacity(1.0);
            gtk4::glib::g_debug!("Browser", "Seeded header revealed after {} ms", start.elapsed().as_millis());
        }
    });
    let fallback_rows = browser_rows.clone();
    gtk4::glib::source::timeout_add_local_once(std::time::Duration::from_secs(5), move || {
        // A failed chrome bridge must not leave recovery UI invisible.
        if let Some(rows) = fallback_rows.upgrade() {
            if rows.opacity() == 0.0 {
                gtk4::glib::g_warning!("Browser", "Header measurement timed out after 5s, showing bootstrap layout");
                rows.set_opacity(1.0);
            }
        }
    });
    content_box.append(&header_row);

    let tab_stack = Stack::new();
    tab_stack.set_vexpand(true);
    tab_stack.set_hexpand(true);
    tab_stack.add_css_class("browser-tab-stack");
    content_box.append(&tab_stack);
    root.set_child(Some(&content_box));

    // See BrowserState::link_status_label's own comment for why this must
    // be a real overlay child of `root` (spanning the whole window) rather
    // than a DOM element inside the header WebView.
    let link_status_label = Label::new(None);
    link_status_label.set_halign(gtk4::Align::Start);
    link_status_label.set_valign(gtk4::Align::End);
    link_status_label.add_css_class("browser-link-status");
    link_status_label.set_visible(false);
    link_status_label.set_wrap(false);
    link_status_label.set_ellipsize(gtk4::pango::EllipsizeMode::End);
    link_status_label.set_max_width_chars(60);
    root.add_overlay(&link_status_label);

    let transparent = gtk4::gdk::RGBA::builder().red(0.0).green(0.0).blue(0.0).alpha(0.0).build();
    chrome_webview.set_background_color(&transparent);

    let key_controller = gtk4::EventControllerKey::new();
    key_controller.set_propagation_phase(gtk4::PropagationPhase::Capture);
    let fullscreen_event_chrome = chrome_webview.downgrade();
    let fullscreen = BrowserFullscreen::install(window, &header_row, move |active, tab_id| {
        if let Some(chrome) = fullscreen_event_chrome.upgrade() {
            dispatch_browser_event(&chrome, "browser:fullscreen", serde_json::json!({ "active": active, "tabId": tab_id }));
        }
    });
    let fullscreen_key = fullscreen.clone();
    let fullscreen_key_chrome = chrome_webview.downgrade();

    key_controller.connect_key_pressed(move |_, key, _keycode, state| {
        let Some(fullscreen_key_chrome) = fullscreen_key_chrome.upgrade() else {
            return gtk4::glib::Propagation::Proceed;
        };
        let ctrl = state.contains(gtk4::gdk::ModifierType::CONTROL_MASK)
            || state.contains(gtk4::gdk::ModifierType::META_MASK);
        let shift = state.contains(gtk4::gdk::ModifierType::SHIFT_MASK);
        let alt = state.contains(gtk4::gdk::ModifierType::ALT_MASK);

        let key_name = key.name().unwrap_or_default().to_string();

        if key_name == "F11" && !ctrl && !shift && !alt {
            fullscreen_key.toggle();
            return gtk4::glib::Propagation::Stop;
        }
        if key_name == "Escape" {
            match escape_action(fullscreen_key.is_active(), fullscreen_key.page_active()) {
                EscapeAction::Page => return gtk4::glib::Propagation::Proceed,
                EscapeAction::LeaveWindow => {
                    fullscreen_key.leave();
                    return gtk4::glib::Propagation::Stop;
                }
                EscapeAction::Toolbar => {}
            }
        }

        let Some(js_to_eval) = chrome_shortcut_script(&key_name, ctrl, shift, alt) else {
            return gtk4::glib::Propagation::Proceed;
        };

        if types_in_address_bar(&key_name, ctrl, shift, alt) {
            fullscreen_key_chrome.grab_focus();
        }
        fullscreen_key_chrome.evaluate_javascript(&js_to_eval, None, None, None::<&gtk4::gio::Cancellable>, |_| {});
        gtk4::glib::Propagation::Stop
    });

    window.add_controller(key_controller);

    let is_dark_init = gtk4::Settings::default()
        .map(|s| s.is_gtk_application_prefer_dark_theme())
        .unwrap_or(true);
    let lang_init = std::env::var("LANGUAGE")
        .or_else(|_| std::env::var("LANG"))
        .unwrap_or_else(|_| "en".to_string())
        .split('.')
        .next()
        .unwrap_or("en")
        .to_string();

    // Cross-checked against Epiphany (embed/ephy-embed-prefs.c,
    // webkit_pref_callback_accept_languages): it calls
    // `webkit_web_context_set_preferred_languages()` on ONE explicit
    // WebKitWebContext (`ephy_embed_shell_get_web_context()`), and builds
    // every single WebView it ever creates against that exact same
    // context object. Two prior attempts here both called
    // `webkit6::WebContext::default()` from wherever they happened to run
    // and left it at that -- but every content WebView in `new_tab` below
    // was built with `.web_context()` never called on the builder at all,
    // so whether those views actually end up sharing "the default context"
    // in this WebKitGTK generation (vs. each getting an implicit private
    // one once a `network_session` is also specified) was never actually
    // verified, and empirically (live A/B testing via a header-echo
    // endpoint, including a brand-new tab) the real Accept-Language header
    // never changed. Storing one instance here and explicitly attaching it
    // to every WebView builder (both here and in new_tab) closes that gap
    // instead of relying on an unconfirmed implicit fallback.
    let web_context = browser_web_context();
    web_context.set_preferred_languages(&[&lang_init, "en-US", "en"]);
    // Location for the tabs a person allows to know it (no GeoClue on the image: an allowed
    // site got "position unavailable", shown as "location denied"; site_permissions.rs).
    crate::site_permissions::install_location_provider(&web_context);

    // Built once, shared by every content tab -- see BrowserState::settings.
    let settings = webkit6::Settings::new();
    crate::view_profile::apply_settings(&settings, crate::view_profile::Profile::Tab);

    let state = Rc::new(BrowserState {
        recent_hints: RefCell::new(HashMap::new()),
        profile,
        local_pages: Default::default(),
        tabs: RefCell::new(HashMap::new()),
        _active_tab_id: RefCell::new(None),
        session: RefCell::new(None),
        download_handler: RefCell::new(None),
        downloads_dir: RefCell::new(None),
        is_dark_theme: Cell::new(is_dark_init),
        current_language: RefCell::new(lang_init),
        network_notice: RefCell::new(crate::network_notice::NetworkNotice::default()),
        failed_loads: RefCell::new(HashMap::new()),
        theme_background: Cell::new(None),
        is_closing: Cell::new(false),
        pending_permissions: RefCell::new(HashMap::new()),
        pending_resubmission: RefCell::new(None),
        pending_script_dialogs: RefCell::new(HashMap::new()),
        pending_file_choosers: RefCell::new(HashMap::new()),
        pending_auth_requests: RefCell::new(HashMap::new()),
        pending_permission_queries: RefCell::new(HashMap::new()),
        web_context,
        settings,
        itp_enabled: Cell::new(true),
        spelling: Cell::new(false),
        link_status_label: link_status_label.clone(),
    });

    refresh_local_pages(&state, |_| {});

    // Closing a native window is the authoritative lifecycle boundary. Widget
    // destruction can be delayed by retained references after the compositor
    // has already unmapped the window, so tear down page processes first.
    // Only once the close is agreed (close_guard.rs): a kept window keeps its pages.
    let state_for_close = state.clone();
    let win_for_close = window.downgrade();
    let end_pages: std::rc::Rc<dyn Fn()> = std::rc::Rc::new(move || {
        if let Some(win) = win_for_close.upgrade() {
            GtkWindowExt::set_focus(&win, None::<&gtk4::Widget>);
        }
        terminate_browser_tabs(&state_for_close);
        if let Some(on_close) = on_close.as_ref() {
            on_close();
        }
    });
    crate::supervisor::install_webview_close_teardown(window, chrome_webview, Some(end_pages));

    // Enter in the address bar or the answer to a page's question is never also a key of the page.
    let state_for_keys = std::rc::Rc::downgrade(&state);
    crate::browser_key_owner::install(window, move |view| {
        state_for_keys.upgrade().is_some_and(|state| state.tabs.borrow().values().any(|tab| &tab.webview == view))
    });

    let state_for_destroy = state.clone();
    root.connect_destroy(move |_| {
        terminate_browser_tabs(&state_for_destroy);
    });

    // Resize-flicker fix: GtkStack only size-allocates its *visible* child,
    // so a background tab's WebView can be sized for a stale window size
    // until the moment it's activated -- a visible jump/flicker on tab
    // switch after a resize. Rather than continuously tracking window size
    // (a polling timer was tried and rejected on cost grounds -- most ticks
    // during a live drag would touch every tab for no reason), the actual
    // fix lives at the one place that matters: `switch_tab` explicitly
    // sizes the tab being shown to the stack's current allocation
    // immediately before making it visible, so it's never stale at the
    // moment it's needed. Zero ongoing cost -- nothing runs unless a tab is
    // actually being switched to.

    let state_clone = state.clone();
    // The chrome owns this handler. It must not retain its own WebView,
    // the parent window or the page stack after the window closes.
    let stack_weak = tab_stack.downgrade();
    let chrome_weak = chrome_webview.downgrade();
    let window_weak = window.downgrade();
    let header = header_row.downgrade();

    crate::native_bridge::register(chrome_cm, "browser", &crate::native_bridge::system_origins(), move |raw_str| {
        if state_clone.is_closing.get() { return; }
        let Some(tab_stack_clone) = stack_weak.upgrade() else { return };
        let Some(chrome_wv_clone) = chrome_weak.upgrade() else { return };
        let Some(browser_window_clone) = window_weak.upgrade() else { return };
        let parsed = serde_json::from_str::<Value>(raw_str);
        let data = match parsed {
            Ok(Value::String(s)) => serde_json::from_str::<Value>(&s).unwrap_or(Value::Null),
            Ok(v) => v,
            Err(_) => return,
        };
        let Some(action) = data["action"].as_str() else { return; };
        let request_id = data["requestId"].as_str().map(str::to_string);
        let known_action = matches!(
            action,
            "new_tab"
                | "switch_tab"
                | "focus_active_tab"
                | "close_tab"
                | "try_close_tab"
                | "discard_tab"
                | "navigate"
                | "hint_origin"
                | "go_back"
                | "go_forward"
                | "reload"
                | "reload_bypass_cache"
                | "stop"
                | "find"
                | "zoom"
                | "mute_tab"
                | "set_theme"
                | "set_language"
                | "set_network_notice"
                | "clear_browsing_data"
                | "clear_site_data"
                | "set_link_status"
                | "set_downloads_dir"
                | "set_notification_answers"
                | "set_tracking_prevention"
                | "set_spelling"
                | "check_word"
                | "learn_word"
                | "evaluate_js"
                | "editing_command"
                | "download_uri"
                | "save_page"
                | "fetch_image"
                | "copy_png"
                | "start_download"
                | "cancel_download"
                | "list_downloads"
                | "load_html"
                | "get_page_source"
                | "inspect"
                | "print"
                | "toggle_fullscreen"
                | "set_chrome_height"
                | "respond_permission"
                | "respond_resubmission"
                | "respond_script_dialog"
                | "respond_file_chooser"
                | "respond_auth"
                | "respond_permission_query"
                | "release_profile"
        );

        if !known_action {
            if let Some(request_id) = request_id {
                dispatch_browser_event(
                    &chrome_wv_clone,
                    "browser:ack",
                    serde_json::json!({
                        "ok": false,
                        "requestId": request_id,
                        "error": { "code": "UNKNOWN_ACTION", "message": format!("Unknown browser action: {action}") }
                    }),
                );
            }
            return;
        }

        let mut deferred_ack = false;
        match action {
            "new_tab" => {
                let tab_id = data["tabId"].as_str().unwrap_or("tab_1").to_string();
                let raw_url = data["url"].as_str().unwrap_or("about:newtab").to_string();
                let is_incognito = state_clone.profile.private;
                let activate = data["active"].as_bool().unwrap_or(true);
                create_content_tab(
                    &state_clone,
                    &chrome_wv_clone,
                    &tab_stack_clone,
                    &browser_window_clone,
                    &fullscreen,
                    tab_id,
                    raw_url,
                    is_incognito,
                    activate,
                    None,
                );
            }
            "focus_active_tab" => {
                // Give the page keyboard focus without activating a background window.
                if let Some(tab_id) = data["tabId"].as_str() {
                    if state_clone._active_tab_id.borrow().as_deref() == Some(tab_id) {
                        let view = state_clone.tabs.borrow().get(tab_id).map(|tab| tab.webview.clone());
                        if let Some(view) = view {
                            view.grab_focus();
                        }
                    }
                }
            }
            "switch_tab" => {
                if state_clone._active_tab_id.borrow().as_deref() != data["tabId"].as_str() {
                    cancel_resubmission(&state_clone);
                    // Only a real change of tab: the chrome also re-selects the tab it shows.
                    fullscreen.leave();
                }
                if let Some(tab_id) = data["tabId"].as_str() {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        // Every content WebView already has hexpand/vexpand
                        // set at creation (see new_tab/create_content_tab),
                        // so it naturally fills the tab stack -- pinning an
                        // explicit set_size_request here to whatever size
                        // the stack happened to be at switch time served no
                        // purpose but left that webview with a hard minimum
                        // size baked in from mid-session. Confirmed live
                        // 2026-08-27 this broke maximize/restore once more
                        // than one tab existed: restoring from maximized
                        // computed the window's natural size partly from
                        // this stale, now-wrong pinned size instead of
                        // shrinking freely back to the pre-maximize size.
                        tab.webview.set_visible(true);
                    }
                    tab_stack_clone.set_visible_child_name(tab_id);
                    *state_clone._active_tab_id.borrow_mut() = Some(tab_id.to_string());
                }
            }
            "respond_permission" => {
                if let Some(request_id) = data["requestId"].as_str() {
                    if let Some(request) = state_clone.pending_permissions.borrow_mut().remove(request_id) {
                        if data["allow"].as_bool().unwrap_or(false) {
                            request.allow();
                        } else {
                            request.deny();
                        }
                    } else if let Some((tab, page)) = state_clone.local_pages.answer(request_id, data["allow"].as_bool() == Some(true)) {
                        refresh_local_pages(&state_clone, move |state| {
                            let view = state.tabs.borrow().get(&tab).map(|tab| tab.webview.clone());
                            if let Some(view) = view.filter(|view| view.uri().is_some_and(|uri| crate::local_pages::page_of(&uri) == page)) {
                                view.reload();
                            }
                        });
                    }
                }
                refocus_active_tab(&state_clone, &browser_window_clone);
            }
            "respond_resubmission" => {
                if let (Some(key), Some(tab)) = (data["requestId"].as_str(), data["tabId"].as_str()) {
                    let pending = take_resubmission(&mut state_clone.pending_resubmission.borrow_mut(), key, tab);
                    if let Some(decision) = pending {
                        if data["allow"].as_bool() == Some(true)
                            && state_clone._active_tab_id.borrow().as_deref() == Some(tab)
                            && state_clone.tabs.borrow().contains_key(tab)
                        {
                            decision.use_();
                        } else {
                            decision.ignore();
                        }
                    }
                }
                refocus_active_tab(&state_clone, &browser_window_clone);
            }
            "respond_script_dialog" => {
                if let Some(request_id) = data["requestId"].as_str() {
                    if let Some(dialog) = state_clone.pending_script_dialogs.borrow_mut().remove(request_id) {
                        if let Some(text) = data["text"].as_str() {
                            dialog.prompt_set_text(text);
                        }
                        dialog.confirm_set_confirmed(data["confirmed"].as_bool().unwrap_or(false));
                        dialog.close();
                    }
                }
                refocus_active_tab(&state_clone, &browser_window_clone);
            }
            "respond_file_chooser" => {
                if let Some(request_id) = data["requestId"].as_str() {
                    if let Some(request) = state_clone.pending_file_choosers.borrow_mut().remove(request_id) {
                        let paths: Vec<String> = data["paths"].as_array()
                            .map(|arr| arr.iter().filter_map(|v| v.as_str()).map(|p| format!("file://{p}")).collect())
                            .unwrap_or_default();
                        if paths.is_empty() {
                            request.cancel();
                        } else {
                            let refs: Vec<&str> = paths.iter().map(|s| s.as_str()).collect();
                            request.select_files(&refs);
                        }
                    }
                }
                refocus_active_tab(&state_clone, &browser_window_clone);
            }
            "respond_auth" => {
                if let Some(request_id) = data["requestId"].as_str() {
                    if let Some(request) = state_clone.pending_auth_requests.borrow_mut().remove(request_id) {
                        match (data["username"].as_str(), data["password"].as_str()) {
                            (Some(user), Some(pass)) => {
                                let credential = webkit6::Credential::new(user, pass, webkit6::CredentialPersistence::ForSession);
                                request.authenticate(Some(&credential));
                            }
                            _ => request.authenticate(None),
                        }
                    }
                }
                refocus_active_tab(&state_clone, &browser_window_clone);
            }
            "respond_permission_query" => {
                if let Some(request_id) = data["requestId"].as_str() {
                    if let Some(query) = state_clone.pending_permission_queries.borrow_mut().remove(request_id) {
                        let state = match data["state"].as_str() {
                            Some("granted") => webkit6::PermissionState::Granted,
                            Some("denied") => webkit6::PermissionState::Denied,
                            _ => webkit6::PermissionState::Prompt,
                        };
                        query.finish(state);
                    }
                }
            }
            "try_close_tab" => {
                // The page is asked before it goes (BrowserTabClosing.js). Typed text: the chrome asks
                // the person. Otherwise WebKit runs the page's beforeunload, which either shows
                // its question (script-dialog) or ends in the "close" signal above.
                if let Some(tab_id) = data["tabId"].as_str().map(str::to_string) {
                    let webview = state_clone.tabs.borrow().get(&tab_id).map(|tab| tab.webview.clone());
                    if let Some(webview) = webview {
                        let view = webview.clone();
                        let chrome = chrome_wv_clone.clone();
                        webview.evaluate_javascript(
                            crate::tab_lifecycle::TYPED_TEXT_SCRIPT,
                            Some(PAGE_WORLD),
                            None,
                            gtk4::gio::Cancellable::NONE,
                            move |outcome| {
                                if outcome.is_ok_and(|typed| typed.to_boolean()) {
                                    dispatch_browser_event(&chrome, "tab:close-unsaved", serde_json::json!({ "tabId": tab_id }));
                                } else {
                                    view.try_close();
                                }
                            },
                        );
                    } else {
                        dispatch_browser_event(&chrome_wv_clone, "tab:close-requested", serde_json::json!({ "tabId": tab_id }));
                    }
                }
            }
            "close_tab" => {
                if let Some(tab_id) = data["tabId"].as_str() {
                    if state_clone._active_tab_id.borrow().as_deref() == Some(tab_id) {
                        cancel_resubmission(&state_clone);
                    }
                    fullscreen.page_gone(tab_id);
                    let removed = state_clone.tabs.borrow_mut().remove(tab_id);
                    if let Some(tab) = removed {
                        tab_stack_clone.remove(&tab.webview);
                        let shared = process_still_used(&state_clone, &tab);
                        terminate_tab(tab, shared);
                        release_idle_session(&state_clone);
                    }
                    if let Some(next_id) = data["nextTabId"].as_str() {
                        tab_stack_clone.set_visible_child_name(next_id);
                        *state_clone._active_tab_id.borrow_mut() = Some(next_id.to_string());
                    }
                }
            }
            "discard_tab" => {
                // Asked by the chrome's idle policy or by memory pressure. The chrome keeps the
                // tab's title, favicon, URL and (from the probe) scroll position, and reloads it
                // when it is selected again.
                if let Some(tab_id) = data["tabId"].as_str() {
                    let reason = data["reason"].as_str().unwrap_or("memory-pressure").to_string();
                    let skipped = |chrome: &WebView, tab_id: &str, why: &str| {
                        dispatch_browser_event_now(chrome, &[(
                            "tab:discard-skipped".to_string(),
                            serde_json::json!({ "tabId": tab_id, "reason": why }),
                        )]);
                    };
                    let webview = state_clone.tabs.borrow().get(tab_id).map(|tab| tab.webview.clone());
                    if let Some(webview) = webview {
                        let activity = |wv: &WebView, active: bool| crate::tab_lifecycle::TabActivity {
                            active,
                            playing_audio: wv.is_playing_audio(),
                            capturing: [wv.camera_capture_state(), wv.microphone_capture_state(), wv.display_capture_state()]
                                .iter()
                                .any(|state| *state != webkit6::MediaCaptureState::None),
                        };
                        let is_active = state_clone._active_tab_id.borrow().as_deref() == Some(tab_id);
                        if let Some(why) = crate::tab_lifecycle::discard_block_reason(activity(&webview, is_active)) {
                            skipped(&chrome_wv_clone, tab_id, why);
                        } else {
                            let state = state_clone.clone();
                            let stack = tab_stack_clone.clone();
                            let chrome = chrome_wv_clone.clone();
                            let tab_id = tab_id.to_string();
                            webview.evaluate_javascript(
                                crate::tab_lifecycle::DISCARD_PROBE_SCRIPT,
                                Some(PAGE_WORLD),
                                None,
                                gtk4::gio::Cancellable::NONE,
                                move |outcome| {
                                    let json = outcome.ok().and_then(|value| value.to_json(0)).map(|json| json.to_string());
                                    let probe = crate::tab_lifecycle::parse_discard_probe(json.as_deref());
                                    // Checked again: the person may have switched to it, or it
                                    // started playing, while the probe ran.
                                    let Some((webview, retained)) = state.tabs.borrow().get(&tab_id)
                                        .map(|tab| (tab.webview.clone(), tab.retain_document.get())) else { return };
                                    let is_active = state._active_tab_id.borrow().as_deref() == Some(tab_id.as_str());
                                    let blocked = crate::tab_lifecycle::discard_block_reason(activity(&webview, is_active))
                                        .or(retained.then_some("frame-busy"))
                                        .or(probe.dirty.then_some("unsaved-input"));
                                    if let Some(why) = blocked {
                                        skipped(&chrome, &tab_id, why);
                                        return;
                                    }
                                    // Taken out first: the tabs map must not stay borrowed while
                                    // process_still_used reads it.
                                    let removed = state.tabs.borrow_mut().remove(&tab_id);
                                    if let Some(tab) = removed {
                                        stack.remove(&tab.webview);
                                        let shared = process_still_used(&state, &tab);
                                        terminate_tab(tab, shared);
                                        release_idle_session(&state);
                                        dispatch_browser_event(
                                            &chrome,
                                            "tab:discarded",
                                            serde_json::json!({
                                                "tabId": tab_id, "reason": reason,
                                                "scrollX": probe.scroll_x, "scrollY": probe.scroll_y
                                            }),
                                        );
                                    }
                                },
                            );
                        }
                    } else {
                        skipped(&chrome_wv_clone, tab_id, "not-found");
                    }
                }
            }
            "release_profile" => {
                // Before a profile's files are removed. Answers "released" or "busy"; the remover
                // asks every Browser process (desktop shell and Browser service) and still waits
                // for WebKit to close the files.
                let route = data["profileId"].as_str().filter(|id| *id != "default")
                    .map(|id| format!("http://localhost:7070/browser?browserProfileId={id}"));
                let dir = route.as_deref().and_then(crate::browser_profile::BrowserProfile::parse)
                    .and_then(|profile| profile.data_dir(&gtk4::glib::user_data_dir()));
                if let Some(rid) = request_id.clone() {
                    deferred_ack = true;
                    let ack = match dir {
                        Some(dir) => serde_json::json!({
                            "ok": true, "requestId": rid,
                            "status": if release_profile_session(&dir) { "released" } else { "busy" }
                        }),
                        None => serde_json::json!({
                            "ok": false, "requestId": rid,
                            "error": { "code": "INVALID_PROFILE", "message": "Not a removable Browser profile" }
                        }),
                    };
                    dispatch_browser_event(&chrome_wv_clone, "browser:ack", ack);
                } else if let Some(dir) = dir {
                    release_profile_session(&dir);
                }
            }
            "hint_origin" => {
                if let (Some(id), Some(origin)) = (data["tabId"].as_str(), data["origin"].as_str()) {
                    let active = state_clone._active_tab_id.borrow().as_deref() == Some(id);
                    if let Some(host) = hint_host(origin, state_clone.profile.private, active) {
                        let mut recent = state_clone.recent_hints.borrow_mut();
                        recent.retain(|_, at| at.elapsed().as_secs() < 10);
                        if recent.len() < 3 && !recent.contains_key(origin) {
                            recent.insert(origin.to_owned(), std::time::Instant::now());
                            drop(recent);
                            let view = state_clone.tabs.borrow().get(id).map(|tab| tab.webview.clone());
                            if let Some(view) = view {
                                hint_browser_origin(&view, &host, origin);
                            }
                        }
                    }
                }
            }
            "navigate" => {
                if let (Some(tab_id), Some(url)) = (data["tabId"].as_str(), data["url"].as_str()) {
                    let parts = state_clone.tabs.borrow().get(tab_id).map(|tab| (tab.webview.clone(), tab.own_page.clone(), tab.error_page_commit.clone()));
                    if let Some((view, own_page, error_page_commit)) = parts {
                        open_in_tab(&state_clone, &chrome_wv_clone, tab_id, &view, &own_page, &error_page_commit, url);
                    }
                }
            }
            "go_back" => {
                if let Some(tab_id) = data["tabId"].as_str() {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        tab.webview.go_back();
                    }
                }
            }
            "go_forward" => {
                if let Some(tab_id) = data["tabId"].as_str() {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        tab.webview.go_forward();
                    }
                }
            }
            "reload" => {
                if let Some(tab_id) = data["tabId"].as_str() {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        tab.webview.reload();
                    }
                }
            }
            "reload_bypass_cache" => {
                if let Some(tab_id) = data["tabId"].as_str() {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        tab.webview.reload_bypass_cache();
                    }
                }
            }
            "stop" => {
                if let Some(tab_id) = data["tabId"].as_str() {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        tab.webview.stop_loading();
                    }
                }
            }
            "find" => {
                if let (Some(tab_id), Some(text)) = (data["tabId"].as_str(), data["text"].as_str()) {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        if let Some(finder) = tab.webview.find_controller() {
                            if text.is_empty() {
                                finder.search_finish();
                            } else {
                                let forward = data["forward"].as_bool().unwrap_or(true);
                                let mut options = webkit6::FindOptions::WRAP_AROUND;
                                if !forward { options |= webkit6::FindOptions::BACKWARDS; }
                                if !data["caseSensitive"].as_bool().unwrap_or(false) {
                                    options |= webkit6::FindOptions::CASE_INSENSITIVE;
                                }
                                finder.search(text, options.bits(), 100);
                                // search() alone never fires counted_matches --
                                // that signal only responds to an explicit
                                // count_matches() call (see the connect_*
                                // handlers registered once per tab above).
                                finder.count_matches(text, options.bits(), 100);
                            }
                        }
                    }
                }
            }
            "zoom" => {
                if let (Some(tab_id), Some(factor)) = (data["tabId"].as_str(), data["factor"].as_f64()) {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        tab.webview.set_zoom_level(factor);
                    }
                }
            }
            "mute_tab" => {
                if let (Some(tab_id), Some(mute)) = (data["tabId"].as_str(), data["mute"].as_bool()) {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        tab.webview.set_is_muted(mute);
                    }
                }
            }
            "set_theme" => {
                // AppMageOS has no separate desktop-portal color-scheme --
                // this app's own dark/light setting IS the system theme, so
                // `prefers-color-scheme`-aware sites (appmage.online,
                // os.appmage.online) are meant to follow it live, same as
                // Epiphany forwarding the real ambient GtkSettings value.
                // Confirmed live 2026-08-26 that dropping the
                // gtk-application-prefer-dark-theme push entirely (in an
                // earlier pass, to fix workspace.google.com rendering with a
                // black background) also killed real-time light/dark
                // switching for every content page -- they were left frozen
                // at whatever the ambient value was at boot. The actual
                // root cause of the black-background bug was the content
                // WebView's native compositor background always being
                // painted dark to match our chrome (see new_tab, now fixed
                // to always use the light background regardless of theme),
                // not this setting -- so it's restored here; the two fixes
                // are independent and both stay in effect.
                let mode = data["theme"].as_str().unwrap_or("dark");
                let is_dark = mode != "light";
                state_clone.is_dark_theme.set(is_dark);
                // The chrome's computed theme surface (opaque colours only), for our own pages.
                state_clone.theme_background.set(data["background"].as_str().and_then(crate::browser_background::parse_css_color));
                repaint_browser_pages(&state_clone);
                if let Some(gtk_settings) = gtk4::Settings::default() {
                    gtk_settings.set_gtk_application_prefer_dark_theme(is_dark);
                }
                crate::bridge::set_app_window_theme(is_dark);
            }
            "set_network_notice" => {
                let next = crate::network_notice::NetworkNotice::from_json(&data);
                crate::browser_downloads::set_offline(next.offline());
                let previous = state_clone.network_notice.replace(next);
                // Back online: each load-failed page reloads its own address once (no
                // timer, no probe of our own; First-Run spec §2 rule 2). A tab that moved on is
                // left alone.
                if crate::network_notice::NetworkNotice::reconnected(&previous, &state_clone.network_notice.borrow()) {
                    reload_failed_tabs(&state_clone);
                }
            }
            "set_language" => {
                if let Some(lang) = data["language"].as_str() {
                    let lang_tag = format!("{}.UTF-8", lang);
                    unsafe {
                        std::env::set_var("LANGUAGE", lang);
                        std::env::set_var("LANG", &lang_tag);
                        std::env::set_var("LC_MESSAGES", &lang_tag);
                    }
                    state_clone.current_language.replace(lang.to_string());
                    // Now the exact same WebContext instance every content
                    // WebView is actually built against (see
                    // attach_browser_engine's `.web_context(&state.web_context)`)
                    // -- previously this called `WebContext::default()`
                    // fresh here, which was never confirmed to be the same
                    // object our views use at all.
                    state_clone.web_context.set_preferred_languages(&[lang, "en-US", "en"]);
                    crate::browser_spelling::apply(&state_clone.web_context, lang, state_clone.spelling.get());
                    let override_js = language_script(lang);
                    let new_user_script = webkit6::UserScript::new(
                        &override_js,
                        webkit6::UserContentInjectedFrames::AllFrames,
                        webkit6::UserScriptInjectionTime::Start,
                        &[],
                        &[],
                    );
                    for tab in state_clone.tabs.borrow().values() {
                        // Live-eval covers the *currently loaded* document
                        // immediately; separately, replacing the tab's own
                        // persisted UserScript (baked with the language
                        // string at tab-creation time, in `new_tab` below)
                        // is required too -- confirmed live 2026-08-26 that
                        // without this, switching language back and then
                        // reloading (or navigating) that same tab silently
                        // reverted to whatever language was active when the
                        // tab was first created, since the frozen old script
                        // re-runs at the start of every future navigation in
                        // that tab, overwriting the live-eval's effect.
                        // Only the language script is swapped: remove_all_scripts() here also
                        // dropped the TLS-proceed, password and tab-lifecycle scripts.
                        tab.webview.evaluate_javascript(&override_js, None, None, gtk4::gio::Cancellable::NONE, |_| {});
                        if let Some(cm) = tab.webview.user_content_manager() {
                            cm.remove_script(&tab.language_script.borrow());
                            cm.add_script(&new_user_script);
                            *tab.language_script.borrow_mut() = new_user_script.clone();
                        }
                        // The Accept-Language header fix above (decide_policy)
                        // only takes effect on the *next* navigation -- an
                        // already-rendered page's server-chosen language
                        // can't change retroactively. Confirmed live
                        // 2026-08-26 this made language switching look like
                        // it "only applies after a shell restart": nothing
                        // actually reloads already-open tabs, so users saw
                        // no change until the whole shell (and every tab
                        // with it) restarted. Reloading here re-navigates
                        // every open tab immediately with the header fix
                        // already wired to read the just-updated language.
                        tab.webview.reload();
                    }
                }
            }
            "set_notification_answers" => {
                if let Some(profile) = state_clone.profile.shared_key() {
                    let origins = |field: &str| data[field].as_array().into_iter().flatten().filter_map(|origin| origin.as_str())
                        .filter_map(crate::app_scope::origin_of).collect::<HashSet<_>>();
                    NOTIFICATION_ANSWERS.with(|all| all.borrow_mut().insert(profile, (origins("allowed"), origins("blocked"))));
                }
            }
            "set_downloads_dir" => {
                // Settings page's downloads-location field. `null`/absent
                // reverts to the real XDG Downloads dir (wire_download_manager's
                // own fallback). Only ever consulted live at the top of a
                // fresh "download-started", so this takes effect on the
                // very next download with no rewiring or restart needed.
                let dir = data["dir"].as_str().filter(|s| !s.is_empty()).map(std::path::PathBuf::from);
                state_clone.downloads_dir.replace(dir);
            }
            "set_tracking_prevention" => {
                let enabled = data["enabled"].as_bool().unwrap_or(true);
                state_clone.itp_enabled.set(enabled);
                if let Some(session) = state_clone.session.borrow().as_ref() {
                    session.set_itp_enabled(enabled);
                }
            }
            "set_spelling" => {
                state_clone.spelling.set(data["enabled"].as_bool() == Some(true));
                crate::browser_spelling::apply(&state_clone.web_context, &state_clone.current_language.borrow(), state_clone.spelling.get());
            }
            "check_word" | "learn_word" => {
                if let (Some(rid), Some(word)) = (request_id.clone(), data["word"].as_str()) {
                    deferred_ack = true;
                    let language = state_clone.current_language.borrow();
                    let answer = if action == "learn_word" {
                        serde_json::json!({ "ok": crate::browser_spelling::learn(&language, word), "requestId": rid })
                    } else {
                        serde_json::json!({ "ok": true, "requestId": rid, "guesses": crate::browser_spelling::guesses(&language, word) })
                    };
                    dispatch_browser_event(&chrome_wv_clone, "browser:ack", answer);
                }
            }
            "clear_browsing_data" => {
                // Honor the requested data-type/time-range scope from the
                // clear-data UI instead of always clearing a fixed broad set
                // from the ambient default session.
                let requested_types: Vec<String> = data["types"]
                    .as_array()
                    .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                    .unwrap_or_else(|| vec![
                        "cookies".to_string(),
                        "cache".to_string(),
                        "storage".to_string(),
                    ]);

                let mut types = webkit6::WebsiteDataTypes::empty();
                for t in &requested_types {
                    match t.as_str() {
                        "cookies" => types |= webkit6::WebsiteDataTypes::COOKIES,
                        "cache" => {
                            types |= webkit6::WebsiteDataTypes::DISK_CACHE
                                | webkit6::WebsiteDataTypes::MEMORY_CACHE
                                | webkit6::WebsiteDataTypes::OFFLINE_APPLICATION_CACHE;
                        }
                        "storage" => {
                            types |= webkit6::WebsiteDataTypes::LOCAL_STORAGE
                                | webkit6::WebsiteDataTypes::SESSION_STORAGE
                                | webkit6::WebsiteDataTypes::INDEXEDDB_DATABASES;
                        }
                        // "history" would be the browser-owned visit store;
                        // no such store exists yet (native browser.rs has no
                        // durable history implementation), so requesting it
                        // is a no-op rather than a silent false success.
                        _ => {}
                    }
                }

                let time_range = data["timeRange"].as_str().unwrap_or("all");
                let span_seconds: i64 = match time_range {
                    "hour" => 60 * 60,
                    "day" => 24 * 60 * 60,
                    "week" => 7 * 24 * 60 * 60,
                    // "all" (or unrecognized) clears everything: WebKit treats
                    // a zero TimeSpan as "since the epoch".
                    _ => 0,
                };
                let time_span = if span_seconds == 0 {
                    gtk4::glib::TimeSpan::from_seconds(0)
                } else {
                    // WebsiteDataManager::clear() removes data modified within
                    // the *last* `time_span` before now, so pass the requested
                    // recency window directly.
                    gtk4::glib::TimeSpan::from_seconds(span_seconds)
                };

                // Deferred ack: the previous immediate "accepted" ack fired
                // before `manager.clear()`'s own async callback ever ran, so
                // the clear-data dialog's JS had no way to tell real
                // completion from "request merely sent" -- confirmed live
                // 2026-08-26 ("clear history works but no progress when
                // clearing"), since the dialog closed the instant the
                // request left the panel rather than when data was
                // actually gone.
                if !types.is_empty() {
                    let session = window_session(&state_clone, &chrome_wv_clone);
                    if let Some(manager) = session.website_data_manager() {
                        deferred_ack = true;
                        // `manager.clear()`'s callback bound requires `Send`
                        // even though it actually runs back on this same
                        // main loop -- WebView itself isn't Send, so a
                        // plain clone can't cross that bound. `SendWeakRef`
                        // is the same purpose-built wrapper already used
                        // for the favicon background-thread hop above:
                        // safe to carry, only ever upgraded back on the
                        // main thread inside the callback.
                        let chrome = gtk4::glib::SendWeakRef::from(chrome_wv_clone.downgrade());
                        let ack_request_id = request_id.clone();
                        manager.clear(types, time_span, gtk4::gio::Cancellable::NONE, move |result| {
                            if let (Some(rid), Some(chrome)) = (ack_request_id, chrome.upgrade()) {
                                dispatch_browser_event(&chrome, "browser:ack", cleared_ack(&rid, result.map_err(|err| err.to_string())));
                            }
                        });
                    } else if let Some(rid) = &request_id {
                        deferred_ack = true;
                        dispatch_browser_event(&chrome_wv_clone, "browser:ack", cleared_ack(rid, Err("No website data manager".to_string())));
                    }
                }
            }
            "clear_site_data" => {
                // Site Settings' per-site "clear data for this site" action
                // -- distinct from the whole-browser Clear Browsing Data
                // dialog above. WebKit has no clear-by-origin call; it only
                // supports fetch() (list every origin's WebsiteData) then
                // remove() (delete specific WebsiteData entries), so this
                // fetches everything and filters down to entries whose
                // `.name()` (a bare host, e.g. "os.appmage.online", no
                // scheme) matches the requested origin's host.
                if let Some(origin) = data["origin"].as_str().map(str::to_string) {
                    let types = webkit6::WebsiteDataTypes::COOKIES
                        | webkit6::WebsiteDataTypes::DISK_CACHE
                        | webkit6::WebsiteDataTypes::MEMORY_CACHE
                        | webkit6::WebsiteDataTypes::OFFLINE_APPLICATION_CACHE
                        | webkit6::WebsiteDataTypes::LOCAL_STORAGE
                        | webkit6::WebsiteDataTypes::SESSION_STORAGE
                        | webkit6::WebsiteDataTypes::INDEXEDDB_DATABASES;
                    let session = window_session(&state_clone, &chrome_wv_clone);
                    if let Some(manager) = session.website_data_manager() {
                        deferred_ack = true;
                        let chrome = gtk4::glib::SendWeakRef::from(chrome_wv_clone.downgrade());
                        let ack_request_id = request_id.clone();
                        let manager_for_remove = manager.clone();
                        manager.fetch(types, gtk4::gio::Cancellable::NONE, move |result| {
                            let Ok(all_data) = result else {
                                if let (Some(rid), Some(chrome)) = (ack_request_id, chrome.upgrade()) {
                                    dispatch_browser_event(&chrome, "browser:ack", serde_json::json!({
                                        "ok": false, "requestId": rid,
                                        "error": { "code": "FETCH_FAILED", "message": "Unable to list site data" }
                                    }));
                                }
                                return;
                            };
                            // B-CLEAR-1: WebKit groups site data by registrable domain, not origin.
                            let matching: Vec<webkit6::WebsiteData> = all_data.into_iter()
                                .filter(|d| d.name().is_some_and(|n| website_data_belongs_to(&origin, &n)))
                                .collect();
                            let matching_refs: Vec<&webkit6::WebsiteData> = matching.iter().collect();
                            if matching_refs.is_empty() {
                                if let (Some(rid), Some(chrome)) = (ack_request_id, chrome.upgrade()) {
                                    dispatch_browser_event(&chrome, "browser:ack", serde_json::json!({
                                        "ok": true, "requestId": rid, "status": "nothing-stored"
                                    }));
                                }
                                return;
                            }
                            manager_for_remove.remove(types, &matching_refs, gtk4::gio::Cancellable::NONE, move |result| {
                                if let (Some(rid), Some(chrome)) = (ack_request_id, chrome.upgrade()) {
                                    dispatch_browser_event(&chrome, "browser:ack", cleared_ack(&rid, result.map_err(|err| err.to_string())));
                                }
                            });
                        });
                    } else if let Some(rid) = &request_id {
                        deferred_ack = true;
                        dispatch_browser_event(&chrome_wv_clone, "browser:ack", cleared_ack(rid, Err("No website data manager".to_string())));
                    }
                }
            }
            "set_link_status" => {
                // JS (OsBrowserApp._updateLinkStatus) still owns formatting
                // and show/hide decisions; this just paints the result onto
                // a real window-spanning overlay label instead of a DOM node
                // trapped in the header WebView (see
                // BrowserState::link_status_label's comment).
                match data["text"].as_str() {
                    Some(text) if !text.is_empty() => {
                        state_clone.link_status_label.set_label(text);
                        state_clone.link_status_label.set_visible(true);
                    }
                    _ => state_clone.link_status_label.set_visible(false),
                }
            }
            "evaluate_js" => {
                if let (Some(tab_id), Some(script)) = (data["tabId"].as_str(), data["script"].as_str()) {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        if let Some(evaluation_request_id) = request_id.clone() {
                            deferred_ack = true;
                            let chrome = chrome_wv_clone.clone();
                            // The chrome's page scripts (page reading, form filling, saved-password
                            // fill) run in the private world: same DOM, but the page can neither see
                            // nor tamper with them.
                            tab.webview.evaluate_javascript(script, Some(PAGE_WORLD), None, gtk4::gio::Cancellable::NONE, move |outcome| {
                                match outcome {
                                    Ok(value) => {
                                        let result = value.to_json(0)
                                            .and_then(|json| serde_json::from_str::<Value>(&json).ok())
                                            .unwrap_or(Value::Null);
                                        dispatch_browser_event(&chrome, "browser:ack", serde_json::json!({
                                            "ok": true, "requestId": evaluation_request_id, "result": result
                                        }));
                                    }
                                    Err(error) => dispatch_browser_event(&chrome, "browser:ack", serde_json::json!({
                                        "ok": false,
                                        "requestId": evaluation_request_id,
                                        "error": { "code": "EVALUATION_FAILED", "message": error.to_string() }
                                    }))
                                }
                            });
                        }
                    }
                }
            }
            "editing_command" => {
                if let (Some(tab_id), Some(command)) = (data["tabId"].as_str(), data["command"].as_str()) {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        tab.webview.execute_editing_command(command);
                    }
                }
            }
            "download_uri" => {
                if let (Some(tab_id), Some(uri)) = (data["tabId"].as_str(), data["uri"].as_str().filter(|uri| !is_gateway_address(uri))) {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        let download = tab.webview.download_uri(uri);
                        if data["ask"].as_bool() == Some(true) {
                            if let Some(download) = download { crate::browser_downloads::ask_where(&download); }
                        }
                    }
                }
            }
            "save_page" => {
                let view = data["tabId"].as_str().and_then(|id| state_clone.tabs.borrow().get(id).map(|tab| tab.webview.clone()));
                if let (Some(rid), Some(view), Some(path)) = (request_id.clone(), view, data["path"].as_str().filter(|path| path.starts_with('/'))) {
                    deferred_ack = true;
                    let chrome = chrome_wv_clone.downgrade();
                    crate::browser_save_page::save(&view, path, move |result| {
                        let Some(chrome) = chrome.upgrade() else { return };
                        dispatch_browser_event(&chrome, "browser:ack", match result {
                            Ok(()) => serde_json::json!({ "ok": true, "requestId": rid, "saved": true }),
                            Err(error) => serde_json::json!({ "ok": false, "requestId": rid, "error": { "code": "SAVE_FAILED", "message": error.to_string() } }),
                        });
                    });
                }
            }
            "fetch_image" => {
                let view = data["tabId"].as_str().and_then(|id| state_clone.tabs.borrow().get(id).map(|tab| tab.webview.clone()));
                let uri = data["uri"].as_str().filter(|uri| crate::browser_copy_image::is_web_address(uri) && !is_gateway_address(uri));
                if let (Some(rid), Some(session), Some(uri)) = (request_id.clone(), view.and_then(|view| view.network_session()), uri) {
                    deferred_ack = true;
                    let chrome = chrome_wv_clone.downgrade();
                    crate::browser_copy_image::fetch(&session, uri, move |result| {
                        let Some(chrome) = chrome.upgrade() else { return };
                        dispatch_browser_event(&chrome, "browser:ack", match result {
                            Ok((mime, data)) => serde_json::json!({ "ok": true, "requestId": rid, "mimeType": mime, "data": data }),
                            Err(message) => serde_json::json!({ "ok": false, "requestId": rid, "error": { "code": "IMAGE_FAILED", "message": message } }),
                        });
                    });
                }
            }
            "copy_png" => {
                if let (Some(rid), Some(png)) = (request_id.clone(), data["data"].as_str()) {
                    if let Err(message) = crate::browser_copy_image::put_on_clipboard(&chrome_wv_clone, png) {
                        deferred_ack = true;
                        dispatch_browser_event(&chrome_wv_clone, "browser:ack", serde_json::json!({
                            "ok": false, "requestId": rid, "error": { "code": "CLIPBOARD_FAILED", "message": message }
                        }));
                    }
                }
            }
            "start_download" => {
                if let Some(id) = data["downloadId"].as_str() {
                    match data["path"].as_str().map(std::path::PathBuf::from).filter(|path| path.is_absolute()) {
                        Some(path) => crate::browser_downloads::start_as(id, path),
                        None => crate::browser_downloads::start(id, data["dir"].as_str()),
                    }
                }
            }
            "cancel_download" => {
                if let Some(id) = data["downloadId"].as_str() { crate::browser_downloads::cancel(id); }
            }
            "list_downloads" => {
                if let Some(rid) = request_id.clone() {
                    deferred_ack = true;
                    dispatch_browser_event(&chrome_wv_clone, "browser:ack", serde_json::json!({
                        "ok": true, "requestId": rid, "downloads": crate::browser_downloads::statuses(state_clone.profile.shared_key().as_deref())
                    }));
                }
            }
            "load_html" => {
                if let (Some(tab_id), Some(html)) = (data["tabId"].as_str(), data["html"].as_str()) {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        tab.webview.load_html(html, data["baseUri"].as_str().filter(|base| !is_gateway_address(base)));
                    }
                }
            }
            "get_page_source" => {
                if let Some(tab_id) = data["tabId"].as_str() {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        if let (Some(resource), Some(source_request_id)) =
                            (tab.webview.main_resource(), request_id.clone())
                        {
                            deferred_ack = true;
                            let chrome = chrome_wv_clone.clone();
                            resource.data(gtk4::gio::Cancellable::NONE, move |outcome| {
                                match outcome {
                                    Ok(bytes) => dispatch_browser_event(
                                        &chrome,
                                        "browser:ack",
                                        serde_json::json!({
                                            "ok": true,
                                            "requestId": source_request_id,
                                            "source": String::from_utf8_lossy(&bytes).into_owned()
                                        }),
                                    ),
                                    Err(error) => dispatch_browser_event(
                                        &chrome,
                                        "browser:ack",
                                        serde_json::json!({
                                            "ok": false,
                                            "requestId": source_request_id,
                                            "error": { "code": "SOURCE_FAILED", "message": error.to_string() }
                                        }),
                                    ),
                                }
                            });
                        }
                    }
                }
            }
            "inspect" => {
                if let Some(tab_id) = data["tabId"].as_str() {
                    if let Some(tab) = state_clone.tabs.borrow().get(tab_id) {
                        if let Some(inspector) = tab.webview.inspector() {
                            inspector.show();
                        }
                    }
                }
            }
            "print" => {
                // GTK's own native print dialog (via WebKitPrintOperation),
                // not a custom in-app preview -- on Linux this already
                // includes "Print to File" (PDF) as a normal printer
                // choice, so this is a real, complete print flow end to
                // end, just not a bespoke UI.
                if let Some(tab_id) = data["tabId"].as_str() {
                    // `run_dialog` spins GTK's own nested main loop while the
                    // print dialog is open; any other handler that runs
                    // during that loop and touches `state_clone.tabs` (title
                    // updates, favicon events, etc. all borrow it) would hit
                    // a `BorrowError` panic against the borrow this used to
                    // hold for the whole call -- this is what actually
                    // crashed the shell on print (2026-08-26). Cloning the
                    // WebView and dropping the borrow first fixes it.
                    let webview = state_clone.tabs.borrow().get(tab_id).map(|tab| tab.webview.clone());
                    if let Some(webview) = webview {
                        let print_op = webkit6::PrintOperation::new(&webview);
                        crate::print_notice::on(&print_op);
                        print_op.run_dialog(Some(&browser_window_clone));
                    }
                }
            }
            "toggle_fullscreen" => {
                fullscreen.toggle();
            }
            "set_chrome_height" => {
                if let Some(height) = data["height"].as_i64() {
                    let h = height.clamp(40, 800) as i32;
                    if let Some(header_row) = header.upgrade() {
                        header_row.set_size_request(-1, h);
                    }
                    if let Some(rows) = browser_rows.upgrade() {
                        if rows.opacity() == 0.0 {
                            rows.set_opacity(1.0);
                        }
                        let first = mapped_at.take();
                        if let Some(private) = chrome_wv_clone.uri().as_deref().and_then(private_header) {
                            remember_header_height(private, h, first.is_some());
                        }
                        if let Some(start) = first {
                            let ms = start.elapsed().as_millis();
                            if let Some(seed) = seeded.get() {
                                gtk4::glib::g_debug!("Browser", "Header measured after {} ms, correction {} px", ms, h - seed);
                            } else {
                                gtk4::glib::g_debug!("Browser", "Cold header revealed after {} ms", ms);
                            }
                        }
                    }
                }
            }
            _ => {}
        }

        if !deferred_ack {
          if let Some(request_id) = request_id {
            dispatch_browser_event(
                &chrome_wv_clone,
                "browser:ack",
                serde_json::json!({
                    "ok": true,
                    "requestId": request_id,
                    "status": "accepted"
                }),
            );
          }
        }
    });

    root
}

/// B-CLEAR-2, B-CLEAR-4: a failed deletion is reported, never "cleared".
fn cleared_ack(request_id: &str, result: Result<(), String>) -> Value {
    match result {
        Ok(()) => serde_json::json!({ "ok": true, "requestId": request_id, "status": "cleared" }),
        Err(message) => serde_json::json!({
            "ok": false, "requestId": request_id,
            "error": { "code": "REMOVE_FAILED", "message": message }
        }),
    }
}

#[cfg(test)]
mod cleared_ack_tests {
    #[test]
    fn a_failed_deletion_is_never_reported_as_cleared() {
        let done = super::cleared_ack("r1", Ok(()));
        assert_eq!((done["ok"].as_bool(), done["status"].as_str()), (Some(true), Some("cleared")));
        let failed = super::cleared_ack("r1", Err("disk".into()));
        assert_eq!((failed["ok"].as_bool(), failed["status"].as_str()), (Some(false), None));
        assert_eq!(failed["requestId"], "r1");
    }
}

#[cfg(test)]
mod warm_start_tests {
    use super::{release_unused, switch_enabled};
    use std::collections::HashMap;
    use std::rc::Rc;

    #[test]
    fn speed_switches_are_on_unless_set_to_zero() {
        // The in-shell Browser has no unit Environment= lines, so unset means on.
        assert!(switch_enabled(None));
        assert!(switch_enabled(Some("1")));
        assert!(!switch_enabled(Some("0")));
    }

    #[test]
    fn a_pooled_session_stays_until_released_and_never_while_in_use() {
        let mut pool = HashMap::new();
        let session = Rc::new(());
        pool.insert("profile", session.clone());
        let in_use = |s: &Rc<()>| Rc::strong_count(s) > 1;
        assert!(!release_unused(&mut pool, &"profile", in_use), "a window still holds it");
        assert!(pool.contains_key("profile"));
        drop(session); // the last window closed: the pool alone keeps it warm
        assert!(pool.contains_key("profile"));
        assert!(release_unused(&mut pool, &"profile", in_use));
        assert!(pool.is_empty());
        assert!(release_unused(&mut pool, &"missing", in_use));
    }
}

#[cfg(test)]
mod recovery_page_tests {
    use super::{page_end, PageEnd};
    use webkit6::WebProcessTerminationReason as Reason;

    #[test]
    fn no_recovery_page_when_the_browser_ended_the_process_itself() {
        // Closing a tab or window, or discarding it for memory, ends its process through the
        // API. A recovery page loaded then starts a new web process for a tab nobody sees.
        for reason in [Reason::TerminatedByApi, Reason::Crashed, Reason::ExceededMemoryLimit] {
            assert_eq!(page_end(reason, true), None, "{reason:?}");
        }
    }

    #[test]
    fn an_open_tab_whose_page_ended_shows_why() {
        assert_eq!(page_end(Reason::Crashed, false), Some(PageEnd::Crashed));
        assert_eq!(page_end(Reason::ExceededMemoryLimit, false), Some(PageEnd::Memory));
        assert_eq!(page_end(Reason::TerminatedByApi, false), Some(PageEnd::Crashed));
    }
}

#[cfg(test)]
mod permission_origin_tests {
    use super::page_permission_origin;

    #[test]
    fn permissions_are_kept_per_site_not_per_page() {
        assert_eq!(page_permission_origin("https://os.appmage.online/admin/dashboard?x=1"), "https://os.appmage.online");
        assert_eq!(page_permission_origin("http://localhost:8080/a"), "http://localhost:8080");
        assert_eq!(page_permission_origin("about:blank"), "about:blank");
    }
}

// BROWSER-PASS (2026-12-12): rules in apps/browser/docs/usage.md.
#[cfg(test)]
mod browser_pass_tests {
    use crate::browser_downloads::destination as download_destination;
    use super::{chrome_shortcut_script, page_may_open_in_new_tab, types_in_address_bar, website_data_belongs_to};
    use std::path::{Path, PathBuf};

    #[test]
    fn downloads_stay_in_the_downloads_folder_with_a_plain_path() {
        // B-DL-1/2: no folder part survives, and the result is a path (WebKitGTK 6 rejects a URI).
        let dir = Path::new("/home/u/Downloads");
        let none = |_: &Path| false;
        for (suggested, expected) in [
            ("report.pdf", "report.pdf"),
            ("../evil.sh", "evil.sh"),
            ("/etc/passwd", "passwd"),
            ("a\\..\\b.txt", "b.txt"),
            ("", "download"),
            ("..", "download"),
            (".bashrc", "bashrc"),
        ] {
            let got = download_destination(dir, suggested, none);
            assert_eq!(got, dir.join(expected), "{suggested:?}");
            assert!(got.is_absolute() && !got.to_string_lossy().starts_with("file:"));
        }
    }

    #[test]
    fn downloads_never_overwrite() {
        // B-DL-3
        let dir = Path::new("/d");
        let taken: Vec<PathBuf> = ["/d/a.tar.gz", "/d/a.tar (1).gz", "/d/notes"].iter().map(PathBuf::from).collect();
        let is_taken = |p: &Path| taken.iter().any(|t| t == p);
        assert_eq!(download_destination(dir, "a.tar.gz", is_taken), PathBuf::from("/d/a.tar (2).gz"));
        assert_eq!(download_destination(dir, "notes", is_taken), PathBuf::from("/d/notes (1)"));
    }

    #[test]
    fn pages_cannot_open_local_or_script_addresses_in_new_tabs() {
        // B-SEC-2
        let web = "https://site.test/page";
        assert!(!page_may_open_in_new_tab(web, "data:text/html,<h1>x</h1>"));
        assert!(!page_may_open_in_new_tab(web, "DATA:text/html,x"));
        assert!(!page_may_open_in_new_tab(web, "javascript:alert(1)"));
        assert!(!page_may_open_in_new_tab(web, "file:///etc/passwd"));
        assert!(page_may_open_in_new_tab("file:///home/u/a.html", "file:///home/u/b.html"));
        assert!(page_may_open_in_new_tab(web, "https://other.test/"));
        assert!(page_may_open_in_new_tab(web, "blob:https://site.test/1234"));
        assert!(page_may_open_in_new_tab(web, "about:blank"));
    }

    #[test]
    fn clearing_a_site_matches_how_webkit_names_its_data() {
        // B-CLEAR-1: records are named by registrable domain or bare host, never scheme/port.
        assert!(website_data_belongs_to("https://www.example.com", "example.com"));
        assert!(website_data_belongs_to("https://example.com:8443", "example.com"));
        assert!(website_data_belongs_to("http://localhost:7070", "localhost"));
        assert!(website_data_belongs_to("http://127.0.0.1:18765", "127.0.0.1"));
        assert!(!website_data_belongs_to("https://notexample.com", "example.com"));
        assert!(!website_data_belongs_to("https://example.com", "www.example.com"));
        assert!(!website_data_belongs_to("https://example.com", ""));
        assert!(!website_data_belongs_to("not a url", "example.com"));
    }

    #[test]
    fn address_bar_shortcuts_take_the_keyboard_from_the_page() {
        for (key, ctrl, shift, alt) in [("l", true, false, false), ("t", true, false, false), ("d", false, false, true), ("F6", false, false, false)] {
            assert!(types_in_address_bar(key, ctrl, shift, alt), "{key}");
            assert!(chrome_shortcut_script(key, ctrl, shift, alt).is_some(), "{key}");
        }
        // Reopening a tab or zooming leaves the keyboard with the page; find types in its own panel.
        for (key, ctrl, shift, alt) in [("f", true, false, false), ("T", true, true, false), ("plus", true, false, false), ("l", false, false, false), ("Escape", false, false, false)] {
            assert!(!types_in_address_bar(key, ctrl, shift, alt), "{key}");
        }
    }

    #[test]
    fn history_print_and_bookmark_manager_work_from_the_page() {
        // B-KEYS: forwarded to the chrome while the page has focus.
        for (key, ctrl, shift, want) in [("h", true, false, "key: 'h'"), ("p", true, false, "key: 'p'"), ("O", true, true, "key: 'O'"), ("t", true, true, "key: 't'")] {
            let script = chrome_shortcut_script(key, ctrl, shift, false).unwrap_or_default();
            assert!(script.contains(want), "{key}: {script}");
        }
        // Zoom, as each keyboard writes it: + with Shift on the = key, and the number pad. Search Tabs too.
        for (key, shift, want) in [("plus", true, "key: '+'"), ("equal", true, "key: '+'"), ("KP_Add", false, "key: '+'"), ("KP_Subtract", false, "key: '-'"), ("KP_0", false, "key: '0'"), ("F", true, "key: 'F'")] {
            let script = chrome_shortcut_script(key, true, shift, false).unwrap_or_default();
            assert!(script.contains(want), "{key}: {script}");
        }
        assert_eq!(chrome_shortcut_script("a", false, false, false), None, "plain typing stays with the page");
        assert_eq!(chrome_shortcut_script("c", true, false, false), None, "copy stays with the page");
    }
}

#[test]
fn resubmission_is_bound_to_one_request_and_tab() {
    let mut pending = Some(("id".to_owned(), "tab".to_owned(), 7));
    assert_eq!(take_resubmission(&mut pending, "prior", "tab"), None);
    assert_eq!(take_resubmission(&mut pending, "id", "other"), None);
    assert_eq!(take_resubmission(&mut pending, "id", "tab"), Some(7));
    assert_eq!(take_resubmission(&mut pending, "id", "tab"), None);
}
