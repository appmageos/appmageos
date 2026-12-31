//! Web app windows (app-spec §11 "Web apps").
//!
//! An installed web app is a pinned https page in an OS window. Its window is not trusted
//! chrome: it gets none of the desktop bridge (no session token, no `desktop`/`overlay`/
//! `loader`/`appmageWindow`/`appmageFS` message handlers, no injected APIs), its own persistent
//! storage apart from the system and the Browser (the shared external pool, per-site storage,
//! third-party cookies refused; external_app.rs),
//! and navigation follows the app scope (app_scope.rs): the app stays, its website, docs and
//! other sites open in the Browser, sign-in pages stay so the app gets its session back.
//!
//! Any `create_window` whose URL is a remote http(s) page is handled this way, whether or not
//! the caller marked it as a web app: a remote page must never receive the OS bridge.
//!
//! Phase 3 hook: optional OS features (notifications, file picker, clipboard, share target)
//! arrive through one narrow, origin-bound message handler registered in `install_bridge`,
//! checked against the app's granted permissions. Until then nothing is registered.

use crate::app_scope::{AppScope, Decision, NavKind, Navigation};
use gtk4::prelude::*;
use webkit6::prelude::*;
use webkit6::{NavigationPolicyDecision, NavigationType, PolicyDecisionType, UserContentManager, WebView};

/// Any http(s) page that is not the system's own, told by its parsed origin.
pub fn is_remote_page(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|parsed| matches!(parsed.scheme(), "http" | "https")) && !crate::bridge_policy::is_system_page(url)
}

/// `scheme://host[:port]` of an http(s) URL, lowercased; None for anything else.
pub fn origin_of(url: &str) -> Option<String> {
    let lower = url.trim().to_ascii_lowercase();
    let scheme_end = lower.find("://")?;
    let scheme = &lower[..scheme_end];
    if scheme != "https" && scheme != "http" {
        return None;
    }
    let rest = &lower[scheme_end + 3..];
    let host_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..host_end];
    // Credentials in the authority are never part of an origin.
    let host = authority.rsplit('@').next().unwrap_or(authority);
    if host.is_empty() {
        return None;
    }
    Some(format!("{scheme}://{host}"))
}

thread_local! {
    /// The desktop page, which opens URLs for the shell (DesktopAppRegistryRpc.openUrl: the
    /// person's default browser, the Browser app, or a scheme's handler).
    static DESKTOP_VIEW: std::cell::RefCell<Option<gtk4::glib::WeakRef<WebView>>> = const { std::cell::RefCell::new(None) };
}

pub fn set_desktop_view(view: &WebView) {
    DESKTOP_VIEW.with(|slot| *slot.borrow_mut() = Some(view.downgrade()));
}

/// The script the desktop page runs to open `url`: an `appmage-open-url` event its root
/// component answers with DesktopAppRegistryRpc.openUrl (OsDesktopRoot.js).
pub fn open_url_script(url: &str) -> String {
    let detail = crate::page_text::js(&serde_json::json!({ "url": url }));
    format!("window.dispatchEvent(new CustomEvent('appmage-open-url', {{ detail: {detail} }}));")
}

/// Runs `script` in the desktop page (which carries the shell's requests to the server).
/// Returns false when there is no desktop page.
pub fn run_on_desktop(script: &str) -> bool {
    let view = DESKTOP_VIEW.with(|slot| slot.borrow().as_ref().and_then(|weak| weak.upgrade()));
    match view {
        Some(view) => {
            view.evaluate_javascript(script, None, None, None::<&gtk4::gio::Cancellable>, |_| {});
            true
        }
        None => false,
    }
}

/// Opens a page outside the app in the Browser (the person's default browser via Open With).
/// Until 2026-12-08 this ran `/usr/bin/os-app-launch`, which no image ships, so every link out
/// of a web app (and Omnix's "Login with Google") did nothing.
pub fn open_in_browser(url: &str) {
    if !run_on_desktop(&open_url_script(url)) {
        eprintln!("[web-app] no desktop page to open a link in the Browser");
    }
}

