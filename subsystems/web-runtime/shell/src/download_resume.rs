//! Continuing a download whose connection went silent or broke (B-DL-10 in the Browser's
//! docs/usage.md; First-Run Experience spec §2: pause while offline, wake once on reconnect, every
//! wait has a deadline).
//!
//! WebKitGTK cannot resume: it deletes the unfinished file when a download fails or is cancelled
//! (NetworkDataTaskSoup `cleanDownloadFiles`) and has no timeout for a server that stops sending.
//! So browser_downloads.rs keeps a second name (hard link) for the unfinished file, and the rest is
//! fetched here with a Range request. `If-Range` makes the server send the whole file instead when
//! it has changed; that answer is refused, never appended.
use gtk4::gio::{self, prelude::*};
use gtk4::glib;
use std::path::{Path, PathBuf};
use std::time::Duration;
use webkit6::soup::{self, prelude::*};

/// No data for this long while online: connect again.
pub const RECONNECT_AFTER: Duration = Duration::from_secs(30);
/// No data for this long while online: the download ends and says so.
pub const GIVE_UP_AFTER: Duration = Duration::from_secs(120);
/// No data for this long while offline is shown as paused.
pub const PAUSE_AFTER: Duration = Duration::from_secs(4);
/// The longest pause. Time asleep does not count (monotonic clock).
pub const PAUSE_LIMIT: Duration = Duration::from_secs(24 * 60 * 60);
/// Back online, an open connection gets this long to go on by itself.
const BACK_ONLINE_GRACE: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    Wait,
    Pause,
    Reconnect,
    GiveUp,
}

/// How long a download has been without data.
#[derive(Debug, Default)]
pub struct Silence {
    quiet: Duration,
    paused: Duration,
    since_attempt: Duration,
    attempted: bool,
}

impl Silence {
    pub fn data(&mut self) {
        *self = Self::default();
    }

    /// The connection ended early. The first attempt to continue comes at the next tick; later ones
    /// keep to `RECONNECT_AFTER`.
    pub fn broken(&mut self) {
        if !self.attempted {
            self.since_attempt = RECONNECT_AFTER;
        }
    }

    /// `connected`: a transfer is open, only silent.
    pub fn tick(&mut self, elapsed: Duration, offline: bool, connected: bool) -> Step {
        if offline {
            self.paused += elapsed;
            return match self.paused {
                paused if paused >= PAUSE_LIMIT => Step::GiveUp,
                paused if paused >= PAUSE_AFTER => Step::Pause,
                _ => Step::Wait,
            };
        }
        if self.paused > Duration::ZERO {
            *self = Self { since_attempt: if connected { RECONNECT_AFTER - BACK_ONLINE_GRACE } else { RECONNECT_AFTER }, ..Self::default() };
        }
        self.quiet += elapsed;
        self.since_attempt += elapsed;
        if self.quiet >= GIVE_UP_AFTER {
            return Step::GiveUp;
        }
        if self.since_attempt >= RECONNECT_AFTER {
            self.since_attempt = Duration::ZERO;
            self.attempted = true;
            return Step::Reconnect;
        }
        Step::Wait
    }
}

/// What a Range request for the rest of a file needs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Source {
    pub uri: String,
    /// The strong ETag, else Last-Modified: proof that it is still the same file.
    pub validator: String,
    pub total: u64,
    /// The server said it takes Range requests. Without that, only a connection that is already
    /// broken is continued, never one that is merely silent.
    pub advertised: bool,
    pub headers: Vec<(String, String)>,
}

