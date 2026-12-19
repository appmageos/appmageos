//! The mesh relay client (spec §6.1 "Relayed path", §6.3 module a, P2-AC3).
//!
//! One stream from this node to its home edge, on its own thread, synchronous (no async
//! runtime): `poll(2)` over the edge connection, one loopback UDP socket per relayed peer
//! and a wake-up socket.
//!
//! - **Transport.** UDP to the edge's 3478 first (`Hello` → `Welcome` within `udp_wait`). If
//!   that gets no answer, WebSocket over TLS on 443 (`/mesh/relay`). While on 443, a UDP
//!   `Hello` is tried again every `udp_retry`; when it is answered the stream moves back to
//!   UDP (the edge replaces the older stream).
//! - **WireGuard side (a loopback proxy per peer).** For each relayed peer meshd binds
//!   `127.0.0.1:<port>`. The kernel peer's endpoint is set to that address (slice 3's path
//!   manager does that); WireGuard sends the peer's packets there, they leave as
//!   `Send{dst}` frames, and `Recv{src}` frames are sent to WireGuard's listen port from
//!   that peer's socket, so the kernel sees them come from the endpoint it expects. Only
//!   datagrams from WireGuard's own port are relayed.
//! - **Tokens.** The relay token comes from the portal (`mesh-edge-token`), opaque here.
//!   A newer token on a live stream is sent as `Renew`. A stream the edge closes as
//!   revoked, expired or unauthenticated waits for a new token; any other loss reconnects
//!   with backoff.
//! - **Idle cost (PF9).** With a stream up and no traffic the thread wakes once per
//!   `keepalive` (25 s) to ping; nothing else runs.

use std::collections::{HashMap, VecDeque};
use std::io::{self, ErrorKind, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
use std::os::fd::AsFd;
use std::os::unix::net::UnixStream;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use appmage_mesh_relay_proto::{ClientMsg, EdgeMsg, ErrorCode, NodeKey, udp_unwrap, udp_wrap};
use rustix::event::{PollFd, PollFlags, Timespec};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, StreamOwned};
use tungstenite::Message;
use tungstenite::protocol::WebSocketConfig;

use crate::path::{Path, PathManager, PathOut, PeerSpec};
use crate::sharedsock::SharedSock;

pub const RELAY_PATH: &str = "/mesh/relay";

/// An edge from the map's `relays` (spec §5.4).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayEdge {
    pub id: String,
    pub host: String,
    pub tcp: u16,
    pub udp: u16,
}

/// A base64 WireGuard key as the relay's 32 bytes.
pub fn key32(b64: &str) -> Option<NodeKey> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(b64).ok()?.try_into().ok()
}

#[derive(Clone)]
pub struct RelayOptions {
    /// Where WireGuard listens (127.0.0.1:<listen port>).
    pub wg_addr: SocketAddr,
    pub tls: Arc<ClientConfig>,
    pub udp_wait: Duration,
    pub udp_retry: Duration,
    pub keepalive: Duration,
    pub connect_timeout: Duration,
    pub max_backoff: Duration,
    /// Name → address before DNS (tests and local stacks; empty in production).
    pub static_hosts: HashMap<String, IpAddr>,
    /// WireGuard's port for same-port probing (slice 3); None: relay only.
    pub shared_port: Option<u16>,
    /// How often the STUN-reflexive address is read from the edge.
    pub stun_every: Duration,
    /// Path decisions (peer, relayed or direct) for the service to apply to WireGuard.
    pub path_events: Option<Sender<(NodeKey, Path)>>,
    /// No traffic this long: a peer's checks stop until it wakes (PF9; benches shorten it).
    pub dormant_after: Duration,
    /// Watch rtnetlink for roaming (production); the interfaces whose events don't count.
    pub watch_net: Option<Vec<String>>,
    /// Told after a roam, so the service re-reads host addresses and passes them back.
    pub roam_events: Option<Sender<()>>,
    /// A stream counts as busy this long after its last data packet (either way): busy
    /// streams get the fast liveness probe (§13.5 F4).
    pub busy_for: Duration,
}

impl RelayOptions {
    pub fn new(wg_addr: SocketAddr, tls: Arc<ClientConfig>) -> Self {
        Self {
            wg_addr,
            tls,
            udp_wait: Duration::from_millis(1500),
            udp_retry: Duration::from_secs(60),
            keepalive: Duration::from_secs(25),
            connect_timeout: Duration::from_secs(5),
            max_backoff: Duration::from_secs(30),
            static_hosts: HashMap::new(),
            shared_port: None,
            stun_every: Duration::from_secs(60),
            path_events: None,
            dormant_after: crate::path::DORMANT_AFTER,
            watch_net: None,
            roam_events: None,
            busy_for: Duration::from_secs(30),
        }
    }
}