/// The WebView for a web app window: the shared external pool (a web process per app and one
/// website-data store for all web apps and installed apps; per-site storage stays separate and
/// third-party cookies are refused, external_app.rs), an empty content manager, the app scope.
pub fn build_webview(trust: &str, scope: AppScope, frame: FrameInfo) -> (UserContentManager, WebView) {
    let content_manager = UserContentManager::new();
    let webview = crate::external_app::pool_webview(crate::external_app::Pool::for_trust(trust), &frame.permissions.app_id, &content_manager);
    crate::view_profile::apply(&webview, crate::view_profile::Profile::of_site(scope.installed));
    crate::site_permissions::gate(&webview, frame.permissions.clone());
    lock_to_scope(&webview, scope, frame);
    // Phase 3: install_bridge(&content_manager, ...) adds the origin-bound feature bridge here.
    (content_manager, webview)
}

/// What a pop-up's trusted frame shows (the app's name and icon), and whose pages its
/// permission requests are (site_permissions.rs).
#[derive(Clone, Debug, Default)]
pub struct FrameInfo {
    pub name: String,
    pub icon: Option<String>,
    pub permissions: crate::site_permissions::Subject,
}

/// Every navigation in `webview` goes through the app scope (app_scope.rs); pages that open in
/// a new window and stay (sign-in pop-ups, the app's own windows) get a pop-up window.
pub fn lock_to_scope(webview: &WebView, scope: AppScope, frame: FrameInfo) {
    lock_view(webview, scope, frame, false);
}

/// A blank pop-up whose page went to the Browser, or was a file, closes instead of staying empty.
fn close_if_blank_popup(view: &WebView, is_popup: bool, current: Option<&str>) {
    if is_popup && popup_is_blank(current) {
        view.try_close();
    }
}

/// The page the window is on. For an installed app the page it really shows: while a load is only
/// starting, `uri()` already names the page to come.
fn current_page(view: &WebView, shown: bool) -> Option<String> {
    if shown {
        return view.back_forward_list().and_then(|history| history.current_item()).and_then(|page| page.uri()).map(|uri| uri.to_string());
    }
    view.uri().map(|uri| uri.to_string())
}

fn lock_view(webview: &WebView, scope: AppScope, frame: FrameInfo, is_popup: bool) {
    watch_downloads(webview, &frame, is_popup);
    let decide_scope = scope.clone();
    webview.connect_decide_policy(move |view, decision, decision_type| {
        // The address rule first, also for a response that would become a download.
        let answered = decision.downcast_ref::<webkit6::ResponsePolicyDecision>().and_then(|response| response.request()).and_then(|request| request.uri());
        if answered.is_some_and(|uri| !decide_scope.may_load(&uri)) {
            decision.ignore();
            return true;
        }
        if let Some(handled) = crate::browser_downloads::decide_response(decision) {
            return handled;
        }
        if decision_type != PolicyDecisionType::NavigationAction && decision_type != PolicyDecisionType::NewWindowAction {
            return false;
        }
        let Some(navigation) = decision.downcast_ref::<NavigationPolicyDecision>() else { return false };
        let Some(mut action) = navigation.navigation_action() else { return false };
        let Some(target) = action.request().and_then(|request| request.uri()) else { return false };
        let kind = if decision_type == PolicyDecisionType::NewWindowAction {
            NavKind::NewWindow
        } else if action.is_redirect() {
            NavKind::Redirect
        } else {
            NavKind::Navigate
        };
        if !decide_scope.may_load(&target) {
            decision.ignore();
            return true;
        }
        // A named target frame (`<a target="name">`, an iframe's name) is not this page.
        // (An installed app's frames show only its own pages, by its content policy: nothing to skip.)
        if !decide_scope.installed && kind == NavKind::Navigate && action.frame_name().is_some_and(|name| !name.is_empty() && !name.starts_with('_')) {
            return false;
        }
        let (link, gesture) = (action.navigation_type() == NavigationType::LinkClicked, action.is_user_gesture());
        let current = current_page(view, decide_scope.installed);
        let decision_made = decide_scope.decide(&Navigation {
            target: &target,
            current: current.as_deref(),
            kind,
            user_initiated: gesture || (link && !decide_scope.installed),
            real_click: link && gesture,
        });
        match decision_made {
            Decision::Stay | Decision::Popup => false,
            Decision::Browser => {
                if !crate::external_app::is_external_app_url(&target) {
                    open_in_browser(&target);
                }
                decision.ignore();
                close_if_blank_popup(view, is_popup, current.as_deref());
                true
            }
            Decision::Block => {
                decision.ignore();
                close_if_blank_popup(view, is_popup, current.as_deref());
                true
            }
        }
    });
    // `window.open(url)` never asks the new-window policy above (WebKit goes straight to
    // "create"), so the target is decided here too. Until 2026-12-08 every `window.open`
    // made a pop-up, and an out-of-scope page (the Help link in Omnix) then opened
    // in the Browser *and* left an empty pop-up window behind. Returning no view makes
    // `window.open` return null, as a pop-up blocker does.
    let popup_scope = scope;
    webview.connect_local("create", false, move |values| {
        let opener = values.first()?.get::<WebView>().ok()?;
        let mut action = values.get(1).and_then(|value| value.get::<webkit6::NavigationAction>().ok());
        let gesture = action.as_mut().is_some_and(|action| action.is_user_gesture());
        let target = action
            .as_mut()
            .and_then(|action| action.request().and_then(|request| request.uri()).map(|uri| uri.to_string()))
            .unwrap_or_default();
        let current = current_page(&opener, popup_scope.installed);
        let outcome = create_outcome(&popup_scope, &target, current.as_deref(), gesture || !popup_scope.installed);
        match outcome {
            CreateOutcome::Popup => {
                let popup = open_popup(&opener, popup_scope.clone(), frame.clone());
                Some(popup.upcast::<gtk4::Widget>().to_value())
            }
            CreateOutcome::Browser => {
                if !crate::external_app::is_external_app_url(&target) {
                    open_in_browser(&target);
                }
                Some(None::<gtk4::Widget>.to_value())
            }
            CreateOutcome::Refuse => Some(None::<gtk4::Widget>.to_value()),
        }
    });
}

