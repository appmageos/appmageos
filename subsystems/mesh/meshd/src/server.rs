//! meshd's sockets (spec §5.2, §7.2, §11.2 T10):
//!   control.sock  0660 group appmage-mesh-ctl. Each request is authorized by the
//!                 peer's SO_PEERCRED uid (service::handle_control): portal frames
//!                 only from the machine-agent uid, mutations only from uid 0.
//!   status.sock   0660 group appmage-mesh-read. Reads only; no request changes state.
//! Protocol on both: one JSON request per line, one JSON reply per line.
//! Each connection is served on its own thread; at most MAX_CONNECTIONS at once.

use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::apply::DataPlane;
use crate::control::MAX_FRAME_BYTES;
use crate::service::MeshService;

pub const CONTROL_SOCKET: &str = "/run/appmage/mesh/control.sock";
pub const STATUS_SOCKET: &str = "/run/appmage/mesh/status.sock";
/// Touched (replaced) when meshd has frames for the portal; the agent watches the directory
/// and polls at once. Holds only a timestamp, world-readable.
pub const NUDGE_FILE: &str = "/run/appmage/mesh/nudge";

/// Tell the agent to poll now: replace `path` (a directory watch sees the rename).
pub fn nudge(path: &Path) -> io::Result<()> {
    let dir = path.parent().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "nudge path"))?;
    let name = path.file_name().and_then(|n| n.to_str()).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "nudge path"))?;
    crate::fsutil::write_atomic(dir, name, format!("{}\n", now_ms()).as_bytes())?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o644))
}

/// After meshd queued something: nudge the agent (best effort; its 15 s poll is the fallback).
pub fn nudge_if_due<P: DataPlane>(svc: &mut MeshService<P>, path: &Path) {
    if svc.take_nudge() {
        let _ = nudge(path);
    }
}
const MAX_CONNECTIONS: usize = 32;
const STATUS_IDLE: Duration = Duration::from_secs(30);

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// The peer's uid from the kernel (SO_PEERCRED), never from the request.
pub fn peer_uid(stream: &UnixStream) -> io::Result<u32> {
    let cred = rustix::net::sockopt::socket_peercred(stream)?;
    Ok(cred.uid.as_raw())
}

/// A group's gid from /etc/group (sysusers writes there).
pub fn group_gid(name: &str) -> Option<u32> {
    lookup_id("/etc/group", name)
}

/// A user's uid from /etc/passwd.
pub fn user_uid(name: &str) -> Option<u32> {
    lookup_id("/etc/passwd", name)
}

fn lookup_id(file: &str, name: &str) -> Option<u32> {
    let text = fs::read_to_string(file).ok()?;
    text.lines().find_map(|l| {
        let mut f = l.split(':');
        (f.next()? == name).then(|| f.nth(1)?.parse().ok())?
    })
}

/// Bind a socket path with a mode and (optionally) a group; a stale socket file is replaced.
pub fn bind(path: &Path, mode: u32, gid: Option<u32>) -> io::Result<UnixListener> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let listener = UnixListener::bind(path)?;
    if let Some(g) = gid {
        std::os::unix::fs::chown(path, None, Some(g))?;
    }
    fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    Ok(listener)
}

/// Read one line of at most MAX_FRAME_BYTES; Ok(None) at end of stream.
fn read_line(reader: &mut BufReader<UnixStream>) -> io::Result<Option<Vec<u8>>> {
    let mut buf = Vec::new();
    let n = reader.by_ref().take(MAX_FRAME_BYTES as u64 + 1).read_until(b'\n', &mut buf)?;
    if n == 0 {
        return Ok(None);
    }
    if buf.last() != Some(&b'\n') {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "request too large or unterminated"));
    }
    buf.pop();
    Ok(Some(buf))
}

fn write_reply(stream: &mut UnixStream, reply: &Value) -> io::Result<()> {
    let mut out = serde_json::to_vec(reply).map_err(io::Error::other)?;
    out.push(b'\n');
    stream.write_all(&out)
}

