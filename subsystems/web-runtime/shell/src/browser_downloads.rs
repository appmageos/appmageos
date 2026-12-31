//! Every download of the Browser and of app windows: which responses become one, where it is saved,
//! and its state until it ends (B-DL in the Browser's docs/usage.md). The Browser shows the states in
//! its Downloads list; an app window has no such list, so the desktop shows them as notifications
//! (web_app.rs, AppDownloadBridge.js).
//!
//! WebKit owns a `WebKitDownload` until it ends, so a job holds it weakly. That is also how a lost
//! download is noticed: when the network process dies, WebKit drops the download without a
//! `failed` or `finished` signal (WebKitDownloadClient.cpp `processDidCrash`).
//!
//! A connection that goes silent or breaks is continued when the server allows it, paused while the
//! computer is offline, and ended with its cause after a deadline (download_resume.rs).
//!
//! Every look at a folder, link and removal goes through one disk queue, in order, so a slow disk
//! never stops the windows. A step that waits for it finds out afterwards whether the download ended.
use crate::disk_queue::DiskQueue;
use crate::download_resume::{self, Silence, Source, Step, Stop};
use gtk4::glib::{self, prelude::*};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, Instant};
use webkit6::prelude::*;

/// Progress reaches the chrome at most this often: each event is a script run and a panel update.
pub const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);
/// How long the chrome may take to check the free space before the download starts anyway.
pub const DECISION_DEADLINE: Duration = Duration::from_secs(10);
pub const WATCH_INTERVAL: Duration = Duration::from_secs(2);

struct Entry {
    /// Set until the download ends.
    job: Option<Rc<Job>>,
    /// Set while WebKit waits for the destination (the chrome is checking the free space).
    held: bool,
    status: Value,
    /// The profile that may list it; `None` for a private window, whose downloads no window lists.
    profile: Option<String>,
    /// Starts the same address again, as a new download. Only for app windows (the Browser's page
    /// asks for a new download itself), and dropped once used or when the file is complete.
    again: Option<Rc<dyn Fn()>>,
}

thread_local! {
    static DISK: DiskQueue = const { DiskQueue::new("downloads") };
    static DOWNLOADS: RefCell<HashMap<String, Entry>> = RefCell::new(HashMap::new());
    /// Paths of downloads in flight. WebKit asks for the destination again when a redirect restarts a
    /// download, and creates the file only when data arrives, so `exists()` alone let two downloads
    /// claim one name ("File exists", 2026-08-26).
    static RESERVED: RefCell<HashSet<PathBuf>> = RefCell::new(HashSet::new());
    /// Browser windows by profile, newest last: a download outlives the window that started it.
    static WINDOWS: RefCell<Vec<(Option<String>, glib::WeakRef<webkit6::WebView>)>> = const { RefCell::new(Vec::new()) };
    /// The OS's one connectivity signal, sent by the page (`set_offline`).
    static OFFLINE: Cell<bool> = const { Cell::new(false) };
    /// Downloads whose place the person chooses first (Save Link As…), until `follow` takes them over.
    static ASK_WHERE: RefCell<Vec<glib::WeakRef<webkit6::Download>>> = const { RefCell::new(Vec::new()) };
    /// Folders already cleared of unfinished files from an earlier run.
    static SWEPT: RefCell<HashSet<PathBuf>> = RefCell::new(HashSet::new());
}

fn on_disk<T: Send + 'static, F: FnOnce() -> T + Send + 'static>(work: F) -> impl Future<Output = T> + use<T, F> {
    DISK.with(|disk| disk.run(work))
}

/// The connectivity signal says `unavailable` or `blocked`. Nothing here probes the network.
pub fn set_offline(offline: bool) {
    OFFLINE.set(offline);
}

/// `window` can show this profile's downloads when the window that started one is closed.
pub fn watch_from(window: &webkit6::WebView, profile: Option<String>) {
    WINDOWS.with(|all| {
        let mut all = all.borrow_mut();
        all.retain(|(_, view)| view.upgrade().is_some());
        all.push((profile, window.downgrade()));
    });
}

/// The newest open window of `profile`. A private window's downloads show in no other window.
pub fn open_window(profile: Option<&str>) -> Option<webkit6::WebView> {
    profile?;
    WINDOWS.with(|all| all.borrow().iter().rev().filter(|(owner, _)| owner.as_deref() == profile).filter_map(|(_, view)| view.upgrade()).find(|view| view.root().is_some()))
}

fn ended(status: &Value) -> bool {
    matches!(status["state"].as_str(), Some("completed" | "failed"))
}

/// Applies `patch`. `None` once the download has ended: WebKit emits `finished` after `failed`
/// too, and that must not turn a failure into a completed download.
fn merge(status: &mut Value, patch: Value) -> Option<Value> {
    if ended(status) {
        return None;
    }
    if let (Some(target), Value::Object(patch)) = (status.as_object_mut(), patch) {
        target.extend(patch);
    }
    Some(status.clone())
}

fn job(id: &str) -> Option<Rc<Job>> {
    DOWNLOADS.with(|all| all.borrow().get(id).and_then(|entry| entry.job.clone()))
}

fn release_hold(id: &str) -> bool {
    DOWNLOADS.with(|all| all.borrow_mut().get_mut(id).is_some_and(|entry| std::mem::take(&mut entry.held)))
}

/// The folder the page names with its answer: "" is the system Downloads folder, `None` keeps the
/// folder the download was offered.
fn chosen_dir(dir: Option<&str>) -> Option<PathBuf> {
    match dir? {
        "" => Some(default_dir()),
        dir => Some(PathBuf::from(dir)).filter(|dir| dir.is_absolute()),
    }
}

