//! The Browser's error pages and the one connectivity signal (First-Run
//! Experience spec §2, Captive portals, and §4).
//!
//! When a page can't load, WebKit gives a raw library message ("Error resolving 'x': Name or
//! service not known"). The Browser shows its own calm page instead: one plain sentence for the
//! cause, what to do, and Try again. Offline, it says so and the page reloads by itself when the
//! connectivity signal returns to `available` (browser.rs, `set_network_notice`); the Browser
//! never probes on its own.
//!
//! Behind a hotel or airport sign-in page a load fails, or a secure site answers with the
//! portal's own certificate. The page to show then is "This network needs you to sign in" with a
//! link to the portal, never "Proceed anyway". A certificate that looks expired or not yet valid
//! on a computer whose clock is wrong gets a clock message instead.
//!
//! The chrome page (`BrowserNetworkNotice.js`) pushes the signal's state and every text in the
//! person's language with the `set_network_notice` action; this module only decides and renders,
//! so it is testable without GTK. Every page is loaded with `load_alternate_html` for the failed
//! address (as Epiphany does), so Back, Forward and the address bar keep the real address and
//! Try again (`location.reload()`) loads the real address again.

use gtk4::gio;
use serde_json::Value;

/// Why a load failed, in the words a person needs. Raw library messages never reach the page.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cause {
    /// The connectivity signal says this computer has no internet.
    Offline,
    /// The name did not resolve (mistyped address, site gone, or DNS down).
    NotFound,
    /// The server refused the connection.
    Refused,
    /// The connection was closed or reset before the page arrived.
    Reset,
    /// The server did not answer in time.
    TimedOut,
    /// No route to the host or network.
    Unreachable,
    /// The secure connection could not be set up (not a certificate the person can judge).
    Secure,
    /// An address of the system's own pages, which never open in a tab (tab_policy.rs).
    Reserved,
    /// Anything else.
    Other,
}

impl Cause {
    pub fn as_str(self) -> &'static str {
        match self {
            Cause::Offline => "offline",
            Cause::NotFound => "not-found",
            Cause::Refused => "refused",
            Cause::Reset => "reset",
            Cause::TimedOut => "timed-out",
            Cause::Unreachable => "unreachable",
            Cause::Secure => "secure",
            Cause::Reserved => "reserved",
            Cause::Other => "other",
        }
    }

    const ALL: [Cause; 9] = [
        Cause::Offline,
        Cause::NotFound,
        Cause::Refused,
        Cause::Reset,
        Cause::TimedOut,
        Cause::Unreachable,
        Cause::Secure,
        Cause::Reserved,
        Cause::Other,
    ];

    /// The key in the chrome's `text.errors` object.
    fn key(self) -> &'static str {
        match self {
            Cause::Offline => "offline",
            Cause::NotFound => "notFound",
            Cause::Refused => "refused",
            Cause::Reset => "reset",
            Cause::TimedOut => "timedOut",
            Cause::Unreachable => "unreachable",
            Cause::Secure => "secure",
            Cause::Reserved => "reserved",
            Cause::Other => "other",
        }
    }

    fn english(self) -> (&'static str, &'static str) {
        match self {
            Cause::Offline => ("You're offline", "This computer isn't connected to the internet. Check that Wi-Fi is on or a cable is plugged in. This page opens by itself when you're back online."),
            Cause::NotFound => ("Can't find this site", "The address may be mistyped, or the site may no longer exist. Check the address, then try again."),
            Cause::Refused => ("This site isn't accepting connections", "The site may be down or restarting. Try again in a moment."),
            Cause::Reset => ("The connection was interrupted", "The connection to the site closed before the page arrived. Try again."),
            Cause::TimedOut => ("This site is taking too long to answer", "The site may be busy, or your connection may be slow. Try again in a moment."),
            Cause::Unreachable => ("Can't reach this site", "There is no route from this network to the site. Check your network connection, then try again."),
            Cause::Secure => ("Can't make a secure connection", "A secure connection to this site couldn't be set up. The site may be set up wrongly, or something on this network may be interfering."),
            Cause::Reserved => ("This page doesn't open in a tab", "This address belongs to the system itself. Open the app from Start instead."),
            Cause::Other => ("Can't open this page", "Something went wrong while loading this page. Try again in a moment."),
        }
    }
}

