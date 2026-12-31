//! Installed (external) app windows, website data by trust group, a process per app and the trusted frame
//! (app-spec §11.2 security 1, 2 and 6, audit F1/F3).
//!
//! An installed app's pages load from its own origin, `http://<label>.app.localhost:7070`
//! (the gateway's AppOrigins.js explains the choice). Its window gets no session token, no
//! `desktop`/`overlay`/`loader` bridge and no injected OS APIs: only `appmageWindow` (its own
//! window), `appmageDialog` and `appmageFS` (with no folders of its own; the picker grants files).
//! Its app-scoped token arrives from the desktop in the `create_window` message and is set here as
//! an HttpOnly, SameSite=Strict cookie on the app's own host before the page loads, so the
//! app's script never sees it.
//!
//! Pools: every external page (local and store apps, and web apps) lives in a web process pool
//! (its own `WebContext`) and a website-data store (one `NetworkSession`) apart from the system's.
//! Each app has a web process of its own; its windows share it, and it ends with the last of them:
//! see `pool_webview`.
//! Side-loaded apps get a second pool, which exists only while one of them is open. Inside a pool
//! apps are kept apart by their origins (storage, cookies and script per origin), by the gateway's
//! host-bound tokens and by the permission gate. Third-party cookies are refused in both pools.

use gtk4::prelude::*;
use std::cell::RefCell;
use std::path::PathBuf;
use webkit6::prelude::*;
use webkit6::soup;
use webkit6::{CookieAcceptPolicy, CookiePersistentStorage, NetworkSession, UserContentManager, WebView};

pub const GATEWAY_PORT: u16 = 7070;
pub const APP_HOST_SUFFIX: &str = ".app.localhost";
pub const EXPERIENCE_ORIGIN: &str = "http://experience.localhost:7070";
pub const APP_TOKEN_COOKIE: &str = "appmage_app";
const APP_TOKEN_MAX_AGE: i32 = 15 * 60;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Pool {
    /// Local and store apps, and web apps.
    External,
    /// Side-loaded apps.
    SideLoaded,
}

impl Pool {
    pub fn for_trust(trust: &str) -> Self {
        if trust == "side-loaded" { Pool::SideLoaded } else { Pool::External }
    }

    fn folder(self) -> &'static str {
        match self {
            Pool::External => "external",
            Pool::SideLoaded => "side-loaded",
        }
    }
}

/// `http://<26 base32 chars>.app.localhost:7070`, the origin of an installed app's page; None
/// for anything else (another port, another host, https, a malformed label).
pub fn app_origin_of(url: &str) -> Option<String> {
    let lower = url.trim().to_ascii_lowercase();
    let rest = lower.strip_prefix("http://")?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    let (host, port) = authority.rsplit_once(':')?;
    if port != GATEWAY_PORT.to_string() {
        return None;
    }
    let label = host.strip_suffix(APP_HOST_SUFFIX)?;
    if label.len() != 26 || !label.chars().all(|c| c.is_ascii_lowercase() || ('2'..='7').contains(&c)) {
        return None;
    }
    Some(format!("http://{authority}"))
}

pub fn is_external_app_url(url: &str) -> bool {
    app_origin_of(url).is_some()
}

/// The Experience runtime's own origin (no token, no system storage; audit F2).
pub fn is_experience_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with(&format!("{EXPERIENCE_ORIGIN}/"))
}

/// What the desktop passes in `create_window.external` for an installed app's window.
#[derive(Clone, Debug, PartialEq)]
pub struct ExternalApp {
    pub token: String,
    pub trust: String,
    pub name: String,
    pub grants: Vec<String>,
}