/// Saves a held download into the page's folder (`chosen_dir`). Does nothing when it is not held
/// any more.
pub fn start(id: &str, dir: Option<&str>) {
    if let Some(job) = job(id).filter(|_| release_hold(id)) {
        job.save_to(chosen_dir(dir));
    }
}

/// The person chooses where this download goes. Called before WebKit announces the download.
pub fn ask_where(download: &webkit6::Download) {
    ASK_WHERE.with(|all| all.borrow_mut().push(download.downgrade()));
}

fn asks_where(download: &webkit6::Download) -> bool {
    ASK_WHERE.with(|all| {
        let mut all = all.borrow_mut();
        let known = all.iter().any(|one| one.upgrade().as_ref() == Some(download));
        all.retain(|one| one.upgrade().is_some_and(|one| one != *download));
        known
    })
}

/// Saves a held download as the file the person chose; the file dialog asked before replacing one.
pub fn start_as(id: &str, path: PathBuf) {
    if let Some(job) = job(id).filter(|_| release_hold(id)) {
        job.save_as(path);
    }
}

pub fn cancel(id: &str) {
    release_hold(id);
    if let Some(job) = job(id) {
        job.cancel();
    }
}

/// Downloads the address of an ended download again, from the start.
pub fn retry(id: &str) {
    let again = DOWNLOADS.with(|all| all.borrow_mut().get_mut(id).filter(|entry| ended(&entry.status)).and_then(|entry| entry.again.take()));
    if let Some(again) = again {
        again();
    }
}

/// This profile's downloads in this process, so a window opened later shows what is still running.
pub fn statuses(profile: Option<&str>) -> Vec<Value> {
    if profile.is_none() {
        return Vec::new();
    }
    DOWNLOADS.with(|all| all.borrow().values().filter(|entry| entry.profile.as_deref() == profile).map(|entry| entry.status.clone()).collect())
}

/// Whether a response the page cannot show is saved as a download (B-DL-9). WebKitGTK downloads by
/// itself only what the server marks `Content-Disposition: attachment`; its default for any other
/// type it cannot show is to ignore the click (webkitWebViewDecidePolicy), so a plain link to a
/// .zip, .xz or .iso did nothing. 204 means "stay on this page".
pub fn response_becomes_download(main_resource: bool, can_show: bool, status: u32) -> bool {
    main_resource && !can_show && status != 204
}

/// The answer to a response policy request; `None` for any other policy request. Browser tabs and app
/// windows both ask here first.
pub fn decide_response(decision: &webkit6::PolicyDecision) -> Option<bool> {
    let response = decision.downcast_ref::<webkit6::ResponsePolicyDecision>()?;
    let status = response.response().map_or(0, |response| response.status_code());
    let download = response_becomes_download(response.is_main_frame_main_resource(), response.is_mime_type_supported(), status);
    if download {
        decision.download();
    }
    Some(download)
}

/// The person's Downloads folder. GLib answers the home folder itself when no Downloads folder is
/// configured, which dropped files straight into it (2026-08-26).
pub fn default_dir() -> PathBuf {
    let home = glib::home_dir();
    glib::user_special_dir(glib::UserDirectory::Downloads).filter(|dir| *dir != home).unwrap_or_else(|| home.join("Downloads"))
}

/// Addresses that name a page or script, not a file: their extension says nothing about the file.
const PAGE_EXTENSIONS: [&str; 12] = ["htm", "html", "xhtml", "php", "asp", "aspx", "jsp", "jspx", "do", "cgi", "pl", "action"];

/// The name in the address, when WebKit replaced its extension (B-DL-2). For a name it takes from
/// the address, WebKit 2.54 swaps the extension for the shared MIME database's first one for the
/// server's type (DownloadProxy `correctExtensionForMIMEType`): `big.iso` became `big.iso9660`, and
/// an `.apk` served as a zip would become `.zip`. Its correction stays for scripts (`get.php`) and
/// media, and a name the server or the link gives is never touched.
fn address_name(suggested: &str, uri: &str, mime: &str, named_by_server: bool) -> Option<String> {
    let mime = mime.to_ascii_lowercase();
    let never_corrected = mime.is_empty() || mime == "application/octet-stream" || mime.starts_with("text/plain");
    if named_by_server || never_corrected || ["image/", "audio/", "video/"].iter().any(|kind| mime.starts_with(kind)) {
        return None;
    }
    let uri = url::Url::parse(uri).ok()?;
    let name = glib::Uri::unescape_string(uri.path_segments()?.next_back()?, Some("/"))?.to_string();
    let (_, extension) = name.rsplit_once('.')?;
    let stem = suggested.rsplit_once('.').map_or(suggested, |(stem, _)| stem);
    let same_file = !stem.is_empty() && name.strip_prefix(stem).is_some_and(|rest| rest.starts_with('.'));
    (same_file && name != suggested && !PAGE_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str())).then_some(name)
}

fn file_name(download: &webkit6::Download, suggested: &str) -> String {
    let Some(response) = download.response() else { return suggested.to_string() };
    let named = response.http_headers().and_then(|headers| headers.one("Content-Disposition")).is_some_and(|value| value.to_ascii_lowercase().contains("filename"));
    address_name(suggested, &response.uri().unwrap_or_default(), &response.mime_type().unwrap_or_default(), named).unwrap_or_else(|| suggested.to_string())
}

