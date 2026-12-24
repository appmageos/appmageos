//! What a window of the shell may do and where it may go.
//!
//! `ACTIONS` is the one list of what the `desktop` channel takes: who may send each action, and
//! whether it names a window. desktop.rs looks every message up before it does anything, and an action
//! that is not in the list does nothing. `lock_to_first_party` keeps a window with a channel into the
//! shell on the system's own pages; any other address opens in the Browser.

use crate::external_app::{Sender, SenderKind, may_target};
use gtk4::prelude::*;
use webkit6::prelude::*;
use webkit6::{NavigationPolicyDecision, PolicyDecisionType, ResponsePolicyDecision, WebView};

use SenderKind::{App, Desktop, Shell};

pub struct Action {
    pub name: &'static str,
    pub senders: &'static [SenderKind],
    /// The message's `id` is a window: an app names only itself.
    pub names_window: bool,
}

const fn action(name: &'static str, senders: &'static [SenderKind], names_window: bool) -> Action {
    Action { name, senders, names_window }
}

pub const ACTIONS: &[Action] = &[
    // The message says which app the window is for, and that decides which files its page may open. So
    // it comes from the desktop, which has it from the server; an app is launched, it makes no window.
    action("create_window", &[Desktop, Shell], false),
    action("configure_window", &[Desktop, Shell, App], true),
    action("destroy_window", &[Desktop, Shell, App], true),
    // The Experience, driven by the desktop page only (ExperienceRuntimeBridge.js).
    action("experience_eval", &[Desktop], false),
    action("experience_request", &[Desktop], false),
    // These change every window of the shell's process.
    action("set_memory_pressure", &[Desktop, Shell], false),
    action("set_cache_model", &[Desktop, Shell], false),
    // The server's word and the person's answers, which only the desktop page carries.
    action("set_app_options", &[Desktop], false),
    action("site_permission_response", &[Desktop], false),
    action("location_response", &[Desktop], false),
    action("app_download", &[Desktop], false),
    action("set_responsiveness_policy", &[Desktop], false),
    action("probe_window", &[Desktop], false),
    action("recover_window", &[Desktop], false),
];

/// May `sender` have this message carried out?
pub fn allows(sender: &Sender, message: &serde_json::Value) -> bool {
    let name = message["action"].as_str().unwrap_or("");
    let Some(action) = ACTIONS.iter().find(|action| action.name == name) else { return false };
    action.senders.contains(&sender.kind) && (!action.names_window || message["id"].as_str().is_some_and(|id| may_target(sender, id)))
}

