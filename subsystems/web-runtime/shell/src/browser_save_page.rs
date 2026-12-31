//! Save Page As (B-SAVE-2 in the Browser's docs/usage.md): the page as it is shown, with its pictures
//! and styles in one MHTML file, or only its HTML when the person chose an .html name. The path comes
//! from the file dialog, which asked before an existing file is replaced.
use gtk4::{gio, glib, prelude::*};
use std::path::{Path, PathBuf};
use std::time::Duration;
use webkit6::prelude::*;

/// A page process that hangs never gives its content.
const SAVE_DEADLINE: Duration = Duration::from_secs(120);

fn html_only(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    path.ends_with(".html") || path.ends_with(".htm")
}

/// The unfinished file, in the same folder. Its name has its own length: the person's may already be
/// as long as the disk allows.
fn beside(target: &Path) -> PathBuf {
    target.with_file_name(format!(".{}.part", uuid::Uuid::new_v4()))
}

/// `done` runs once, when the file is whole or could not be written. Everything is written beside the
/// old file and takes its place at the end, so a failure leaves the old file as it was.
pub fn save(view: &webkit6::WebView, path: &str, done: impl FnOnce(Result<(), glib::Error>) + 'static) {
    let (view, target, only_html) = (view.clone(), PathBuf::from(path), html_only(path));
    glib::spawn_future_local(async move {
        let beside = beside(&target);
        let part = gio::File::for_path(&beside);
        let failure = |message: &str| glib::Error::new(gio::IOErrorEnum::Failed, message);
        let write = async {
            match view.main_resource().filter(|_| only_html) {
                Some(resource) => match resource.data_future().await {
                    Ok(bytes) => part.replace_contents_future(bytes, None, false, gio::FileCreateFlags::REPLACE_DESTINATION).await.map(drop).map_err(|(_, error)| error),
                    Err(error) => Err(error),
                },
                None => view.save_to_file_future(&part, webkit6::SaveMode::Mhtml).await,
            }
        };
        // At the deadline the writing is cancelled, so what we then say is true.
        let saved = glib::future_with_timeout(SAVE_DEADLINE, write).await.unwrap_or_else(|_| Err(failure("The page took too long")));
        let result = match saved {
            Ok(()) => match gio::spawn_blocking(move || std::fs::rename(beside, target)).await {
                Ok(moved) => moved.map_err(|error| failure(&error.to_string())),
                Err(_) => Err(failure("The file was not put in place")),
            },
            Err(error) => Err(error),
        };
        if result.is_err() {
            let _ = part.delete_future(glib::Priority::DEFAULT).await;
        }
        done(result);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_unfinished_files_name_does_not_grow_with_the_target() {
        let (short, long) = (beside(Path::new("/home/u/a.mhtml")), beside(&Path::new("/home/u").join("க".repeat(83))));
        assert_eq!(short.parent(), long.parent());
        assert_eq!(short.file_name().unwrap().len(), long.file_name().unwrap().len());
        assert!(long.file_name().unwrap().len() < 60);
    }

    #[test]
    fn the_name_decides_between_the_whole_page_and_its_html() {
        assert!(html_only("/home/u/a.HTML") && html_only("/home/u/a.htm"));
        assert!(!html_only("/home/u/a.mhtml") && !html_only("/home/u/html"));
    }
}