const LONGEST_NAME: usize = 230;

/// At most `bytes` of `text`, ending at a whole character.
fn cut(text: &str, bytes: usize) -> &str {
    text[..text.floor_char_boundary(bytes)].trim_end()
}

/// The file a download is saved to (B-DL-1..3): the suggested name with any folder part removed,
/// inside `dir`, never an existing or reserved file (` (1)`, ` (2)`, … before the extension).
/// Defence in depth: WebKit already strips folders from Content-Disposition names, but `Path::join`
/// with an absolute name would replace `dir`.
pub fn destination(dir: &Path, suggested: &str, is_taken: impl Fn(&Path) -> bool) -> PathBuf {
    let base = suggested.rsplit(['/', '\\']).next().unwrap_or_default().replace('\0', "");
    // No leading dot: a site can't save a file that Files doesn't show (".bashrc" becomes "bashrc").
    let base = base.trim_start_matches(|c: char| c == '.' || c.is_whitespace()).trim_end();
    let name = if base.is_empty() { "download" } else { base };
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], Some(&name[dot + 1..])),
        _ => (name, None),
    };
    // The disk takes 255 bytes, and " (1)" and ".wkdownload" come on top.
    let (ext, stem) = match ext.filter(|ext| ext.len() <= 20) {
        Some(ext) => (Some(ext), cut(stem, LONGEST_NAME - ext.len() - 1)),
        None => (None, cut(name, LONGEST_NAME)),
    };
    let mut candidate = dir.join(match ext {
        Some(ext) => format!("{stem}.{ext}"),
        None => stem.to_string(),
    });
    let mut n = 1;
    while is_taken(&candidate) {
        candidate = dir.join(match ext {
            Some(ext) => format!("{stem} ({n}).{ext}"),
            None => format!("{stem} ({n})"),
        });
        n += 1;
    }
    candidate
}

/// The path one download holds in `RESERVED`, freed when it ends.
#[derive(Default)]
struct Reservation {
    path: RefCell<Option<PathBuf>>,
    /// Changes with every claim and release: a claim that was overtaken while the disk was busy
    /// takes nothing.
    turn: Cell<u32>,
}

impl Reservation {
    /// `None` when the download ended, or asked again, before the folder had been looked at.
    async fn claim(&self, dir: &Path, suggested: &str) -> Option<PathBuf> {
        self.release();
        let turn = self.turn.get();
        loop {
            let (dir, suggested, reserved) = (dir.to_path_buf(), suggested.to_string(), RESERVED.with(|all| all.borrow().clone()));
            let path = on_disk(move || destination(&dir, &suggested, |path| path.exists() || partial(path).exists() || reserved.contains(path))).await;
            if self.turn.get() != turn {
                return None;
            }
            // Another download may have taken the name meanwhile; then look again.
            if RESERVED.with(|all| all.borrow_mut().insert(path.clone())) {
                self.path.replace(Some(path.clone()));
                return Some(path);
            }
        }
    }

    fn path(&self) -> Option<PathBuf> {
        self.path.borrow().clone()
    }

    fn release(&self) {
        self.turn.set(self.turn.get().wrapping_add(1));
        if let Some(path) = self.path.borrow_mut().take() {
            RESERVED.with(|all| all.borrow_mut().remove(&path));
        }
    }
}

/// Where WebKit writes the data until the file is whole.
fn partial(path: &Path) -> PathBuf {
    let mut partial = path.as_os_str().to_owned();
    partial.push(".wkdownload");
    partial.into()
}

/// What WebKit leaves behind when it drops a download without ending it: `<name>.wkdownload` and
/// the empty file that holds the name. A file with data is never removed.
fn remove_partial(path: &Path) {
    let _ = std::fs::remove_file(partial(path));
    if std::fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() == 0) {
        let _ = std::fs::remove_file(path);
    }
}

type Report = Rc<dyn Fn(Value) -> bool>;

/// Who is bringing the data.
enum Transfer {
    WebKit,
    /// WebKit was told to stop; the rest is fetched when it has.
    Stopping,
    Rest(glib::JoinHandle<()>),
    /// Nobody: paused, or waiting for the next attempt.
    None,
}

struct Part {
    path: PathBuf,
    source: Source,
}

/// One download from its first byte to its end.
struct Job {
    id: String,
    owner: &'static str,
    dir: PathBuf,
    download: glib::WeakRef<webkit6::Download>,
    /// The page's own session: a request for the rest carries its cookies and no others. Weak for a
    /// Browser window, so a download never keeps a private window's cookies, or the files of a
    /// profile that is being removed.
    session: glib::WeakRef<webkit6::NetworkSession>,
    /// An app window's session is kept until the download ends: its window may close first.
    _app_session: Option<webkit6::NetworkSession>,
    report: Report,
    suggested: RefCell<String>,
    reservation: Reservation,
    /// The person chooses the place: the download waits for the answer as long as it takes.
    ask: bool,
    /// The chosen file, when it exists: the download gets a free name beside it and replaces it only
    /// when it is whole.
    replaces: RefCell<Option<PathBuf>>,
    /// The unfinished file's second name, when the rest can be fetched after a break.
    part: RefCell<Option<Part>>,
    transfer: RefCell<Transfer>,
    silence: RefCell<Silence>,
    last_progress: Cell<Option<Instant>>,
    /// Steps waiting for the disk. The watch stands still meanwhile.
    busy: Cell<u32>,
    /// Why the connection broke, for a download that then turns out not to be continuable.
    cause: Cell<&'static str>,
}