/// The client's TLS: the system trust store (the edge's public certificate), plus an
/// optional extra CA for a local stack. Provider: aws-lc-rs, the one the edge uses, so the
/// mesh has one crypto library to review and pin.
pub fn tls_config(extra_ca_pem: Option<&[u8]>) -> Result<Arc<ClientConfig>, String> {
    let mut roots = rustls::RootCertStore::empty();
    let native = rustls_native_certs::load_native_certs();
    for c in native.certs {
        let _ = roots.add(c);
    }
    if let Some(pem) = extra_ca_pem {
        use rustls::pki_types::pem::PemObject;
        for c in rustls::pki_types::CertificateDer::pem_slice_iter(pem) {
            roots.add(c.map_err(|e| format!("relay CA: {e}"))?).map_err(|e| format!("relay CA: {e}"))?;
        }
    }
    if roots.is_empty() {
        return Err("relay: no trusted roots".into());
    }
    let cfg = ClientConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(Arc::new(cfg))
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RelayStatus {
    /// "none", "udp" or "wss".
    pub transport: &'static str,
    pub edge: Option<String>,
    pub sent: u64,
    pub received: u64,
    /// Loop iterations (poll returns): the idle wake-up count for PF9.
    pub wakeups: u64,
    pub connects: u64,
    pub last_error: Option<String>,
    /// Same-port probing: None when on, else why it is off (e.g. no CAP_NET_RAW).
    pub disco_off: Option<String>,
    pub reflexive: Option<SocketAddr>,
    pub direct_peers: usize,
    /// Disco messages (call-me-maybe) from map peers that opened and were accepted.
    pub disco_rx: u64,
    /// Peers whose paths are checked at the active pace (traffic in the last minute).
    pub active_peers: usize,
    /// Address or link changes acted on (§6.2 roaming).
    pub roams: u64,
    /// Liveness pings sent to the edge (keepalive and busy-stream probes).
    pub pings: u64,
    /// WireGuard handshake initiations sent a second time (PF7, `INIT_RESEND`).
    pub init_resent: u64,
}

enum Cmd {
    Token(String),
    Edges(Vec<RelayEdge>),
    Peers(Vec<PeerSpec>),
    Identity { node: NodeKey, disco_secret: [u8; 32] },
    Local(Vec<SocketAddr>),
    Active(Vec<NodeKey>),
    Roam,
    Stop,
}

#[derive(Default)]
struct Shared {
    status: RelayStatus,
    ports: HashMap<NodeKey, SocketAddr>,
}

pub struct RelayHandle {
    tx: Sender<Cmd>,
    waker: UnixStream,
    shared: Arc<Mutex<Shared>>,
    join: Option<JoinHandle<()>>,
}

impl RelayHandle {
    pub fn spawn(opts: RelayOptions) -> io::Result<Self> {
        let (tx, rx) = mpsc::channel();
        let (waker, wake_rx) = UnixStream::pair()?;
        wake_rx.set_nonblocking(true)?;
        waker.set_nonblocking(true)?;
        let shared = Arc::new(Mutex::new(Shared { status: RelayStatus { transport: "none", ..Default::default() }, ..Default::default() }));
        let worker = Worker::new(opts, rx, wake_rx, shared.clone());
        let join = std::thread::Builder::new().name("mesh-relay".into()).spawn(move || worker.run())?;
        Ok(Self { tx, waker, shared, join: Some(join) })
    }

    fn send(&self, c: Cmd) {
        let _ = self.tx.send(c);
        let _ = (&self.waker).write(&[1]);
    }

    pub fn set_token(&self, token: String) {
        self.send(Cmd::Token(token));
    }

    pub fn set_edges(&self, edges: Vec<RelayEdge>) {
        self.send(Cmd::Edges(edges));
    }

    /// The map's peers: each gets a loopback endpoint (see `peer_endpoint`) and a path.
    pub fn set_peers(&self, peers: Vec<PeerSpec>) {
        self.send(Cmd::Peers(peers));
    }

    /// This node's WireGuard public key and disco secret (for the path manager).
    pub fn set_identity(&self, node: NodeKey, disco_secret: [u8; 32]) {
        self.send(Cmd::Identity { node, disco_secret });
    }

    /// Interface addresses on WireGuard's port (host candidates).
    pub fn set_local(&self, host: Vec<SocketAddr>) {
        self.send(Cmd::Local(host));
    }

    /// Act as if the underlay changed (resume from suspend; tests): reconnect the relay,
    /// re-STUN and re-probe every peer.
    pub fn roamed(&self) {
        self.send(Cmd::Roam);
    }

    /// Peers WireGuard moved traffic with since the last call (direct or relayed): their
    /// paths are checked every 2 s instead of every 60 s (§6.2 flow step 5).
    pub fn set_active(&self, peers: Vec<NodeKey>) {
        self.send(Cmd::Active(peers));
    }

    /// The loopback address to give WireGuard as this peer's endpoint while it is relayed.
    pub fn peer_endpoint(&self, peer: &NodeKey) -> Option<SocketAddr> {
        self.shared.lock().unwrap_or_else(|e| e.into_inner()).ports.get(peer).copied()
    }

    pub fn status(&self) -> RelayStatus {
        self.shared.lock().unwrap_or_else(|e| e.into_inner()).status.clone()
    }
}

/// What the service drives: the relay thread, or a recorder in tests.
pub trait RelaySink: Send {
    fn set_token(&self, token: String);
    fn set_edges(&self, edges: Vec<RelayEdge>);
    fn set_peers(&self, peers: Vec<PeerSpec>);
    fn set_identity(&self, node: NodeKey, disco_secret: [u8; 32]);
    fn set_local(&self, host: Vec<SocketAddr>);
    fn set_active(&self, _peers: Vec<NodeKey>) {}
    fn peer_endpoint(&self, peer: &NodeKey) -> Option<SocketAddr>;
    fn status(&self) -> RelayStatus;
}

impl RelaySink for RelayHandle {
    fn set_token(&self, token: String) {
        RelayHandle::set_token(self, token)
    }
    fn set_edges(&self, edges: Vec<RelayEdge>) {
        RelayHandle::set_edges(self, edges)
    }
    fn set_peers(&self, peers: Vec<PeerSpec>) {
        RelayHandle::set_peers(self, peers)
    }
    fn set_identity(&self, node: NodeKey, disco_secret: [u8; 32]) {
        RelayHandle::set_identity(self, node, disco_secret)
    }
    fn set_local(&self, host: Vec<SocketAddr>) {
        RelayHandle::set_local(self, host)
    }
    fn set_active(&self, peers: Vec<NodeKey>) {
        RelayHandle::set_active(self, peers)
    }
    fn peer_endpoint(&self, peer: &NodeKey) -> Option<SocketAddr> {
        RelayHandle::peer_endpoint(self, peer)
    }
    fn status(&self) -> RelayStatus {
        RelayHandle::status(self)
    }
}

impl Drop for RelayHandle {
    fn drop(&mut self) {
        self.send(Cmd::Stop);
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }
}

type Wss = tungstenite::WebSocket<StreamOwned<ClientConnection, TcpStream>>;

enum Conn {
    Udp { sock: UdpSocket, session: [u8; 8], edge: String },
    Wss { ws: Box<Wss>, edge: String, pending: bool },
}

impl Conn {
    fn edge(&self) -> &str {
        match self {
            Conn::Udp { edge, .. } | Conn::Wss { edge, .. } => edge,
        }
    }
}

/// Why a connection attempt or stream ended.
enum Lost {
    /// The token is unusable: wait for a new one.
    Token(&'static str),
    /// Reconnect with backoff.
    Retry(String),
    /// The edge of a live stream stopped answering (no pong, a socket error, closed): go to
    /// the next edge in the map at once (§13.5 F4). The backoff grows only if that fails too.
    Dead(String),
}

struct Probe {
    sock: UdpSocket,
    edge: String,
    until: Instant,
}

struct Worker {
    o: RelayOptions,
    rx: Receiver<Cmd>,
    wake: UnixStream,
    shared: Arc<Mutex<Shared>>,
    token: Option<String>,
    token_bad: bool,
    edges: Vec<RelayEdge>,
    edge_idx: usize,
    peers: HashMap<NodeKey, UdpSocket>,
    conn: Option<Conn>,
    next_attempt: Instant,
    backoff: Duration,
    last_tx: Instant,
    /// Anything heard from the edge (data, pong); and the last relayed data either way.
    last_rx: Instant,
    last_data: Option<Instant>,
    pong_due: Option<Instant>,
    probe: Option<Probe>,
    next_probe: Instant,
    // Slice 3: paths.
    paths: Option<PathManager>,
    specs: Vec<PeerSpec>,
    raw: Option<SharedSock>,
    host: Vec<SocketAddr>,
    reflexive: Option<(SocketAddr, SocketAddr)>,
    stun_txn: Option<[u8; 12]>,
    next_stun: Instant,
    direct: HashMap<NodeKey, SocketAddr>,
    /// Last traffic per peer (relayed here, or reported by the service), and who is paced active.
    traffic: HashMap<NodeKey, Instant>,
    paced_active: std::collections::HashSet<NodeKey>,
    // Roaming.
    net: Option<crate::roam::NetWatch>,
    roam_due: Option<Instant>,
    /// WireGuard packets sent while no stream was up (PF7: the first handshake of a node that
    /// just enrolled), sent once one is, if still fresh.
    held: VecDeque<(Instant, NodeKey, Vec<u8>)>,
    /// The last handshake initiation WireGuard sent to each relayed peer that the peer has not
    /// answered yet, and when it went out (PF7, `INIT_RESEND`).
    unanswered: HashMap<NodeKey, (Instant, Vec<u8>)>,
}

/// How many packets, and for how long, to hold while the stream connects. WireGuard retries a
/// handshake after 5 s; anything older than that is stale.
const HOLD_MAX: usize = 32;
const HOLD_FOR: Duration = Duration::from_secs(3);

/// PF7: a handshake initiation sent over the relay that its peer has not answered (no
/// handshake response, cookie or data from it) within this time is sent once more. The edge
/// drops a frame for a node that has no stream yet (a peer that has just appeared in the map
/// handshakes at once, often before the new node's stream is up) or delivers it to a stream
/// that is dead (acceptance sniff 2026-12-14); WireGuard itself retries only after 5 s. A
/// copy that did arrive is refused by the peer as a replay (same TAI64N timestamp), so
/// sending it twice is harmless.
const INIT_RESEND: Duration = Duration::from_secs(1);
/// WireGuard gives up on a handshake after this and sends a new initiation; an older copy is
/// stale and is never resent (review M2).
const REKEY_TIMEOUT: Duration = Duration::from_secs(5);

/// WireGuard message types (first byte; the next three are zero).
fn wg_type(p: &[u8]) -> Option<u8> {
    (p.len() >= 4 && p[1..4] == [0, 0, 0]).then_some(p[0])
}
const WG_INITIATION: u8 = 1;
const WG_INITIATION_LEN: usize = 148;

/// A STUN that could not go out (no stream, no edge address) is tried again after this.
const STUN_RETRY: Duration = Duration::from_secs(1);

/// Address changes come in bursts (DHCP, link up): act once they settle.
const ROAM_SETTLE: Duration = Duration::from_millis(150);

/// A peer counts as active this long after its last packet.
const ACTIVE_FOR: Duration = Duration::from_secs(60);
/// A WireGuard keepalive (an empty transport message): not traffic.
const WG_KEEPALIVE_LEN: usize = 32;
/// §13.5 F4: while the stream carries data (`busy_for` after the last packet either way),
/// an edge that has said nothing for LIVE_PROBE_AFTER gets a ping that must be answered
/// within LIVE_PONG, or the stream moves to the next edge. So a dead edge costs a busy pair
/// under 3 s, a black-holed one included (sending alone never notices it), while an idle
/// stream keeps the 25 s keepalive (PF9).
const LIVE_PROBE_AFTER: Duration = Duration::from_millis(750);
const LIVE_PONG: Duration = Duration::from_millis(1000);

fn now() -> Instant {
    Instant::now()
}

impl Worker {
    fn new(o: RelayOptions, rx: Receiver<Cmd>, wake: UnixStream, shared: Arc<Mutex<Shared>>) -> Self {
        Self {
            o,
            rx,
            wake,
            shared,
            token: None,
            token_bad: false,
            edges: vec![],
            edge_idx: 0,
            peers: HashMap::new(),
            conn: None,
            next_attempt: now(),
            backoff: Duration::from_millis(500),
            last_tx: now(),
            last_rx: now(),
            last_data: None,
            pong_due: None,
            probe: None,
            next_probe: now(),
            paths: None,
            specs: vec![],
            raw: None,
            host: vec![],
            reflexive: None,
            stun_txn: None,
            next_stun: now(),
            direct: HashMap::new(),
            traffic: HashMap::new(),
            paced_active: Default::default(),
            net: None,
            roam_due: None,
            held: VecDeque::new(),
            unanswered: HashMap::new(),
        }
    }

    fn status(&self, f: impl FnOnce(&mut RelayStatus)) {
        f(&mut self.shared.lock().unwrap_or_else(|e| e.into_inner()).status);
    }

    fn resolve(&self, host: &str, port: u16) -> Option<SocketAddr> {
        if let Some(ip) = self.o.static_hosts.get(host) {
            return Some(SocketAddr::new(*ip, port));
        }
        (host, port).to_socket_addrs().ok()?.next()
    }

    fn run(mut self) {
        if let Some(port) = self.o.shared_port {
            match SharedSock::open(port) {
                Ok(r) => self.raw = Some(r),
                Err(e) => self.status(|s| s.disco_off = Some(format!("raw socket: {e}"))),
            }
        } else {
            self.status(|s| s.disco_off = Some("relay only".into()));
        }
        if let Some(ignore) = self.o.watch_net.clone() {
            let names: Vec<&str> = ignore.iter().map(String::as_str).collect();
            self.net = crate::roam::NetWatch::open(&names).ok();
        }
        loop {
            // Commands.
            loop {
                match self.rx.try_recv() {
                    Ok(Cmd::Stop) | Err(mpsc::TryRecvError::Disconnected) => return,
                    Ok(c) => self.on_cmd(c),
                    Err(mpsc::TryRecvError::Empty) => break,
                }
            }
            let t = now();
            // Connect when there is something to connect with.
            if self.conn.is_none() && self.token.is_some() && !self.token_bad && !self.edges.is_empty() && t >= self.next_attempt {
                self.connect();
            }
            self.timers();
            if self.roam_due.is_some_and(|t| now() >= t) {
                self.roam_due = None;
                self.roam();
            }
            self.drive_paths();
            self.poll_once();
        }
    }

    fn on_cmd(&mut self, c: Cmd) {
        match c {
            Cmd::Token(tok) => {
                let changed = self.token.as_deref() != Some(tok.as_str());
                self.token = Some(tok.clone());
                self.token_bad = false;
                if changed && self.conn.is_some() {
                    let _ = self.send_msg(&ClientMsg::Renew { token: tok });
                }
                self.next_attempt = self.next_attempt.min(now());
            }
            Cmd::Edges(e) => {
                let keep = self.conn.as_ref().is_some_and(|c| e.iter().any(|x| x.id == c.edge()));
                self.edges = e;
                if !keep && self.conn.is_some() {
                    self.drop_conn(Lost::Retry("edge left the map".into()));
                    self.next_attempt = now();
                }
            }
            Cmd::Identity { node, disco_secret } => {
                let mut pm = PathManager::new(node, disco_secret);
                pm.set_dormant_after(self.o.dormant_after);
                let t = now();
                pm.set_local(self.host.clone(), self.reflexive.into_iter().collect(), t);
                pm.set_peers(&self.specs, t);
                self.paths = Some(pm);
                self.direct.clear();
            }
            Cmd::Roam => self.roam(),
            Cmd::Active(peers) => {
                let t = now();
                for k in peers {
                    self.traffic.insert(k, t);
                }
            }
            Cmd::Local(host) => {
                self.host = host;
                if let Some(pm) = self.paths.as_mut() {
                    pm.set_local(self.host.clone(), self.reflexive.into_iter().collect(), now());
                }
            }
            Cmd::Peers(specs) => {
                if let Some(pm) = self.paths.as_mut() {
                    pm.set_peers(&specs, now());
                }
                let list: Vec<NodeKey> = specs.iter().map(|s| s.node_key).collect();
                self.direct.retain(|k, _| list.contains(k));
                self.traffic.retain(|k, _| list.contains(k));
                self.paced_active.retain(|k| list.contains(k));
                self.specs = specs;
                self.peers.retain(|k, _| list.contains(k));
                for k in list {
                    if self.peers.contains_key(&k) {
                        continue;
                    }
                    if let Ok(s) = UdpSocket::bind((IpAddr::from([127, 0, 0, 1]), 0)) {
                        let _ = s.set_nonblocking(true);
                        self.peers.insert(k, s);
                    }
                }
                let ports: HashMap<NodeKey, SocketAddr> = self.peers.iter().filter_map(|(k, s)| Some((*k, s.local_addr().ok()?))).collect();
                self.shared.lock().unwrap_or_else(|e| e.into_inner()).ports = ports;
            }
            Cmd::Stop => {}
        }
    }

    fn connect(&mut self) {
        let edge = self.edges[self.edge_idx % self.edges.len()].clone();
        let token = self.token.clone().unwrap_or_default();
        self.status(|s| s.connects += 1);
        let res = match self.connect_udp(&edge, &token) {
            Ok(c) => Ok(c),
            Err(Lost::Token(why)) => Err(Lost::Token(why)),
            Err(Lost::Retry(_) | Lost::Dead(_)) => self.connect_wss(&edge, &token),
        };
        match res {
            Ok(c) => {
                let kind = if matches!(c, Conn::Udp { .. }) { "udp" } else { "wss" };
                self.status(|s| {
                    s.transport = kind;
                    s.edge = Some(edge.id.clone());
                    s.last_error = None;
                });
                self.conn = Some(c);
                self.backoff = Duration::from_millis(500);
                self.last_tx = now();
                self.last_rx = now();
                self.pong_due = None;
                self.next_probe = now() + self.o.udp_retry;
                // A new stream (first one, or another edge): learn the reflexive address now.
                self.next_stun = now();
                self.flush_held();
            }
            Err(lost) => {
                self.edge_idx += 1;
                self.lost(lost);
            }
        }
    }

    fn lost(&mut self, lost: Lost) {
        let msg = match &lost {
            Lost::Token(w) => {
                self.token_bad = true;
                w.to_string()
            }
            Lost::Retry(w) => {
                self.next_attempt = now() + self.backoff;
                self.backoff = (self.backoff * 2).min(self.o.max_backoff);
                w.clone()
            }
            Lost::Dead(w) => {
                self.edge_idx += 1;
                self.next_attempt = now();
                w.clone()
            }
        };
        self.status(|s| {
            s.transport = "none";
            s.edge = None;
            s.last_error = Some(msg);
        });
    }

    fn drop_conn(&mut self, why: Lost) {
        if let Some(Conn::Wss { mut ws, .. }) = self.conn.take() {
            let _ = ws.close(None);
            let _ = ws.flush();
        }
        self.probe = None;
        // What went out on the lost stream is WireGuard's to retry, not ours (review M2).
        self.unanswered.clear();
        self.lost(why);
    }

    fn welcome_or(msg: Option<EdgeMsg>) -> Result<[u8; 8], Lost> {
        match msg {
            Some(EdgeMsg::Welcome { session, .. }) => Ok(session),
            Some(EdgeMsg::Error(ErrorCode::Revoked)) => Err(Lost::Token("revoked")),
            Some(EdgeMsg::Error(ErrorCode::Expired)) => Err(Lost::Token("token expired")),
            Some(EdgeMsg::Error(ErrorCode::AuthFailed)) => Err(Lost::Token("token refused")),
            Some(other) => Err(Lost::Retry(format!("unexpected answer {other:?}"))),
            None => Err(Lost::Retry("no answer".into())),
        }
    }

    fn udp_hello(&self, edge: &RelayEdge, token: &str) -> Result<UdpSocket, Lost> {
        let addr = self.resolve(&edge.host, edge.udp).ok_or_else(|| Lost::Retry(format!("resolve {}", edge.host)))?;
        let bind: SocketAddr = if addr.is_ipv4() { "0.0.0.0:0".parse().unwrap_or(addr) } else { "[::]:0".parse().unwrap_or(addr) };
        let sock = UdpSocket::bind(bind).map_err(|e| Lost::Retry(e.to_string()))?;
        sock.connect(addr).map_err(|e| Lost::Retry(e.to_string()))?;
        sock.send(&udp_wrap(&[0; 8], &ClientMsg::Hello { token: token.into() }.encode())).map_err(|e| Lost::Retry(e.to_string()))?;
        Ok(sock)
    }

    fn connect_udp(&mut self, edge: &RelayEdge, token: &str) -> Result<Conn, Lost> {
        let sock = self.udp_hello(edge, token)?;
        sock.set_read_timeout(Some(self.o.udp_wait)).map_err(|e| Lost::Retry(e.to_string()))?;
        let deadline = now() + self.o.udp_wait;
        let mut buf = vec![0u8; 2048];
        while now() < deadline {
            let n = match sock.recv(&mut buf) {
                Ok(n) => n,
                Err(_) => break,
            };
            let Some((_, body)) = udp_unwrap(&buf[..n]) else {
                continue;
            };
            let session = Self::welcome_or(EdgeMsg::decode(body).ok())?;
            sock.set_nonblocking(true).map_err(|e| Lost::Retry(e.to_string()))?;
            return Ok(Conn::Udp { sock, session, edge: edge.id.clone() });
        }
        Err(Lost::Retry("udp: no answer".into()))
    }

    fn connect_wss(&mut self, edge: &RelayEdge, token: &str) -> Result<Conn, Lost> {
        let addr = self.resolve(&edge.host, edge.tcp).ok_or_else(|| Lost::Retry(format!("resolve {}", edge.host)))?;
        let tcp = TcpStream::connect_timeout(&addr, self.o.connect_timeout).map_err(|e| Lost::Retry(format!("tcp: {e}")))?;
        let _ = tcp.set_nodelay(true);
        tcp.set_read_timeout(Some(self.o.connect_timeout)).map_err(|e| Lost::Retry(e.to_string()))?;
        tcp.set_write_timeout(Some(self.o.connect_timeout)).map_err(|e| Lost::Retry(e.to_string()))?;
        let name = ServerName::try_from(edge.host.clone()).map_err(|e| Lost::Retry(format!("name: {e}")))?;
        let tls = ClientConnection::new(self.o.tls.clone(), name).map_err(|e| Lost::Retry(format!("tls: {e}")))?;
        let stream = StreamOwned::new(tls, tcp);
        let mut cfg = WebSocketConfig::default();
        cfg.max_message_size = Some(70_000);
        cfg.max_frame_size = Some(70_000);
        let url = format!("wss://{}{RELAY_PATH}", edge.host);
        let (mut ws, _) = tungstenite::client::client_with_config(url.as_str(), stream, Some(cfg)).map_err(|e| Lost::Retry(format!("wss: {e}")))?;
        ws.send(Message::Binary(ClientMsg::Hello { token: token.into() }.encode().into())).map_err(|e| Lost::Retry(format!("wss: {e}")))?;
        let answer = loop {
            match ws.read() {
                Ok(Message::Binary(b)) => break EdgeMsg::decode(&b).ok(),
                Ok(Message::Close(_)) | Err(_) => break None,
                Ok(_) => continue,
            }
        };
        Self::welcome_or(answer)?;
        let tcp = &ws.get_ref().sock;
        tcp.set_read_timeout(None).map_err(|e| Lost::Retry(e.to_string()))?;
        tcp.set_write_timeout(None).map_err(|e| Lost::Retry(e.to_string()))?;
        tcp.set_nonblocking(true).map_err(|e| Lost::Retry(e.to_string()))?;
        Ok(Conn::Wss { ws: Box::new(ws), edge: edge.id.clone(), pending: false })
    }

    /// Send one message on the stream. A full socket drops the message (it is a datagram
    /// for WireGuard; it retransmits).
    fn send_msg(&mut self, m: &ClientMsg) -> Result<(), Lost> {
        let Some(conn) = self.conn.as_mut() else {
            return Ok(());
        };
        let r = match conn {
            Conn::Udp { sock, session, .. } => match sock.send(&udp_wrap(session, &m.encode())) {
                Ok(_) => Ok(()),
                Err(e) if e.kind() == ErrorKind::WouldBlock => Ok(()),
                Err(e) => Err(Lost::Dead(format!("udp send: {e}"))),
            },
            Conn::Wss { ws, pending, .. } => match ws.send(Message::Binary(m.encode().into())) {
                Ok(()) => Ok(()),
                Err(tungstenite::Error::Io(e)) if e.kind() == ErrorKind::WouldBlock => {
                    *pending = true;
                    Ok(())
                }
                Err(e) => Err(Lost::Dead(format!("wss send: {e}"))),
            },
        };
        if r.is_ok() {
            self.last_tx = now();
        }
        r
    }

    fn timers(&mut self) {
        let t = now();
        if let Some(due) = self.pong_due
            && t >= due
        {
            self.drop_conn(Lost::Dead("keepalive: no pong".into()));
            return;
        }
        let live_probe = self.busy(t) && t.duration_since(self.last_rx) >= LIVE_PROBE_AFTER;
        if self.conn.is_some() && self.pong_due.is_none() && (live_probe || t.duration_since(self.last_tx) >= self.o.keepalive) {
            if let Err(l) = self.send_msg(&ClientMsg::Ping([0; 8])) {
                self.drop_conn(l);
                return;
            }
            self.status(|s| s.pings += 1);
            self.pong_due = Some(t + if live_probe { LIVE_PONG } else { self.o.keepalive.min(Duration::from_secs(10)) });
        }
        // On 443, try UDP again now and then.
        if matches!(self.conn, Some(Conn::Wss { .. })) && self.probe.is_none() && t >= self.next_probe {
            self.next_probe = t + self.o.udp_retry;
            let edge = self.edges.iter().find(|e| Some(e.id.as_str()) == self.conn.as_ref().map(|c| c.edge())).cloned();
            if let (Some(edge), Some(token)) = (edge, self.token.clone())
                && let Ok(sock) = self.udp_hello(&edge, &token)
            {
                let _ = sock.set_nonblocking(true);
                self.probe = Some(Probe { sock, edge: edge.id, until: t + self.o.udp_wait });
            }
        }
        if self.probe.as_ref().is_some_and(|p| t >= p.until) {
            self.probe = None;
        }
        self.resend_initiations(t);
    }

    /// PF7: send each unanswered initiation once more after `INIT_RESEND` (stream up only).
    fn resend_initiations(&mut self, t: Instant) {
        self.unanswered.retain(|_, (at, _)| t.duration_since(*at) <= REKEY_TIMEOUT);
        if self.conn.is_none() {
            return;
        }
        let due: Vec<NodeKey> = self.unanswered.iter().filter(|(_, (at, _))| t >= *at + INIT_RESEND).map(|(k, _)| *k).collect();
        for k in due {
            let Some((_, payload)) = self.unanswered.remove(&k) else { continue };
            if !self.peers.contains_key(&k) {
                continue;
            }
            if let Err(l) = self.send_msg(&ClientMsg::Send { dst: k, payload }) {
                self.drop_conn(l);
                return;
            }
            self.status(|st| {
                st.sent += 1;
                st.init_resent += 1;
            });
        }
    }

    fn busy(&self, t: Instant) -> bool {
        self.last_data.is_some_and(|d| t.duration_since(d) < self.o.busy_for)
    }

    fn next_deadline(&mut self) -> Option<Instant> {
        let mut d: Vec<Instant> = vec![];
        if let Some(t) = self.roam_due {
            d.push(t);
        }
        if let Some(t) = self.paths.as_mut().and_then(|p| p.poll_timeout()) {
            d.push(t);
        }
        if self.raw.is_some() && self.conn.is_some() {
            d.push(self.next_stun);
        }
        if self.conn.is_some() {
            d.extend(self.unanswered.values().map(|(at, _)| *at + INIT_RESEND));
            d.push(self.pong_due.unwrap_or(self.last_tx + self.o.keepalive));
            if self.pong_due.is_none() && self.busy(now()) {
                d.push(self.last_rx + LIVE_PROBE_AFTER);
            }
            if matches!(self.conn, Some(Conn::Wss { .. })) {
                d.push(self.probe.as_ref().map(|p| p.until).unwrap_or(self.next_probe));
            }
        } else if self.token.is_some() && !self.token_bad && !self.edges.is_empty() {
            d.push(self.next_attempt);
        }
        d.into_iter().min()
    }

    fn poll_once(&mut self) {
        let timeout = self.next_deadline().map(|d| d.saturating_duration_since(now()));
        let ts = timeout.map(|t| Timespec { tv_sec: t.as_secs() as _, tv_nsec: t.subsec_nanos() as _ });
        let peer_keys: Vec<NodeKey> = self.peers.keys().copied().collect();
        let (conn_ready, wake_ready, probe_ready, peers_ready, raw_ready, net_ready) = {
            let mut fds: Vec<PollFd<'_>> = Vec::with_capacity(4 + self.peers.len());
            fds.push(PollFd::new(&self.wake, PollFlags::IN));
            let raw_slot = if let Some(r) = &self.raw {
                fds.push(PollFd::new(r, PollFlags::IN));
                true
            } else {
                false
            };
            let net_slot = if let Some(n) = &self.net {
                fds.push(PollFd::new(n, PollFlags::IN));
                true
            } else {
                false
            };
            let conn_slot = match &self.conn {
                Some(Conn::Udp { sock, .. }) => {
                    fds.push(PollFd::new(sock, PollFlags::IN));
                    true
                }
                Some(Conn::Wss { ws, pending, .. }) => {
                    let flags = if *pending { PollFlags::IN | PollFlags::OUT } else { PollFlags::IN };
                    fds.push(PollFd::from_borrowed_fd(ws.get_ref().sock.as_fd(), flags));
                    true
                }
                None => false,
            };
            let probe_slot = if let Some(p) = &self.probe {
                fds.push(PollFd::new(&p.sock, PollFlags::IN));
                true
            } else {
                false
            };
            for k in &peer_keys {
                if let Some(s) = self.peers.get(k) {
                    fds.push(PollFd::new(s, PollFlags::IN));
                }
            }
            if rustix::event::poll(&mut fds, ts.as_ref()).is_err() {
                return;
            }
            let ready = |f: &PollFd<'_>| !f.revents().is_empty();
            let mut i = 1;
            let raw_ready = raw_slot && {
                i += 1;
                ready(&fds[i - 1])
            };
            let net_ready = net_slot && {
                i += 1;
                ready(&fds[i - 1])
            };
            let conn_ready = conn_slot && {
                i += 1;
                ready(&fds[i - 1])
            };
            let probe_ready = probe_slot && {
                i += 1;
                ready(&fds[i - 1])
            };
            let peers_ready: Vec<NodeKey> = peer_keys.iter().enumerate().filter(|(j, _)| fds.get(i + j).is_some_and(ready)).map(|(_, k)| *k).collect();
            (conn_ready, ready(&fds[0]), probe_ready, peers_ready, raw_ready, net_ready)
        };
        self.status(|s| s.wakeups += 1);
        if wake_ready {
            let mut b = [0u8; 64];
            while matches!((&self.wake).read(&mut b), Ok(n) if n > 0) {}
        }
        if probe_ready {
            self.on_probe();
        }
        if conn_ready {
            self.on_conn_readable();
        }
        for k in peers_ready {
            self.on_peer_readable(&k);
        }
        if raw_ready {
            self.on_raw_readable();
        }
        if net_ready && self.net.as_ref().is_some_and(|n| n.drain()) && self.roam_due.is_none() {
            self.roam_due = Some(now() + ROAM_SETTLE);
        }
    }

    /// The underlay changed (§6.2 roaming): drop the candidates, re-STUN, move the relay
    /// stream to the new interface, re-probe every peer (call-me-maybe goes out with the new
    /// candidates as soon as the service passes them), and ask the service for them.
    fn roam(&mut self) {
        self.status(|s| {
            s.roams += 1;
            s.reflexive = None;
        });
        self.reflexive = None;
        self.next_stun = now();
        if self.conn.is_some() {
            self.drop_conn(Lost::Retry("roamed".into()));
            self.backoff = Duration::from_millis(500);
            self.next_attempt = now();
        }
        if let Some(pm) = self.paths.as_mut() {
            pm.roamed(now());
        }
        if let Some(tx) = &self.o.roam_events {
            let _ = tx.send(());
        }
    }

    /// Run the path manager: its timers, then everything it wants sent or applied.
    fn drive_paths(&mut self) {
        let t = now();
        // The STUN-reflexive address, from the home edge, out of WireGuard's port.
        if self.raw.is_some() && t >= self.next_stun {
            // No stream yet (just started, or between edges): with edges to reach, try again
            // shortly, not in a minute. A node that waited stun_every for its first reflexive
            // address advertised only its host addresses, so peers behind NAT stayed relayed
            // (acceptance run 2026-12-13: no reflexive hint from any node).
            self.next_stun = t + if self.edges.is_empty() { self.o.stun_every } else { STUN_RETRY };
            let edge = self.conn.as_ref().and_then(|c| self.edges.iter().find(|e| e.id == c.edge())).cloned();
            if let Some(addr) = edge.and_then(|e| self.resolve(&e.host, e.udp)) {
                let mut txn = [0u8; 12];
                let _ = getrandom::fill(&mut txn);
                let mut req = vec![0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xA4, 0x42];
                req.extend_from_slice(&txn);
                if self.raw.as_ref().is_some_and(|r| r.send(addr, &req).is_ok()) {
                    self.stun_txn = Some(txn);
                    self.next_stun = t + self.o.stun_every;
                }
            }
        }
        let Some(pm) = self.paths.as_mut() else { return };
        // Pacing: 2 s checks while a peer has traffic, 60 s otherwise.
        self.traffic.retain(|_, at| t.duration_since(*at) < ACTIVE_FOR);
        for k in self.traffic.keys() {
            if self.paced_active.insert(*k) {
                pm.set_active(k, true, t);
            }
        }
        let traffic = &self.traffic;
        self.paced_active.retain(|k| {
            let keep = traffic.contains_key(k);
            if !keep {
                pm.set_active(k, false, t);
            }
            keep
        });
        let n = self.paced_active.len();
        self.status(|s| s.active_peers = n);
        let Some(pm) = self.paths.as_mut() else { return };
        if pm.poll_timeout().is_some_and(|d| d <= t) {
            pm.handle_timeout(t);
        }
        let mut outs = vec![];
        while let Some(o) = pm.poll_output(t) {
            outs.push(o);
        }
        for o in outs {
            match o {
                PathOut::Stun { to, bytes } => {
                    if let Some(r) = &self.raw {
                        let _ = r.send(to, &bytes);
                    }
                }
                PathOut::Disco { peer, bytes } => {
                    if self.conn.is_some()
                        && let Err(l) = self.send_msg(&ClientMsg::Send { dst: peer, payload: bytes })
                    {
                        self.drop_conn(l);
                    }
                }
                PathOut::Endpoint { peer, path } => {
                    match path {
                        Path::Direct(a) => self.direct.insert(peer, a),
                        Path::Relayed => self.direct.remove(&peer),
                    };
                    let n = self.direct.len();
                    self.status(|s| s.direct_peers = n);
                    if let Some(tx) = &self.o.path_events {
                        let _ = tx.send((peer, path));
                    }
                }
            }
        }
    }

    fn on_raw_readable(&mut self) {
        let mut buf = vec![0u8; 2048];
        loop {
            let Some(raw) = self.raw.as_ref() else { return };
            let (from, local, payload) = match raw.recv(&mut buf) {
                Ok(Some((f, l, p))) => (f, l, p.to_vec()),
                _ => return,
            };
            // Our own STUN to the edge: the reflexive address.
            if let Some(txn) = self.stun_txn
                && payload.len() >= 20
                && payload[8..20] == txn
            {
                if let Some(mapped) = crate::sharedsock::binding_reply_mapped(&payload, &txn) {
                    self.stun_txn = None;
                    let refl = Some((mapped, local));
                    if refl != self.reflexive {
                        self.reflexive = refl;
                        self.status(|s| s.reflexive = Some(mapped));
                        if let Some(pm) = self.paths.as_mut() {
                            pm.set_local(self.host.clone(), self.reflexive.into_iter().collect(), now());
                        }
                    }
                }
                continue;
            }
            if let Some(pm) = self.paths.as_mut() {
                pm.on_stun(&payload, from, local, now());
            }
        }
    }

    fn on_probe(&mut self) {
        let Some(p) = self.probe.take() else { return };
        let mut buf = [0u8; 256];
        let Ok(n) = p.sock.recv(&mut buf) else { return };
        let Some((_, body)) = udp_unwrap(&buf[..n]) else {
            return;
        };
        if let Ok(EdgeMsg::Welcome { session, .. }) = EdgeMsg::decode(body) {
            // UDP works again: move the stream (the edge replaces the 443 one).
            if let Some(Conn::Wss { mut ws, .. }) = self.conn.take() {
                let _ = ws.close(None);
                let _ = ws.flush();
            }
            self.conn = Some(Conn::Udp { sock: p.sock, session, edge: p.edge.clone() });
            self.pong_due = None;
            self.last_tx = now();
            self.last_rx = now();
            self.status(|s| {
                s.transport = "udp";
                s.edge = Some(p.edge);
            });
        }
    }

    fn on_conn_readable(&mut self) {
        let mut msgs = vec![];
        let mut lost = None;
        match self.conn.as_mut() {
            Some(Conn::Udp { sock, session, .. }) => {
                let mut buf = vec![0u8; 70_000];
                loop {
                    match sock.recv(&mut buf) {
                        Ok(n) => {
                            if let Some((sid, body)) = udp_unwrap(&buf[..n])
                                && sid == *session
                                && let Ok(m) = EdgeMsg::decode(body)
                            {
                                msgs.push(m);
                            }
                        }
                        Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                        // ICMP unreachable on a connected UDP socket: the edge is gone.
                        Err(e) => {
                            lost = Some(Lost::Dead(format!("udp: {e}")));
                            break;
                        }
                    }
                }
            }
            Some(Conn::Wss { ws, pending, .. }) => {
                if *pending {
                    match ws.flush() {
                        Ok(()) => *pending = false,
                        Err(tungstenite::Error::Io(e)) if e.kind() == ErrorKind::WouldBlock => {}
                        Err(e) => lost = Some(Lost::Dead(format!("wss: {e}"))),
                    }
                }
                while lost.is_none() {
                    match ws.read() {
                        Ok(Message::Binary(b)) => {
                            if let Ok(m) = EdgeMsg::decode(&b) {
                                msgs.push(m);
                            }
                        }
                        Ok(Message::Close(_)) => lost = Some(Lost::Dead("wss closed".into())),
                        Ok(_) => {}
                        Err(tungstenite::Error::Io(e)) if e.kind() == ErrorKind::WouldBlock => {
                            break;
                        }
                        Err(e) => lost = Some(Lost::Dead(format!("wss: {e}"))),
                    }
                }
            }
            None => return,
        }
        if !msgs.is_empty() {
            self.last_rx = now();
        }
        for m in msgs {
            match m {
                // A disco message (call-me-maybe) rides the relay; WireGuard never starts so.
                EdgeMsg::Recv { payload, .. } if crate::disco::is_disco(&payload) => {
                    if self.paths.as_mut().is_some_and(|pm| pm.on_disco(&payload, now())) {
                        self.status(|s| s.disco_rx += 1);
                    }
                }
                EdgeMsg::Recv { src, payload } => {
                    // Anything but the peer's own initiation answers ours (response, cookie, data).
                    if wg_type(&payload).is_some_and(|ty| ty != WG_INITIATION) {
                        self.unanswered.remove(&src);
                    }
                    if let Some(s) = self.peers.get(&src) {
                        let _ = s.send_to(&payload, self.o.wg_addr);
                        self.status(|st| st.received += 1);
                        if payload.len() != WG_KEEPALIVE_LEN {
                            self.traffic.insert(src, now());
                            self.last_data = Some(now());
                        }
                    }
                }
                EdgeMsg::Pong(_) => self.pong_due = None,
                EdgeMsg::Welcome { .. } => {}
                EdgeMsg::Error(code) => {
                    lost = Some(match code {
                        ErrorCode::Revoked => Lost::Token("revoked"),
                        ErrorCode::Expired => Lost::Token("token expired"),
                        ErrorCode::AuthFailed | ErrorCode::NotAuthenticated => Lost::Token("token refused"),
                        ErrorCode::Replaced => Lost::Retry("replaced by another stream".into()),
                        ErrorCode::RateLimited => Lost::Retry("rate limited".into()),
                    });
                }
            }
        }
        if let Some(l) = lost {
            self.drop_conn(l);
        }
    }

    /// The stream is up: send what WireGuard sent while it was not, if still fresh.
    fn flush_held(&mut self) {
        let t = now();
        while let Some((at, dst, payload)) = self.held.pop_front() {
            if t.duration_since(at) > HOLD_FOR || !self.peers.contains_key(&dst) {
                // Purged with the held copy: never resent later (review M2).
                if self.unanswered.get(&dst).is_some_and(|u| u.1 == payload) {
                    self.unanswered.remove(&dst);
                }
                continue;
            }
            if let Some(u) = self.unanswered.get_mut(&dst)
                && u.1 == payload
            {
                u.0 = t;
            }
            if let Err(l) = self.send_msg(&ClientMsg::Send { dst, payload }) {
                self.held.clear();
                self.drop_conn(l);
                return;
            }
            self.status(|st| st.sent += 1);
        }
    }

    fn on_peer_readable(&mut self, k: &NodeKey) {
        let mut buf = vec![0u8; 65_536];
        loop {
            let Some(s) = self.peers.get(k) else { return };
            match s.recv_from(&mut buf) {
                // Only WireGuard's own port may use the relay.
                Ok((n, from)) if from == self.o.wg_addr => {
                    if n == WG_INITIATION_LEN && wg_type(&buf[..n]) == Some(WG_INITIATION) {
                        self.unanswered.insert(*k, (now(), buf[..n].to_vec()));
                    }
                    if self.conn.is_some() {
                        let m = ClientMsg::Send { dst: *k, payload: buf[..n].to_vec() };
                        if let Err(l) = self.send_msg(&m) {
                            self.drop_conn(l);
                            return;
                        }
                        self.status(|st| st.sent += 1);
                    } else {
                        if self.held.len() >= HOLD_MAX {
                            self.held.pop_front();
                        }
                        self.held.push_back((now(), *k, buf[..n].to_vec()));
                    }
                    if n != WG_KEEPALIVE_LEN {
                        self.traffic.insert(*k, now());
                        self.last_data = Some(now());
                    }
                }
                Ok(_) => {}
                Err(_) => return,
            }
        }
    }
}
