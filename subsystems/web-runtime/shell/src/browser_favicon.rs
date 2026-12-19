//! Declared-icon fallback for sites WebKit gives no favicon for.
//!
//! WebKit's favicon database never accepts SVG icons, so a site that declares only
//! `<link rel="icon" type="image/svg+xml">` has no `favicon()` after it loads. Then
//! the Browser's page script (`apps/browser/src/client/BrowserPageFavicon.js`) runs
//! in the tab's private script world, reads the declared icon links, loads the best
//! one as an image through the tab's own network session and returns a small PNG
//! data URL. Nothing here runs in the page's world, and an SVG is only ever loaded
//! as an image, so its scripts never run.

use webkit6::prelude::*;
use webkit6::WebView;

pub(crate) const PAGE_FAVICON_SCRIPT: &str = include_str!("../../apps/browser/src/client/BrowserPageFavicon.js");
const MAX_DATA_URL_BYTES: usize = 65_536;
const PNG_PREFIX: &str = "data:image/png;base64,";

fn probe_body() -> String {
    format!("{PAGE_FAVICON_SCRIPT}\nreturn appmagePageFavicon(document, window);")
}

/// The page script's result, accepted only as a bounded base64 PNG data URL.
pub(crate) fn accepted_icon(json: Option<&str>) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(json?).ok()?;
    let url = value.get("faviconUrl")?.as_str()?;
    let data = url.strip_prefix(PNG_PREFIX)?;
    let base64 = |c: u8| c.is_ascii_alphanumeric() || c == b'+' || c == b'/' || c == b'=';
    (url.len() <= MAX_DATA_URL_BYTES && !data.is_empty() && data.bytes().all(base64)).then(|| url.to_string())
}

/// After a load finishes without a WebKit favicon, find one from the page's own
/// declared links. `on_icon` runs only if the tab still shows the same page and
/// WebKit has not found an icon of its own in the meantime.
pub(crate) fn fetch_declared_icon(wv: &WebView, world: &str, on_icon: impl FnOnce(String) + 'static) {
    if wv.favicon().is_some() {
        return;
    }
    let Some(uri) = wv.uri().map(|uri| uri.to_string()) else { return };
    if !(uri.starts_with("https://") || uri.starts_with("http://")) {
        return;
    }
    let weak = wv.downgrade();
    wv.call_async_javascript_function(
        &probe_body(),
        None,
        Some(world),
        None,
        gtk4::gio::Cancellable::NONE,
        move |outcome| {
            let Some(wv) = weak.upgrade() else { return };
            if wv.favicon().is_some() || wv.uri().as_deref() != Some(uri.as_str()) {
                return;
            }
            let json = outcome.ok().and_then(|value| value.to_json(0)).map(|json| json.to_string());
            if let Some(icon) = accepted_icon(json.as_deref()) {
                on_icon(icon);
            }
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_bounded_png_data_urls() {
        assert_eq!(
            accepted_icon(Some(r#"{"faviconUrl":"data:image/png;base64,iVBORw0KGgo=","svg":true}"#)),
            Some("data:image/png;base64,iVBORw0KGgo=".to_string())
        );
        assert_eq!(accepted_icon(Some("null")), None);
        assert_eq!(accepted_icon(None), None);
        assert_eq!(accepted_icon(Some(r#"{"faviconUrl":"data:image/svg+xml;base64,PHN2Zz4="}"#)), None);
        assert_eq!(accepted_icon(Some(r#"{"faviconUrl":"https://site.example/icon.png"}"#)), None);
        assert_eq!(accepted_icon(Some(r#"{"faviconUrl":"data:image/png;base64,\");alert(1)//"}"#)), None);
        let huge = format!(r#"{{"faviconUrl":"{PNG_PREFIX}{}"}}"#, "A".repeat(MAX_DATA_URL_BYTES));
        assert_eq!(accepted_icon(Some(&huge)), None);
    }

    #[test]
    fn the_page_script_defines_the_called_function() {
        assert!(PAGE_FAVICON_SCRIPT.contains("const appmagePageFavicon = async (doc, win"));
        assert!(probe_body().ends_with("return appmagePageFavicon(document, window);"));
        assert!(!PAGE_FAVICON_SCRIPT.contains("export "), "the body is evaluated as a function, not a module");
    }
}