/// Is `url` a page of the system origin? Compared as a browser parses it, never as text.
pub fn is_system_page(url: &str) -> bool {
    let Ok(url) = url::Url::parse(url) else { return false };
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && crate::tab_policy::SYSTEM_ORIGINS.contains(&url.origin().ascii_serialization().as_str())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answer {
    Stay,
    Refuse,
    /// Not one of our pages: the person sees it in the Browser instead.
    Browser,
}

/// Which pages a locked view shows, and whether a link elsewhere opens in the Browser.
#[derive(Clone, Copy)]
pub struct Place {
    ours: fn(&str) -> bool,
    links_open: bool,
}

pub const SYSTEM: Place = Place { ours: is_system_page, links_open: true };
/// The Experience runs a project's own code: it opens nothing by itself.
pub const EXPERIENCE: Place = Place { ours: crate::external_app::is_experience_url, links_open: false };

impl Place {
    /// A load asked for in the view. WebKit does not say whether it is for the page or for a frame in
    /// it, so what only frames and downloads use (`about:`, `blob:`, `data:`) passes here and is
    /// checked again in `answer_page`.
    pub fn answer_load(self, url: &str) -> Answer {
        if (self.ours)(url) {
            return Answer::Stay;
        }
        match url::Url::parse(url).as_ref().map(|url| url.scheme()) {
            // A mail or phone link has its own app, found the same way (DesktopAppRegistryRpc.openUrl).
            Ok("http" | "https" | "mailto" | "tel") if self.links_open => Answer::Browser,
            Ok("about" | "blob" | "data") => Answer::Stay,
            _ => Answer::Refuse,
        }
    }

    /// What the view itself is about to show.
    pub fn answer_page(self, url: &str) -> Answer {
        if (self.ours)(url) || matches!(url, "" | "about:blank") { Answer::Stay } else { Answer::Refuse }
    }
}

/// Keeps `webview` on the system's own pages, and opens what it links to elsewhere in the Browser.
/// Every view with a channel into the shell has this, `lock_to_experience` or an app scope (web_app.rs).
pub fn lock_to_first_party(webview: &WebView) {
    lock(webview, SYSTEM);
}

pub fn lock_to_experience(webview: &WebView) {
    lock(webview, EXPERIENCE);
}

fn carry_out(answer: Answer, url: &str) -> bool {
    match answer {
        Answer::Stay => return false,
        Answer::Browser => crate::web_app::open_in_browser(url),
        Answer::Refuse => eprintln!("[Gtk Shell] a window did not open an address that is not its own."),
    }
    true
}

fn lock(webview: &WebView, place: Place) {
    webview.connect_decide_policy(move |_, decision, kind| {
        let refused = if let Some(response) = decision.downcast_ref::<ResponsePolicyDecision>() {
            let url = response.request().and_then(|request| request.uri()).unwrap_or_default();
            response.is_main_frame_main_resource() && carry_out(place.answer_page(&url), &url)
        } else if let Some(mut action) = decision.downcast_ref::<NavigationPolicyDecision>().and_then(|navigation| navigation.navigation_action()) {
            let url = action.request().and_then(|request| request.uri()).unwrap_or_default();
            // A page never opens a second window of the shell by itself: apps are launched.
            let answer = match place.answer_load(&url) {
                Answer::Stay if kind == PolicyDecisionType::NewWindowAction => Answer::Refuse,
                answer => answer,
            };
            carry_out(answer, &url)
        } else {
            false
        };
        if refused {
            decision.ignore();
        }
        refused
    });
    // `window.open()` skips the policy above. No view is made for it.
    webview.connect_local("create", false, move |values| {
        let mut action = values.get(1)?.get::<webkit6::NavigationAction>().ok()?;
        let url = action.request().and_then(|request| request.uri()).unwrap_or_default();
        if place.answer_load(&url) == Answer::Browser {
            crate::web_app::open_in_browser(&url);
        }
        Some(None::<gtk4::Widget>.to_value())
    });
}

/// Every source file of the shell without its tests, for the source tests.
#[cfg(test)]
pub fn shell_sources() -> Vec<(String, String)> {
    let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut sources = Vec::new();
    for entry in std::fs::read_dir(folder).unwrap().flatten() {
        let text = std::fs::read_to_string(entry.path()).unwrap();
        let code = text.split("#[cfg(test)]\nmod ").next().unwrap().to_string();
        sources.push((entry.file_name().to_string_lossy().into_owned(), code));
    }
    sources
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sender(id: &str, kind: SenderKind) -> Sender {
        Sender { id: id.into(), kind }
    }

    #[test]
    fn every_action_the_desktop_takes_is_in_the_list_and_looked_up_first() {
        let desktop = include_str!("desktop.rs");
        let handler = &desktop[desktop.find("\nfn handle_desktop_message(").unwrap()..];
        let handler = &handler[..handler.find("\n}\n").unwrap()];
        let lookup = handler.find("bridge_policy::allows(sender, &data)").expect("every message is looked up");
        assert!(lookup < handler.find("match action {").unwrap(), "before any action runs");
        let mut arms: Vec<&str> = handler.lines()
            .filter(|line| line.starts_with("        \"") && line.ends_with("=> {"))
            .flat_map(|line| line.trim_end_matches("=> {").split('|').map(|name| name.trim().trim_matches('"')))
            .collect();
        let mut listed: Vec<&str> = ACTIONS.iter().map(|action| action.name).collect();
        arms.sort();
        listed.sort();
        assert_eq!(arms, listed);
    }

    #[test]
    fn an_app_window_acts_on_itself_and_nothing_else() {
        let (desktop, panel, app) = (sender("desktop", Desktop), sender("panel", Shell), sender("window-settings", App));
        for action in ACTIONS {
            let on = |id: &str| json!({ "action": action.name, "id": id });
            assert!(allows(&desktop, &on("window-files")), "{}", action.name);
            let app_may = action.senders.contains(&App);
            assert_eq!(allows(&app, &on("window-settings")), app_may, "{}", action.name);
            for other in ["window-files", "desktop", "panel", "system_overlay"] {
                assert_eq!(allows(&app, &on(other)), app_may && !action.names_window, "{} on {other}", action.name);
            }
            assert_eq!(allows(&panel, &on("dock")), action.senders.contains(&Shell), "{}", action.name);
        }
        assert!(!allows(&app, &json!({ "action": "configure_window", "properties": {} })), "no window named");
        assert!(!allows(&desktop, &json!({ "action": "anything_else" })) && !allows(&desktop, &json!({})));
    }

    #[test]
    fn a_system_page_is_told_by_its_parsed_origin() {
        for url in ["http://localhost:7070/settings", "http://127.0.0.1:7070/installer?a=b", "HTTP://LOCALHOST:7070/desktop"] {
            assert!(is_system_page(url), "{url}");
        }
        for url in ["http://localhost:70701/", "http://localhost/", "https://localhost:7070/", "http://localhost:7070@example.org/", "http://user@localhost:7070/",
            "http://abc.localhost:7070/", "http://experience.localhost:7070/x", "file:///usr/share/x.html", "data:text/html,x", "about:blank", "blob:http://localhost:7070/1", "javascript:1", ""] {
            assert!(!is_system_page(url), "{url}");
        }
    }

    #[test]
    fn a_system_window_stays_on_system_pages() {
        assert_eq!(SYSTEM.answer_load("http://localhost:7070/settings?tab=wifi"), Answer::Stay);
        assert_eq!(SYSTEM.answer_load("https://example.org/help"), Answer::Browser);
        assert_eq!(SYSTEM.answer_load("http://example.org/"), Answer::Browser);
        assert_eq!(SYSTEM.answer_load("mailto:a@example.org"), Answer::Browser);
        for url in ["file:///etc/passwd", "javascript:alert(1)", "appmage-fs://resource/1", "nonsense"] {
            assert_eq!(SYSTEM.answer_load(url), Answer::Refuse, "{url}");
        }
        // Frames and downloads use these; the window's own page is checked again when it arrives.
        for url in ["about:srcdoc", "blob:http://localhost:7070/1", "data:text/plain,x"] {
            assert_eq!(SYSTEM.answer_load(url), Answer::Stay, "{url}");
            assert_eq!(SYSTEM.answer_page(url), Answer::Refuse, "{url}");
        }
        assert_eq!(SYSTEM.answer_page("http://localhost:7070/desktop"), Answer::Stay);
        assert_eq!(SYSTEM.answer_page("https://example.org/"), Answer::Refuse);
        assert_eq!(EXPERIENCE.answer_load("http://experience.localhost:7070/x/index.html"), Answer::Stay);
        for url in ["http://localhost:7070/desktop", "https://example.org/", "file:///x"] {
            assert_eq!(EXPERIENCE.answer_load(url), Answer::Refuse, "{url}");
        }
    }

    /// One of the three keeps every view where it belongs: the system's pages, an app's scope, or the
    /// Browser's rule for tabs (tab_policy.rs). The dialog and the Experience are listed with a reason.
    #[test]
    fn every_view_is_kept_where_it_belongs() {
        for (name, text) in shell_sources() {
            let views = text.matches("WebView::builder()").count();
            let kept = text.matches("bridge_policy::lock_to_first_party(&").count();
            let expected = match name.as_str() {
                // A tab: tab_answer. An app's pool and pop-ups: lock_to_scope. The spare: locked when it is taken.
                "browser.rs" | "external_app.rs" | "web_app.rs" | "spare_view.rs" => continue,
                // The dialog's document is the shell's own text and loads nothing.
                "bridge.rs" => 0,
                _ => views,
            };
            assert_eq!(kept, expected, "{name}: {views} views, {kept} kept on the system's pages");
        }
    }
}