/// The script that gives the desktop page one state of a download from an app's window.
pub fn download_script(status: &serde_json::Value, app_name: &str) -> String {
    let mut detail = status.clone();
    detail["appName"] = app_name.into();
    let detail = crate::page_text::js(&detail);
    format!("window.dispatchEvent(new CustomEvent('appmage-app-download', {{ detail: {detail} }}));")
}

/// Downloads of `webview` go to the person's Downloads folder, and the desktop shows them: an app
/// window has no Downloads list (AppDownloadBridge.js). Until 2026-12-17 a file link did nothing in
/// an app window, and an attachment was saved without a word.
fn watch_downloads(webview: &WebView, frame: &FrameInfo, is_popup: bool) {
    let Some(session) = webview.network_session() else { return };
    let view = webview.downgrade();
    let app_name = frame.name.clone();
    let handler = session.connect_download_started(move |session, download| {
        let Some(view) = view.upgrade().filter(|view| download.web_view().as_ref() == Some(view)) else { return };
        let app_name = app_name.clone();
        crate::browser_downloads::track_for_app(download, session, crate::browser_downloads::default_dir(), move |status| run_on_desktop(&download_script(&status, &app_name)));
        // A pop-up opened only for the file has no page to show.
        let shown = view.back_forward_list().and_then(|history| history.current_item()).and_then(|page| page.uri());
        close_if_blank_popup(&view, is_popup, shown.as_deref());
    });
    let handler = std::cell::RefCell::new(Some(handler));
    webview.connect_destroy(move |_| {
        if let Some(handler) = handler.take() {
            session.disconnect(handler);
        }
    });
}

/// What a `create` (new window) request becomes: a pop-up beside the app, the Browser (and no
/// window at all), or nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CreateOutcome {
    Popup,
    Browser,
    Refuse,
}

/// The app scope's answer for a new window opened on `target` (empty: a blank pop-up the
/// page fills in by script). Only a page that stays gets a pop-up window.
pub fn create_outcome(scope: &AppScope, target: &str, current: Option<&str>, user_initiated: bool) -> CreateOutcome {
    let target = if target.trim().is_empty() { "about:blank" } else { target };
    if !scope.may_load(target) {
        return CreateOutcome::Refuse;
    }
    match scope.decide(&Navigation { target, current, kind: NavKind::NewWindow, user_initiated, real_click: false }) {
        Decision::Popup | Decision::Stay => CreateOutcome::Popup,
        Decision::Browser => CreateOutcome::Browser,
        Decision::Block => CreateOutcome::Refuse,
    }
}

/// A blank pop-up (`window.open()` then `location = url`) whose first real page leaves the
/// app: the page opens in the Browser, so the pop-up has nothing to show and closes.
pub fn popup_is_blank(current: Option<&str>) -> bool {
    current.is_none_or(|uri| uri.is_empty() || uri.eq_ignore_ascii_case("about:blank"))
}