struct Busy(Rc<Job>);

impl Drop for Busy {
    fn drop(&mut self) {
        self.0.busy.set(self.0.busy.get() - 1);
    }
}

impl Job {
    /// False when the download has already ended, or nobody is there to see it.
    fn report(&self, patch: Value) -> bool {
        let status = DOWNLOADS.with(|all| all.borrow_mut().get_mut(&self.id).and_then(|entry| merge(&mut entry.status, patch)));
        status.is_some_and(|status| (self.report)(status))
    }

    fn state(&self) -> String {
        DOWNLOADS.with(|all| all.borrow().get(&self.id).and_then(|entry| entry.status["state"].as_str().map(str::to_string))).unwrap_or_default()
    }

    fn busy(self: &Rc<Self>) -> Busy {
        self.busy.set(self.busy.get() + 1);
        Busy(self.clone())
    }

    /// Ends the download once: the state, the reserved name and every unfinished file.
    fn end(&self, patch: Value) {
        self.report(patch);
        if let Transfer::Rest(task) = self.transfer.replace(Transfer::None) {
            task.abort();
        }
        if let Some(part) = self.part.take() {
            drop(on_disk(move || std::fs::remove_file(part.path)));
        }
        self.reservation.release();
        DOWNLOADS.with(|all| if let Some(entry) = all.borrow_mut().get_mut(&self.id) {
            entry.job = None;
            if entry.status["state"] == "completed" {
                entry.again = None;
            }
        });
    }

    fn fail(&self, reason: &str) {
        self.end(json!({ "state": "failed", "failed": true, "reason": reason }));
    }

    fn decide(self: &Rc<Self>, download: &webkit6::Download, suggested: &str) {
        let name = file_name(download, suggested);
        let total = download.response().map_or(0, |response| response.content_length());
        self.suggested.replace(name.clone());
        let busy = self.busy();
        glib::spawn_future_local(async move {
            let job = &busy.0;
            if let Some(path) = job.reservation.claim(&job.dir, &name).await {
                job.offer(&name, &path, total);
            }
        });
    }

    fn offer(&self, name: &str, path: &Path, total: u64) {
        // B-DL-5: the receiver checks the free space and answers `start` or `cancel`. Without an
        // answer the download starts; it is never left waiting.
        DOWNLOADS.with(|all| if let Some(entry) = all.borrow_mut().get_mut(&self.id) { entry.held = true });
        let asked = self.report(json!({
            "filename": name, "path": path.to_string_lossy(), "state": "checking",
            "totalBytes": total,
            "receivedBytes": 0,
            "ask": self.ask
        }));
        if asked && self.ask {
            // The file dialog is open.
        } else if asked {
            let id = self.id.clone();
            glib::timeout_add_local_once(DECISION_DEADLINE, move || start(&id, None));
        } else {
            start(&self.id, None);
        }
    }

    fn save_to(self: &Rc<Self>, dir: Option<PathBuf>) {
        let Some(path) = self.reservation.path() else { return };
        let Some(dir) = dir.filter(|dir| path.parent() != Some(dir)) else { return self.place(&path) };
        let busy = self.busy();
        glib::spawn_future_local(async move {
            let job = &busy.0;
            prepare(&dir, job.owner);
            let suggested = job.suggested.borrow().clone();
            if let Some(path) = job.reservation.claim(&dir, &suggested).await {
                job.report(json!({ "path": path.to_string_lossy() }));
                job.place(&path);
            }
        });
    }

    fn save_as(self: &Rc<Self>, chosen: PathBuf) {
        let (Some(dir), Some(name)) = (chosen.parent().map(Path::to_path_buf), chosen.file_name().map(|name| name.to_string_lossy().into_owned())) else {
            return self.save_to(None);
        };
        // Another download is writing this very file: the new one gets a free name beside it.
        let taken = self.reservation.path().as_ref() != Some(&chosen) && RESERVED.with(|all| all.borrow().contains(&chosen));
        self.suggested.replace(name.clone());
        let busy = self.busy();
        glib::spawn_future_local(async move {
            let job = &busy.0;
            prepare(&dir, job.owner);
            if let Some(path) = job.reservation.claim(&dir, &name).await {
                let shown = if path == chosen || taken { &path } else { &chosen };
                job.report(json!({ "path": shown.to_string_lossy(), "filename": shown.file_name().map(|name| name.to_string_lossy()) }));
                job.replaces.replace((*shown != path).then_some(chosen));
                job.place(&path);
            }
        });
    }

    /// The whole file is there under `path`. It takes the place of the file it was meant to replace.
    fn complete(self: &Rc<Self>, received: u64, path: Option<PathBuf>) {
        let whole = move |path: Option<&Path>| {
            let mut patch = json!({ "state": "completed", "progress": 1.0, "receivedBytes": received });
            if let Some(path) = path {
                patch["path"] = json!(path.to_string_lossy());
                patch["filename"] = json!(path.file_name().map(|name| name.to_string_lossy()));
            }
            patch
        };
        let Some((from, to)) = path.clone().zip(self.replaces.take()) else { return self.end(whole(path.as_deref())) };
        let busy = self.busy();
        glib::spawn_future_local(async move {
            let (old, new) = (from.clone(), to.clone());
            let moved = DISK.with(|disk| disk.queue(true, move || std::fs::rename(old, new))).await;
            if let Err(error) = &moved {
                eprintln!("[{}] The download stays beside the file it was to replace: {error}", busy.0.owner);
            }
            busy.0.end(whole(Some(if moved.is_ok() { &to } else { &from })));
        });
    }