/// Maps the error from WebKit's `load-failed` to a cause. WebKit keeps the GIO error domain and
/// code from the network stack (resolver, I/O, TLS); anything unknown is `Other`.
pub fn classify(error: &gtk4::glib::Error) -> Cause {
    if error.kind::<gio::ResolverError>().is_some() {
        return Cause::NotFound;
    }
    if error.kind::<gio::TlsError>().is_some() {
        return Cause::Secure;
    }
    match error.kind::<gio::IOErrorEnum>() {
        Some(gio::IOErrorEnum::HostNotFound) => Cause::NotFound,
        Some(gio::IOErrorEnum::ConnectionRefused) => Cause::Refused,
        Some(gio::IOErrorEnum::BrokenPipe | gio::IOErrorEnum::NotConnected | gio::IOErrorEnum::Closed | gio::IOErrorEnum::PartialInput) => Cause::Reset,
        Some(gio::IOErrorEnum::TimedOut) => Cause::TimedOut,
        Some(gio::IOErrorEnum::HostUnreachable | gio::IOErrorEnum::NetworkUnreachable) => Cause::Unreachable,
        _ => Cause::Other,
    }
}

/// An address on this computer: the connectivity signal says nothing about it.
fn is_local(uri: &str) -> bool {
    let Ok(url) = url::Url::parse(uri) else { return false };
    if url.scheme() == "file" {
        return true;
    }
    match url.host() {
        Some(url::Host::Domain(host)) => host.eq_ignore_ascii_case("localhost") || host.to_ascii_lowercase().ends_with(".localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => true,
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct CauseText {
    pub title: String,
    pub body: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct NoticeText {
    pub sign_in_title: String,
    pub sign_in_body: String,
    pub sign_in_action: String,
    pub clock_title: String,
    pub clock_body: String,
    pub back: String,
    pub retry: String,
    /// The offline page's second button (the availability resolver's next step, run by the chrome).
    pub wifi_settings: String,
    /// One per `Cause`, in `Cause::ALL` order.
    pub causes: Vec<CauseText>,
    pub cert_title: String,
    pub cert_body: String,
    pub cert_advanced: String,
    pub cert_advanced_body: String,
    pub cert_proceed: String,
    /// The page whose process ended: crashed, or stopped for using too much memory.
    pub page_stopped_title: String,
    pub page_crashed_body: String,
    pub page_memory_body: String,
    pub reload: String,
}

impl Default for NoticeText {
    fn default() -> Self {
        Self {
            sign_in_title: "This network needs you to sign in".into(),
            sign_in_body: "This page can't open until you sign in to the network you are connected to, as in a hotel, an airport or a café.".into(),
            sign_in_action: "Open sign-in page".into(),
            clock_title: "Your computer's clock is wrong".into(),
            clock_body: "The date or time on this computer is wrong, so this site's security certificate can't be checked. Set the correct date and time in Settings, then try again.".into(),
            back: "Back to safety".into(),
            retry: "Try again".into(),
            wifi_settings: "Open Wi-Fi settings".into(),
            causes: Cause::ALL.iter().map(|cause| {
                let (title, body) = cause.english();
                CauseText { title: title.into(), body: body.into() }
            }).collect(),
            cert_title: "Your connection is not private".into(),
            cert_body: "This site's security certificate couldn't be verified. Someone could be pretending to be this site, or the site may be set up wrongly.".into(),
            cert_advanced: "Advanced".into(),
            cert_advanced_body: "Going on trusts this certificate for this site until the Browser closes.".into(),
            cert_proceed: "Proceed anyway (unsafe)".into(),
            page_stopped_title: "This page stopped working".into(),
            page_crashed_body: "Something went wrong in this page, so it was closed. Your other tabs are fine. Reload it to go on.".into(),
            page_memory_body: "This page used too much memory, so it was closed. Your other tabs are fine. Reload it to go on.".into(),
            reload: "Reload".into(),
        }
    }
}

impl NoticeText {
    pub fn cause(&self, cause: Cause) -> &CauseText {
        let index = Cause::ALL.iter().position(|c| *c == cause).unwrap_or(Cause::ALL.len() - 1);
        &self.causes[index]
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct NetworkNotice {
    /// The signal's state: available, degraded, blocked, unavailable or unknown.
    pub state: String,
    pub blocked: bool,
    pub portal_url: Option<String>,
    pub clock_suspect: bool,
    /// The page language (`lang`) and direction (`rtl` for Arabic), from the chrome.
    pub lang: String,
    pub rtl: bool,
    pub text: NoticeText,
}

impl Default for NetworkNotice {
    fn default() -> Self {
        Self {
            state: "unknown".into(),
            blocked: false,
            portal_url: None,
            clock_suspect: false,
            lang: "en".into(),
            rtl: false,
            text: NoticeText::default(),
        }
    }
}

/// What failed: a load with no response, or a certificate check (`time_invalid`: the
/// certificate is expired or not yet valid by this computer's clock).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Failure {
    Load,
    Certificate { time_invalid: bool },
}

fn text_field(value: &Value, key: &str, fallback: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 600)
        .unwrap_or(fallback)
        .to_string()
}

fn portal_url(value: Option<&str>) -> Option<String> {
    let url = value?.trim();
    let lower = url.to_ascii_lowercase();
    ((lower.starts_with("http://") || lower.starts_with("https://")) && url.len() <= 2048 && !url.chars().any(char::is_control))
        .then(|| url.to_string())
}

fn lang_tag(value: Option<&str>) -> String {
    value
        .map(str::trim)
        .filter(|tag| !tag.is_empty() && tag.len() <= 35 && tag.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
        .unwrap_or("en")
        .to_string()
}

impl NetworkNotice {
    /// From the `set_network_notice` message:
    /// `{ state, blocked, captivePortalUrl, clockSuspect, lang, dir, text }`.
    pub fn from_json(data: &Value) -> Self {
        let defaults = NoticeText::default();
        let text = data.get("text").cloned().unwrap_or(Value::Null);
        let errors = text.get("errors").cloned().unwrap_or(Value::Null);
        let cert = text.get("certificate").cloned().unwrap_or(Value::Null);
        let stopped = text.get("pageStopped").cloned().unwrap_or(Value::Null);
        let blocked = data["blocked"].as_bool().unwrap_or(false);
        let state = match data["state"].as_str() {
            Some(state @ ("available" | "degraded" | "blocked" | "unavailable" | "unknown")) => state.to_string(),
            _ if blocked => "blocked".to_string(),
            _ => "unknown".to_string(),
        };
        Self {
            state,
            blocked,
            portal_url: if blocked { portal_url(data["captivePortalUrl"].as_str()) } else { None },
            clock_suspect: data["clockSuspect"].as_bool().unwrap_or(false),
            lang: lang_tag(data["lang"].as_str()),
            rtl: data["dir"].as_str() == Some("rtl"),
            text: NoticeText {
                sign_in_title: text_field(&text, "signInTitle", &defaults.sign_in_title),
                sign_in_body: text_field(&text, "signInBody", &defaults.sign_in_body),
                sign_in_action: text_field(&text, "signInAction", &defaults.sign_in_action),
                clock_title: text_field(&text, "clockTitle", &defaults.clock_title),
                clock_body: text_field(&text, "clockBody", &defaults.clock_body),
                back: text_field(&text, "back", &defaults.back),
                retry: text_field(&text, "retry", &defaults.retry),
                wifi_settings: text_field(&text, "wifiSettings", &defaults.wifi_settings),
                causes: Cause::ALL.iter().map(|cause| {
                    let fallback = defaults.cause(*cause);
                    let entry = errors.get(cause.key()).cloned().unwrap_or(Value::Null);
                    CauseText { title: text_field(&entry, "title", &fallback.title), body: text_field(&entry, "body", &fallback.body) }
                }).collect(),
                cert_title: text_field(&cert, "title", &defaults.cert_title),
                cert_body: text_field(&cert, "body", &defaults.cert_body),
                cert_advanced: text_field(&cert, "advanced", &defaults.cert_advanced),
                cert_advanced_body: text_field(&cert, "advancedBody", &defaults.cert_advanced_body),
                cert_proceed: text_field(&cert, "proceed", &defaults.cert_proceed),
                page_stopped_title: text_field(&stopped, "title", &defaults.page_stopped_title),
                page_crashed_body: text_field(&stopped, "crashed", &defaults.page_crashed_body),
                page_memory_body: text_field(&stopped, "memory", &defaults.page_memory_body),
                reload: text_field(&stopped, "reload", &defaults.reload),
            },
        }
    }

    pub fn available(&self) -> bool {
        self.state == "available"
    }

    /// No internet, or a network that needs a sign-in first. `unknown` is never offline.
    pub fn offline(&self) -> bool {
        matches!(self.state.as_str(), "unavailable" | "blocked")
    }

    /// The change that wakes the error pages: from anything else to `available`. `degraded`
    /// already reaches the internet, so a change between it and `available` is not a reconnect.
    pub fn reconnected(previous: &NetworkNotice, next: &NetworkNotice) -> bool {
        next.available() && !matches!(previous.state.as_str(), "available" | "degraded")
    }

    /// The cause to show for a failed load: offline when the signal says so (except for an
    /// address on this computer), else what the error says. `unknown` is never offline.
    pub fn cause_for(&self, error_cause: Cause, failed_uri: &str) -> Cause {
        if self.state == "unavailable" && !is_local(failed_uri) {
            Cause::Offline
        } else {
            error_cause
        }
    }
}

/// A page button: a link, Try again (reloads the failed address in place, no new history entry),
/// or the certificate page's Proceed (its nonce is checked by the `tls_bypass` handler).
enum Action<'a> {
    Link { href: &'a str, label: &'a str, primary: bool },
    Reload { label: &'a str, primary: bool },
    Proceed { nonce: &'a str, label: &'a str },
    /// Open Wi-Fi settings: the `network_action` handler (browser.rs) asks the chrome, which runs
    /// the availability resolver's action for network.internet.
    WifiSettings { label: &'a str },
}

fn page(notice: &NetworkNotice, title: &str, body: &str, failed_uri: &str, actions: &[Action], details: Option<(&str, &str)>) -> String {
    let class = |primary: bool| if primary { "primary" } else { "secondary" };
    let buttons: String = actions
        .iter()
        .map(|action| match action {
            Action::Link { href, label, primary } => {
                format!(r#"<a class="{}" href="{}">{}</a>"#, class(*primary), crate::page_text::html(href), crate::page_text::html(label))
            }
            Action::Reload { label, primary } => {
                format!(r#"<button type="button" class="{}" id="appmage-error-retry" onclick="location.reload()">{}</button>"#, class(*primary), crate::page_text::html(label))
            }
            Action::Proceed { nonce, label } => {
                format!(r#"<button type="button" class="danger" id="appmage-tls-proceed" data-nonce="{}">{}</button>"#, crate::page_text::html(nonce), crate::page_text::html(label))
            }
            Action::WifiSettings { label } => {
                format!(r#"<button type="button" class="secondary" id="appmage-error-wifi">{}</button>"#, crate::page_text::html(label))
            }
        })
        .collect();
    let details = details
        .map(|(summary, text)| format!("<details><summary>{}</summary><p>{}</p></details>", crate::page_text::html(summary), crate::page_text::html(text)))
        .unwrap_or_default();
    format!(
        r#"<!DOCTYPE html><html lang="{lang}" dir="{dir}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><title>{title}</title>
<style>
  html, body {{ background:transparent; }}
  body {{ color:#e6e8eb; font-family:system-ui,-apple-system,sans-serif;
    display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; padding:24px; box-sizing:border-box; }}
  .wrap {{ max-width:560px; }}
  h1 {{ font-size:22px; font-weight:600; margin:0 0 12px; color:#f4b740; }}
  p {{ color:#a0aec0; line-height:1.5; margin:0 0 8px; overflow-wrap:anywhere; }}
  code {{ color:#c7cad1; }}
  .actions {{ margin-top:20px; display:flex; gap:10px; flex-wrap:wrap; }}
  a, button {{ padding:9px 18px; border:0; border-radius:6px; font:inherit; font-size:14px; text-decoration:none; cursor:pointer;
    transition:background-color .15s ease, transform .1s ease; }}
  a:active, button:active {{ transform:scale(.97); }}
  .primary {{ background:#6366f1; color:#fff; }}
  .primary:hover {{ background:#5457d5; }}
  .secondary {{ background:transparent; color:#a0aec0; border:1px solid #333; }}
  .secondary:hover {{ background:#1a1d24; }}
  .danger {{ background:transparent; color:#f28b82; border:1px solid #5c2b2b; }}
  .danger:hover {{ background:#2a1515; }}
  details {{ margin-top:16px; }}
  summary {{ cursor:pointer; color:#a0aec0; font-size:13px; }}
  @media (prefers-color-scheme: light) {{
    body {{ color:#1f2328; }}
    h1 {{ color:#9a6700; }}
    p, summary, .secondary {{ color:#57606a; }}
    code {{ color:#24292f; }}
    .secondary {{ border-color:#d0d7de; }}
    .secondary:hover {{ background:#eaeef2; }}
    .danger {{ color:#cf222e; border-color:#f0b4b9; }}
    .danger:hover {{ background:#ffebe9; }}
  }}
</style></head>
<body><div class="wrap">
  <h1>{title}</h1>
  <p>{body}</p>
  <p><code dir="ltr">{uri}</code></p>
  {details}
  <div class="actions">{buttons}</div>
</div></body></html>"#,
        lang = crate::page_text::html(&notice.lang),
        dir = if notice.rtl { "rtl" } else { "ltr" },
        title = crate::page_text::html(title),
        body = crate::page_text::html(body),
        uri = crate::page_text::html(failed_uri),
        details = details,
        buttons = buttons,
    )
}

/// The page to show in place of the generic error page or the certificate warning, or None to keep
/// those. Blocked by a sign-in page: a link to it, never "Proceed anyway". A certificate that is
/// expired or not yet valid while the clock looks wrong: the clock message.
pub fn error_page(notice: &NetworkNotice, failure: Failure, failed_uri: &str, new_tab_url: &str) -> Option<String> {
    let text = &notice.text;
    if notice.blocked {
        if let Some(portal) = notice.portal_url.as_deref().filter(|portal| *portal != failed_uri) {
            return Some(page(notice, &text.sign_in_title, &text.sign_in_body, failed_uri, &[
                Action::Link { href: portal, label: &text.sign_in_action, primary: true },
                Action::Reload { label: &text.retry, primary: false },
            ], None));
        }
    }
    if notice.clock_suspect && matches!(failure, Failure::Certificate { time_invalid: true }) {
        return Some(page(notice, &text.clock_title, &text.clock_body, failed_uri, &[
            Action::Link { href: new_tab_url, label: &text.back, primary: false },
            Action::Reload { label: &text.retry, primary: true },
        ], None));
    }
    None
}

/// The page for a load that got no response: the cause in plain words and Try again.
/// Offline, Open Wi-Fi settings sits next to Try again.
pub fn load_failed_page(notice: &NetworkNotice, cause: Cause, failed_uri: &str) -> String {
    let words = notice.text.cause(cause);
    let retry = Action::Reload { label: &notice.text.retry, primary: true };
    if cause == Cause::Offline {
        page(notice, &words.title, &words.body, failed_uri, &[retry, Action::WifiSettings { label: &notice.text.wifi_settings }], None)
    } else {
        page(notice, &words.title, &words.body, failed_uri, &[retry], None)
    }
}

/// The page for an address of the system's own pages: nothing to try again, only a way back.
pub fn reserved_page(notice: &NetworkNotice, address: &str, new_tab_url: &str) -> String {
    let words = notice.text.cause(Cause::Reserved);
    page(notice, &words.title, &words.body, address, &[Action::Link { href: new_tab_url, label: &notice.text.back, primary: true }], None)
}

/// Why an open tab's page process ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PageEnd {
    Crashed,
    Memory,
}

impl PageEnd {
    /// The `tab:load-error` cause.
    pub fn as_str(self) -> &'static str {
        match self {
            PageEnd::Crashed => "page-crashed",
            PageEnd::Memory => "page-memory",
        }
    }
}

/// The page for a tab whose process ended: what happened and Reload.
pub fn page_stopped_page(notice: &NetworkNotice, end: PageEnd, page_uri: &str) -> String {
    let text = &notice.text;
    let body = match end {
        PageEnd::Crashed => &text.page_crashed_body,
        PageEnd::Memory => &text.page_memory_body,
    };
    page(notice, &text.page_stopped_title, body, page_uri, &[Action::Reload { label: &text.reload, primary: true }], None)
}

/// The certificate warning: the same choices as before (Back to safety; Proceed behind Advanced,
/// trusted for the host until the Browser closes), in the person's language.
pub fn certificate_page(notice: &NetworkNotice, failed_uri: &str, new_tab_url: &str, nonce: &str) -> String {
    let text = &notice.text;
    page(notice, &text.cert_title, &text.cert_body, failed_uri, &[
        Action::Link { href: new_tab_url, label: &text.back, primary: true },
        Action::Proceed { nonce, label: &text.cert_proceed },
    ], Some((&text.cert_advanced, &text.cert_advanced_body)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gtk4::glib;
    use serde_json::json;

    fn blocked() -> NetworkNotice {
        NetworkNotice::from_json(&json!({ "blocked": true, "captivePortalUrl": "http://portal.test/login?a=1&b=2", "text": { "signInAction": "Iniciar sesión" } }))
    }

    #[test]
    fn blocked_load_failure_offers_the_sign_in_page() {
        let html = error_page(&blocked(), Failure::Load, "https://example.org/", "about:blank").expect("sign-in page");
        assert!(html.contains(r#"href="http://portal.test/login?a=1&amp;b=2""#));
        assert!(html.contains("Iniciar sesión"), "translated label from the chrome");
        assert!(html.contains("This network needs you to sign in"), "English fallback for a text not sent");
        assert!(!html.contains("Proceed"));
        assert!(html.contains("location.reload()"), "Try again reloads in place");
    }

    #[test]
    fn blocked_certificate_failure_has_no_proceed_and_offers_sign_in() {
        let html = error_page(&blocked(), Failure::Certificate { time_invalid: false }, "https://bank.test/", "about:blank").expect("sign-in page");
        assert!(html.contains("portal.test"));
        assert!(!html.contains("appmage-tls-proceed"));
    }

    #[test]
    fn not_blocked_keeps_the_existing_pages() {
        let notice = NetworkNotice::from_json(&json!({ "blocked": false, "captivePortalUrl": "http://portal.test/" }));
        assert_eq!(notice.portal_url, None, "a portal address only counts while blocked");
        assert!(error_page(&notice, Failure::Load, "https://example.org/", "about:blank").is_none());
        assert!(error_page(&notice, Failure::Certificate { time_invalid: false }, "https://example.org/", "about:blank").is_none());
        assert!(error_page(&NetworkNotice::default(), Failure::Load, "https://example.org/", "about:blank").is_none());
    }

    #[test]
    fn clock_message_only_for_time_errors_when_the_clock_is_suspect() {
        let suspect = NetworkNotice::from_json(&json!({ "blocked": false, "clockSuspect": true }));
        let html = error_page(&suspect, Failure::Certificate { time_invalid: true }, "https://example.org/", "http://localhost:7070/newtab").expect("clock page");
        assert!(html.contains("clock is wrong"));
        assert!(html.contains(r#"href="http://localhost:7070/newtab""#));
        assert!(error_page(&suspect, Failure::Certificate { time_invalid: false }, "https://example.org/", "x").is_none());
        assert!(error_page(&suspect, Failure::Load, "https://example.org/", "x").is_none());
        let fine_clock = NetworkNotice::from_json(&json!({ "clockSuspect": false }));
        assert!(error_page(&fine_clock, Failure::Certificate { time_invalid: true }, "https://example.org/", "x").is_none());
    }

    #[test]
    fn unsafe_portal_addresses_and_markup_are_refused() {
        for url in ["javascript:alert(1)", "file:///etc/passwd", "http://a\n.test/"] {
            let notice = NetworkNotice::from_json(&json!({ "blocked": true, "captivePortalUrl": url }));
            assert_eq!(notice.portal_url, None, "{url}");
            assert!(error_page(&notice, Failure::Load, "https://example.org/", "x").is_none());
        }
        let html = error_page(&blocked(), Failure::Load, "https://e.test/\"><script>x</script>", "x").unwrap();
        assert!(!html.contains("<script>x"));
    }

    #[test]
    fn the_portal_page_failing_itself_shows_the_real_error() {
        let notice = NetworkNotice::from_json(&json!({ "blocked": true, "captivePortalUrl": "http://portal.test/" }));
        assert!(error_page(&notice, Failure::Load, "http://portal.test/", "x").is_none());
    }

    // Cause classification from the errors WebKit passes on from the network stack.
    #[test]
    fn errors_map_to_causes() {
        let cases: [(glib::Error, Cause); 11] = [
            (glib::Error::new(gio::ResolverError::NotFound, "Error resolving “nope.test”: Name or service not known"), Cause::NotFound),
            (glib::Error::new(gio::ResolverError::TemporaryFailure, "x"), Cause::NotFound),
            (glib::Error::new(gio::IOErrorEnum::HostNotFound, "x"), Cause::NotFound),
            (glib::Error::new(gio::IOErrorEnum::ConnectionRefused, "Could not connect: Connection refused"), Cause::Refused),
            (glib::Error::new(gio::IOErrorEnum::BrokenPipe, "Connection reset by peer"), Cause::Reset),
            (glib::Error::new(gio::IOErrorEnum::PartialInput, "x"), Cause::Reset),
            (glib::Error::new(gio::IOErrorEnum::TimedOut, "Socket I/O timed out"), Cause::TimedOut),
            (glib::Error::new(gio::IOErrorEnum::HostUnreachable, "x"), Cause::Unreachable),
            (glib::Error::new(gio::IOErrorEnum::NetworkUnreachable, "x"), Cause::Unreachable),
            (glib::Error::new(gio::TlsError::Handshake, "TLS handshake failed"), Cause::Secure),
            (glib::Error::new(gio::IOErrorEnum::Failed, "Unexpected"), Cause::Other),
        ];
        for (error, expected) in cases {
            assert_eq!(classify(&error), expected, "{}", error.message());
        }
    }

    #[test]
    fn offline_only_when_the_signal_says_so_and_never_for_this_computer() {
        let offline = NetworkNotice::from_json(&json!({ "state": "unavailable" }));
        assert_eq!(offline.cause_for(Cause::NotFound, "https://example.org/"), Cause::Offline);
        assert_eq!(offline.cause_for(Cause::Refused, "http://localhost:7070/newtab"), Cause::Refused);
        assert_eq!(offline.cause_for(Cause::Refused, "http://127.0.0.1:8080/"), Cause::Refused);
        assert_eq!(offline.cause_for(Cause::Other, "file:///srv/example/a.html"), Cause::Other);
        for state in ["unknown", "available", "degraded"] {
            let notice = NetworkNotice::from_json(&json!({ "state": state }));
            assert_eq!(notice.cause_for(Cause::NotFound, "https://example.org/"), Cause::NotFound, "{state} is not offline");
        }
        assert_eq!(NetworkNotice::default().state, "unknown");
        assert_eq!(NetworkNotice::from_json(&json!({ "state": "bogus" })).state, "unknown");
    }

    #[test]
    fn reconnect_is_only_the_change_to_available() {
        let state = |s: &str| NetworkNotice::from_json(&json!({ "state": s }));
        assert!(NetworkNotice::reconnected(&state("unavailable"), &state("available")));
        assert!(NetworkNotice::reconnected(&state("blocked"), &state("available")));
        assert!(NetworkNotice::reconnected(&state("unknown"), &state("available")));
        assert!(!NetworkNotice::reconnected(&state("available"), &state("available")), "a repeated push is not a reconnect");
        assert!(!NetworkNotice::reconnected(&state("degraded"), &state("available")));
        assert!(!NetworkNotice::reconnected(&state("available"), &state("unavailable")));
        assert!(!NetworkNotice::reconnected(&state("unavailable"), &state("degraded")));
    }

    #[test]
    fn load_failed_page_says_the_cause_in_the_persons_language_without_raw_errors() {
        let notice = NetworkNotice::from_json(&json!({
            "state": "unavailable", "lang": "ar", "dir": "rtl",
            "text": { "retry": "إعادة المحاولة", "errors": { "offline": { "title": "أنت غير متصل", "body": "سيفتح تلقائيًا" } } },
        }));
        let html = load_failed_page(&notice, notice.cause_for(Cause::NotFound, "https://example.org/"), "https://example.org/");
        assert!(html.contains(r#"<html lang="ar" dir="rtl">"#));
        assert!(html.contains("أنت غير متصل") && html.contains("إعادة المحاولة"));
        assert!(html.contains(r#"onclick="location.reload()""#), "Try again reloads the failed address in place");
        assert!(!html.contains("Error resolving"));
        // English fallback per cause when the chrome has not sent a text yet.
        let english = load_failed_page(&NetworkNotice::default(), Cause::Refused, "https://example.org/");
        assert!(english.contains("This site isn&#39;t accepting connections"));
        assert!(english.contains(r#"<html lang="en" dir="ltr">"#));
    }

    #[test]
    fn offline_page_offers_wifi_settings_next_to_try_again_and_only_offline() {
        let notice = NetworkNotice::from_json(&json!({ "state": "unavailable", "text": { "wifiSettings": "Abrir ajustes de Wi-Fi" } }));
        let html = load_failed_page(&notice, notice.cause_for(Cause::NotFound, "https://google.com/"), "https://google.com/");
        let retry = html.find(r#"id="appmage-error-retry""#).expect("Try again");
        let wifi = html.find(r#"id="appmage-error-wifi""#).expect("Open Wi-Fi settings");
        assert!(retry < wifi, "Try again first, then Open Wi-Fi settings");
        assert!(html.contains("Abrir ajustes de Wi-Fi"), "the chrome's translated label");
        assert!(load_failed_page(&NetworkNotice::default(), Cause::Offline, "https://google.com/").contains(">Open Wi-Fi settings<"), "English fallback");
        let refused = load_failed_page(&NetworkNotice::default(), Cause::Refused, "https://example.org/");
        assert!(!refused.contains("appmage-error-wifi"), "a site that refused is not a Wi-Fi problem");
    }

    #[test]
    fn error_pages_leave_the_canvas_to_the_views_theme_background() {
        // The view paints the theme surface before the first frame (browser_background.rs); a
        // page colour of its own would flash against it, so the page keeps its canvas transparent
        // and follows the theme's light or dark scheme.
        let html = load_failed_page(&NetworkNotice::default(), Cause::Offline, "https://google.com/");
        assert!(html.contains("html, body {{ background:transparent; }}".replace("{{", "{").replace("}}", "}").as_str()));
        assert!(!html.contains("background:#101216"), "no fixed dark page colour");
        assert!(html.contains("prefers-color-scheme: light"));
    }

    #[test]
    fn a_page_whose_process_ended_says_why_and_reloads_in_place() {
        // The old page put a JSON string with double quotes inside onclick="…", so its Reload
        // button did nothing, and it was always English.
        let uri = "https://e.test/a?q=\"x\"&b='y'";
        let notice = NetworkNotice::from_json(&json!({ "lang": "ar", "dir": "rtl", "text": { "pageStopped": { "title": "توقفت هذه الصفحة", "reload": "إعادة التحميل" } } }));
        let html = page_stopped_page(&notice, PageEnd::Crashed, uri);
        assert!(html.contains(r#"<html lang="ar" dir="rtl">"#) && html.contains("توقفت هذه الصفحة"));
        assert!(html.contains(r#"onclick="location.reload()">إعادة التحميل</button>"#));
        assert!(html.contains("https://e.test/a?q=&quot;x&quot;&amp;b=&#39;y&#39;") && !html.contains(uri));
        let memory = page_stopped_page(&NetworkNotice::default(), PageEnd::Memory, uri);
        assert!(memory.contains("used too much memory") && !memory.contains("Something went wrong"));
    }

    #[test]
    fn every_cause_has_its_own_words() {
        let text = NoticeText::default();
        let titles: std::collections::HashSet<_> = Cause::ALL.iter().map(|c| text.cause(*c).title.clone()).collect();
        assert_eq!(titles.len(), Cause::ALL.len());
    }

    #[test]
    fn pages_escape_the_address_and_texts_and_refuse_odd_language_tags() {
        let notice = NetworkNotice::from_json(&json!({
            "lang": "en\"><script>", "text": { "errors": { "other": { "title": "<b>x</b>" } } },
        }));
        assert_eq!(notice.lang, "en");
        let html = load_failed_page(&notice, Cause::Other, "https://e.test/\"><script>alert(1)</script>");
        assert!(!html.contains("<script>alert(1)"));
        assert!(!html.contains("<b>x</b>"));
        assert!(html.contains("&lt;b&gt;x&lt;/b&gt;"));
    }

    #[test]
    fn certificate_page_keeps_its_choices_translated() {
        let notice = NetworkNotice::from_json(&json!({ "text": { "certificate": { "title": "Tu conexión no es privada", "proceed": "Continuar (no seguro)" }, "back": "Volver" } }));
        let html = certificate_page(&notice, "https://self-signed.test/", "http://localhost:7070/newtab", "abc123");
        assert!(html.contains("Tu conexión no es privada"));
        assert!(html.contains(r#"id="appmage-tls-proceed" data-nonce="abc123""#), "the same nonce-checked Proceed as before");
        assert_eq!(html.matches("appmage-tls-proceed").count(), 1);
        assert!(html.contains(r#"href="http://localhost:7070/newtab""#));
        assert!(html.contains("<details>"), "Advanced explains what Proceed does");
    }
}
