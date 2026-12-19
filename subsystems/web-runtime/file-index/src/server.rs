//! The socket side: one poll() loop, newline-delimited JSON requests and replies.
//!
//! Requests: {"op":"search","q":"tax report","limit":20,"under":"/home/u/Documents","kind":"file"}
//!           {"op":"status"} {"op":"reload-config"} {"op":"rebuild"}
//! Idle costs nothing: the loop sleeps in poll() with no timeout unless folders are still
//! queued for listing; only change events and requests wake it.

use crate::config::Config;
use crate::index::Index;
use serde_json::{Value, json};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_: libc::c_int) {
    STOP.store(true, Ordering::SeqCst);
}

pub struct Options {
    pub config: Option<PathBuf>,
    pub socket: PathBuf,
    pub roots: Vec<PathBuf>,
}

pub fn runtime_dir() -> PathBuf {
    std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(format!("/run/user/{}", unsafe { libc::getuid() })))
}

struct Client {
    stream: UnixStream,
    inbuf: Vec<u8>,
    outbuf: Vec<u8>,
    closed: bool,
}

pub struct Server {
    idx: Index,
    /// false until a configuration arrived (the session server writes it, then says reload).
    configured: bool,
    config_path: Option<PathBuf>,
}

fn rss_kb() -> u64 {
    std::fs::read_to_string("/proc/self/statm")
        .ok()
        .and_then(|s| s.split_whitespace().nth(1).and_then(|v| v.parse::<u64>().ok()))
        .map(|pages| pages * (unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as u64) / 1024)
        .unwrap_or(0)
}

fn path_json(bytes: &[u8]) -> (String, Option<String>) {
    match std::str::from_utf8(bytes) {
        Ok(s) => (s.to_string(), None),
        Err(_) => (String::from_utf8_lossy(bytes).into_owned(), Some(bytes.iter().map(|b| format!("{b:02x}")).collect())),
    }
}

impl Server {
    pub fn new(opts: &Options) -> Server {
        let (cfg, configured) = if !opts.roots.is_empty() {
            let mut c = Config { roots: opts.roots.clone(), ..Config::default() };
            c.normalize();
            (c, true)
        } else {
            match opts.config.as_deref().map(Config::load) {
                Some(Ok(c)) => (c, true),
                Some(Err(e)) => {
                    if opts.config.as_ref().is_some_and(|p| p.exists()) {
                        eprintln!("appmage-file-index: {e}");
                    }
                    (Config { enabled: false, ..Config::default() }, false)
                }
                None => (Config { enabled: false, ..Config::default() }, false),
            }
        };
        Server { idx: Index::new(cfg), configured, config_path: opts.config.clone() }
    }

    pub fn index(&mut self) -> &mut Index {
        &mut self.idx
    }

    pub fn handle(&mut self, line: &[u8]) -> Value {
        let req: Value = match serde_json::from_slice(line) {
            Ok(v) => v,
            Err(e) => return json!({ "ok": false, "error": format!("bad request: {e}") }),
        };
        match req.get("op").and_then(Value::as_str).unwrap_or("") {
            "search" => self.search(&req),
            "status" => self.status(),
            "reload-config" => self.reload(),
            "rebuild" => {
                if self.idx.cfg.enabled && self.configured {
                    self.idx.start_build();
                }
                json!({ "ok": true, "building": self.idx.building })
            }
            other => json!({ "ok": false, "error": format!("unknown op {other:?}") }),
        }
    }

    fn search(&mut self, req: &Value) -> Value {
        if !self.configured {
            return json!({ "ok": false, "error": "not configured yet", "configured": false });
        }
        if !self.idx.cfg.enabled {
            return json!({ "ok": true, "enabled": false, "results": [], "count": 0 });
        }
        let started = Instant::now();
        // Read-your-writes: whatever changed before this request is in the answer.
        if self.idx.building {
            self.idx.process_events();
        } else {
            self.idx.settle();
        }
        let q = req.get("q").and_then(Value::as_str).unwrap_or("");
        let limit = req.get("limit").and_then(Value::as_u64).unwrap_or(20).clamp(1, 1000) as usize;
        let under = req.get("under").and_then(Value::as_str).filter(|s| !s.is_empty());
        let kind = match req.get("kind").and_then(Value::as_str) {
            Some("file") => Some(false),
            Some("folder") => Some(true),
            _ => None,
        };
        let found = self.idx.search(q, limit, under.map(str::as_bytes), kind);
        let results: Vec<Value> = found
            .hits
            .iter()
            .map(|h| {
                let (path, hex) = path_json(&h.path);
                let name = path.rsplit('/').next().unwrap_or("").to_string();
                let tier = ["exact", "prefix", "contains"][h.tier as usize];
                let mut v = json!({ "path": path, "name": name, "kind": if h.folder { "folder" } else { "file" }, "match": tier, "depth": h.depth });
                if let Some(hex) = hex {
                    v["pathHex"] = json!(hex);
                }
                v
            })
            .collect();
        json!({ "ok": true, "enabled": true, "building": self.idx.building, "covered": found.covered, "count": found.count,
                "results": results, "tookUs": started.elapsed().as_micros() as u64 })
    }

    fn status(&self) -> Value {
        let i = &self.idx;
        json!({
            "ok": true, "configured": self.configured, "enabled": i.cfg.enabled, "building": i.building,
            "entries": i.live, "dirs": i.dir_count(), "watches": i.watches, "unwatched": i.unwatched,
            "buildMs": i.build_ms, "degraded": i.degraded.is_some(), "degradedReason": i.degraded,
            "lastUpdate": i.last_update_ms, "overflows": i.overflows, "compactions": i.compactions,
            "rssKb": rss_kb(), "tableBytes": i.table_bytes(),
            "roots": i.cfg.roots.iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>(),
            "missingRoots": i.missing_roots, "showHidden": i.cfg.show_hidden,
        })
    }