impl ExternalApp {
    /// None unless the message names an external trust level and carries a plausible token.
    pub fn from_message(data: &serde_json::Value) -> Option<Self> {
        let external = data.get("external")?;
        let token = external["token"].as_str()?.to_string();
        let trust = external["trust"].as_str()?.to_string();
        if !matches!(trust.as_str(), "local" | "store" | "side-loaded") {
            return None;
        }
        // base64url payload "." base64url signature, nothing a cookie value cannot carry.
        if token.is_empty() || token.len() > 4096 || !token.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.') {
            return None;
        }
        let name = external["name"].as_str().or_else(|| data["title"].as_str()).unwrap_or("App").chars().take(80).collect();
        let grants = external["grants"].as_array().map(|list| list.iter().filter_map(|g| g.as_str().map(str::to_string)).collect()).unwrap_or_default();
        Some(Self { token, trust, name, grants })
    }

    pub fn granted(&self, permission: &str) -> bool {
        self.grants.iter().any(|grant| grant == permission || grant.starts_with(&format!("{permission}:")))
    }
}

thread_local! {
    /// One web process pool (WebContext) for every external page, apart from the system's. Its
    /// pages all have process swapping off, which WebKit applies per process pool; the system
    /// pool keeps WebKit's defaults.
    static EXTERNAL_CONTEXT: webkit6::WebContext = webkit6::WebContext::new();
}

struct PoolState {
    session: NetworkSession,
    /// Each open window with the app it belongs to.
    views: Vec<(String, gtk4::glib::WeakRef<WebView>)>,
}

thread_local! {
    static POOLS: RefCell<Vec<(Pool, PoolState)>> = const { RefCell::new(Vec::new()) };
    /// A pool's session while anything still uses it: a download can outlive the last window.
    static SESSIONS: RefCell<Vec<(Pool, gtk4::glib::WeakRef<NetworkSession>)>> = const { RefCell::new(Vec::new()) };
}

/// The pool's session. One at a time per pool: two would both write its cookie database.
fn pool_session(pool: Pool) -> NetworkSession {
    SESSIONS.with(|all| {
        let mut all = all.borrow_mut();
        all.retain(|(_, session)| session.upgrade().is_some());
        if let Some(session) = all.iter().find(|(p, _)| *p == pool).and_then(|(_, session)| session.upgrade()) {
            return session;
        }
        let session = new_pool_session(pool);
        all.push((pool, session.downgrade()));
        session
    })
}