/// A pop-up beside the app window: a view related to the opener (same pool, session and
/// `window.opener`, so a sign-in pop-up can post its result back and close), in its own window
/// with the trusted frame naming the page's site.
fn open_popup(opener: &WebView, scope: AppScope, frame: FrameInfo) -> WebView {
    let popup = WebView::builder().related_view(opener).build();
    crate::view_profile::apply(&popup, crate::view_profile::Profile::of_site(scope.installed));
    crate::site_permissions::gate(&popup, frame.permissions.clone());
    let window = gtk4::ApplicationWindow::builder().default_width(520).default_height(680).build();
    if let Some(parent) = opener.root().and_then(|root| root.downcast::<gtk4::Window>().ok()) {
        window.set_application(parent.application().as_ref());
        window.set_transient_for(Some(&parent));
    }
    let header = crate::external_app::install_trusted_frame(&window, &frame.name, "", frame.icon.as_deref());
    window.set_child(Some(&popup));
    lock_view(&popup, scope.clone(), frame, true);
    watch_site(&popup, scope, header, None);
    let window_weak = window.downgrade();
    popup.connect_ready_to_show(move |_| {
        if let Some(window) = window_weak.upgrade() {
            window.present();
        }
    });
    let window_weak = window.downgrade();
    popup.connect_close(move |_| {
        if let Some(window) = window_weak.upgrade() {
            window.destroy();
        }
    });
    popup
}

/// The host a page is on, for the frame (`accounts.google.com`).
pub fn host_label(url: &str) -> String {
    url::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default()
}