    fn reload(&mut self) -> Value {
        let Some(path) = self.config_path.clone() else {
            return json!({ "ok": true, "changed": false, "note": "started with --root; no config file" });
        };
        match Config::load(&path) {
            Ok(cfg) => {
                let changed = !self.configured || cfg != self.idx.cfg;
                self.configured = true;
                if changed {
                    eprintln!("appmage-file-index: configuration changed (enabled: {}, {} roots)", cfg.enabled, cfg.roots.len());
                    self.idx.configure(cfg);
                }
                json!({ "ok": true, "changed": changed, "enabled": self.idx.cfg.enabled, "building": self.idx.building })
            }
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }
}

fn bind(path: &Path) -> std::io::Result<UnixListener> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let _ = std::fs::remove_file(path);
    let old = unsafe { libc::umask(0o177) };
    let listener = UnixListener::bind(path);
    unsafe { libc::umask(old) };
    let listener = listener?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

pub fn run(opts: Options) -> i32 {
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        libc::signal(libc::SIGTERM, on_signal as *const () as libc::sighandler_t);
        libc::signal(libc::SIGINT, on_signal as *const () as libc::sighandler_t);
    }
    let mut server = Server::new(&opts);
    let listener = match bind(&opts.socket) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("appmage-file-index: cannot listen on {}: {e}", opts.socket.display());
            return 1;
        }
    };
    eprintln!("appmage-file-index: listening on {} ({})", opts.socket.display(), if server.configured { "configured" } else { "waiting for configuration" });
    let mut clients: Vec<Client> = Vec::new();
    let mut fds: Vec<libc::pollfd> = Vec::new();
    while !STOP.load(Ordering::SeqCst) {
        fds.clear();
        fds.push(libc::pollfd { fd: listener.as_raw_fd(), events: libc::POLLIN, revents: 0 });
        let ino_fd = server.idx.inotify_fd().unwrap_or(-1);
        fds.push(libc::pollfd { fd: ino_fd, events: libc::POLLIN, revents: 0 });
        for c in &clients {
            let ev = libc::POLLIN | if c.outbuf.is_empty() { 0 } else { libc::POLLOUT };
            fds.push(libc::pollfd { fd: c.stream.as_raw_fd(), events: ev, revents: 0 });
        }
        let timeout = if server.idx.pending() { 0 } else { -1 };
        let n = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout) };
        if n < 0 {
            if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            break;
        }
        if fds[1].revents & libc::POLLIN != 0 {
            server.idx.process_events();
        }
        if fds[0].revents & libc::POLLIN != 0 {
            while let Ok((stream, _)) = listener.accept() {
                if stream.set_nonblocking(true).is_ok() {
                    clients.push(Client { stream, inbuf: Vec::new(), outbuf: Vec::new(), closed: false });
                }
            }
        }
        for (i, c) in clients.iter_mut().enumerate() {
            let re = fds.get(i + 2).map(|p| p.revents).unwrap_or(0);
            if re & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
                let mut buf = [0u8; 8192];
                loop {
                    match c.stream.read(&mut buf) {
                        Ok(0) => {
                            c.closed = true;
                            break;
                        }
                        Ok(k) => c.inbuf.extend_from_slice(&buf[..k]),
                        Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                        Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                        Err(_) => {
                            c.closed = true;
                            break;
                        }
                    }
                }
                if c.inbuf.len() > 1 << 20 {
                    c.closed = true; // no request is this big
                }
                while let Some(nl) = memchr::memchr(b'\n', &c.inbuf) {
                    let line: Vec<u8> = c.inbuf.drain(..=nl).collect();
                    let line = &line[..line.len() - 1];
                    if line.iter().all(u8::is_ascii_whitespace) {
                        continue;
                    }
                    let mut reply = serde_json::to_vec(&server.handle(line)).unwrap_or_else(|_| b"{\"ok\":false}".to_vec());
                    reply.push(b'\n');
                    c.outbuf.extend_from_slice(&reply);
                }
            }
            while !c.outbuf.is_empty() {
                match c.stream.write(&c.outbuf) {
                    Ok(k) => {
                        c.outbuf.drain(..k);
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Err(_) => {
                        c.closed = true;
                        c.outbuf.clear();
                    }
                }
            }
        }
        clients.retain(|c| !(c.closed && c.outbuf.is_empty()));
        if server.idx.pending() {
            if server.idx.building {
                server.idx.work(Duration::from_millis(8)); // keep answering while the first read runs
            } else {
                server.idx.settle();
            }
        }
    }
    let _ = std::fs::remove_file(&opts.socket);
    eprintln!("appmage-file-index: stopped");
    0
}

/// `appmage-file-index --client '<json>'`: one request, printed reply (for people and tests).
pub fn client(socket: &Path, request: &str) -> i32 {
    match UnixStream::connect(socket) {
        Ok(mut s) => {
            let _ = s.set_read_timeout(Some(Duration::from_secs(30)));
            let mut req = request.as_bytes().to_vec();
            req.push(b'\n');
            if s.write_all(&req).is_err() {
                return 1;
            }
            let mut out = Vec::new();
            let mut buf = [0u8; 65536];
            while !out.ends_with(b"\n") {
                match s.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(k) => out.extend_from_slice(&buf[..k]),
                }
            }
            let _ = std::io::stdout().write_all(&out);
            0
        }
        Err(e) => {
            eprintln!("appmage-file-index: cannot connect to {}: {e}", Path::new(std::ffi::OsStr::from_bytes(socket.as_os_str().as_bytes())).display());
            1
        }
    }
}
