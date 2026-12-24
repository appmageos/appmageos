//! What a Browser tab paints before its page does (found 2026-12-16: a new tab flashed
//! white before the dark New Tab page appeared).
//!
//! A WebKit view paints its own background colour until the page's first frame, and wherever a
//! page leaves its canvas transparent. Our own pages (New Tab, the error pages, about:blank while a
//! tab is being created) are drawn in the OS theme, so their view background is the theme's
//! surface colour from the very first frame. A real web page keeps the ordinary near-white
//! default: a site that does not paint its whole viewport assumes a white canvas, and painting it
//! dark broke such sites (workspace.google.com, 2026-08-26). The switch happens when a load
//! commits, before that page's first frame, so neither kind of page flashes the other's colour.
//!
//! This module only decides; browser.rs applies it with `WebView::set_background_color`, the
//! same call Epiphany relies on for its own pages. Pure, so it is testable without GTK.

/// The default canvas for web pages: the near-white every browser uses.
pub const WEB_PAGE: Rgb = Rgb(0.98, 0.98, 0.99);
/// The theme surfaces when the chrome has not told us its exact colour yet (match index.html's
/// early-background fallback, so the New Tab page's own first paint is the same colour).
pub const DARK_THEME: Rgb = Rgb(11.0 / 255.0, 13.0 / 255.0, 18.0 / 255.0);
pub const LIGHT_THEME: Rgb = Rgb(244.0 / 255.0, 246.0 / 255.0, 251.0 / 255.0);

/// An opaque colour, each channel 0.0..=1.0.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rgb(pub f32, pub f32, pub f32);

/// True for the Browser's own pages: New Tab, about: pages and a tab that has no address yet.
pub fn is_browser_page(uri: &str) -> bool {
    let uri = uri.trim();
    uri.is_empty()
        || uri.to_ascii_lowercase().starts_with("about:")
        || is_new_tab_page(uri)
}

/// The New Tab page of any profile, by origin, path and exact parameter.
fn is_new_tab_page(uri: &str) -> bool {
    url::Url::parse(uri).is_ok_and(|url| {
        url.origin().ascii_serialization() == crate::tab_policy::SYSTEM_ORIGIN
            && url.path() == "/desktop"
            && url.query_pairs().filter(|(key, _)| key == "overlay").map(|(_, value)| value).eq(["OsBrowserNewTab"])
    })
}

/// The view background for a load that commits `uri`; `error_page` is true when the commit is
/// one of our error pages loaded for that (failed) address.
pub fn background_for(uri: &str, error_page: bool, theme: Rgb) -> Rgb {
    if error_page || is_browser_page(uri) { theme } else { WEB_PAGE }
}

/// The theme surface: the chrome's exact colour when it sent one, else the dark/light fallback.
pub fn theme_surface(sent: Option<Rgb>, is_dark: bool) -> Rgb {
    sent.unwrap_or(if is_dark { DARK_THEME } else { LIGHT_THEME })
}

/// Parses the chrome's computed surface colour: `rgb(r, g, b)`, `rgba(r, g, b, a)` or `#rrggbb` /
/// `#rgb`. A colour that is not fully opaque, or anything else, is refused (None): the view
/// background must be opaque or the window behind would show through.
pub fn parse_css_color(value: &str) -> Option<Rgb> {
    let value = value.trim();
    if let Some(hex) = value.strip_prefix('#') {
        let digits: Vec<u8> = hex.chars().map(|c| c.to_digit(16).map(|d| d as u8)).collect::<Option<_>>()?;
        let (r, g, b) = match digits.len() {
            3 => (digits[0] * 17, digits[1] * 17, digits[2] * 17),
            6 => (digits[0] * 16 + digits[1], digits[2] * 16 + digits[3], digits[4] * 16 + digits[5]),
            _ => return None,
        };
        return Some(Rgb(r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0));
    }
    let inner = value
        .strip_prefix("rgba(")
        .or_else(|| value.strip_prefix("rgb("))?
        .strip_suffix(')')?;
    let parts: Vec<&str> = inner.split(|c| c == ',' || c == ' ' || c == '/').map(str::trim).filter(|p| !p.is_empty()).collect();
    if parts.len() != 3 && parts.len() != 4 {
        return None;
    }
    let channel = |p: &str| -> Option<f32> {
        let n: f32 = p.parse().ok()?;
        (0.0..=255.0).contains(&n).then_some(n / 255.0)
    };
    if parts.len() == 4 {
        let alpha: f32 = parts[3].parse().ok()?;
        if alpha < 1.0 {
            return None;
        }
    }
    Some(Rgb(channel(parts[0])?, channel(parts[1])?, channel(parts[2])?))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NEW_TAB: &str = "http://localhost:7070/desktop?overlay=OsBrowserNewTab&browserProfileId=work";

    #[test]
    fn our_pages_paint_the_theme_from_the_first_frame_and_web_pages_stay_white() {
        let theme = DARK_THEME;
        assert_eq!(background_for(NEW_TAB, false, theme), theme, "New Tab");
        assert_eq!(background_for("about:blank", false, theme), theme, "a tab being created");
        assert_eq!(background_for("", false, theme), theme);
        assert_eq!(background_for("https://google.com/", true, theme), theme, "the error page for a failed address");
        assert_eq!(background_for("https://google.com/", false, theme), WEB_PAGE, "a real site keeps the white canvas");
        assert_eq!(background_for("http://localhost:7070/settings", false, theme), WEB_PAGE, "only the New Tab overlay is ours");
        assert_eq!(background_for("http://localhost:7070/settings?x=overlay=OsBrowserNewTab", false, theme), WEB_PAGE);
    }

    #[test]
    fn theme_surface_prefers_the_chromes_colour() {
        assert_eq!(theme_surface(None, true), DARK_THEME);
        assert_eq!(theme_surface(None, false), LIGHT_THEME);
        let sent = Rgb(0.1, 0.2, 0.3);
        assert_eq!(theme_surface(Some(sent), false), sent);
    }

    #[test]
    fn parses_computed_colours_and_refuses_transparent_or_odd_values() {
        assert_eq!(parse_css_color("rgb(16, 18, 22)"), Some(Rgb(16.0 / 255.0, 18.0 / 255.0, 22.0 / 255.0)));
        assert_eq!(parse_css_color("rgba(255, 255, 255, 1)"), Some(Rgb(1.0, 1.0, 1.0)));
        assert_eq!(parse_css_color("#0b0d12"), Some(DARK_THEME));
        assert_eq!(parse_css_color("#fff"), Some(Rgb(1.0, 1.0, 1.0)));
        assert_eq!(parse_css_color("rgba(0, 0, 0, 0)"), None, "transparent would show the window behind");
        assert_eq!(parse_css_color("rgb(300, 0, 0)"), None);
        assert_eq!(parse_css_color("oklch(0.2 0.01 260)"), None);
        assert_eq!(parse_css_color(""), None);
    }
}