    fn place(&self, path: &Path) {
        if let Some(download) = self.download.upgrade() {
            self.silence.borrow_mut().data();
            // WebKitGTK 6 takes an absolute path here, not a file:// URI.
            download.set_destination(&path.to_string_lossy());
        }
    }

    /// Keeps a second name for the unfinished file when its rest can be asked for later.
    fn keep_part(self: &Rc<Self>, download: &webkit6::Download, destination: &str) {
        let Some(source) = source_of(download) else { return };
        let path = download_resume::part_path(Path::new(destination));
        let (unfinished, name, job) = (partial(Path::new(destination)), path.clone(), self.clone());
        // Everything that uses the link is queued behind it.
        let linked = on_disk(move || std::fs::hard_link(unfinished, name).is_ok());
        self.part.replace(Some(Part { path: path.clone(), source }));
        glib::spawn_future_local(async move {
            // Fails on a file system without hard links (a USB stick): such a download starts over.
            if !linked.await && job.part.borrow().as_ref().is_some_and(|part| part.path == path) {
                job.part.take();
                if matches!(*job.transfer.borrow(), Transfer::None) {
                    job.fail(job.cause.get());
                }
            }
        });
    }

    fn progress(&self, received: u64, progress: f64) {
        self.silence.borrow_mut().data();
        let now = Instant::now();
        if progress_due(self.last_progress.get(), now) {
            self.last_progress.set(Some(now));
            self.report(json!({ "state": "downloading", "progress": progress, "receivedBytes": received }));
        }
    }

    /// The connection ended early. Ends the download unless its rest can be fetched.
    fn broke(&self, reason: &'static str) {
        self.cause.set(reason);
        self.transfer.replace(Transfer::None);
        if self.part.borrow().is_none() {
            return self.fail(reason);
        }
        self.silence.borrow_mut().broken();
    }

    fn webkit_failed(&self, error: &glib::Error) {
        if matches!(*self.transfer.borrow(), Transfer::Stopping) {
            return; // Our own stop; `finished` follows.
        }
        let reason = failure_reason(error);
        eprintln!("[{}] Download failed ({reason}): {error}", self.owner);
        if matches!(reason, "network" | "interrupted") { self.broke(reason) } else { self.fail(reason) }
    }

    /// WebKit emits `finished` last, also after a failure or a stop, when its own files are gone.
    fn webkit_finished(self: &Rc<Self>, received: u64) {
        let transfer = self.transfer.replace(Transfer::None);
        match transfer {
            Transfer::WebKit => self.complete(received, self.reservation.path()),
            Transfer::Stopping => self.fetch_rest(),
            other => drop(self.transfer.replace(other)),
        }
    }

    fn cancel(&self) {
        let webkit = matches!(*self.transfer.borrow(), Transfer::WebKit | Transfer::Stopping);
        self.fail("cancelled");
        // After the end: WebKit can emit signals from here.
        if let Some(download) = self.download.upgrade().filter(|_| webkit) {
            download.cancel();
        }
    }

    /// Every `WATCH_INTERVAL`. False once the download has ended.
    fn tick(self: &Rc<Self>, elapsed: Duration) -> bool {
        let Some(held) = DOWNLOADS.with(|all| all.borrow().get(&self.id).filter(|entry| entry.job.is_some()).map(|entry| entry.held)) else { return false };
        if held || self.busy.get() > 0 {
            return true;
        }
        // The network process died: WebKit drops the download without a signal and leaves its files.
        if matches!(*self.transfer.borrow(), Transfer::WebKit | Transfer::Stopping) && self.download.upgrade().is_none() {
            eprintln!("[{}] Download lost: WebKit dropped it without a result", self.owner);
            if let Some(path) = self.reservation.path() {
                drop(on_disk(move || remove_partial(&path)));
            }
            self.broke("interrupted");
        }
        let connected = !matches!(*self.transfer.borrow(), Transfer::None);
        let offline = OFFLINE.get();
        let step = self.silence.borrow_mut().tick(elapsed, offline, connected);
        if !offline && self.state() == "paused" {
            self.report(json!({ "state": "downloading" }));
        }
        match step {
            Step::Wait => {}
            Step::Pause => {
                if self.state() != "paused" {
                    self.report(json!({ "state": "paused" }));
                }
            }
            Step::Reconnect => self.reconnect(),
            Step::GiveUp => {
                let webkit = self.download.upgrade().filter(|_| matches!(*self.transfer.borrow(), Transfer::WebKit | Transfer::Stopping));
                self.fail("network");
                if let Some(download) = webkit {
                    download.cancel();
                }
            }
        }
        true
    }

    fn reconnect(self: &Rc<Self>) {
        let Some(advertised) = self.part.borrow().as_ref().map(|part| part.source.advertised) else { return };
        let transfer = self.transfer.replace(Transfer::None);
        match transfer {
            Transfer::WebKit if advertised => {
                self.transfer.replace(Transfer::Stopping);
                if let Some(download) = self.download.upgrade() {
                    download.cancel();
                }
            }
            Transfer::WebKit | Transfer::Stopping => drop(self.transfer.replace(transfer)),
            Transfer::Rest(task) => {
                task.abort();
                self.fetch_rest();
            }
            Transfer::None => self.fetch_rest(),
        }
    }