impl Source {
    /// `None` when the download cannot be continued safely.
    pub fn new(uri: &str, method: &str, status: u32, total: u64, header: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let ranges = header("Accept-Ranges").unwrap_or_default().to_ascii_lowercase();
        let encoded = header("Content-Encoding").is_some_and(|value| !value.eq_ignore_ascii_case("identity"));
        let web = uri.starts_with("https://") || uri.starts_with("http://");
        if !web || !method.eq_ignore_ascii_case("GET") || status != 200 || total == 0 || encoded || ranges == "none" {
            return None;
        }
        let validator = header("ETag").filter(|tag| tag.starts_with('"')).or_else(|| header("Last-Modified"))?;
        Some(Self { uri: uri.to_string(), validator, total, advertised: ranges.contains("bytes"), headers: Vec::new() })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The connection failed; another attempt may work.
    Broken,
    /// The server will not continue this file.
    Refused,
    /// The server's certificate is not valid. "Proceed anyway" on a page does not count here.
    Untrusted,
    /// The file could not be written.
    Destination,
}

fn broken(error: glib::Error) -> Stop {
    eprintln!("[Downloads] Continuing a download failed: {error}");
    if error.matches(gio::TlsError::BadCertificate) { Stop::Untrusted } else { Stop::Broken }
}

fn unwritable(error: glib::Error) -> Stop {
    eprintln!("[Downloads] The unfinished file cannot be written: {error}");
    Stop::Destination
}

/// Appends the missing rest of `source` to `part`. `on_data` gets the size saved so far.
pub async fn fetch_rest(source: Source, cookies: String, part: PathBuf, on_data: impl Fn(u64)) -> Result<(), Stop> {
    let file = gio::File::for_path(&part);
    let mut have = size_of(&file).await?;
    if have >= source.total {
        return if have == source.total { Ok(()) } else { Err(Stop::Refused) };
    }
    let message = soup::Message::new("GET", &source.uri).map_err(|_| Stop::Refused)?;
    // A redirect is refused: the cookies belong to this address only.
    message.add_flags(soup::MessageFlags::NO_REDIRECT);
    let request = message.request_headers().ok_or(Stop::Refused)?;
    for (name, value) in &source.headers {
        request.replace(name, value);
    }
    request.replace("Accept-Encoding", "identity");
    request.replace("Range", &format!("bytes={have}-"));
    request.replace("If-Range", &source.validator);
    if !cookies.is_empty() {
        request.replace("Cookie", &cookies);
    }
    // Its own session: no cookie jar, no cache, and the system's certificate check, which nothing
    // here may relax.
    let session = soup::Session::new();
    let body = session.send_future(&message, glib::Priority::DEFAULT).await.map_err(broken)?;
    let range = message.response_headers().and_then(|headers| headers.content_range());
    match message.status_code() {
        206 if range.is_some_and(|(start, _, total)| start as u64 == have && (total < 0 || total as u64 == source.total)) => {}
        status @ (408 | 425 | 429 | 500..=599) => {
            eprintln!("[Downloads] The server answered {status} to a request for the rest of a file");
            return Err(Stop::Broken);
        }
        status => {
            eprintln!("[Downloads] The server does not continue this file (status {status})");
            return Err(Stop::Refused);
        }
    }
    let out = file.append_to_future(gio::FileCreateFlags::NONE, glib::Priority::DEFAULT).await.map_err(unwritable)?;
    while have < source.total {
        let chunk = body.read_bytes_future(256 * 1024, glib::Priority::DEFAULT).await.map_err(broken)?;
        if chunk.is_empty() {
            return Err(Stop::Broken);
        }
        let size = chunk.len() as u64;
        if have + size > source.total {
            return Err(Stop::Refused);
        }
        match out.write_all_future(chunk, glib::Priority::DEFAULT).await {
            Ok((_, _, None)) => {}
            Ok((_, _, Some(error))) | Err((_, error)) => return Err(unwritable(error)),
        }
        have += size;
        on_data(have);
    }
    out.close_future(glib::Priority::DEFAULT).await.map_err(unwritable)?;
    // An attempt stopped in the middle of a slow write can still append its bytes afterwards.
    if size_of(&file).await? == source.total { Ok(()) } else { Err(Stop::Refused) }
}

async fn size_of(file: &gio::File) -> Result<u64, Stop> {
    let info = file.query_info_future("standard::size", gio::FileQueryInfoFlags::NONE, glib::Priority::DEFAULT).await.map_err(unwritable)?;
    Ok(info.size() as u64)
}

const PART_PREFIX: &str = ".appmage-download-";

/// The second name of an unfinished file, beside it (a hard link needs the same file system).
pub fn part_path(destination: &Path) -> PathBuf {
    destination.with_file_name(format!("{PART_PREFIX}{}-{}.part", std::process::id(), uuid::Uuid::new_v4()))
}

/// The process that made the file name `name`, when it is one of ours.
fn part_owner(name: &str) -> Option<u32> {
    name.strip_prefix(PART_PREFIX)?.strip_suffix(".part")?.split('-').next()?.parse().ok()
}

/// Removes unfinished files of a Browser or desktop that no longer runs (a crash or power cut).
pub fn sweep(dir: &Path) {
    let own_name = std::fs::read_to_string("/proc/self/comm").unwrap_or_default();
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Some(owner) = entry.file_name().to_str().and_then(part_owner) else { continue };
        let runs = std::fs::read_to_string(format!("/proc/{owner}/comm")).is_ok_and(|name| name == own_name);
        if !runs {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::io::{Read, Write};
    use std::rc::Rc;

    const TICK: Duration = Duration::from_secs(2);

    /// The steps other than `Wait`, with the second they came at.
    fn run(silence: &mut Silence, seconds: u64, offline: bool, connected: bool) -> Vec<(u64, Step)> {
        (1..=seconds / 2).map(|n| (n * 2, silence.tick(TICK, offline, connected))).filter(|(_, step)| *step != Step::Wait).collect()
    }

    #[test]
    fn a_silent_connection_is_tried_again_and_then_ends() {
        let mut silence = Silence::default();
        assert_eq!(run(&mut silence, 120, false, true), [(30, Step::Reconnect), (60, Step::Reconnect), (90, Step::Reconnect), (120, Step::GiveUp)]);
        silence.data();
        assert_eq!(run(&mut silence, 28, false, true), [], "data starts the wait again");
    }

    #[test]
    fn offline_pauses_without_an_attempt_and_the_return_wakes_it_once() {
        let mut silence = Silence::default();
        assert_eq!(run(&mut silence, 2, true, false), [], "a short gap is not a pause");
        assert!(run(&mut silence, 600, true, false).iter().all(|(_, step)| *step == Step::Pause));
        assert_eq!(run(&mut silence, 28, false, false), [(2, Step::Reconnect)]);
        let mut open = Silence::default();
        run(&mut open, 60, true, true);
        assert_eq!(run(&mut open, 10, false, true), [(6, Step::Reconnect)], "an open connection may go on by itself first");
        let mut long = Silence::default();
        assert_eq!(long.tick(PAUSE_LIMIT, true, false), Step::GiveUp, "a pause ends too");
    }

    #[test]
    fn a_broken_connection_continues_at_once_but_never_in_a_tight_loop() {
        let mut silence = Silence::default();
        silence.broken();
        assert_eq!(silence.tick(TICK, false, false), Step::Reconnect);
        silence.broken();
        assert_eq!(run(&mut silence, 28, false, false), []);
        assert_eq!(silence.tick(TICK, false, false), Step::Reconnect);
    }

    fn source(headers: &[(&str, &str)], method: &str, total: u64) -> Option<Source> {
        Source::new("https://example.org/a.iso", method, 200, total, |name| headers.iter().find(|(key, _)| *key == name).map(|(_, value)| value.to_string()))
    }

    #[test]
    fn only_an_unchanged_file_of_known_size_can_be_continued() {
        let good = source(&[("Accept-Ranges", "bytes"), ("ETag", "\"v1\"")], "GET", 10).unwrap();
        assert_eq!((good.validator.as_str(), good.advertised), ("\"v1\"", true));
        assert_eq!(source(&[("ETag", "W/\"v1\""), ("Last-Modified", "Thu, 17 Dec 2026 10:00:00 GMT")], "GET", 10).unwrap().validator, "Thu, 17 Dec 2026 10:00:00 GMT", "a weak ETag proves nothing");
        assert!(source(&[("Accept-Ranges", "bytes")], "GET", 10).is_none(), "no proof it is the same file");
        assert!(source(&[("ETag", "\"v1\""), ("Accept-Ranges", "none")], "GET", 10).is_none());
        assert!(source(&[("ETag", "\"v1\""), ("Content-Encoding", "gzip")], "GET", 10).is_none());
        assert!(source(&[("ETag", "\"v1\"")], "POST", 10).is_none());
        assert!(source(&[("ETag", "\"v1\"")], "GET", 0).is_none());
    }

    /// Answers one request with `answer` and returns the request's text.
    fn server(answer: &'static [u8]) -> (String, std::thread::JoinHandle<String>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let uri = format!("http://{}/a.iso", listener.local_addr().unwrap());
        let thread = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                stream.read_exact(&mut byte).unwrap();
                request.push(byte[0]);
            }
            stream.write_all(answer).unwrap();
            String::from_utf8(request).unwrap().to_ascii_lowercase()
        });
        (uri, thread)
    }

    /// Continues a file of 10 bytes that has "0123"; returns the result, the file and the request.
    fn resume(answer: &'static [u8]) -> (Result<(), Stop>, String, String, Vec<u64>) {
        resume_beside(answer, |_| {})
    }

    /// `beside` runs each time data is saved, with the file.
    fn resume_beside(answer: &'static [u8], beside: fn(&Path)) -> (Result<(), Stop>, String, String, Vec<u64>) {
        let dir = std::env::temp_dir().join(format!("appmage-resume-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let part = part_path(&dir.join("a.iso"));
        std::fs::write(&part, "0123").unwrap();
        let (uri, thread) = server(answer);
        let source = Source { uri, validator: "\"v1\"".into(), total: 10, advertised: true, headers: vec![("User-Agent".into(), "Test/1".into())] };
        let seen = Rc::new(RefCell::new(Vec::new()));
        let (log, file) = (seen.clone(), part.clone());
        let context = glib::MainContext::new();
        let result = context.with_thread_default(|| context.block_on(fetch_rest(source, "a=1; b=2".into(), part.clone(), move |have| {
            beside(&file);
            log.borrow_mut().push(have);
        }))).unwrap();
        let saved = std::fs::read_to_string(&part).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        let seen = seen.borrow().clone();
        (result, saved, thread.join().unwrap(), seen)
    }

    #[test]
    fn the_rest_is_asked_for_and_appended() {
        let (result, saved, request, seen) = resume(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 4-9/10\r\nContent-Length: 6\r\nConnection: close\r\n\r\n456789");
        assert_eq!((result, saved.as_str(), seen.last()), (Ok(()), "0123456789", Some(&10)));
        for line in ["range: bytes=4-\r\n", "if-range: \"v1\"\r\n", "cookie: a=1; b=2\r\n", "user-agent: test/1\r\n", "accept-encoding: identity\r\n"] {
            assert!(request.contains(line), "{line:?} in {request}");
        }
    }

    #[test]
    fn a_changed_file_another_range_or_a_redirect_is_never_appended() {
        for answer in [
            &b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nabcdefghij"[..],
            &b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-5/10\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabcdef"[..],
            &b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"[..],
        ] {
            let (result, saved, _, _) = resume(answer);
            assert_eq!((result, saved.as_str()), (Err(Stop::Refused), "0123"));
        }
    }

    #[test]
    fn a_late_write_of_an_earlier_attempt_never_gives_a_damaged_file() {
        let late = |file: &Path| std::fs::OpenOptions::new().append(true).open(file).unwrap().write_all(b"45").unwrap();
        let (result, _, _, _) = resume_beside(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 4-9/10\r\nContent-Length: 6\r\nConnection: close\r\n\r\n456789", late);
        assert_eq!(result, Err(Stop::Refused));
    }

    #[test]
    fn a_second_break_keeps_what_arrived_and_a_busy_server_is_tried_again() {
        let (result, saved, _, _) = resume(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 4-9/10\r\nContent-Length: 6\r\nConnection: close\r\n\r\n456");
        assert_eq!((result, saved.as_str()), (Err(Stop::Broken), "0123456"));
        let (result, saved, _, _) = resume(b"HTTP/1.1 503 Busy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        assert_eq!((result, saved.as_str()), (Err(Stop::Broken), "0123"));
    }

    #[test]
    fn a_site_with_an_invalid_certificate_is_never_continued() {
        let dir = std::env::temp_dir().join(format!("appmage-tls-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let openssl = |args: &[&str]| {
            let mut command = std::process::Command::new("openssl");
            command.args(args).current_dir(&dir).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
            command.spawn().expect("openssl is in the builder image")
        };
        let made = openssl(&["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "key.pem", "-out", "cert.pem", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]).wait().unwrap();
        assert!(made.success());
        // `-www` answers every request it accepts, so a relaxed check would give `Refused` (status 200).
        let mut server = openssl(&["s_server", "-accept", "127.0.0.1:0", "-cert", "cert.pem", "-key", "key.pem", "-www"]);
        let mut lines = std::io::BufRead::lines(std::io::BufReader::new(server.stdout.take().unwrap()));
        let address = lines.find_map(|line| line.unwrap().strip_prefix("ACCEPT ").map(str::to_string)).unwrap();
        let part = part_path(&dir.join("a.iso"));
        std::fs::write(&part, "0123").unwrap();
        let source = Source { uri: format!("https://{address}/a.iso"), validator: "\"v1\"".into(), total: 10, advertised: true, headers: Vec::new() };
        let context = glib::MainContext::new();
        let result = context.with_thread_default(|| context.block_on(fetch_rest(source, "secret=1".into(), part.clone(), |_| {}))).unwrap();
        server.kill().unwrap();
        server.wait().unwrap();
        assert_eq!(result, Err(Stop::Untrusted));
        assert_eq!(std::fs::read_to_string(&part).unwrap(), "0123");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_files_of_processes_that_are_gone_are_swept() {
        let dir = std::env::temp_dir().join(format!("appmage-sweep-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let live = part_path(&dir.join("a.iso"));
        std::fs::write(&live, "").unwrap();
        std::fs::write(dir.join(format!("{PART_PREFIX}4294967294-x.part")), "").unwrap();
        std::fs::write(dir.join("notes.part"), "").unwrap();
        sweep(&dir);
        let mut left: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|entry| entry.unwrap().path()).collect();
        left.sort();
        assert_eq!(left, [live, dir.join("notes.part")]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
