//! App scope: which pages stay in an app window and which open in the Browser
//! (project/docs/architecture/design/subsystems/web-runtime/app-scope-and-navigation.md).
//!
//! An app window shows only the app. A site that serves the app, its marketing website and its
//! docs from one origin (every AppBuilder app) names the app's paths in its manifest; everything
//! else opens in the Browser. Sign-in pages (Google, Microsoft, ...) stay in the window so the
//! app gets its session back.
//!
//! The rule (the same one AppBuilder's Electron wrapper applies, app-scope.js there):
//! 1. about:blank, blob: and data: stay. mailto:, tel: and other links go to their handler.
//! 2. A server redirect stays: an OAuth or SSO hop must reach its end.
//! 3. A page in scope stays (same origin, under an included path, under no excluded path).
//! 4. A sign-in page stays (the default identity providers and the manifest's `sign_in`).
//! 5. While the window is away from the app (on a sign-in page), the way back to the app stays.
//!    A load on another origin that nobody clicked stays too (an embedded frame, a provider's
//!    own hop); only a link the person clicks, or any load of the app's own website pages,
//!    leaves.
//! 6. A new window for a page that stays opens as a pop-up beside the app (same session, with
//!    its opener), so `window.open` sign-in flows return. A blank pop-up (filled in by script)
//!    opens the same way.
//! 7. Anything else opens in the Browser (or is refused when the app says `open_external: deny`).
//!
//! An installed app (`installed`) is stricter, before the rules above: its pages reach the network
//! only through the app's backend and what the person allowed, so a script never loads a page
//! outside the app's own origin into the window, sign-in pages included. Such a page loads when the
//! person really clicks a link to it; a new window for one goes to the Browser, and only on a click
//! or key press. Once the window is on a sign-in page the person opened, that page's own steps stay.

use serde_json::Value;

/// Sign-in pages every app window keeps in the window. Prefix match on `https://host/path`;
/// `*.` matches any subdomain.
pub const DEFAULT_SIGN_IN: &[&str] = &[
    "https://accounts.google.com/",
    "https://login.microsoftonline.com/",
    "https://login.live.com/",
    "https://login.microsoft.com/",
    "https://appleid.apple.com/auth/",
    "https://github.com/login",
    "https://github.com/sessions/",
    "https://gitlab.com/oauth/",
    "https://gitlab.com/users/sign_in",
    "https://www.facebook.com/dialog/oauth",
    "https://www.facebook.com/login",
    "https://discord.com/oauth2/",
    "https://discord.com/login",
    "https://x.com/i/oauth2/",
    "https://twitter.com/i/oauth2/",
    "https://www.linkedin.com/oauth/",
    "https://slack.com/oauth/",
    "https://*.auth0.com/",
    "https://*.okta.com/",
    "https://*.onelogin.com/",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpenExternal {
    Browser,
    Deny,
}

/// A window's scope: its origin, the paths that stay, the paths that leave, extra sign-in pages.
#[derive(Clone, Debug, PartialEq)]
pub struct AppScope {
    pub origin: String,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub sign_in: Vec<String>,
    pub open_external: OpenExternal,
    /// An installed (.appmage) app's window, not a website's.
    pub installed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NavKind {
    /// A main-frame navigation (link, form, script, back/forward, reload).
    Navigate,
    /// A server redirect of a navigation already under way.
    Redirect,
    /// `window.open`, `target=_blank`.
    NewWindow,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    /// Load it in this window.
    Stay,
    /// Open it in a pop-up window beside the app (same session, keeps its opener).
    Popup,
    /// Open it in the system Browser (or the scheme's handler) and keep this page.
    Browser,
    /// Do nothing.
    Block,
}

/// What the shell knows about one navigation.
#[derive(Clone, Debug)]
pub struct Navigation<'a> {
    pub target: &'a str,
    /// The window's current page, if any (to tell whether it is away from the app).
    pub current: Option<&'a str>,
    pub kind: NavKind,
    /// The person clicked or typed (a link click always counts).
    pub user_initiated: bool,
    /// The person really clicked a link: a link click with a user gesture, not `link.click()`.
    pub real_click: bool,
}

/// `scheme://host[:port]` lowercased, default ports dropped; None for anything but http(s).
pub fn origin_of(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url.trim()).ok()?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    Some(match parsed.port() {
        Some(port) => format!("{}://{}:{}", parsed.scheme(), host, port),
        None => format!("{}://{}", parsed.scheme(), host),
    })
}