    fn fetch_rest(self: &Rc<Self>) {
        let Some((path, source)) = self.part.borrow().as_ref().map(|part| (part.path.clone(), part.source.clone())) else {
            return self.fail("interrupted");
        };
        let (job, total) = (self.clone(), source.total);
        // A closed private window or a removed profile: nothing may go on in its name.
        let Some(session) = self.session.upgrade() else { return self.fail("interrupted") };
        let task = glib::spawn_future_local(async move {
            let file = path.clone();
            if !on_disk(move || file.exists()).await {
                job.transfer.replace(Transfer::None);
                return job.fail(job.cause.get());
            }
            let cookies = cookies_for(&session, &source.uri).await;
            let progress = job.clone();
            let result = download_resume::fetch_rest(source, cookies, path, move |have| progress.progress(have, have as f64 / total as f64)).await;
            // This task ends here, so the end of the download must not abort it.
            job.transfer.replace(Transfer::None);
            match result {
                Ok(()) => job.finish(total).await,
                Err(Stop::Broken) => job.broke("network"),
                Err(Stop::Refused | Stop::Untrusted) => job.fail("interrupted"),
                Err(Stop::Destination) => job.fail("destination"),
            }
        });
        self.transfer.replace(Transfer::Rest(task));
    }

    /// Gives the whole file its name. `hard_link` never replaces a file that took the name meanwhile.
    async fn finish(self: &Rc<Self>, total: u64) {
        let _busy = self.busy();
        let Some(part) = self.part.borrow().as_ref().map(|part| part.path.clone()) else { return self.fail("interrupted") };
        let Some(mut path) = self.reservation.path() else { return self.fail("destination") };
        let mut linked = link(&part, &path).await;
        if linked.as_ref().is_err_and(|error| error.kind() == std::io::ErrorKind::AlreadyExists) {
            let suggested = self.suggested.borrow().clone();
            let Some(other) = self.reservation.claim(path.parent().unwrap_or(&self.dir), &suggested).await else { return };
            path = other;
            linked = link(&part, &path).await;
        }
        if job(&self.id).is_none() {
            // Cancelled while the disk was busy: the file just named goes too.
            if linked.is_ok() {
                drop(on_disk(move || std::fs::remove_file(path)));
            }
            return;
        }
        if let Err(error) = linked {
            eprintln!("[{}] The finished download could not be named: {error}", self.owner);
            return self.fail("destination");
        }
        self.complete(total, Some(path));
    }
}

/// The finished file gets its name: until then the next start would clear it away as unfinished.
fn link(part: &Path, path: &Path) -> impl Future<Output = std::io::Result<()>> + use<> {
    let (part, path) = (part.to_path_buf(), path.to_path_buf());
    DISK.with(|disk| disk.queue(true, move || std::fs::hard_link(part, path)))
}

async fn cookies_for(session: &webkit6::NetworkSession, uri: &str) -> String {
    let Some(manager) = session.cookie_manager() else { return String::new() };
    let cookies = manager.cookies_future(uri).await.unwrap_or_default();
    cookies.into_iter().filter_map(|mut cookie| Some(format!("{}={}", cookie.name()?, cookie.value()?))).collect::<Vec<_>>().join("; ")
}

fn source_of(download: &webkit6::Download) -> Option<Source> {
    let (request, response) = (download.request()?, download.response()?);
    let headers = response.http_headers()?;
    let method = request.http_method().map_or_else(|| "GET".to_string(), |method| method.to_string());
    let mut source = Source::new(&response.uri()?, &method, response.status_code(), response.content_length(), |name| headers.one(name).map(|value| value.to_string()))?;
    let sent = request.http_headers();
    let mut keep = |name: &str, fallback: Option<String>| {
        if let Some(value) = sent.as_ref().and_then(|headers| headers.one(name)).map(|value| value.to_string()).or(fallback) {
            source.headers.push((name.to_string(), value));
        }
    };
    let agent = download.web_view().and_then(|view| WebViewExt::settings(&view)).and_then(|settings| settings.user_agent()).map(|agent| agent.to_string());
    keep("User-Agent", agent);
    keep("Referer", None);
    Some(source)
}

/// Makes the folder and clears unfinished files that an earlier run left there.
fn prepare(dir: &Path, owner: &str) {
    let first = SWEPT.with(|all| all.borrow_mut().insert(dir.to_path_buf()));
    let (dir, owner) = (dir.to_path_buf(), owner.to_string());
    drop(on_disk(move || {
        if let Err(error) = std::fs::create_dir_all(&dir) {
            eprintln!("[{owner}] Failed to create the Downloads folder {dir:?}: {error}");
        }
        if first {
            std::thread::spawn(move || download_resume::sweep(&dir));
        }
    }));
}

/// Follows `download` from its destination to its end and reports every state. `report` returns
/// whether somebody received it; without a receiver nobody can answer the free-space question, so
/// the download starts.
pub fn track(download: &webkit6::Download, session: &webkit6::NetworkSession, dir: PathBuf, profile: Option<String>, owner: &'static str, report: impl Fn(Value) -> bool + 'static) {
    follow(download, session, dir, profile, owner, None, Rc::new(report));
}

/// The same for an app window, whose notification offers Try again.
pub fn track_for_app(download: &webkit6::Download, session: &webkit6::NetworkSession, dir: PathBuf, report: impl Fn(Value) -> bool + 'static) {
    follow_for_app(download, session.clone(), dir, Rc::new(report));
}