fn new_pool_session(pool: Pool) -> NetworkSession {
    let home = std::env::var("HOME").unwrap_or_else(|_| format!("/run/user/{}", nix::unistd::Uid::current().as_raw()));
    let data_home = std::env::var("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from(&home).join(".local/share"));
    let cache_home = std::env::var("XDG_CACHE_HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from(&home).join(".cache"));
    let data = data_home.join("appmage/web-pools").join(pool.folder());
    let cache = cache_home.join("appmage/web-pools").join(pool.folder());
    let _ = std::fs::create_dir_all(&data);
    let _ = std::fs::create_dir_all(&cache);
    let session = NetworkSession::new(data.to_str(), cache.to_str());
    if let Some(cookies) = session.cookie_manager() {
        cookies.set_accept_policy(CookieAcceptPolicy::NoThirdParty);
        if let Some(path) = data.join("cookies.sqlite").to_str() {
            cookies.set_persistent_storage(path, CookiePersistentStorage::Sqlite);
        }
    }
    session
}

/// Settings every pool view is built with. WebKit reads the process-swap preference when it
/// creates the page, so it must be set here, not after the view exists.
fn pool_settings() -> webkit6::Settings {
    let settings = webkit6::Settings::new();
    // libsoup finds no registrable domain under `localhost` (checked on the VM:
    // soup_tld_get_base_domain fails for every *.localhost host), so WebKit sees each app host as
    // its own site and would move an app's second window into a process of its own on its first
    // navigation, even with a related view. An app's windows keep their one process instead.
    crate::view_profile::features(&settings, &["ProcessSwapOnCrossSiteNavigation"], false);
    settings
}

/// An open window of the same app.
fn related_window<V: gtk4::prelude::IsA<gtk4::glib::Object>>(views: &[(String, gtk4::glib::WeakRef<V>)], app_id: &str) -> Option<V> {
    views.iter().filter(|(app, _)| app == app_id).find_map(|(_, view)| view.upgrade())
}

/// A new WebView of `app_id` in `pool`: the pool's web context and website data. The pool
/// is dropped when its last view has closed.
pub fn pool_webview(pool: Pool, app_id: &str, content_manager: &UserContentManager) -> WebView {
    POOLS.with(|pools| {
        let mut pools = pools.borrow_mut();
        for (_, state) in pools.iter_mut() {
            state.views.retain(|(_, view)| view.upgrade().is_some());
        }
        pools.retain(|(_, state)| !state.views.is_empty());
        let context = EXTERNAL_CONTEXT.with(|context| context.clone());
        crate::site_permissions::install_location_provider(&context);
        if !pools.iter().any(|(p, _)| *p == pool) {
            pools.push((pool, PoolState { session: pool_session(pool), views: Vec::new() }));
        }
        let state = &mut pools.iter_mut().find(|(p, _)| *p == pool).expect("pool just added").1;
        let mut builder = WebView::builder()
            .web_context(&context)
            .user_content_manager(content_manager)
            .network_session(&state.session)
            .settings(&pool_settings())
            .website_policies(&crate::bridge::default_website_policies());
        // Windows of one app share its web process (a related view); another app never joins it, so
        // that one app that stops, is reloaded or closed leaves the others alone (app-spec §11.2 security 2).
        let related = related_window(&state.views, app_id);
        if let Some(related) = &related {
            builder = builder.related_view(related);
        }
        let view = builder.build();
        // So closing one of the app's windows does not end the process of its others.
        if let Some(related) = &related {
            crate::supervisor::share_process(&view, related);
        }
        view.connect_web_process_terminated(move |_, reason| {
            eprintln!("[external-app] pool {:?}: web process ended ({reason:?})", pool);
        });
        state.views.push((app_id.to_string(), view.downgrade()));
        view
    })
}

/// The pool's session, if the pool is open (for the cookie below).
fn session_of(pool: Pool) -> Option<NetworkSession> {
    POOLS.with(|pools| pools.borrow().iter().find(|(p, _)| *p == pool).map(|(_, state)| state.session.clone()))
}

/// Sets the app's token as an HttpOnly cookie on its own host, then runs `then` (the page load).
pub fn set_app_cookie<F: FnOnce() + 'static>(pool: Pool, origin: &str, token: &str, then: F) {
    let host = origin.trim_start_matches("http://").split(':').next().unwrap_or("").to_string();
    let Some(cookies) = session_of(pool).and_then(|session| session.cookie_manager()) else {
        eprintln!("[external-app] no session for the app pool; the page will load without its app session.");
        then();
        return;
    };
    // A host-only cookie (no leading dot): sent to this app's host only.
    let mut cookie = soup::Cookie::new(APP_TOKEN_COOKIE, token, &host, "/", APP_TOKEN_MAX_AGE);
    cookie.set_http_only(true);
    cookie.set_same_site_policy(soup::SameSitePolicy::Strict);
    cookies.add_cookie(&mut cookie, None::<&gtk4::gio::Cancellable>, move |result| {
        if let Err(error) = result {
            eprintln!("[external-app] could not set the app session cookie: {error}");
        }
        then();
    });
}

/// Window buttons on the trusted frame. The session sets GNOME's `button-layout` to "" because
/// first-party apps draw their own controls (client-side, in the page), and a `HeaderBar`
/// follows that setting by default, so every installed and web app frame had no minimize,
/// maximize or close (2026-12-07, a Water Tracker app). The frame names its own layout.
pub const TRUSTED_FRAME_DECORATION_LAYOUT: &str = ":minimize,maximize,close";
const MAX_FRAME_ICON_BYTES: u64 = 1024 * 1024;

/// The icon file the desktop names for the frame (resolved by the session server: the app's own
/// icon, the site's cached icon or the generic one): an absolute image path, nothing else.
pub fn frame_icon_path(value: Option<&str>) -> Option<PathBuf> {
    let raw = value?.trim();
    let path = PathBuf::from(raw);
    if !path.is_absolute() || raw.contains("/../") || raw.ends_with("/..") {
        return None;
    }
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(ext.as_str(), "svg" | "png" | "jpg" | "jpeg" | "ico") {
        return None;
    }
    let meta = std::fs::metadata(&path).ok()?;
    (meta.is_file() && meta.len() <= MAX_FRAME_ICON_BYTES).then_some(path)
}

/// The trusted frame: a native title bar the page cannot draw over or retitle, naming the app
/// and where it comes from (app-spec §11.2 security 6, web apps 1), with the app's icon and the
/// window buttons.
/// The parts of the trusted frame the shell updates later (web_app::watch_site).
#[derive(Clone)]
pub struct TrustedFrame {
    pub bar: gtk4::HeaderBar,
    pub subtitle: gtk4::Label,
}

pub fn install_trusted_frame(window: &gtk4::ApplicationWindow, name: &str, detail: &str, icon: Option<&str>) -> TrustedFrame {
    let title = gtk4::Label::new(Some(name));
    title.add_css_class("title");
    title.set_ellipsize(gtk4::pango::EllipsizeMode::End);
    let subtitle = gtk4::Label::new(Some(detail));
    subtitle.add_css_class("subtitle");
    subtitle.add_css_class("dim-label");
    subtitle.set_ellipsize(gtk4::pango::EllipsizeMode::Middle);
    // One line, as tall as a first-party app's own title bar (OsAppShellBase `.oas-chrome`
    // without tabs: 26 px, 33 device px on the VM 2026-12-08): GTK's stock two-line header bar
    // was 47 px (59 device px), visibly thicker.
    install_trusted_frame_style();
    let column = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
    column.set_valign(gtk4::Align::Center);
    column.append(&title);
    column.append(&subtitle);
    let header = gtk4::HeaderBar::new();
    header.set_title_widget(Some(&column));
    header.set_show_title_buttons(true);
    header.set_decoration_layout(Some(TRUSTED_FRAME_DECORATION_LAYOUT));
    if let Some(path) = frame_icon_path(icon) {
        if let Ok(texture) = gtk4::gdk::Texture::from_filename(&path) {
            let image = gtk4::Image::from_paintable(Some(&texture));
            image.set_pixel_size(16);
            image.set_margin_start(4);
            image.add_css_class("appmage-trusted-frame-icon");
            header.pack_start(&image);
        }
    }
    header.add_css_class("appmage-trusted-frame");
    window.set_titlebar(Some(&header));
    TrustedFrame { bar: header, subtitle }
}

/// The trusted frame's height: a first-party app window's title bar (`.oas-chrome` without
/// tabs, OsAppShellBase.js `min-block-size: 26px`).
pub const TRUSTED_FRAME_HEIGHT_PX: i32 = 26;

/// The frame's look, matched to first-party title bars: 26 px, 13 px title, 22 px buttons.
pub fn trusted_frame_css() -> String {
    let h = TRUSTED_FRAME_HEIGHT_PX;
    format!(
        "headerbar.appmage-trusted-frame {{ min-height: {h}px; padding: 0 6px; margin: 0; box-shadow: none; }}\n\
         headerbar.appmage-trusted-frame > windowhandle > box {{ min-height: {h}px; padding: 0; }}\n\
         headerbar.appmage-trusted-frame .title {{ font-size: 13px; font-weight: 600; margin: 0; padding: 0; }}\n\
         headerbar.appmage-trusted-frame .subtitle {{ font-size: 12px; margin: 0; padding: 0; }}\n\
         headerbar.appmage-trusted-frame button {{ min-height: 22px; min-width: 22px; padding: 0; margin: 0 1px; }}\n\
         headerbar.appmage-trusted-frame windowcontrols {{ margin: 0; padding: 0; }}\n\
         headerbar.appmage-trusted-frame windowcontrols button {{ min-height: 22px; min-width: 22px; padding: 0; margin: 0 1px; }}\n\
         headerbar.appmage-trusted-frame windowcontrols button > image {{ min-height: 14px; min-width: 14px; padding: 2px; margin: 0; }}\n\
         headerbar.appmage-trusted-frame .appmage-trusted-frame-icon {{ margin: 0 4px; }}\n"
    )
}

fn install_trusted_frame_style() {
    thread_local! { static INSTALLED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) }; }
    if INSTALLED.with(|done| done.replace(true)) {
        return;
    }
    let Some(display) = gtk4::gdk::Display::default() else { return };
    let provider = gtk4::CssProvider::new();
    provider.load_from_data(&trusted_frame_css());
    gtk4::style_context_add_provider_for_display(&display, &provider, gtk4::STYLE_PROVIDER_PRIORITY_APPLICATION);
}

