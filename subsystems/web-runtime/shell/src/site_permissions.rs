//! Site permissions in app windows (2026-12-08): camera, microphone, screen, location,
//! notifications, clipboard, pointer lock, cookies on an embedded page and protected content for
//! the pages in web app and installed app windows.
//!
//! WebKitGTK denies every `permission-request` nobody handles, so before this every web app page
//! (Omnix, for one) was refused all of them without a word. Now each request is answered:
//! - from this window's own answers ("Allow once" / "Don't allow" hold while the window is open),
//! - from the app's install grants (an installed app's camera, microphone, location,
//!   notifications, external_app.rs),
//! - else by the person, through the desktop page (SitePermissionBridge.js), the server
//!   (SitePermissionsRpc.request: the remembered "Always allow", else the OS dialog naming the
//!   site, the app and what it wants) and back here (`site_permission_response`).
//!
//! Nothing is ever allowed silently: no desktop page, an unknown kind or no answer within
//! `ANSWER_TIMEOUT` is "deny". Device labels (`enumerateDevices`) follow the camera/microphone
//! answer, as in Epiphany. Notifications go to the OS notification centre. Location comes from
//! GeoClue when the image has it, else from the OS (`install_location_provider`).

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::Duration;

use gtk4::glib;
use webkit6::prelude::*;
use webkit6::{PermissionRequest, PermissionState, WebView};

/// How long a request waits for the person before it is denied (the dialog itself gives up at 60 s).
pub const ANSWER_TIMEOUT: Duration = Duration::from_secs(90);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Kind {
    Camera,
    Microphone,
    CameraMicrophone,
    Screen,
    Location,
    Notifications,
    Clipboard,
    PointerLock,
    WebsiteData,
    MediaKeys,
    DeviceInfo,
}

impl Kind {
    /// The name the server and the dialog use (SitePermissions.js SITE_PERMISSION_KINDS).
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Camera => "camera",
            Kind::Microphone => "microphone",
            Kind::CameraMicrophone => "camera-microphone",
            Kind::Screen => "screen",
            Kind::Location => "location",
            Kind::Notifications => "notifications",
            Kind::Clipboard => "clipboard",
            Kind::PointerLock => "pointer-lock",
            Kind::WebsiteData => "website-data",
            Kind::MediaKeys => "media-keys",
            Kind::DeviceInfo => "device-info",
        }
    }

    /// The kinds a request stands for: camera and microphone are answered separately.
    pub fn parts(self) -> Vec<Kind> {
        match self {
            Kind::CameraMicrophone => vec![Kind::Camera, Kind::Microphone],
            other => vec![other],
        }
    }

    /// The install grant that covers it (AppPermissions.js), if any.
    fn grant_name(self) -> Option<&'static str> {
        match self {
            Kind::Camera => Some("camera"),
            Kind::Microphone => Some("microphone"),
            Kind::Location => Some("location"),
            Kind::Notifications => Some("notifications"),
            Kind::PointerLock => Some("pointer-lock"), // an Experience's (desktop.rs); no app can be granted it
            _ => None,
        }
    }

    /// `navigator.permissions.query({ name })` to a kind.
    pub fn from_query_name(name: &str) -> Option<Kind> {
        match name {
            "camera" => Some(Kind::Camera),
            "microphone" => Some(Kind::Microphone),
            "geolocation" => Some(Kind::Location),
            "notifications" | "push" => Some(Kind::Notifications),
            "clipboard-read" => Some(Kind::Clipboard),
            "display-capture" => Some(Kind::Screen),
            "storage-access" => Some(Kind::WebsiteData),
            _ => None,
        }
    }
}

