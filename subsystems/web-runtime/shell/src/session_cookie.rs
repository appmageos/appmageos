//! The session token this process was started with, as the page's cookie. The network process sends it with
//! every request to the system origin; no page script can read it (HttpOnly) and no other site's request
//! carries it (SameSite=Strict). The gateway replaces it when the page renews the session.
//!
//! A page asks for it again over the "session" channel when the gateway says it has none: the network process
//! keeps cookies in memory, so one that restarted has lost it.

use gtk4::gio::Cancellable;
use std::cell::Cell;
use webkit6::{NetworkSession, UserContentManager};

const COOKIE: &str = "appmage_session";

thread_local! {
    static GIVEN: Cell<bool> = const { Cell::new(false) };
}

/// For a view of the system origin, before its page loads.
pub fn provide(content_manager: &UserContentManager) {
    // Once: a later window must not put the first token back over a renewed one.
    if !GIVEN.with(|given| given.replace(true)) {
        set();
    }
    crate::native_bridge::register(content_manager, "session", &crate::native_bridge::system_origins(), |_| set());
}

fn set() {
    let token = std::env::var("APPMAGE_OS_SESSION_TOKEN").unwrap_or_default();
    if token.is_empty() {
        return;
    }
    let Some(cookies) = NetworkSession::default().and_then(|session| session.cookie_manager()) else {
        eprintln!("[session] No cookie store: the pages have no session.");
        return;
    };
    for origin in crate::tab_policy::SYSTEM_ORIGINS {
        let host = origin.trim_start_matches("http://").split(':').next().unwrap_or_default();
        cookies.add_cookie(&mut cookie(&token, host), None::<&Cancellable>, |result| {
            if let Err(error) = result {
                eprintln!("[session] The session cookie was not set: {error}");
            }
        });
    }
}

/// For this host only, and without an end of its own: the login ends the session, not a clock (a computer that
/// slept longer than the token lasts must still be able to renew it).
fn cookie(token: &str, host: &str) -> soup::Cookie {
    let mut cookie = soup::Cookie::new(COOKIE, token, host, "/", -1);
    cookie.set_http_only(true);
    cookie.set_same_site_policy(soup::SameSitePolicy::Strict);
    cookie
}

#[cfg(test)]
#[test]
fn page_script_and_other_sites_never_get_the_session() {
    let mut cookie = cookie("a.b", "localhost");
    assert!(cookie.is_http_only());
    assert_eq!(cookie.same_site_policy(), soup::SameSitePolicy::Strict);
    assert_eq!(cookie.domain().as_deref(), Some("localhost"));
    assert!(cookie.expires().is_none());
}