/// "Installed app · local" style detail line for the frame.
pub fn trust_label(trust: &str) -> &'static str {
    match trust {
        "local" => "Made on this computer",
        "store" => "From the App Store",
        "side-loaded" => "Side-loaded · not reviewed",
        _ => "Installed app",
    }
}

/// Who sent a `desktop` bridge message (audit F3): the desktop page, a shell surface (panel,
/// launcher, overlays), or an app window. External apps never have the bridge at all.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SenderKind {
    Desktop,
    Shell,
    App,
}

#[derive(Clone, Debug)]
pub struct Sender {
    pub id: String,
    pub kind: SenderKind,
}

/// May `sender` act on window `target`? Shell surfaces may; an app window only on itself.
pub fn may_target(sender: &Sender, target: &str) -> bool {
    sender.kind != SenderKind::App || target == sender.id
}

#[cfg(test)]
mod tests {
    #[test]
    fn another_app_never_joins_an_apps_page_process() {
        // All installed apps shared one page process: closing or reloading one stopped the others.
        use gtk4::glib::{object::ObjectExt, Object};
        let (notes, plain) = (Object::new::<Object>(), Object::new::<Object>());
        let views = vec![("notes".to_string(), notes.downgrade()), ("plain".to_string(), plain.downgrade())];
        assert_eq!(super::related_window(&views, "plain"), Some(plain));
        assert_eq!(super::related_window(&views, "more"), None);
        assert_eq!(super::related_window(&views, "plain"), None, "its window has closed");
    }