fn follow_for_app(download: &webkit6::Download, session: webkit6::NetworkSession, dir: PathBuf, report: Report) {
    let again = download.request().and_then(|request| request.uri()).map(|uri| {
        let (session, dir, report) = (session.clone(), dir.clone(), report.clone());
        Rc::new(move || {
            if let Some(download) = session.download_uri(&uri) {
                follow_for_app(&download, session.clone(), dir.clone(), report.clone());
            }
        }) as Rc<dyn Fn()>
    });
    follow(download, &session, dir, None, "web-app", Some(again), report);
}

/// `app`: an app window's download, with what starts it again.
fn follow(download: &webkit6::Download, session: &webkit6::NetworkSession, dir: PathBuf, profile: Option<String>, owner: &'static str, app: Option<Option<Rc<dyn Fn()>>>, report: Report) {
    prepare(&dir, owner);
    let id = format!("dl_{}", uuid::Uuid::new_v4());
    let uri = download.request().and_then(|request| request.uri()).map(|uri| uri.to_string());
    let job = Rc::new(Job {
        id: id.clone(), owner, dir, download: download.downgrade(), session: session.downgrade(), _app_session: app.is_some().then(|| session.clone()), report, suggested: RefCell::default(),
        ask: asks_where(download), replaces: RefCell::default(),
        reservation: Reservation::default(), part: RefCell::default(), transfer: RefCell::new(Transfer::WebKit),
        silence: RefCell::default(), last_progress: Cell::default(), busy: Cell::default(), cause: Cell::new("interrupted"),
    });
    let name = uri.as_deref().and_then(|uri| url::Url::parse(uri).ok()).and_then(|uri| uri.path_segments()?.next_back().map(str::to_string)).unwrap_or_default();
    let status = json!({ "id": id, "state": "starting", "progress": 0.0, "uri": uri, "filename": name });
    DOWNLOADS.with(|all| all.borrow_mut().insert(id, Entry { job: Some(job.clone()), held: false, status, profile, again: app.flatten() }));

    let it = job.clone();
    download.connect_decide_destination(move |download, suggested| { it.decide(download, suggested); true });
    let it = job.clone();
    download.connect_created_destination(move |download, destination| it.keep_part(download, destination));
    let it = job.clone();
    download.connect_received_data(move |download, _length| {
        if matches!(*it.transfer.borrow(), Transfer::WebKit) {
            it.progress(download.received_data_length(), download.estimated_progress());
        }
    });
    let it = job.clone();
    download.connect_failed(move |_download, error| it.webkit_failed(error));
    let it = job.clone();
    download.connect_finished(move |download| it.webkit_finished(download.received_data_length()));

    let last = Cell::new(Instant::now());
    glib::timeout_add_local(WATCH_INTERVAL, move || {
        let now = Instant::now();
        let elapsed = now.duration_since(last.replace(now));
        if job.tick(elapsed) { glib::ControlFlow::Continue } else { glib::ControlFlow::Break }
    });
}

/// The cause the chrome translates. The library's own message goes to the log only.
pub fn failure_reason(error: &glib::Error) -> &'static str {
    match error.kind::<webkit6::DownloadError>() {
        Some(webkit6::DownloadError::CancelledByUser) => "cancelled",
        Some(webkit6::DownloadError::Destination) => "destination",
        Some(webkit6::DownloadError::Network) => "network",
        _ => "interrupted",
    }
}