/// The normalised path (dot segments resolved, percent-encoding as the URL parser leaves it).
fn path_of(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url.trim()).ok()?;
    Some(parsed.path().to_string())
}

/// `/docs` matches `/docs`, `/docs/`, `/docs/a` but not `/docsearch`; `/docs/` matches the same.
pub fn path_matches(prefix: &str, path: &str) -> bool {
    let prefix = prefix.trim();
    if prefix.is_empty() || prefix == "/" {
        return true;
    }
    let bare = prefix.trim_end_matches('/');
    if bare.is_empty() {
        return true;
    }
    path == bare || path.starts_with(&format!("{bare}/"))
}

/// A sign-in pattern `https://host/path-prefix` (host may start with `*.`) against a URL. The
/// path is a plain prefix: `https://github.com/login` matches `/login/oauth/authorize`.
pub fn pattern_matches(pattern: &str, url: &str) -> bool {
    let Some((p_scheme, rest)) = pattern.trim().split_once("://") else { return false };
    let (p_host, p_path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let Ok(parsed) = url::Url::parse(url.trim()) else { return false };
    if !parsed.scheme().eq_ignore_ascii_case(p_scheme) {
        return false;
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let host = match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    };
    let p_host = p_host.to_ascii_lowercase();
    let host_ok = match p_host.strip_prefix("*.") {
        Some(base) => host.ends_with(&format!(".{base}")),
        None => host == p_host,
    };
    host_ok && parsed.path().starts_with(p_path)
}

impl AppScope {
    /// The whole origin of `url`: the default for a web app whose manifest names no scope.
    pub fn whole_origin(url: &str) -> Option<Self> {
        Some(Self { origin: origin_of(url)?, include: vec!["/".into()], exclude: Vec::new(), sign_in: Vec::new(), open_external: OpenExternal::Browser, installed: false })
    }

    /// The scope a window was created with: `scope` in the `create_window` message (the
    /// desktop normalises it from the app's manifest, AppScope.js), else the whole origin.
    pub fn from_message(url: &str, value: Option<&Value>) -> Option<Self> {
        let mut scope = Self::whole_origin(url)?;
        let Some(value) = value.filter(|v| v.is_object()) else { return Some(scope) };
        let strings = |key: &str| -> Vec<String> {
            match &value[key] {
                Value::String(s) => vec![s.clone()],
                Value::Array(list) => list.iter().filter_map(|v| v.as_str().map(str::to_string)).take(64).collect(),
                _ => Vec::new(),
            }
        };
        let include: Vec<String> = strings("include").into_iter().filter(|p| p.starts_with('/')).collect();
        if !include.is_empty() {
            scope.include = include;
        }
        scope.exclude = strings("exclude").into_iter().filter(|p| p.starts_with('/')).collect();
        scope.sign_in = strings("signIn").into_iter().filter(|p| p.starts_with("https://")).collect();
        if value["openExternal"].as_str() == Some("deny") {
            scope.open_external = OpenExternal::Deny;
        }
        Some(scope)
    }

    /// Nothing from this computer's gateway but the app's own host (tab_policy.rs).
    pub fn may_load(&self, url: &str) -> bool {
        crate::tab_policy::app_window_may_load(url, &self.origin)
    }

    pub fn is_app_origin(&self, url: &str) -> bool {
        origin_of(url).as_deref() == Some(self.origin.as_str())
    }

    /// On the app's origin, under an included path and under no excluded path.
    pub fn in_scope(&self, url: &str) -> bool {
        if !self.is_app_origin(url) {
            return false;
        }
        let Some(path) = path_of(url) else { return false };
        self.include.iter().any(|p| path_matches(p, &path)) && !self.exclude.iter().any(|p| path_matches(p, &path))
    }

    pub fn is_sign_in(&self, url: &str) -> bool {
        DEFAULT_SIGN_IN.iter().any(|p| pattern_matches(p, url)) || self.sign_in.iter().any(|p| pattern_matches(p, url))
    }

    fn leave(&self) -> Decision {
        match self.open_external {
            OpenExternal::Browser => Decision::Browser,
            OpenExternal::Deny => Decision::Block,
        }
    }

    /// What an installed app may not do; None: the rules every window follows decide.
    fn installed_refusal(&self, nav: &Navigation, target: &str) -> Option<Decision> {
        if target.starts_with("data:") || (nav.kind == NavKind::NewWindow && !nav.user_initiated) {
            return Some(Decision::Block);
        }
        if origin_of(nav.target).is_none() || self.is_app_origin(nav.target) {
            return None;
        }
        let away = nav.current.is_some_and(|current| origin_of(current).is_some() && !self.is_app_origin(current));
        match nav.kind {
            NavKind::NewWindow => Some(self.leave()),
            NavKind::Navigate if !away && !nav.real_click => Some(Decision::Block),
            NavKind::Navigate | NavKind::Redirect => None,
        }
    }

    /// The navigation decision (the rule at the top of this file).
    pub fn decide(&self, nav: &Navigation) -> Decision {
        let lower = nav.target.trim().to_ascii_lowercase();
        if self.installed {
            if let Some(refused) = self.installed_refusal(nav, &lower) {
                return refused;
            }
        }
        if lower.starts_with("about:") || lower.starts_with("blob:") || lower.starts_with("data:") {
            return if nav.kind == NavKind::NewWindow { Decision::Popup } else { Decision::Stay };
        }
        if lower.starts_with("javascript:") || lower.starts_with("file:") {
            return Decision::Block;
        }
        if origin_of(nav.target).is_none() {
            // mailto:, tel:, a custom scheme: its handler, only when the person asked for it.
            return if nav.user_initiated && lower.contains(':') { self.leave() } else { Decision::Block };
        }
        if nav.kind == NavKind::Redirect {
            return Decision::Stay;
        }
        let stays = self.in_scope(nav.target) || self.is_sign_in(nav.target);
        if nav.kind == NavKind::NewWindow {
            return if stays { Decision::Popup } else { self.leave() };
        }
        if stays {
            return Decision::Stay;
        }
        let away = nav.current.is_some_and(|current| origin_of(current).is_some() && !self.is_app_origin(current));
        if away && self.is_app_origin(nav.target) {
            return Decision::Stay;
        }
        // WebKit asks about frames too and cannot say which frame (WebKitGTK 2.54 has no
        // main-frame flag on a navigation action), so a load nobody clicked on another origin
        // stays (an embed, a provider's own hop), as in Epiphany's web-app mode. The app's own
        // website pages leave even when a script opens them, as in Electron's `will-navigate`.
        if !nav.user_initiated && !self.is_app_origin(nav.target) {
            return Decision::Stay;
        }
        self.leave()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn appbuilder() -> AppScope {
        AppScope::from_message(
            "https://brimlight.example.org/entry",
            Some(&json!({ "include": ["/entry", "/app", "/user", "/admin", "/auth"], "exclude": ["/entry/docs"], "signIn": ["https://sso.example.com/saml"] })),
        )
        .unwrap()
    }

    fn nav<'a>(target: &'a str, current: Option<&'a str>, kind: NavKind, user: bool) -> Navigation<'a> {
        Navigation { target, current, kind, user_initiated: user, real_click: user }
    }

    #[test]
    fn a_script_in_an_installed_app_loads_only_the_apps_own_pages() {
        let app = "http://notes.apps.localhost:7780";
        let mut s = AppScope::whole_origin(&format!("{app}/")).unwrap();
        s.installed = true;
        let page = format!("{app}/index.html");
        let here = Some(page.as_str());
        let google = "https://accounts.google.com/o/oauth2/v2/auth?x=1";
        for target in ["https://example.com/?note=text", google, "http://other.apps.localhost:7780/", "data:text/html,hello"] {
            assert_eq!(s.decide(&nav(target, here, NavKind::Navigate, false)), Decision::Block, "{target}");
            assert_eq!(s.decide(&nav(target, None, NavKind::Navigate, false)), Decision::Block, "{target} in a blank pop-up");
            assert_eq!(s.decide(&nav(target, here, NavKind::NewWindow, false)), Decision::Block, "{target} in a new window");
            // `link.click()` or `location = ...` while a button is pressed is no click on a link.
            let scripted = Navigation { target, current: here, kind: NavKind::Navigate, user_initiated: true, real_click: false };
            assert_eq!(s.decide(&scripted), Decision::Block, "{target} from a button's script");
        }
        // The app's own pages, and what the person does.
        assert_eq!(s.decide(&nav(&format!("{app}/list"), here, NavKind::Navigate, false)), Decision::Stay);
        assert_eq!(s.decide(&nav("about:blank", here, NavKind::Navigate, false)), Decision::Stay);
        assert_eq!(s.decide(&nav(&format!("{app}/print"), here, NavKind::NewWindow, true)), Decision::Popup);
        assert_eq!(s.decide(&nav("https://example.com/", here, NavKind::Navigate, true)), Decision::Browser);
        assert_eq!(s.decide(&nav("https://example.com/", here, NavKind::NewWindow, true)), Decision::Browser);
        assert_eq!(s.decide(&nav(google, here, NavKind::NewWindow, true)), Decision::Browser, "a sign-in window opens in the Browser");
        // A sign-in page the person opened keeps working, with its own steps and the way back.
        assert_eq!(s.decide(&nav(google, here, NavKind::Navigate, true)), Decision::Stay);
        assert_eq!(s.decide(&nav("https://accounts.youtube.com/accounts/SetSID", Some(google), NavKind::Navigate, false)), Decision::Stay);
        assert_eq!(s.decide(&nav(&page, Some(google), NavKind::Navigate, false)), Decision::Stay);
        // The same script in a web app's window is decided as before.
        s.installed = false;
        assert_eq!(s.decide(&nav(google, here, NavKind::Navigate, false)), Decision::Stay);
    }

    #[test]
    fn prefixes_match_on_path_boundaries() {
        assert!(path_matches("/entry", "/entry"));
        assert!(path_matches("/entry", "/entry/"));
        assert!(path_matches("/entry", "/entry/projects/1"));
        assert!(path_matches("/entry/", "/entry"));
        assert!(!path_matches("/entry", "/entryway"));
        assert!(path_matches("/", "/anything"));
    }

    #[test]
    fn scope_ignores_query_and_hash_and_resolves_dot_segments() {
        let s = appbuilder();
        assert!(s.in_scope("https://brimlight.example.org/entry?tab=1#x"));
        assert!(s.in_scope("https://Brimlight.Example.org:443/entry/"));
        assert!(!s.in_scope("https://brimlight.example.org/"));
        assert!(!s.in_scope("https://brimlight.example.org/docs/intro"));
        assert!(!s.in_scope("https://brimlight.example.org/pricing?from=/entry"));
        assert!(!s.in_scope("https://brimlight.example.org/entry/../docs"));
        assert!(!s.in_scope("https://brimlight.example.org/entry/docs/a"), "exclude wins");
        assert!(!s.in_scope("http://brimlight.example.org/entry"), "another scheme is another origin");
        assert!(!s.in_scope("https://brimlight.example.org.evil.com/entry"));
    }

    #[test]
    fn whole_origin_is_the_default() {
        let s = AppScope::from_message("https://notes.example.org/", None).unwrap();
        assert!(s.in_scope("https://notes.example.org/docs"));
        assert!(!s.in_scope("https://other.example.org/"));
        let empty = AppScope::from_message("https://notes.example.org/", Some(&json!({ "include": [] }))).unwrap();
        assert_eq!(empty.include, vec!["/".to_string()]);
    }

    #[test]
    fn sign_in_patterns_match_hosts_and_path_prefixes() {
        let s = appbuilder();
        assert!(s.is_sign_in("https://accounts.google.com/o/oauth2/v2/auth?client_id=x"));
        assert!(s.is_sign_in("https://github.com/login/oauth/authorize?x=1"));
        assert!(!s.is_sign_in("https://github.com/appmage/os"));
        assert!(s.is_sign_in("https://tenant.okta.com/oauth2/v1/authorize"));
        assert!(!s.is_sign_in("https://okta.com.evil.org/"));
        assert!(s.is_sign_in("https://sso.example.com/saml/login"));
        assert!(!s.is_sign_in("http://accounts.google.com/"), "only https");
    }

    #[test]
    fn app_pages_stay_and_website_pages_leave() {
        let s = appbuilder();
        let here = Some("https://brimlight.example.org/entry");
        assert_eq!(s.decide(&nav("https://brimlight.example.org/entry/projects", here, NavKind::Navigate, true)), Decision::Stay);
        assert_eq!(s.decide(&nav("https://brimlight.example.org/docs/", here, NavKind::Navigate, true)), Decision::Browser);
        assert_eq!(s.decide(&nav("https://brimlight.example.org/pricing", here, NavKind::Navigate, false)), Decision::Browser, "script navigation to the website leaves too");
        assert_eq!(s.decide(&nav("https://example.com/", here, NavKind::Navigate, true)), Decision::Browser);
        assert_eq!(s.decide(&nav("https://brimlight.example.org/docs", here, NavKind::NewWindow, true)), Decision::Browser);
        assert_eq!(s.decide(&nav("https://brimlight.example.org/entry/print", here, NavKind::NewWindow, true)), Decision::Popup);
    }

    #[test]
    fn oauth_redirect_flow_stays_in_the_window() {
        // AppBuilder's "Login with Google": /auth/google (script), 302 to Google, Google's own
        // pages, then back to /auth/callback/google and /entry.
        let s = appbuilder();
        let app = Some("https://brimlight.example.org/entry/login");
        assert_eq!(s.decide(&nav("https://brimlight.example.org/auth/google", app, NavKind::Navigate, false)), Decision::Stay);
        assert_eq!(s.decide(&nav("https://accounts.google.com/o/oauth2/v2/auth?x=1", app, NavKind::Redirect, false)), Decision::Stay);
        let google = Some("https://accounts.google.com/o/oauth2/v2/auth?x=1");
        assert_eq!(s.decide(&nav("https://accounts.google.com/signin/oauth/consent", google, NavKind::Navigate, true)), Decision::Stay);
        assert_eq!(s.decide(&nav("https://accounts.youtube.com/accounts/SetSID", google, NavKind::Navigate, false)), Decision::Stay, "the provider's own hops");
        assert_eq!(s.decide(&nav("https://brimlight.example.org/auth/callback/google?code=1", google, NavKind::Navigate, false)), Decision::Stay);
        assert_eq!(s.decide(&nav("https://brimlight.example.org/", google, NavKind::Navigate, true)), Decision::Stay, "the way back always stays");
        assert_eq!(s.decide(&nav("https://policies.google.com/privacy", google, NavKind::Navigate, true)), Decision::Browser, "a clicked link off the sign-in page leaves");
        // Any server redirect stays (the app's own, an SSO hop), wherever it points.
        assert_eq!(s.decide(&nav("https://brimlight.example.org/", app, NavKind::Redirect, false)), Decision::Stay);
    }

    #[test]
    fn popup_sign_in_flows_open_beside_the_app() {
        let s = appbuilder();
        let app = Some("https://brimlight.example.org/entry/login");
        assert_eq!(s.decide(&nav("https://accounts.google.com/gsi/select", app, NavKind::NewWindow, true)), Decision::Popup);
        assert_eq!(s.decide(&nav("about:blank", app, NavKind::NewWindow, true)), Decision::Popup);
        assert_eq!(s.decide(&nav("https://ads.example.net/", app, NavKind::NewWindow, true)), Decision::Browser);
        // An embedded frame on another origin loads in place (WebKit asks about frames too).
        assert_eq!(s.decide(&nav("https://challenges.cloudflare.com/turnstile/x", app, NavKind::Navigate, false)), Decision::Stay);
    }

    #[test]
    fn other_schemes_go_to_their_handler_only_when_asked() {
        let s = appbuilder();
        let app = Some("https://brimlight.example.org/entry");
        assert_eq!(s.decide(&nav("mailto:help@example.org", app, NavKind::Navigate, true)), Decision::Browser);
        assert_eq!(s.decide(&nav("mailto:help@example.org", app, NavKind::Navigate, false)), Decision::Block);
        assert_eq!(s.decide(&nav("javascript:alert(1)", app, NavKind::Navigate, true)), Decision::Block);
        assert_eq!(s.decide(&nav("file:///etc/passwd", app, NavKind::Navigate, true)), Decision::Block);
        assert_eq!(s.decide(&nav("about:blank", app, NavKind::Navigate, false)), Decision::Stay);
        assert_eq!(s.decide(&nav("blob:https://brimlight.example.org/1", app, NavKind::Navigate, false)), Decision::Stay);
    }

    #[test]
    fn open_external_deny_refuses_instead_of_opening_the_browser() {
        let s = AppScope::from_message("https://kiosk.example.org/", Some(&json!({ "openExternal": "deny" }))).unwrap();
        assert_eq!(s.decide(&nav("https://example.com/", Some("https://kiosk.example.org/"), NavKind::Navigate, true)), Decision::Block);
        assert_eq!(s.decide(&nav("https://accounts.google.com/x", Some("https://kiosk.example.org/"), NavKind::Navigate, true)), Decision::Stay);
    }
}