    #[test]
    fn a_view_that_joins_a_page_process_says_so() {
        // Otherwise closing it ends the process under the app's other windows.
        let source = include_str!("external_app.rs");
        let pool = &source[source.find("pub fn pool_webview(").unwrap()..];
        let pool = &pool[..pool.find("\n}\n").unwrap()];
        let related = pool.find("related_view(related)").expect("a new view joins the pool's process");
        assert!(pool[related..].contains("crate::supervisor::share_process(&view, related)"), "the close must know that the process is shared");
    }

    #[test]
    fn the_trusted_frame_is_as_tall_as_a_first_party_title_bar() {
        // 2026-12-08: the web app frame was GTK's stock two-line header bar (47 px), visibly
        // thicker than first-party windows' 26 px `.oas-chrome`.
        assert_eq!(super::TRUSTED_FRAME_HEIGHT_PX, 26);
        let css = super::trusted_frame_css();
        assert!(css.contains("headerbar.appmage-trusted-frame { min-height: 26px;"), "{css}");
        let shell_base = include_str!("../../apps/system-ui-server/src/client/components/app-shell/OsAppShellBase.js");
        assert!(shell_base.contains(".oas-root[data-tabs-enabled=\"false\"] .oas-chrome { min-block-size: 26px; }"), "first-party title bar height changed: match it");
        let source = include_str!("external_app.rs");
        let frame = &source[source.find("pub fn install_trusted_frame(").unwrap()..];
        assert!(frame[..frame.find("\n}\n").unwrap()].contains("Orientation::Horizontal"), "one line: name and site side by side");
    }

    use super::*;
    use serde_json::json;

    const LABEL: &str = "abcdefghijklmnopqrstuvwxyz";

