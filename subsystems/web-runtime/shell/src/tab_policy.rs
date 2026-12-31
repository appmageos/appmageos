//! What a Browser tab may load from this computer's own gateway.
//!
//! The gateway serves the desktop, Settings and every first-party app. A tab shows websites, so a
//! tab never shows those pages: a link, redirect, form, script, frame, new window, download or typed
//! address that leads to the gateway is refused, whatever name of this computer it uses. The one
//! exception is the tab's own New Tab page, and only when the Browser itself opens it (or the person
//! goes back to it). The New Tab page needs no session, so no tab ever gets a session token; tokens
//! are given only to views that show the system origin (session_cookie.rs).
//!
//! Other ports on this computer are ordinary addresses: a developer's own server opens as usual.
//!
//! Checked for every frame at the navigation policy (WebKit asks again for each redirect) and once
//! more at the response policy (browser.rs). The gateway refuses the same requests on its side.
//! This module only decides, so it is testable without GTK.

use crate::external_app::GATEWAY_PORT;

/// The system origin.
pub const SYSTEM_ORIGIN: &str = "http://localhost:7070";

/// Where a view may have the session token: the system origin, and its numeric spelling, which the
/// live installer's window opens.
pub const SYSTEM_ORIGINS: [&str; 2] = [SYSTEM_ORIGIN, "http://127.0.0.1:7070"];

/// How a load in a tab began.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoadStart {
    /// The Browser opened its own page (a new tab, Home).
    Browser,
    /// The person used a link of one of the Browser's own error pages ("Back to safety").
    ErrorPageLink,
    /// Back, Forward or Reload: an entry the tab already has.
    History,
    /// Anything else: the page's own link, script, form or frame, or a server's redirect.
    Page,
}

fn is_this_computer(host: &url::Host<&str>, own_name: &str) -> bool {
    match host {
        url::Host::Domain(name) => {
            let name = name.trim_end_matches('.').to_ascii_lowercase();
            let own_name = own_name.trim_end_matches('.').to_ascii_lowercase();
            name == "localhost"
                || name.ends_with(".localhost")
                || matches!(name.as_str(), "localhost.localdomain" | "localhost4" | "localhost6" | "localhost4.localdomain4" | "localhost6.localdomain6" | "ip6-localhost" | "ip6-loopback")
                || (!own_name.is_empty() && (name == own_name || name.strip_suffix(".local") == Some(own_name.as_str())))
        }
        url::Host::Ipv4(ip) => ip.is_loopback() || ip.is_unspecified(),
        // ::ffff:127.0.0.1 and ::127.0.0.1 are the same address in another spelling.
        url::Host::Ipv6(ip) => ip.is_loopback() || ip.is_unspecified() || ip.to_ipv4().is_some_and(|ip| ip.is_loopback() || ip.is_unspecified()),
    }
}

fn own_name() -> String {
    gtk4::glib::host_name().to_string()
}

fn gateway_url(address: &str, own_name: &str) -> Option<url::Url> {
    let mut address = address.trim();
    // An address inside another one belongs to the inner origin.
    while let Some((scheme, rest)) = address.split_once(':') {
        if !["blob", "view-source", "filesystem"].iter().any(|outer| scheme.eq_ignore_ascii_case(outer)) {
            break;
        }
        address = rest;
    }
    let url = url::Url::parse(address).ok()?;
    let here = matches!(url.scheme(), "http" | "https" | "ws" | "wss")
        && url.port_or_known_default() == Some(GATEWAY_PORT)
        && url.host().is_some_and(|host| is_this_computer(&host, own_name));
    here.then_some(url)
}

/// An address the gateway answers: the system pages, an installed app's host or the Experience host.
pub fn is_gateway_address(address: &str) -> bool {
    gateway_url(address, &own_name()).is_some()
}

/// What to do with a load the tab's policy is asked about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TabAnswer {
    Load,
    /// The error page's link to New Tab: the Browser opens the page itself, so the request comes
    /// from the Browser and not from the page of the failed address.
    OpenNewTab,
    Refuse,
}

pub fn tab_answer(target: &str, new_tab: &str, start: LoadStart) -> TabAnswer {
    if start == LoadStart::ErrorPageLink && is_new_tab(target, new_tab) {
        TabAnswer::OpenNewTab
    } else if tab_may_load(target, new_tab, start) {
        TabAnswer::Load
    } else {
        TabAnswer::Refuse
    }
}

/// Whether a tab may load `target` in any of its frames. `new_tab` is the window's own New Tab address.
pub fn tab_may_load(target: &str, new_tab: &str, start: LoadStart) -> bool {
    !is_gateway_address(target) || (matches!(start, LoadStart::Browser | LoadStart::History) && is_new_tab(target, new_tab))
}