/// The kind of a WebKit permission request; None for a request type this file does not know.
pub fn classify(request: &PermissionRequest) -> Option<Kind> {
    if let Some(media) = request.downcast_ref::<webkit6::UserMediaPermissionRequest>() {
        // is_for_display_device() is not wrapped by the webkit6 0.3 crate (browser.rs does the same).
        let display = unsafe {
            webkit6::ffi::webkit_user_media_permission_is_for_display_device(glib::translate::ToGlibPtr::to_glib_none(media).0)
        } != 0;
        return match (media.is_for_audio_device(), media.is_for_video_device(), display) {
            (true, true, _) => Some(Kind::CameraMicrophone),
            (true, false, _) => Some(Kind::Microphone),
            (false, true, _) => Some(Kind::Camera),
            (false, false, true) => Some(Kind::Screen),
            _ => None,
        };
    }
    if request.is::<webkit6::GeolocationPermissionRequest>() {
        Some(Kind::Location)
    } else if request.is::<webkit6::NotificationPermissionRequest>() {
        Some(Kind::Notifications)
    } else if request.is::<webkit6::ClipboardPermissionRequest>() {
        Some(Kind::Clipboard)
    } else if request.is::<webkit6::PointerLockPermissionRequest>() {
        Some(Kind::PointerLock)
    } else if request.is::<webkit6::WebsiteDataAccessPermissionRequest>() {
        Some(Kind::WebsiteData)
    } else if request.is::<webkit6::MediaKeySystemPermissionRequest>() {
        Some(Kind::MediaKeys)
    } else if request.is::<webkit6::DeviceInfoPermissionRequest>() {
        Some(Kind::DeviceInfo)
    } else {
        None
    }
}

/// Who the window belongs to.
#[derive(Clone, Debug, Default)]
pub struct Subject {
    pub app_id: String,
    pub app_name: String,
    /// An installed app's install grants (`camera`, `location`, ...); empty for a web app.
    pub grants: Vec<String>,
    /// The app's own `scheme://host[:port]`: the install grants hold only there.
    pub origin: Option<String>,
}

impl Subject {
    fn granted(&self, origin: &str, kind: Kind) -> bool {
        self.origin.as_deref() == Some(origin) && kind.grant_name().is_some_and(|name| self.grants.iter().any(|grant| grant == name || grant.starts_with(&format!("{name}:"))))
    }
}

/// One window's answers: what was allowed (once or always) and denied, per site.
#[derive(Debug, Default)]
pub struct WindowAnswers {
    allowed: HashSet<(String, Kind)>,
    denied: HashSet<(String, Kind)>,
}

impl WindowAnswers {
    pub fn record(&mut self, origin: &str, kind: Kind, allow: bool) {
        for part in kind.parts() {
            let key = (origin.to_string(), part);
            if allow {
                self.denied.remove(&key);
                self.allowed.insert(key);
            } else {
                self.allowed.remove(&key);
                self.denied.insert(key);
            }
        }
    }

    fn allowed(&self, origin: &str, kind: Kind) -> bool {
        self.allowed.contains(&(origin.to_string(), kind))
    }

