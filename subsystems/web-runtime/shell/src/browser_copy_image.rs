//! Copy image in the page menu (B-MENU-2 in the Browser's docs/usage.md). The picture is fetched with
//! the tab's own session, so one that needs a sign-in arrives too, and handed to the Browser's chrome
//! page. That page decodes it, as it does site icons, and gives a PNG back for the clipboard: this
//! process never decodes a picture from a site.
//!
//! A download started on the session, not on a tab, belongs to no page, so the Browser's Downloads
//! list does not take it (`wire_download_manager`).
use gtk4::glib;
use gtk4::prelude::*;
use std::cell::{Cell, RefCell};
use std::path::PathBuf;
use std::rc::Rc;
use std::time::Duration;

const MOST_BYTES: u64 = 24 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(30);
const PNG_START: &[u8] = b"\x89PNG\r\n\x1a\n";

/// The file's type, when it is a picture of a size the clipboard takes.
fn picture_type(mime: &str, length: u64) -> Option<String> {
    let mime = mime.to_ascii_lowercase();
    let plain = mime.bytes().all(|c| c.is_ascii_alphanumeric() || b"/.+-".contains(&c));
    (mime.starts_with("image/") && plain && length <= MOST_BYTES).then_some(mime)
}

pub fn is_web_address(uri: &str) -> bool {
    uri.starts_with("https://") || uri.starts_with("http://")
}

/// Fetches the picture; `done` gets its type and its data in base64, once.
pub fn fetch(session: &webkit6::NetworkSession, uri: &str, done: impl FnOnce(Result<(String, String), &'static str>) + 'static) {
    let folder = glib::user_runtime_dir().join("appmage-browser-copy");
    let file: PathBuf = folder.join(uuid::Uuid::new_v4().to_string());
    let done = Rc::new(RefCell::new(Some(done)));
    let end = {
        let file = file.clone();
        Rc::new(move |result| {
            if let Some(done) = done.borrow_mut().take() {
                let file = gtk4::gio::File::for_path(&file);
                glib::spawn_future_local(async move { let _ = file.delete_future(glib::Priority::DEFAULT).await; });
                done(result);
            }
        })
    };
    let Some(download) = session.download_uri(uri) else { return end(Err("The picture could not be asked for")) };
    let mime = Rc::new(RefCell::new(String::new()));
    let failed = Rc::new(Cell::new(false));

    let (it, kind) = (end.clone(), mime.clone());
    download.connect_decide_destination(move |download, _suggested| {
        let answer = download.response().and_then(|response| picture_type(&response.mime_type().unwrap_or_default(), response.content_length()));
        let Some(answer) = answer else {
            it(Err("The address is not a picture, or it is too large"));
            download.cancel();
            return true;
        };
        kind.replace(answer);
        let (download, folder, file) = (download.clone(), gtk4::gio::File::for_path(&folder), file.clone());
        glib::spawn_future_local(async move {
            // It exists after the first time.
            let _ = folder.make_directory_future(glib::Priority::DEFAULT).await;
            download.set_destination(&file.to_string_lossy());
        });
        true
    });
    let it = end.clone();
    download.connect_received_data(move |download, _| {
        if download.received_data_length() > MOST_BYTES {
            it(Err("The picture is too large"));
            download.cancel();
        }
    });
    let (it, broken) = (end.clone(), failed.clone());
    download.connect_failed(move |_, _| {
        broken.set(true);
        it(Err("The picture did not arrive"));
    });
    let it = end.clone();
    download.connect_finished(move |download| {
        let (it, mime, path) = (it.clone(), mime.borrow().clone(), download.destination());
        // WebKit emits `finished` after `failed` too.
        let Some(path) = path.filter(|_| !failed.get()) else { return it(Err("The picture did not arrive")) };
        glib::spawn_future_local(async move {
            match gtk4::gio::File::for_path(path.as_str()).load_contents_future().await {
                Ok((bytes, _)) => it(Ok((mime, glib::base64_encode(&bytes).to_string()))),
                Err(_) => it(Err("The picture could not be read")),
            }
        });
    });
    let download = download.downgrade();
    glib::timeout_add_local_once(DEADLINE, move || {
        end(Err("The picture took too long"));
        if let Some(download) = download.upgrade() {
            download.cancel();
        }
    });
}

/// The bytes of a PNG in base64, or nothing.
fn png(data: &str) -> Option<Vec<u8>> {
    Some(glib::base64_decode(data)).filter(|bytes| bytes.starts_with(PNG_START))
}

pub fn put_on_clipboard(view: &webkit6::WebView, data: &str) -> Result<(), &'static str> {
    let bytes = png(data).ok_or("Not a PNG picture")?;
    let content = gtk4::gdk::ContentProvider::for_bytes("image/png", &glib::Bytes::from_owned(bytes));
    view.clipboard().set_content(Some(&content)).map_err(|_| "The clipboard did not take the picture")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pictures_of_a_bounded_size_are_fetched() {
        assert_eq!(picture_type("image/WebP", 10).as_deref(), Some("image/webp"));
        assert_eq!(picture_type("image/svg+xml", 10).as_deref(), Some("image/svg+xml"));
        assert_eq!(picture_type("text/html", 10), None, "a sign-in page instead of the picture");
        assert_eq!(picture_type("image/png", MOST_BYTES + 1), None);
        assert_eq!(picture_type("image/png\";x", 10), None);
        assert!(is_web_address("https://a.test/x.png") && !is_web_address("file:///etc/passwd"));
    }

    #[test]
    fn only_a_png_reaches_the_clipboard() {
        assert!(png(&glib::base64_encode(b"\x89PNG\r\n\x1a\nrest")).is_some());
        assert!(png(&glib::base64_encode(b"GIF89a")).is_none());
        assert!(png("").is_none());
    }
}