/// Serve one connection: each line through `handle(peer_uid, bytes)`.
pub fn serve_connection(stream: UnixStream, idle: Option<Duration>, mut handle: impl FnMut(u32, &[u8]) -> Value) -> io::Result<()> {
    let uid = peer_uid(&stream)?;
    stream.set_read_timeout(idle)?;
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);
    loop {
        match read_line(&mut reader) {
            Ok(Some(line)) => write_reply(&mut writer, &handle(uid, &line))?,
            Ok(None) => return Ok(()),
            Err(e) => {
                let _ = write_reply(&mut writer, &json!({ "ok": false, "code": "bad-request", "error": e.to_string() }));
                return Err(e);
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SocketRole {
    Control,
    Status,
}

/// How long the service tick may go without completing before the watchdog ping stops
/// (spec §7.1 W1). A kernel call stalled on the RTNL lock (a wedged Wi-Fi driver) is tolerated
/// this long; a real deadlock still ends in a watchdog restart.
pub const STALL_MAX_MS: i64 = 300_000;
/// How long a status request waits for the service lock before answering from the last
/// tick's snapshot (§7.1 W3).
pub const STATUS_LOCK_WAIT: Duration = Duration::from_secs(2);

/// What the watchdog thread knows, without touching the service: when the tick last
/// completed, and the status it produced then (§7.1 W1–W3).
#[derive(Default)]
pub struct Liveness {
    beat_ms: AtomicI64,
    status: Mutex<Option<Value>>,
}

impl Liveness {
    pub fn new(now_ms: i64) -> Arc<Self> {
        Arc::new(Self { beat_ms: AtomicI64::new(now_ms), status: Mutex::new(None) })
    }

    /// The tick completed at `now_ms` with this status.
    pub fn beat(&self, now_ms: i64, status: Value) {
        self.beat_ms.store(now_ms, Ordering::SeqCst);
        *self.status.lock().unwrap_or_else(|p| p.into_inner()) = Some(status);
    }

    pub fn healthy(&self, now_ms: i64) -> bool {
        now_ms - self.beat_ms.load(Ordering::SeqCst) < STALL_MAX_MS
    }

    pub fn state(&self) -> String {
        self.snapshot().and_then(|s| s["state"].as_str().map(str::to_owned)).unwrap_or_else(|| "starting".into())
    }

    /// The last tick's status, marked stale with its age.
    pub fn stale_status(&self, now_ms: i64) -> Option<Value> {
        let mut s = self.snapshot()?;
        s["stale"] = true.into();
        s["staleMs"] = (now_ms - self.beat_ms.load(Ordering::SeqCst)).into();
        Some(s)
    }

    fn snapshot(&self) -> Option<Value> {
        self.status.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }
}

/// The service tick (§7.1 W2): every `every`, under the service lock, then a beat. This is the
/// only loop that may block on a stalled kernel call; nothing else waits for it.
pub fn tick_loop<P: DataPlane>(svc: &Mutex<MeshService<P>>, live: &Liveness, every: Duration, stop: &AtomicBool) {
    while !stop.load(Ordering::Relaxed) {
        thread::sleep(every);
        let status = {
            let mut s = svc.lock().unwrap_or_else(|p| p.into_inner());
            s.tick(now_ms());
            nudge_if_due(&mut s, Path::new(NUDGE_FILE));
            s.handle_status(br#"{"op":"status"}"#, now_ms())
        };
        live.beat(now_ms(), status);
    }
}

/// The watchdog ping (§7.1 W1): never takes the service lock and never calls the kernel.
pub fn watchdog_loop(live: &Liveness, every: Duration, stop: &AtomicBool, mut notify: impl FnMut(&str)) {
    while !stop.load(Ordering::Relaxed) {
        if live.healthy(now_ms()) {
            notify(&format!("WATCHDOG=1\nSTATUS=mesh {}", live.state()));
        }
        thread::sleep(every);
    }
}

/// The service lock, waiting at most `wait` (std's Mutex has no timed lock).
fn lock_within<'a, T>(m: &'a Mutex<T>, wait: Duration) -> Option<MutexGuard<'a, T>> {
    let until = std::time::Instant::now() + wait;
    loop {
        match m.try_lock() {
            Ok(g) => return Some(g),
            Err(TryLockError::Poisoned(p)) => return Some(p.into_inner()),
            Err(TryLockError::WouldBlock) if std::time::Instant::now() < until => thread::sleep(Duration::from_millis(10)),
            Err(TryLockError::WouldBlock) => return None,
        }
    }
}

/// One status-socket request (§7.1 W3): the live answer, or, while the service is busy in a
/// kernel call, `status` from the last tick and `busy` for anything else.
fn status_reply<P: DataPlane>(svc: &Mutex<MeshService<P>>, live: Option<&Liveness>, line: &[u8]) -> Value {
    if let Some(mut s) = lock_within(svc, STATUS_LOCK_WAIT) {
        return s.handle_status(line, now_ms());
    }
    let op = serde_json::from_slice::<Value>(line).ok().and_then(|v| v["op"].as_str().map(str::to_owned));
    match (op.as_deref(), live.and_then(|l| l.stale_status(now_ms()))) {
        (Some("status"), Some(s)) => s,
        _ => json!({ "ok": false, "code": "busy", "error": "meshd is waiting for the kernel; try again" }),
    }
}

/// Accept connections until `stop` is set, serving each on its own thread.
pub fn accept_loop<P: DataPlane + Send + 'static>(listener: UnixListener, role: SocketRole, svc: Arc<Mutex<MeshService<P>>>, stop: Arc<AtomicBool>) {
    accept_loop_with(listener, role, svc, stop, None);
}

/// `accept_loop`, with the liveness whose snapshot answers status while the service is busy.
pub fn accept_loop_with<P: DataPlane + Send + 'static>(
    listener: UnixListener,
    role: SocketRole,
    svc: Arc<Mutex<MeshService<P>>>,
    stop: Arc<AtomicBool>,
    live: Option<Arc<Liveness>>,
) {
    let open = Arc::new(AtomicUsize::new(0));
    for conn in listener.incoming() {
        if stop.load(Ordering::Relaxed) {
            return;
        }
        let Ok(stream) = conn else { continue };
        if open.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
            open.fetch_sub(1, Ordering::SeqCst);
            let mut s = stream;
            let _ = write_reply(&mut s, &json!({ "ok": false, "code": "busy" }));
            continue;
        }
        let (svc, open, live) = (svc.clone(), open.clone(), live.clone());
        thread::spawn(move || {
            let _ = match role {
                SocketRole::Control => serve_connection(stream, None, |uid, line| {
                    let mut s = svc.lock().unwrap_or_else(|p| p.into_inner());
                    let reply = s.handle_control(uid, line, now_ms());
                    nudge_if_due(&mut s, Path::new(NUDGE_FILE));
                    reply
                }),
                SocketRole::Status => serve_connection(stream, Some(STATUS_IDLE), |_, line| status_reply(&svc, live.as_deref(), line)),
            };
            open.fetch_sub(1, Ordering::SeqCst);
        });
    }
}

/// systemd notify ($NOTIFY_SOCKET, including the abstract namespace).
pub fn sd_notify(msg: &str) {
    let Ok(path) = std::env::var("NOTIFY_SOCKET") else { return };
    let Ok(sock) = std::os::unix::net::UnixDatagram::unbound() else { return };
    let _ = if let Some(name) = path.strip_prefix('@') {
        use std::os::linux::net::SocketAddrExt;
        std::os::unix::net::SocketAddr::from_abstract_name(name.as_bytes()).and_then(|a| sock.send_to_addr(msg.as_bytes(), &a))
    } else {
        sock.send_to(msg.as_bytes(), PathBuf::from(path))
    };
}