    fn denied(&self, origin: &str, kind: Kind) -> bool {
        self.denied.contains(&(origin.to_string(), kind))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answer {
    Allow,
    Deny,
    /// Ask the person (through the desktop and the server).
    Ask,
}

/// What this window can answer by itself (pure, unit-tested). Only an answer the person already
/// gave (in this window, as an install grant, or remembered for the app) allows anything.
pub fn answer_locally(kind: Kind, origin: Option<&str>, subject: &Subject, answers: &WindowAnswers, remembered: &HashSet<(String, String, Kind)>) -> Answer {
    let Some(origin) = origin else { return Answer::Deny };
    let allowed = |part: Kind| answers.allowed(origin, part) || subject.granted(origin, part) || remembered.contains(&(subject.app_id.clone(), origin.to_string(), part));
    if kind == Kind::DeviceInfo {
        // Device names only once the site may use the camera or the microphone.
        return if allowed(Kind::Camera) || allowed(Kind::Microphone) { Answer::Allow } else { Answer::Deny };
    }
    let parts = kind.parts();
    if parts.iter().all(|part| allowed(*part)) {
        return Answer::Allow;
    }
    if parts.iter().any(|part| answers.denied(origin, *part)) {
        return Answer::Deny;
    }
    Answer::Ask
}

/// `navigator.permissions.query` from what is known here, without asking anybody.
pub fn query_state(kind: Kind, origin: Option<&str>, subject: &Subject, answers: &WindowAnswers, remembered: &HashSet<(String, String, Kind)>) -> PermissionState {
    match answer_locally(kind, origin, subject, answers, remembered) {
        Answer::Allow => PermissionState::Granted,
        Answer::Deny if origin.is_some() && kind != Kind::DeviceInfo => PermissionState::Denied,
        _ => PermissionState::Prompt,
    }
}

struct Pending {
    request: PermissionRequest,
    origin: String,
    kind: Kind,
    app_id: String,
    answers: Rc<RefCell<WindowAnswers>>,
}

thread_local! {
    static PENDING: RefCell<HashMap<String, Pending>> = RefCell::new(HashMap::new());
    /// (app, site, kind) the person chose "Always allow" for, this session (the server keeps them).
    static REMEMBERED: RefCell<HashSet<(String, String, Kind)>> = RefCell::new(HashSet::new());
}

/// The event the desktop page answers (SitePermissionBridge.js).
pub fn request_script(request_id: &str, subject: &Subject, origin: &str, kind: Kind) -> String {
    let detail = crate::page_text::js(&serde_json::json!({ "requestId": request_id, "appId": subject.app_id, "appName": subject.app_name, "origin": origin, "kind": kind.as_str() }));
    format!("window.dispatchEvent(new CustomEvent('appmage-site-permission', {{ detail: {detail} }}));")
}

/// `scheme://host[:port]` of the page asking, or None for anything but an http(s) page.
fn page_origin(webview: &WebView) -> Option<String> {
    webview.uri().and_then(|uri| crate::app_scope::origin_of(&uri))
}

/// Every permission request, permission query and notification of `webview` goes through here.
pub fn gate(webview: &WebView, subject: Subject) {
    let answers = Rc::new(RefCell::new(WindowAnswers::default()));
    {
        let subject = subject.clone();
        let answers = answers.clone();
        webview.connect_permission_request(move |view, request| {
            let Some(kind) = classify(request) else {
                request.deny();
                return true;
            };
            let origin = page_origin(view);
            let local = REMEMBERED.with(|remembered| answer_locally(kind, origin.as_deref(), &subject, &answers.borrow(), &remembered.borrow()));
            match (local, origin) {
                (Answer::Allow, _) => request.allow(),
                (Answer::Deny, _) | (Answer::Ask, None) => request.deny(),
                (Answer::Ask, Some(origin)) => ask(request, &subject, &origin, kind, answers.clone()),
            }
            true
        });
    }
    {
        let subject = subject.clone();
        let answers = answers.clone();
        webview.connect_query_permission_state(move |view, query| {
            let Some(kind) = query.name().and_then(|name| Kind::from_query_name(&name)) else { return false };
            let origin = page_origin(view);
            let state = REMEMBERED.with(|remembered| query_state(kind, origin.as_deref(), &subject, &answers.borrow(), &remembered.borrow()));
            query.finish(state);
            true
        });
    }
    webview.connect_show_notification(move |view, notification| {
        let detail = crate::page_text::js(&serde_json::json!({
            "appId": subject.app_id, "appName": subject.app_name,
            "origin": page_origin(view).unwrap_or_default(),
            "title": notification.title().map(|t| t.to_string()).unwrap_or_default(),
            "body": notification.body().map(|t| t.to_string()).unwrap_or_default(),
        }));
        crate::web_app::run_on_desktop(&format!("window.dispatchEvent(new CustomEvent('appmage-web-notification', {{ detail: {detail} }}));"))
    });
}

fn ask(request: &PermissionRequest, subject: &Subject, origin: &str, kind: Kind, answers: Rc<RefCell<WindowAnswers>>) {
    let request_id = format!("site-perm-{}", uuid::Uuid::new_v4());
    if !crate::web_app::run_on_desktop(&request_script(&request_id, subject, origin, kind)) {
        eprintln!("[site-permissions] no desktop page to ask about {}; denied", kind.as_str());
        request.deny();
        return;
    }
    PENDING.with(|pending| {
        pending.borrow_mut().insert(request_id.clone(), Pending { request: request.clone(), origin: origin.to_string(), kind, app_id: subject.app_id.clone(), answers });
    });
    glib::timeout_add_local_once(ANSWER_TIMEOUT, move || {
        if respond(&request_id, "deny") {
            eprintln!("[site-permissions] {request_id} not answered in time; denied");
        }
    });
}

/// The person's answer (`once`, `always` or anything else for deny) to a pending request. `not-asked`: the
/// question could not be shown, so the page gets no permission now but may ask again.
/// Returns whether there was such a request.
pub fn respond(request_id: &str, decision: &str) -> bool {
    let Some(pending) = PENDING.with(|pending| pending.borrow_mut().remove(request_id)) else { return false };
    let allow = matches!(decision, "once" | "always");
    if decision != "not-asked" {
        pending.answers.borrow_mut().record(&pending.origin, pending.kind, allow);
    }
    if decision == "always" {
        REMEMBERED.with(|remembered| {
            let mut remembered = remembered.borrow_mut();
            for part in pending.kind.parts() {
                remembered.insert((pending.app_id.clone(), pending.origin.clone(), part));
            }
        });
    }
    if allow {
        pending.request.allow();
    } else {
        pending.request.deny();
    }
    true
}

thread_local! {
    static LOCATION_CONTEXTS: RefCell<Vec<glib::WeakRef<webkit6::WebContext>>> = const { RefCell::new(Vec::new()) };
    static LOCATION_MANAGERS: RefCell<Vec<glib::WeakRef<webkit6::GeolocationManager>>> = const { RefCell::new(Vec::new()) };
}

/// GeoClue is on the system bus when the image ships it; then WebKit uses it directly.
pub fn geoclue_available() -> bool {
    ["/usr/share/dbus-1/system-services/org.freedesktop.GeoClue2.service", "/usr/lib/systemd/system/geoclue.service"]
        .iter()
        .any(|path| std::path::Path::new(path).exists())
}

/// Location for the pages of `context` once the person allowed it: GeoClue when present, else
/// the OS's approximate place (SitePermissionsRpc.location, via the desktop page). Without this
/// an allowed page got "position unavailable", which sites show as "location denied".
pub fn install_location_provider(context: &webkit6::WebContext) {
    if geoclue_available() {
        return;
    }
    let known = LOCATION_CONTEXTS.with(|contexts| {
        let mut contexts = contexts.borrow_mut();
        contexts.retain(|weak| weak.upgrade().is_some());
        if contexts.iter().any(|weak| weak.upgrade().as_ref() == Some(context)) {
            return true;
        }
        contexts.push(context.downgrade());
        false
    });
    if known {
        return;
    }
    let Some(manager) = context.geolocation_manager() else { return };
    manager.connect_start(|manager| {
        LOCATION_MANAGERS.with(|managers| {
            let mut managers = managers.borrow_mut();
            managers.retain(|weak| weak.upgrade().is_some());
            if !managers.iter().any(|weak| weak.upgrade().as_ref() == Some(manager)) {
                managers.push(manager.downgrade());
            }
        });
        let request_id = format!("location-{}", uuid::Uuid::new_v4());
        let detail = crate::page_text::js(&serde_json::json!({ "requestId": request_id }));
        if !crate::web_app::run_on_desktop(&format!("window.dispatchEvent(new CustomEvent('appmage-location-request', {{ detail: {detail} }}));")) {
            manager.failed("Location is not available");
        }
        true
    });
}

/// The desktop's answer to a location request: a place, or why there is none.
pub fn location_response(data: &serde_json::Value) {
    let managers: Vec<webkit6::GeolocationManager> = LOCATION_MANAGERS.with(|managers| managers.borrow().iter().filter_map(|weak| weak.upgrade()).collect());
    let place = match (data["latitude"].as_f64(), data["longitude"].as_f64()) {
        (Some(lat), Some(lon)) if (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon) => Some((lat, lon, data["accuracy"].as_f64().filter(|a| *a > 0.0).unwrap_or(500_000.0))),
        _ => None,
    };
    for manager in managers {
        match place {
            Some((lat, lon, accuracy)) => {
                let mut position = webkit6::GeolocationPosition::new(lat, lon, accuracy);
                manager.update_position(&mut position);
            }
            None => manager.failed(data["error"].as_str().unwrap_or("Location is not available")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn web_app() -> Subject {
        Subject { app_id: "web.omnix".into(), app_name: "Omnix".into(), grants: Vec::new(), origin: None }
    }

    const SITE: &str = "https://omnix.example.org";

    #[test]
    fn a_web_app_page_is_asked_never_allowed_silently() {
        // Before 2026-12-08 nothing handled the signal and WebKit denied everything; nothing may
        // now be allowed without an answer either.
        let none = HashSet::new();
        let answers = WindowAnswers::default();
        for kind in [Kind::Camera, Kind::Microphone, Kind::CameraMicrophone, Kind::Screen, Kind::Location, Kind::Notifications, Kind::Clipboard, Kind::PointerLock, Kind::WebsiteData, Kind::MediaKeys] {
            assert_eq!(answer_locally(kind, Some(SITE), &web_app(), &answers, &none), Answer::Ask, "{kind:?}");
        }
        assert_eq!(answer_locally(Kind::DeviceInfo, Some(SITE), &web_app(), &answers, &none), Answer::Deny, "device names only after camera/mic");
        assert_eq!(answer_locally(Kind::Camera, None, &web_app(), &answers, &none), Answer::Deny, "not a website");
    }

    #[test]
    fn this_windows_answers_hold_per_site() {
        let none = HashSet::new();
        let mut answers = WindowAnswers::default();
        answers.record(SITE, Kind::CameraMicrophone, true);
        assert_eq!(answer_locally(Kind::Camera, Some(SITE), &web_app(), &answers, &none), Answer::Allow);
        assert_eq!(answer_locally(Kind::CameraMicrophone, Some(SITE), &web_app(), &answers, &none), Answer::Allow);
        assert_eq!(answer_locally(Kind::DeviceInfo, Some(SITE), &web_app(), &answers, &none), Answer::Allow);
        assert_eq!(answer_locally(Kind::Camera, Some("https://other.example"), &web_app(), &answers, &none), Answer::Ask, "another site asks");
        answers.record(SITE, Kind::Location, false);
        assert_eq!(answer_locally(Kind::Location, Some(SITE), &web_app(), &answers, &none), Answer::Deny, "Don't allow holds in this window");
        assert_eq!(query_state(Kind::Location, Some(SITE), &web_app(), &answers, &none), PermissionState::Denied);
        assert_eq!(query_state(Kind::Notifications, Some(SITE), &web_app(), &answers, &none), PermissionState::Prompt);
        assert_eq!(query_state(Kind::Camera, Some(SITE), &web_app(), &answers, &none), PermissionState::Granted);
    }

    #[test]
    fn remembered_and_installed_grants_allow_without_asking() {
        let mut remembered = HashSet::new();
        remembered.insert(("web.omnix".to_string(), SITE.to_string(), Kind::Notifications));
        let answers = WindowAnswers::default();
        assert_eq!(answer_locally(Kind::Notifications, Some(SITE), &web_app(), &answers, &remembered), Answer::Allow);
        let other_app = Subject { app_id: "web.other".into(), ..web_app() };
        assert_eq!(answer_locally(Kind::Notifications, Some(SITE), &other_app, &answers, &remembered), Answer::Ask, "per app");
        let installed = Subject { app_id: "com.example.notes".into(), app_name: "Notes".into(), grants: vec!["camera".into(), "location:precise".into()], origin: Some(SITE.into()) };
        let none = HashSet::new();
        assert_eq!(answer_locally(Kind::Camera, Some(SITE), &installed, &answers, &none), Answer::Allow);
        assert_eq!(answer_locally(Kind::Location, Some(SITE), &installed, &answers, &none), Answer::Allow);
        assert_eq!(answer_locally(Kind::CameraMicrophone, Some(SITE), &installed, &answers, &none), Answer::Ask, "microphone was not granted");
        for kind in [Kind::Camera, Kind::Location] {
            assert_eq!(answer_locally(kind, Some("https://other.example"), &installed, &answers, &none), Answer::Ask, "another site in the app's window asks: {kind:?}");
        }
    }

    #[test]
    fn an_experience_is_asked_for_everything_but_holding_the_pointer() {
        let none = HashSet::new();
        let answers = WindowAnswers::default();
        let origin = crate::external_app::EXPERIENCE_ORIGIN;
        let experience = Subject { app_id: "org.appmage.Experience".into(), app_name: "Experience Center".into(), grants: vec!["pointer-lock".into()], origin: Some(origin.into()) };
        for kind in [Kind::Camera, Kind::Microphone, Kind::CameraMicrophone, Kind::Screen, Kind::Location, Kind::Notifications, Kind::Clipboard] {
            assert_eq!(answer_locally(kind, Some(origin), &experience, &answers, &none), Answer::Ask, "{kind:?}");
        }
        assert_eq!(answer_locally(Kind::PointerLock, Some(origin), &experience, &answers, &none), Answer::Allow);
        assert_eq!(answer_locally(Kind::PointerLock, Some(SITE), &experience, &answers, &none), Answer::Ask);
    }

    #[test]
    fn the_desktop_request_names_app_site_and_kind() {
        let script = request_script("site-perm-1", &web_app(), SITE, Kind::CameraMicrophone);
        assert!(script.starts_with("window.dispatchEvent(new CustomEvent('appmage-site-permission', { detail: {"));
        for part in ["\"requestId\":\"site-perm-1\"", "\"appId\":\"web.omnix\"", "\"appName\":\"Omnix\"", "\"origin\":\"https://omnix.example.org\"", "\"kind\":\"camera-microphone\""] {
            assert!(script.contains(part), "{part} in {script}");
        }
        let hostile = Subject { app_name: "x'); alert(1); ('".into(), ..web_app() };
        assert!(request_script("a", &hostile, SITE, Kind::Camera).contains("\"appName\":\"x'); alert(1); ('\""), "JSON-quoted, inside the detail object");
    }

    #[test]
    fn query_names_map_to_kinds() {
        assert_eq!(Kind::from_query_name("geolocation"), Some(Kind::Location));
        assert_eq!(Kind::from_query_name("camera"), Some(Kind::Camera));
        assert_eq!(Kind::from_query_name("midi"), None);
    }

    #[test]
    fn every_app_window_kind_is_known_to_the_server() {
        let server = include_str!("../../apps/system-ui-server/src/server/permissions/SitePermissions.js");
        for kind in [Kind::Camera, Kind::Microphone, Kind::CameraMicrophone, Kind::Screen, Kind::Location, Kind::Notifications, Kind::Clipboard, Kind::PointerLock, Kind::WebsiteData, Kind::MediaKeys] {
            let name = kind.as_str();
            assert!(server.contains(&format!("\"{name}\":")) || server.contains(&format!("  {name}:")), "{name} in SITE_PERMISSION_KINDS");
        }
    }
}