/// The trusted frame names the site the window is on whenever it is off the app's origin (a
/// sign-in page, say), and offers a way back to the app: the page cannot draw a fake frame.
pub fn watch_site(webview: &WebView, scope: AppScope, header: crate::external_app::TrustedFrame, home: Option<String>) {
    let app_detail = header.subtitle.text().to_string();
    let back = gtk4::Button::from_icon_name("go-previous-symbolic");
    back.set_tooltip_text(Some("Back to the app"));
    back.set_visible(false);
    header.bar.pack_start(&back);
    if let Some(home) = home {
        let view_weak = webview.downgrade();
        back.connect_clicked(move |_| {
            if let Some(view) = view_weak.upgrade() {
                view.load_uri(&home);
            }
        });
    } else {
        back.set_sensitive(false);
    }
    let subtitle = header.subtitle.clone();
    webview.connect_uri_notify(move |view| {
        let uri = view.uri().map(|u| u.to_string()).unwrap_or_default();
        let away = crate::app_scope::origin_of(&uri).is_some() && !scope.is_app_origin(&uri);
        subtitle.set_text(&if away { host_label(&uri) } else { app_detail.clone() });
        back.set_visible(away && back.is_sensitive());
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_pages_are_not_os_content() {
        assert!(is_remote_page("https://example.org/app"));
        assert!(is_remote_page("http://example.org/"));
        assert!(!is_remote_page("file:///usr/share/appmage/x.html"));
        assert!(!is_remote_page("about:blank"));
    }

    #[test]
    fn origins_ignore_path_credentials_and_case() {
        assert_eq!(origin_of("https://Example.org/a?b#c").as_deref(), Some("https://example.org"));
        assert_eq!(origin_of("https://user:pw@example.org:8443/").as_deref(), Some("https://example.org:8443"));
        assert_eq!(origin_of("file:///x"), None);
        assert_eq!(origin_of("javascript:alert(1)"), None);
    }

    #[test]
    fn open_url_script_escapes_the_url() {
        let script = open_url_script("https://x.example/?q=\"');alert(1)//");
        assert!(script.starts_with("window.dispatchEvent(new CustomEvent('appmage-open-url', { detail: {\"url\":"));
        assert!(script.contains("\\\"');alert(1)//"), "the quote stays inside the JSON string: {script}");
    }

    #[test]
    fn a_download_reaches_the_desktop_with_its_app_name() {
        let script = download_script(&serde_json::json!({ "id": "dl_1", "state": "checking", "filename": "a');x(.zip" }), "Om'nix");
        let detail = script.strip_prefix("window.dispatchEvent(new CustomEvent('appmage-app-download', { detail: ").unwrap().strip_suffix(" }));").unwrap();
        let detail: serde_json::Value = serde_json::from_str(detail).expect("names stay inside the JSON");
        assert_eq!((detail["appName"].as_str(), detail["filename"].as_str()), (Some("Om'nix"), Some("a');x(.zip")));
    }

    fn omnix() -> AppScope {
        AppScope::from_message("https://omnix.example.org/app", Some(&serde_json::json!({ "include": ["/app", "/auth"] }))).unwrap()
    }

    #[test]
    fn window_open_of_an_out_of_scope_page_makes_no_popup() {
        // Found 2026-12-08: Help in Omnix opened a pop-up window AND the Browser.
        let s = omnix();
        let here = Some("https://omnix.example.org/app/inbox");
        assert_eq!(create_outcome(&s, "https://omnix.example.org/docs/help", here, true), CreateOutcome::Browser);
        assert_eq!(create_outcome(&s, "https://help.example.com/", here, true), CreateOutcome::Browser);
        assert_eq!(create_outcome(&s, "https://accounts.google.com/gsi/select", here, true), CreateOutcome::Popup, "sign-in pop-ups stay");
        assert_eq!(create_outcome(&s, "https://omnix.example.org/app/print", here, true), CreateOutcome::Popup);
        assert_eq!(create_outcome(&s, "", here, true), CreateOutcome::Popup, "a blank pop-up the page fills in");
        assert_eq!(create_outcome(&s, "about:blank", here, true), CreateOutcome::Popup);
        let kiosk = AppScope::from_message("https://kiosk.example.org/", Some(&serde_json::json!({ "openExternal": "deny" }))).unwrap();
        assert_eq!(create_outcome(&kiosk, "https://example.com/", Some("https://kiosk.example.org/"), true), CreateOutcome::Refuse);
    }

    #[test]
    fn an_installed_apps_new_window_on_another_site_is_the_browsers() {
        let mut s = AppScope::whole_origin("http://notes.apps.localhost:7780/").unwrap();
        s.installed = true;
        let here = Some("http://notes.apps.localhost:7780/");
        assert_eq!(create_outcome(&s, "https://accounts.google.com/gsi/select", here, true), CreateOutcome::Browser);
        assert_eq!(create_outcome(&s, "https://example.com/", here, false), CreateOutcome::Refuse);
        assert_eq!(create_outcome(&s, "", here, false), CreateOutcome::Refuse);
        assert_eq!(create_outcome(&s, "", here, true), CreateOutcome::Popup);
    }

    #[test]
    fn only_an_installed_apps_window_is_marked_installed_and_goes_without_webrtc() {
        let desktop = include_str!("desktop.rs");
        assert!(desktop.contains("scope.installed = external.is_some();"));
        assert!(desktop.contains("crate::view_profile::apply(&webview, crate::view_profile::Profile::Installed);"));
        let settings = include_str!("view_profile.rs");
        assert!(settings.contains("settings.set_enable_webrtc(profile == Profile::WebApp);"));
        assert!(settings.contains("settings.set_enable_media_stream(true);"), "camera and microphone stay");
    }

    #[test]
    fn the_create_handler_decides_before_making_a_window() {
        // The old handler built a pop-up for every request; the decision must come first and
        // an out-of-scope request must return no view.
        let source = include_str!("web_app.rs");
        let handler = &source[source.find("connect_local(\"create\"").expect("create handler")..];
        let handler = &handler[..handler.find("\n    });").unwrap()];
        assert!(handler.contains("create_outcome("), "create asks the app scope");
        assert!(handler.contains("CreateOutcome::Browser") && handler.contains("None::<gtk4::Widget>"), "out of scope: no window");
        assert!(!source.contains(&["webview.connect_", "create(move"].concat()), "no unconditional pop-up");
    }

    #[test]
    fn a_website_window_paints_the_os_theme_before_its_first_paint() {
        // 2026-12-08: dark mode, but a web app's window was transparent/light until its page drew.
        let desktop = include_str!("desktop.rs");
        let arm = &desktop[desktop.find("else if (is_web_app || is_external) && bg_color.alpha() < 1.0").expect("web window background arm")..];
        assert!(arm[..600].contains("crate::bridge::set_initial_background(&webview, false)"));
    }

    #[test]
    fn a_blank_popup_is_one_that_never_showed_a_page() {
        assert!(popup_is_blank(None));
        assert!(popup_is_blank(Some("")));
        assert!(popup_is_blank(Some("about:blank")));
        assert!(!popup_is_blank(Some("https://accounts.google.com/x")));
    }

    #[test]
    fn host_label_names_the_site() {
        assert_eq!(host_label("https://accounts.google.com/o/oauth2/v2/auth?x=1"), "accounts.google.com");
        assert_eq!(host_label("about:blank"), "");
    }
}