pub fn progress_due(last: Option<Instant>, now: Instant) -> bool {
    last.is_none_or(|last| now.duration_since(last) >= PROGRESS_INTERVAL)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::disk_queue::tests::{on_main_loop, slow_step};

    #[test]
    fn finished_after_failed_never_completes_a_download() {
        let mut status = json!({ "id": "a", "state": "downloading" });
        assert!(merge(&mut status, json!({ "state": "failed", "reason": "network" })).is_some());
        assert!(merge(&mut status, json!({ "state": "completed", "progress": 1.0 })).is_none());
        assert_eq!(status["state"], "failed");
        assert!(status.get("progress").is_none());
    }

    #[test]
    fn a_file_the_page_cannot_show_is_downloaded_not_ignored() {
        assert!(response_becomes_download(true, false, 200));
        assert!(!response_becomes_download(true, true, 200), "pages, images and PDFs open");
        assert!(!response_becomes_download(false, false, 200), "a frame or subresource never downloads by itself");
        assert!(!response_becomes_download(true, false, 204), "no content leaves the page as it is");
    }

    #[test]
    fn a_site_cannot_save_a_hidden_file() {
        let dir = Path::new("/mnt/a/Downloads");
        for (asked, saved) in [(".bashrc", "bashrc"), ("..config", "config"), (" . .profile", "profile"), ("...", "download"), ("a.txt", "a.txt")] {
            assert_eq!(destination(dir, asked, |_| false), dir.join(saved), "{asked}");
        }
    }

    #[test]
    fn every_failure_has_a_cause() {
        let error = |kind| glib::Error::new(kind, "library text");
        assert_eq!(failure_reason(&error(webkit6::DownloadError::Network)), "network");
        assert_eq!(failure_reason(&error(webkit6::DownloadError::Destination)), "destination");
        assert_eq!(failure_reason(&error(webkit6::DownloadError::CancelledByUser)), "cancelled");
        assert_eq!(failure_reason(&glib::Error::new(gtk4::gio::IOErrorEnum::Failed, "x")), "interrupted");
    }

    #[test]
    fn a_lost_download_leaves_no_half_file_but_never_removes_data() {
        let dir = std::env::temp_dir().join(format!("appmage-dl-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (lost, whole) = (dir.join("a.iso"), dir.join("b.iso"));
        std::fs::write(&lost, "").unwrap();
        std::fs::write(dir.join("a.iso.wkdownload"), "half").unwrap();
        std::fs::write(&whole, "data").unwrap();
        remove_partial(&lost);
        remove_partial(&whole);
        assert_eq!(std::fs::read_dir(&dir).unwrap().map(|file| file.unwrap().file_name()).collect::<Vec<_>>(), ["b.iso"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_page_names_the_folder_with_its_answer() {
        assert_eq!(chosen_dir(Some("/srv/files")), Some(PathBuf::from("/srv/files")));
        assert_eq!(chosen_dir(Some("")), Some(default_dir()), "the setting was cleared in another window");
        assert_eq!((chosen_dir(None), chosen_dir(Some("files"))), (None, None));
    }

    #[test]
    fn a_file_keeps_the_name_in_its_address() {
        let name = |suggested: &str, file: &str, mime: &str| address_name(suggested, &format!("https://example.org/d/{file}?x=1"), mime, false);
        for (suggested, file, mime) in [
            ("big.iso9660", "big.iso", "application/x-iso9660-image"),
            ("disk.raw-disk-image", "disk.img", "application/x-raw-disk-image"),
            ("app.zip", "app.apk", "application/zip"),
            ("setup.dll", "setup.exe", "application/vnd.microsoft.portable-executable"),
            ("tool_1.0_amd64.udeb", "tool_1.0_amd64.deb", "application/vnd.debian.binary-package"),
            ("src.tar.gzip", "src.tar.gz", "application/gzip"),
            ("src.tar.zstd", "src.tar.zst", "application/zstd"),
            ("app.zip", "app.js.zip", "application/zip"),
            ("my file.iso9660", "my%20file.iso", "application/x-iso9660-image"),
        ] {
            let expected = glib::Uri::unescape_string(file, None).unwrap().to_string();
            assert_eq!(name(suggested, file, mime), Some(expected), "{file} as {mime}");
        }
        assert_eq!(name("report.pdf", "report.php", "application/pdf"), None, "a script's address does not name the file");
        assert_eq!(name("photo.webp", "photo.jpg", "image/webp"), None);
        assert_eq!(name("other.img", "big.iso", "application/x-raw-disk-image"), None, "another name is a chosen name");
        assert_eq!(name("data.csv", "data.txt", "text/plain"), None, "WebKit changes nothing here, so the link chose it");
        assert_eq!(address_name("big.img", "https://example.org/big.iso", "application/x-raw-disk-image", true), None, "the server's own name wins");
    }

    #[test]
    fn a_long_name_fits_the_disk_and_keeps_its_extension() {
        for letter in ["த", "हि", "日", "👩‍👩‍👧", "a"] {
            let name = format!("{}.tar.gz", letter.repeat(90));
            for taken in [0, 3] {
                let seen = Cell::new(0);
                let path = destination(Path::new("/d"), &name, |_| seen.replace(seen.get() + 1) < taken);
                assert!(partial(&path).file_name().unwrap().len() <= 255, "{letter}");
                assert!(path.to_str().unwrap().ends_with(".gz"));
            }
        }
        let long = destination(Path::new("/d"), &"x".repeat(400), |_| false);
        assert_eq!(long.file_name().unwrap().len(), LONGEST_NAME);
        assert_eq!(destination(Path::new("/d"), "a.b c d e f g h i j k l m n", |_| false), Path::new("/d/a.b c d e f g h i j k l m n"));
    }

    #[test]
    fn two_downloads_never_claim_one_name() {
        let dir = Path::new("/nonexistent-appmage-test");
        on_main_loop(|| Box::pin(async move {
            let (first, second) = (Reservation::default(), Reservation::default());
            assert_eq!(first.claim(dir, "a.zip").await, Some(dir.join("a.zip")));
            assert_eq!(second.claim(dir, "a.zip").await, Some(dir.join("a (1).zip")));
            assert_eq!(first.claim(dir, "a.zip").await, Some(dir.join("a.zip")), "a restart after a redirect keeps its name");
            first.release();
            second.release();
        }));
        assert!(RESERVED.with(|all| all.borrow().is_empty()));
    }

    #[test]
    fn a_slow_disk_does_not_stop_the_main_thread_or_mix_up_names() {
        let dir = Path::new("/nonexistent-appmage-test");
        let (names, free) = on_main_loop(|| Box::pin(async move {
            let (go_on, step) = slow_step();
            let free = on_disk(step);
            let all: [Rc<Reservation>; 3] = Default::default();
            let claims = all.clone().map(|one| glib::spawn_future_local(async move { one.claim(dir, "a.zip").await }));
            glib::timeout_future(Duration::from_millis(20)).await;
            all[1].release(); // this download was cancelled while the disk was busy
            let _ = go_on.send(());
            let mut names = Vec::new();
            for claim in claims {
                names.push(claim.await.unwrap());
            }
            all.iter().for_each(|one| one.release());
            (names, free.await)
        }));
        assert!(free, "the main thread stood still");
        assert_eq!(names, [Some(dir.join("a.zip")), None, Some(dir.join("a (1).zip"))]);
        assert!(RESERVED.with(|all| all.borrow().is_empty()));
    }

    #[test]
    fn progress_is_throttled_but_the_first_bytes_show_at_once() {
        let now = Instant::now();
        assert!(progress_due(None, now));
        assert!(!progress_due(Some(now), now + Duration::from_millis(16)));
        assert!(progress_due(Some(now), now + PROGRESS_INTERVAL));
    }
}