    #[test]
    fn trusted_frame_names_its_own_window_buttons() {
        // The session's GNOME button-layout is "" (first-party apps draw their own), so the frame
        // must not inherit it: minimize, maximize and close, on the end side.
        let (start, end) = TRUSTED_FRAME_DECORATION_LAYOUT.split_once(':').expect("start:end layout");
        assert_eq!(start, "");
        for button in ["minimize", "maximize", "close"] {
            assert!(end.split(',').any(|b| b == button), "{button} missing");
        }
    }

    #[test]
    fn frame_icon_is_an_absolute_image_file_only() {
        let dir = std::env::temp_dir().join(format!("frame-icon-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let svg = dir.join("icon.svg");
        std::fs::write(&svg, "<svg xmlns='http://www.w3.org/2000/svg'/>").unwrap();
        let text = dir.join("notes.txt");
        std::fs::write(&text, "x").unwrap();
        assert_eq!(frame_icon_path(svg.to_str()), Some(svg.clone()));
        assert_eq!(frame_icon_path(text.to_str()), None);
        assert_eq!(frame_icon_path(Some("icon.svg")), None);
        assert_eq!(frame_icon_path(Some("/nonexistent/icon.png")), None);
        assert_eq!(frame_icon_path(Some(&format!("{}/../icon.svg", dir.display()))), None);
        assert_eq!(frame_icon_path(None), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_app_hosts_on_the_gateway_port_are_external() {
        assert_eq!(app_origin_of(&format!("http://{LABEL}.app.localhost:7070/x?y")), Some(format!("http://{LABEL}.app.localhost:7070")));
        assert!(is_external_app_url(&format!("HTTP://{}.APP.LOCALHOST:7070/", LABEL.to_uppercase())));
        for url in [
            format!("http://{LABEL}.app.localhost:7071/"),
            format!("https://{LABEL}.app.localhost:7070/"),
            format!("http://{LABEL}.app.localhost/"),
            "http://short.app.localhost:7070/".to_string(),
            format!("http://{LABEL}.app.localhost.evil.com:7070/"),
            format!("http://x.{LABEL}.app.localhost:7070/"),
            "http://localhost:7070/desktop".to_string(),
        ] {
            assert!(!is_external_app_url(&url), "{url}");
        }
        assert!(is_experience_url("http://experience.localhost:7070/experience-host/experience-runtime.html"));
        assert!(!is_experience_url("http://localhost:7070/experience-host/experience-runtime.html"));
        assert!(!is_experience_url("http://experience.localhost:7070.evil/"));
    }

    #[test]
    fn external_window_needs_an_external_trust_and_a_clean_token() {
        let ok = json!({"title": "Notes", "external": {"token": "eyJ1aWQiOjF9.c2ln-_", "trust": "store", "grants": ["camera", "network:api.example.org"]}});
        let app = ExternalApp::from_message(&ok).expect("valid");
        assert_eq!(app.name, "Notes");
        assert!(app.granted("camera") && app.granted("network") && !app.granted("microphone"));
        for bad in [
            json!({"external": {"token": "abc.def", "trust": "system"}}),
            json!({"external": {"token": "abc.def"}}),
            json!({"external": {"token": "abc; Domain=app.localhost", "trust": "local"}}),
            json!({"external": {"token": "", "trust": "local"}}),
            json!({"title": "x"}),
        ] {
            assert!(ExternalApp::from_message(&bad).is_none(), "{bad}");
        }
        assert_eq!(Pool::for_trust("side-loaded"), Pool::SideLoaded);
        assert_eq!(Pool::for_trust("store"), Pool::External);
    }

    #[test]
    fn bridge_actions_are_checked_against_the_sender() {
        let desktop = Sender { id: "desktop".into(), kind: SenderKind::Desktop };
        let panel = Sender { id: "panel".into(), kind: SenderKind::Shell };
        let settings = Sender { id: "window-settings".into(), kind: SenderKind::App };
        assert!(may_target(&desktop, "window-files") && may_target(&panel, "dock"));
        assert!(may_target(&settings, "window-settings"));
        assert!(!may_target(&settings, "window-files"));
        assert!(!may_target(&settings, "desktop"));
    }
}