/// Whether `target` belongs to another app (mailto:, tel:, an app's own scheme) and not to a tab,
/// which could only show an error for it.
pub fn is_app_link(target: &str) -> bool {
    const TAB: [&str; 14] = [
        "http", "https", "ws", "wss", "about", "blob", "data", "file", "ftp", "javascript", "vbscript", "view-source", "filesystem", "webkit",
    ];
    url::Url::parse(target.trim()).is_ok_and(|url| !TAB.contains(&url.scheme()) && url.scheme() != "appmage-fs")
}

/// Exactly the window's New Tab address, compared after parsing.
pub fn is_new_tab(target: &str, new_tab: &str) -> bool {
    matches!((url::Url::parse(target), url::Url::parse(new_tab)), (Ok(a), Ok(b)) if a == b)
}

/// Whether an app window (web app or installed app) whose own origin is `origin` may load `target`:
/// nothing from the gateway but the app's own host.
pub fn app_window_may_load(target: &str, origin: &str) -> bool {
    // The parsed address: a `blob:` of the app's own page is the app's own.
    gateway_url(target, &own_name()).is_none_or(|url| crate::external_app::app_origin_of(url.as_str()).as_deref() == Some(origin))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NEW_TAB: &str = "http://localhost:7070/desktop?overlay=OsBrowserNewTab";

    #[test]
    fn every_spelling_of_the_gateway_is_recognised() {
        for host in [
            "localhost", "LOCALHOST", "localhost.", "a.localhost", "experience.localhost", "a.localhost.", "localhost.localdomain",
            "ip6-localhost", "127.0.0.1", "127.0.0.1.", "127.1", "127.8.9.10", "0x7f000001", "0x7f.0.0.1", "0177.0.0.1", "0", "0.0.0.0",
            "[::1]", "[::]", "[0:0:0:0:0:0:0:1]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[::127.0.0.1]", "l%6fcalhost", "ｌocalhost",
        ] {
            for address in [format!("http://{host}:7070/terminal?x=1"), format!("https://{host}:7070/"), format!("http://user:pw@{host}:7070"), format!("ws://{host}:7070/runtime")] {
                assert!(is_gateway_address(&address), "{address}");
                assert!(!tab_may_load(&address, NEW_TAB, LoadStart::Browser), "{address}");
            }
        }
        assert!(is_gateway_address("blob:http://localhost:7070/1b2c"));
        assert!(is_gateway_address("view-source:http://localhost:7070/settings"));
        assert!(is_gateway_address(" http://localhost:7070/ "));
        assert!(is_this_computer(&url::Host::Domain("mybox"), "MyBox"));
        assert!(is_this_computer(&url::Host::Domain("mybox.local"), "mybox"));
        assert!(!is_this_computer(&url::Host::Domain("mybox.example.org"), "mybox"));
    }

    #[test]
    fn links_of_other_apps_are_not_for_a_tab() {
        for address in ["mailto:ada@example.org?subject=x", "MAILTO:ada@example.org", " tel:+15550100", "sip:ada@example.org", "steam://run/1", "zoommtg://x"] {
            assert!(is_app_link(address), "{address}");
        }
        for address in [
            "https://example.org/mailto:x", "http://localhost:7070/", "about:blank", "about:srcdoc", "blob:https://example.org/1", "data:text/html,x",
            "file:///home/u/a.html", "javascript:void(0)", "appmage-fs://resource/1", "webkit://gpu", "", "/relative",
        ] {
            assert!(!is_app_link(address), "{address}");
        }
    }

    #[test]
    fn websites_and_a_developers_own_server_are_ordinary_addresses() {
        for address in [
            "https://example.org/", "http://localhost/", "http://localhost:3000/", "http://localhost:70701/", "http://127.0.0.1:8080/x",
            "http://[::1]:5173/", "http://192.168.1.20:7070/", "http://example.org:7070/", "http://localhost.example.org:7070/",
            "https://example.org/?u=http://localhost:7070/", "about:blank", "about:srcdoc", "data:text/html,x", "file:///home/u/a.html", "",
        ] {
            assert!(!is_gateway_address(address), "{address}");
            assert!(tab_may_load(address, NEW_TAB, LoadStart::Page), "{address}");
        }
    }

    #[test]
    fn only_the_browser_opens_its_new_tab_page() {
        assert!(tab_may_load(NEW_TAB, NEW_TAB, LoadStart::Browser));
        assert!(tab_may_load(NEW_TAB, NEW_TAB, LoadStart::History), "Back to a new tab, and Reload");
        assert!(!tab_may_load(NEW_TAB, NEW_TAB, LoadStart::Page), "a page neither frames nor opens it");
        for other in [
            "http://localhost:7070/desktop?overlay=OsBrowserNewTab&panelId=x",
            "http://localhost:7070/desktop?overlay=system_overlay&x=overlay=OsBrowserNewTab",
            "http://localhost:7070/terminal#overlay=OsBrowserNewTab",
            "http://127.0.0.1:7070/desktop?overlay=OsBrowserNewTab",
            "http://localhost:7070/desktop?overlay=OsBrowserNewTab#x",
            "http://localhost:7070/settings",
        ] {
            for start in [LoadStart::Browser, LoadStart::History, LoadStart::Page] {
                assert!(!tab_may_load(other, NEW_TAB, start), "{other} {start:?}");
            }
        }
    }

    #[test]
    fn the_error_pages_link_to_new_tab_is_opened_by_the_browser_itself() {
        assert_eq!(tab_answer(NEW_TAB, NEW_TAB, LoadStart::ErrorPageLink), TabAnswer::OpenNewTab);
        assert_eq!(tab_answer("http://localhost:7070/settings", NEW_TAB, LoadStart::ErrorPageLink), TabAnswer::Refuse);
        assert_eq!(tab_answer("https://example.org/", NEW_TAB, LoadStart::ErrorPageLink), TabAnswer::Load);
        assert_eq!(tab_answer(NEW_TAB, NEW_TAB, LoadStart::Page), TabAnswer::Refuse);
        assert_eq!(tab_answer(NEW_TAB, NEW_TAB, LoadStart::Browser), TabAnswer::Load);
        assert_eq!(tab_answer(NEW_TAB, NEW_TAB, LoadStart::History), TabAnswer::Load);
        let source = include_str!("browser.rs");
        let open = source.split_once("TabAnswer::OpenNewTab => {").expect("the tab's policy answers it").1.split_once("return true;").unwrap().0;
        assert!(open.contains("decision.ignore()") && open.contains("open_in_tab("), "{open}");
    }

    #[test]
    fn an_app_windows_policy_asks_the_address_rule_before_a_download() {
        let source = include_str!("web_app.rs");
        let policy = source.split_once("webview.connect_decide_policy(").unwrap().1.split_once("connect_local(\"create\"").unwrap().0;
        assert!(policy.find("may_load(").unwrap() < policy.find("decide_response(").unwrap());
    }

    #[test]
    fn an_app_window_keeps_to_its_own_host() {
        let app = "http://abcdefghijklmnopqrstuvwxyz.app.localhost:7070";
        assert!(app_window_may_load(&format!("{app}/page"), app));
        assert!(app_window_may_load("https://example.org/", app));
        assert!(app_window_may_load(&format!("blob:{app}/1b2c"), app), "a file the app made");
        assert!(!app_window_may_load("blob:http://localhost:7070/1b2c", app));
        assert!(!app_window_may_load("http://localhost:7070/settings", app));
        assert!(!app_window_may_load("http://localhost:7070/settings", "https://example.org"));
        assert!(!app_window_may_load("http://localhost:7070/settings", SYSTEM_ORIGIN), "whatever a manifest says");
        assert!(!app_window_may_load("http://experience.localhost:7070/", app));
    }

    #[test]
    fn the_system_origin_names_the_gateway_port() {
        assert_eq!(SYSTEM_ORIGIN, format!("http://localhost:{GATEWAY_PORT}"));
    }

    /// The parts of browser.rs only a live WebKit can run: each keeps its call into this policy.
    #[test]
    fn a_tab_has_no_token_and_every_load_goes_through_the_policy() {
        let source = include_str!("browser.rs");
        let tabs = source.split_once("\nfn create_content_tab(").unwrap().1.split_once("\nthread_local! {").unwrap().0;
        assert!(!source.contains("session_cookie::"), "a tab never gets the session");
        let body = |from: &str, to: &str| tabs.split_once(from).unwrap().1.split_once(to).unwrap().0.to_string();
        let policy = body("content_wv.connect_decide_policy(", "content_wv.connect_local(\"create\"");
        let check = policy.find("tab_answer(").expect("the navigation policy asks tab_answer");
        assert!(check < policy.find("decide_response(").unwrap(), "before any answer that lets a load through");
        assert!(check < policy.find("NavigationType::FormResubmitted").unwrap());
        assert!(body("content_wv.connect_local(\"create\"", "create_content_tab(").contains("is_gateway_address("));
        for load in source.split(".load_uri(").skip(1) {
            let argument = load.split(')').next().unwrap();
            assert!(["address", "&url"].contains(&argument), "load_uri({argument}): open addresses with open_in_tab");
        }
    }
}
