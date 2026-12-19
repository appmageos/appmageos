//! The meshd service (spec §5.2, §5.3, §7.1-7.2): the node's identity, the pinned
//! enrolment, the map daemon and the enabled flag, and the answers to control and
//! status requests. Socket I/O and peer credentials are `server`'s job; this module
//! only sees a peer uid and request bytes, so every rule here is unit-testable.

use std::fs;
use std::io;
use std::path::PathBuf;

use serde_json::{Value, json};

use crate::apply::DataPlane;
use crate::control::{ControlRequest, RequestKind, authorize, decode_request};
use crate::daemon::{Daemon, MeshState};
use crate::enrolment::{EnrolOutcome, Enrolment};
use crate::identity::Identity;
use crate::map::{self, Tuple};

pub const DISABLED_FILE: &str = "disabled";
/// Node keys are rotated automatically at 60 days of a 90-day life (§11.4).
pub const ROTATE_AFTER_MS: i64 = 60 * 24 * 3600 * 1000;
/// A handshake newer than this means the path is up.
const HANDSHAKE_FRESH_MS: i64 = 180_000;

#[derive(Debug, Clone)]
pub struct Config {
    pub state_dir: PathBuf,
    /// The machine-agent's uid: the only sender of portal frames.
    pub agent_uid: u32,
    pub os_version: String,
    /// This computer's mesh name (identity::mesh_name of the hostname), sent with every register.
    pub name: Option<String>,
}

pub struct MeshService<P: DataPlane> {
    cfg: Config,
    identity: Identity,
    enrolment: Option<Enrolment>,
    daemon: Option<Daemon<P>>,
    /// The data plane until the first enrolment builds the daemon.
    idle_plane: Option<P>,
    enabled: bool,
    /// Frames for the portal, collected by the agent (`agent-poll`).
    outbox: Vec<Value>,
    /// Register at the next agent poll: after a leave (new identity, one poll after the notice),
    /// and after a start or a switch-on that booted from the last-known-good map, so the portal
    /// sends a fresh map without waiting for the agent's link to drop and come back.
    register_due: bool,
    /// Something new for the portal since the agent was last nudged (`take_nudge`).
    nudge_pending: bool,
    key_born_ms: i64,
    /// Endpoint hints for maps (kernel/addrs.rs) and when they were read.
    endpoints: Vec<String>,
    endpoints_at_ms: Option<i64>,
    /// Maps that came before the register result that pins the enrolment (the portal sends the
    /// result first, but a map from another path can overtake it): held briefly, applied once pinned.
    early_maps: Vec<(i64, Vec<u8>)>,
    /// The relay client (P2) and what it was last told: (edges, peers).
    relay: Option<Box<dyn crate::relay::RelaySink>>,
    relay_told: Option<(Vec<crate::relay::RelayEdge>, Vec<crate::path::PeerSpec>)>,
    /// The identity and host candidates the relay last got.
    relay_identity: Option<String>,
    relay_local: Option<Vec<std::net::SocketAddr>>,
    /// The path manager's decision per peer, re-applied after each map (a map's endpoint hints
    /// would otherwise move the kernel peer).
    paths: std::collections::HashMap<[u8; 32], crate::path::Path>,
    /// The map seq the paths were last re-applied after.
    paths_seq: Option<u64>,
    /// WireGuard rx+tx bytes per peer at the last tick (activity for path pacing).
    traffic_seen: std::collections::HashMap<String, u64>,
    /// Not enrolled yet: when the last register went out, and the wait before it goes again.
    /// A register the portal never answers (its mesh coordinator is off or failed to start) or
    /// refuses (no signer keys, the machine not projected yet) is sent again with backoff, so
    /// the machine doesn't sit in `enrolling` until the agent's link happens to drop.
    register_sent_ms: Option<i64>,
    register_retry_ms: i64,
    /// Why the enrolment hasn't completed (a refusal code or no answer), shown in the status.
    register_error: Option<String>,
}

/// How long a map that came before the enrolment is kept, and how many (the newest).
const EARLY_MAP_TTL_MS: i64 = 30_000;
const EARLY_MAP_MAX: usize = 4;

/// How often the hints are read again (an address change reaches peers within this plus one map).
const ENDPOINTS_REFRESH_MS: i64 = 10_000;

/// An unanswered or refused register goes again after this, doubling up to the max.
pub const REGISTER_RETRY_MIN_MS: i64 = 30_000;
pub const REGISTER_RETRY_MAX_MS: i64 = 300_000;
const REGISTER_NO_ANSWER: &str = "the portal did not answer the mesh register (its mesh coordinator may be off)";

fn reply_err(code: &str) -> Value {
    json!({ "ok": false, "code": code })
}

fn first_label(dns: &str) -> String {
    dns.split('.').next().unwrap_or_default().to_owned()
}

impl<P: DataPlane> MeshService<P> {
    /// Start: identity (created on first start), enrolment, then boot onto the LKG.
    pub fn start(cfg: Config, plane: P, now_ms: i64) -> io::Result<Self> {
        fs::create_dir_all(&cfg.state_dir)?;
        let (identity, _created) = Identity::load_or_create(&cfg.state_dir)?;
        let key_born_ms = fs::metadata(cfg.state_dir.join(crate::identity::IDENTITY_FILE))
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(now_ms);
        let enrolment = Enrolment::load(&cfg.state_dir)?;
        let enabled = !cfg.state_dir.join(DISABLED_FILE).exists();
        let mut svc = Self { cfg, identity, enrolment, daemon: None, idle_plane: Some(plane), enabled, outbox: Vec::new(), register_due: false, nudge_pending: false, key_born_ms, endpoints: Vec::new(), endpoints_at_ms: None, early_maps: Vec::new(), relay: None, relay_told: None, relay_identity: None, relay_local: None, paths: Default::default(), paths_seq: None, traffic_seen: Default::default(), register_sent_ms: None, register_retry_ms: REGISTER_RETRY_MIN_MS, register_error: None };
        if svc.enabled {
            // Enrolled: ask for a fresh map. Not yet: the first register (the agent's hello may
            // have come while meshd was off, and the next one only comes with a reconnect).
            if svc.enrolment.is_some() {
                svc.build_daemon(now_ms);
            }
            svc.register_due = true;
            svc.nudge_pending = true;
        }
        Ok(svc)
    }

    fn build_daemon(&mut self, now_ms: i64) {
        // Enrolment first: taking the plane when there is none would drop it for good.
        let Some(enrolment) = self.enrolment.as_ref() else { return };
        let Some(mut plane) = self.idle_plane.take() else { return };
        let verifier = match enrolment.verifier() {
            Ok(v) => v,
            Err(_) => {
                self.idle_plane = Some(plane);
                return;
            }
        };
        let up = plane.up(&self.identity.wireguard_private(), &enrolment.addresses);
        let mut d = Daemon::new(verifier, plane, self.cfg.state_dir.to_str().unwrap_or("."));
        match up {
            Ok(()) => {
                d.boot(now_ms);
            }
            Err(e) => {
                d.state = MeshState::Error;
                d.error = Some(format!("interface: {}", e.0));
            }
        }
        self.daemon = Some(d);
    }

    pub fn daemon(&self) -> Option<&Daemon<P>> {
        self.daemon.as_ref()
    }

    pub fn daemon_mut(&mut self) -> Option<&mut Daemon<P>> {
        self.daemon.as_mut()
    }

    pub fn identity(&self) -> &Identity {
        &self.identity
    }

    pub fn state(&self) -> &'static str {
        if !self.enabled {
            return "disabled";
        }
        match &self.daemon {
            None => "enrolling",
            Some(d) if d.map().is_none() && d.state != MeshState::Error => "enrolling",
            Some(d) => d.state.as_str(),
        }
    }

    /// Read the hints again when they are older than ENDPOINTS_REFRESH_MS (never while off).
    fn refresh_endpoints(&mut self, now_ms: i64) {
        if !self.enabled || self.endpoints_at_ms.is_some_and(|t| now_ms - t < ENDPOINTS_REFRESH_MS) {
            return;
        }
        let plane = match (self.daemon.as_mut(), self.idle_plane.as_mut()) {
            (Some(d), _) => d.plane_mut(),
            (None, Some(p)) => p,
            (None, None) => return,
        };
        self.endpoints = plane.local_endpoints();
        self.endpoints_at_ms = Some(now_ms);
    }

    /// The hints peers get through the portal (register, status → map): the host addresses and
    /// the STUN-reflexive address the relay thread learned. This is call-me-maybe's portal
    /// fallback (§6.2 flow step 2): a peer whose relay is down still learns where to probe.
    fn advertised(&self) -> Vec<String> {
        let mut out = self.endpoints.clone();
        if let Some(r) = self.relay.as_ref().and_then(|r| r.status().reflexive).map(|a| a.to_string())
            && !out.contains(&r)
        {
            out.push(r);
        }
        out
    }

    pub fn endpoints(&self) -> &[String] {
        &self.endpoints
    }

    fn status_frame(&self) -> Value {
        let (seq, pv) = self.daemon.as_ref().map(|d| (d.last_seq(), d.generation().policy_version)).unwrap_or((0, 0));
        let mut f = json!({ "type": "mesh-status", "state": self.state(), "lastSeq": seq, "policyVersion": pv });
        let advertised = self.advertised();
        if self.enabled && !advertised.is_empty() {
            f["endpoints"] = json!(advertised);
        }
        if let Some(e) = self.daemon.as_ref().and_then(|d| d.error.clone()).or_else(|| self.enrolment_error()) {
            f["error"] = e.chars().take(256).collect::<String>().into();
        }
        f
    }

    /// Why a switched-on, unenrolled machine is still `enrolling` (None once enrolled or off).
    fn enrolment_error(&self) -> Option<String> {
        if !self.enabled || self.enrolment.is_some() {
            return None;
        }
        self.register_error.clone()
    }

    /// One control-socket request from a peer with this uid (SO_PEERCRED).
    pub fn handle_control(&mut self, peer_uid: u32, input: &[u8], now_ms: i64) -> Value {
        let out = self.handle_control_inner(peer_uid, input, now_ms);
        self.sync_relay();
        out
    }

    /// meshd runs without a relay thread (its TLS or thread setup failed): nothing will
    /// decide paths, so WireGuard goes straight to each peer's first map hint, as before P2.
    pub fn relay_off(&mut self) {
        if let Some(d) = self.daemon.as_mut() {
            d.plane_mut().set_hint_endpoints(true);
            let peers: Vec<_> = d.generation().peers.values().cloned().collect();
            if !peers.is_empty() {
                let _ = d.plane_mut().widen(&peers);
            }
        } else if let Some(p) = self.idle_plane.as_mut() {
            p.set_hint_endpoints(true);
        }
    }

    /// Attach the relay client; it follows the map's relays and peers from now on.
    pub fn set_relay(&mut self, relay: Box<dyn crate::relay::RelaySink>) {
        self.relay = Some(relay);
        self.relay_told = None;
        self.relay_identity = None;
        self.relay_local = None;
        self.sync_relay();
    }

    /// Tell the relay the edges and peers of the applied map when they change. Nothing to
    /// relay while off, not enrolled or without a map (a disable tears the map down): an
    /// empty edge list closes the stream.
    fn sync_relay(&mut self) {
        let Some(relay) = self.relay.as_ref() else { return };
        // Identity (it changes with a rotation or a leave) and host candidates first.
        let node_key = self.identity.node_key();
        if self.relay_identity.as_deref() != Some(node_key.as_str())
            && let Some(k) = crate::relay::key32(&node_key)
        {
            relay.set_identity(k, self.identity.disco_secret());
            self.relay_identity = Some(node_key);
        }
        let local: Vec<std::net::SocketAddr> = if self.enabled { self.endpoints.iter().filter_map(|e| e.parse().ok()).collect() } else { vec![] };
        if self.relay_local.as_ref() != Some(&local) {
            relay.set_local(local.clone());
            self.relay_local = Some(local);
        }
        let (edges, peers) = match self.daemon.as_ref().and_then(|d| d.map()) {
            Some(m) if self.enabled => {
                let edges = m
                    .relays
                    .iter()
                    .filter_map(|r| Some(crate::relay::RelayEdge { id: r.id.clone(), host: r.host.clone(), tcp: u16::try_from(r.tcp).ok()?, udp: u16::try_from(r.udp).ok()? }))
                    .collect::<Vec<_>>();
                let peers = m
                    .peers
                    .iter()
                    .filter_map(|p| {
                        Some(crate::path::PeerSpec {
                            node_key: crate::relay::key32(&p.node_key)?,
                            disco_key: crate::relay::key32(&p.disco_key)?,
                            hints: p.endpoints.iter().filter_map(|e| e.parse().ok()).collect(),
                        })
                    })
                    .collect::<Vec<_>>();
                (edges, peers)
            }
            _ => (vec![], vec![]),
        };
        if self.relay_told.as_ref() != Some(&(edges.clone(), peers.clone())) {
            relay.set_edges(edges.clone());
            relay.set_peers(peers.clone());
            self.paths.retain(|k, _| peers.iter().any(|p| p.node_key == *k));
            self.relay_told = Some((edges, peers));
        }
        // Each applied map sets kernel endpoints to its hints: put the decided paths back.
        let seq = self.daemon.as_ref().map(|d| d.last_seq());
        if seq != self.paths_seq {
            self.paths_seq = seq;
            for (k, path) in self.paths.clone() {
                self.apply_path(k, path);
            }
        }
    }

    /// A path decision from the relay thread: point the WireGuard peer at the relay's loopback
    /// socket for it, or at the direct address.
    pub fn apply_path(&mut self, peer: [u8; 32], path: crate::path::Path) {
        use base64::Engine;
        let endpoint = match path {
            crate::path::Path::Direct(a) => Some(a),
            crate::path::Path::Relayed => self.relay.as_ref().and_then(|r| r.peer_endpoint(&peer)),
        };
        self.paths.insert(peer, path);
        let (Some(endpoint), Some(d)) = (endpoint, self.daemon.as_mut()) else { return };
        let key = base64::engine::general_purpose::STANDARD.encode(peer);
        if d.generation().peers.contains_key(&key) {
            let _ = d.plane_mut().set_endpoint(&key, endpoint);
        }
    }

    /// The relay thread saw the underlay change: read host addresses now (not at the next
    /// 10 s refresh) and pass them on; the next status carries them to the portal.
    pub fn on_roamed(&mut self, now_ms: i64) {
        self.endpoints_at_ms = None;
        self.refresh_endpoints(now_ms);
        self.sync_relay();
    }

    pub fn path_of(&self, peer: &[u8; 32]) -> Option<crate::path::Path> {
        self.paths.get(peer).copied()
    }

    /// The loopback endpoint the relay keeps for this peer (slice 3's path manager uses it).
    pub fn relay_endpoint(&self, node_key_b64: &str) -> Option<std::net::SocketAddr> {
        self.relay.as_ref()?.peer_endpoint(&crate::relay::key32(node_key_b64)?)
    }

    fn handle_control_inner(&mut self, peer_uid: u32, input: &[u8], now_ms: i64) -> Value {
        let req = match decode_request(input) {
            Ok(r) => r,
            Err(e) => return json!({ "ok": false, "code": "bad-request", "error": e.0 }),
        };
        if !authorize(peer_uid, self.cfg.agent_uid, req.kind()) {
            return reply_err(if req.kind() == RequestKind::Mutation { "mutation-needs-root" } else { "agent-only" });
        }
        match req {
            ControlRequest::AgentHello => {
                self.register_due = false; // the hello registers
                self.register_retry_ms = REGISTER_RETRY_MIN_MS; // a new link: back to the short wait
                self.note_register_sent(now_ms, false);
                self.endpoints_at_ms = None;
                self.refresh_endpoints(now_ms);
                json!({ "ok": true, "send": [self.identity.register_frame(&self.cfg.os_version, self.cfg.name.as_deref(), &self.advertised()), self.status_frame()] })
            }
            ControlRequest::AgentPoll => {
                self.refresh_endpoints(now_ms);
                self.retry_register_if_unanswered(now_ms);
                let mut send = std::mem::take(&mut self.outbox);
                // The leave notice goes alone; the portal handles each frame on its own, so a
                // register in the same batch could arrive before the old node is retired.
                if self.enabled && self.register_due && !send.iter().any(|f| f["type"] == "mesh-leave") {
                    self.register_due = false;
                    self.note_register_sent(now_ms, true);
                    send.push(self.identity.register_frame(&self.cfg.os_version, self.cfg.name.as_deref(), &self.advertised()));
                }
                send.push(self.status_frame());
                json!({ "ok": true, "send": send })
            }
            ControlRequest::RegisterResult(result) => self.on_register_result(&result, now_ms),
            ControlRequest::Frame(frame) => self.on_frame(frame, now_ms),
            ControlRequest::SetEnabled(on) => self.set_enabled(on, now_ms),
            ControlRequest::Leave => self.leave(now_ms),
            ControlRequest::RotateNow => self.rotate(now_ms),
        }
    }

    /// A register went out. While not enrolled, remember when, so an unanswered one goes again;
    /// a repeat (`backoff`) doubles the wait.
    fn note_register_sent(&mut self, now_ms: i64, backoff: bool) {
        if self.enrolment.is_some() {
            self.register_sent_ms = None;
            return;
        }
        if backoff && self.register_sent_ms.is_some() {
            self.register_retry_ms = (self.register_retry_ms * 2).min(REGISTER_RETRY_MAX_MS);
        }
        self.register_sent_ms = Some(now_ms);
    }

    /// Not enrolled and the last register has had no ok result for the retry wait: register again
    /// at this poll. With no answer at all, say so in the status (a refusal already did).
    fn retry_register_if_unanswered(&mut self, now_ms: i64) {
        if !self.enabled || self.enrolment.is_some() || self.register_due {
            return;
        }
        if self.register_sent_ms.is_some_and(|t| now_ms - t >= self.register_retry_ms) {
            if self.register_error.is_none() {
                self.register_error = Some(REGISTER_NO_ANSWER.into());
            }
            self.register_due = true;
        }
    }

    fn on_register_result(&mut self, result: &Value, now_ms: i64) -> Value {
        let outcome = Enrolment::on_result(&self.cfg.state_dir, self.enrolment.as_ref(), result);
        match &outcome {
            Ok(EnrolOutcome::Pinned(_) | EnrolOutcome::Unchanged) => {
                self.register_error = None;
                self.register_sent_ms = None;
                self.register_retry_ms = REGISTER_RETRY_MIN_MS;
            }
            Ok(EnrolOutcome::Refused(code)) => {
                // The portal's own code (unknown-machine, signer-unavailable, …) says more than ours.
                let portal = result.get("code").and_then(Value::as_str).filter(|c| !c.is_empty() && c.len() <= 64);
                self.register_error = Some(format!("register refused: {}", portal.unwrap_or(code)));
            }
            Err(_) => {}
        }
        match outcome {
            Ok(EnrolOutcome::Pinned(e)) => {
                self.enrolment = Some(e);
                self.register_due = false; // the portal has the register
                let mut send = Vec::new();
                if self.enabled {
                    self.build_daemon(now_ms);
                    let early = std::mem::take(&mut self.early_maps);
                    if let Some(d) = self.daemon.as_mut() {
                        for (_, bytes) in early.into_iter().filter(|(at, _)| now_ms - at <= EARLY_MAP_TTL_MS) {
                            send.push(d.on_map(&bytes, now_ms));
                        }
                    }
                }
                send.push(self.status_frame());
                json!({ "ok": true, "enrolment": "pinned", "send": send })
            }
            Ok(EnrolOutcome::Unchanged) => json!({ "ok": true, "enrolment": "unchanged" }),
            Ok(EnrolOutcome::Refused(code)) => reply_err(code),
            Err(e) => json!({ "ok": false, "code": "state-io", "error": e.to_string() }),
        }
    }

    fn on_frame(&mut self, frame: crate::control::InboundFrame, now_ms: i64) -> Value {
        use crate::control::InboundFrame;
        match frame {
            // A revocation is a signed map whose `revoked` lists the key (§11.3): same checks, same apply.
            InboundFrame::Map { envelope, .. } | InboundFrame::Revoke { envelope } => {
                if !self.enabled {
                    return reply_err("disabled");
                }
                let bytes = serde_json::to_vec(&envelope).unwrap_or_default();
                let Some(d) = self.daemon.as_mut() else {
                    // Not enrolled yet: the register result may still be on its way.
                    self.early_maps.retain(|(at, _)| now_ms - at <= EARLY_MAP_TTL_MS);
                    self.early_maps.push((now_ms, bytes));
                    let excess = self.early_maps.len().saturating_sub(EARLY_MAP_MAX);
                    self.early_maps.drain(..excess);
                    return json!({ "ok": true, "queued": true });
                };
                let ack = d.on_map(&bytes, now_ms);
                json!({ "ok": true, "send": [ack] })
            }
            // A relay token: opaque here, the edge checks it. Other scopes are for other parts.
            InboundFrame::EdgeToken { scope, token } => {
                if scope != "relay" {
                    return json!({ "ok": true, "ignored": scope });
                }
                if !self.enabled || self.daemon.is_none() {
                    return reply_err(if self.enabled { "not-enrolled" } else { "disabled" });
                }
                match self.relay.as_ref() {
                    Some(r) => {
                        r.set_token(token);
                        json!({ "ok": true })
                    }
                    None => reply_err("no-relay"),
                }
            }
            // Hole punching is the disco work (slice 3).
            InboundFrame::CallMeMaybe { .. } => json!({ "ok": true }),
        }
    }

    fn set_enabled(&mut self, on: bool, now_ms: i64) -> Value {
        let marker = self.cfg.state_dir.join(DISABLED_FILE);
        if on == self.enabled {
            return json!({ "ok": true, "state": self.state() });
        }
        if on {
            if let Err(e) = fs::remove_file(&marker)
                && e.kind() != io::ErrorKind::NotFound {
                    return json!({ "ok": false, "code": "state-io", "error": e.to_string() });
                }
            self.enabled = true;
            self.register_due = true;
            match self.daemon.as_mut() {
                Some(d) => {
                    let key = self.identity.wireguard_private();
                    let addrs = self.enrolment.as_ref().map(|e| e.addresses.clone()).unwrap_or_default();
                    if let Err(e) = d.plane_mut().up(&key, &addrs) {
                        d.state = MeshState::Error;
                        d.error = Some(format!("interface: {}", e.0));
                    } else {
                        d.reload(now_ms);
                    }
                }
                None => self.build_daemon(now_ms),
            }
        } else {
            if let Err(e) = crate::fsutil::write_atomic(&self.cfg.state_dir, DISABLED_FILE, b"1\n") {
                return json!({ "ok": false, "code": "state-io", "error": e.to_string() });
            }
            self.enabled = false;
            if let Some(d) = self.daemon.as_mut()
                && let Err(e) = d.teardown(false) {
                    return json!({ "ok": false, "code": "teardown-failed", "error": e });
                }
        }
        self.outbox.push(self.status_frame());
        self.nudge_pending = true;
        json!({ "ok": true, "state": self.state() })
    }

    fn leave(&mut self, now_ms: i64) -> Value {
        // Signed with the old identity before it is wiped; the agent forwards it at its next poll.
        let notice = match self.enrolment.is_some().then(|| self.identity.leave_frame(&map::iso_of_ms(now_ms))) {
            Some(Err(e)) => return json!({ "ok": false, "code": "state-io", "error": e.to_string() }),
            Some(Ok(f)) => Some(f),
            None => None,
        };
        if let Some(d) = self.daemon.as_mut()
            && let Err(e) = d.teardown(true) {
                return json!({ "ok": false, "code": "teardown-failed", "error": e });
            }
        let dir = self.cfg.state_dir.clone();
        let wiped = Enrolment::wipe(&dir).and_then(|_| match fs::remove_file(dir.join(crate::identity::IDENTITY_FILE)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        });
        if let Err(e) = wiped {
            return json!({ "ok": false, "code": "state-io", "error": e.to_string() });
        }
        // Fresh keys for a later join; the old ones never come back.
        match Identity::load_or_create(&dir) {
            Ok((id, _)) => self.identity = id,
            Err(e) => return json!({ "ok": false, "code": "state-io", "error": e.to_string() }),
        }
        self.enrolment = None;
        if let Some(d) = self.daemon.take() {
            self.idle_plane = Some(d.into_plane());
        }
        // Frames signed by the old identity (a pending rotate) are void now; only the notice goes.
        // Maps held for an enrolment that never came are void too.
        self.early_maps.clear();
        self.outbox.clear();
        self.outbox.extend(notice);
        // A new identity enrols from scratch: no wait or error carried over from the old one.
        self.register_sent_ms = None;
        self.register_retry_ms = REGISTER_RETRY_MIN_MS;
        self.register_error = None;
        self.register_due = true;
        self.nudge_pending = true;
        json!({ "ok": true, "state": self.state() })
    }

    fn rotate(&mut self, now_ms: i64) -> Value {
        if self.enrolment.is_none() {
            return reply_err("not-enrolled");
        }
        let frame = match self.identity.rotate(&map::iso_of_ms(now_ms)) {
            Ok(f) => f,
            Err(e) => return json!({ "ok": false, "code": "rotate-failed", "error": e.to_string() }),
        };
        if let Err(e) = self.identity.save(&self.cfg.state_dir) {
            return json!({ "ok": false, "code": "state-io", "error": e.to_string() });
        }
        self.key_born_ms = now_ms;
        // P1: the interface switches to the new key when the frame is queued; peers learn it
        // from the next map (one handshake of loss). See the spec's P1 implementation notes.
        if let Some(d) = self.daemon.as_mut() {
            let addrs = self.enrolment.as_ref().map(|e| e.addresses.clone()).unwrap_or_default();
            let _ = d.plane_mut().up(&self.identity.wireguard_private(), &addrs);
        }
        self.outbox.push(frame);
        self.nudge_pending = true;
        json!({ "ok": true, "nodeKey": self.identity.node_key() })
    }

    /// Periodic work: automatic key rotation at 60 days.
    /// True once each time meshd queued something for the portal (a leave notice, a rotate, a
    /// status change, a register after a start): the server then nudges the agent to poll now
    /// instead of at its next 15 s poll. An agent poll itself never asks for a nudge.
    pub fn take_nudge(&mut self) -> bool {
        std::mem::take(&mut self.nudge_pending) && (!self.outbox.is_empty() || (self.enabled && self.register_due))
    }

    pub fn tick(&mut self, now_ms: i64) {
        if self.enabled && self.enrolment.is_some() && now_ms - self.key_born_ms >= ROTATE_AFTER_MS {
            let _ = self.rotate(now_ms);
        }
        self.sync_relay();
        self.report_activity();
    }

    /// Peers WireGuard moved real traffic with since the last tick (more than keepalives):
    /// the relay thread checks their paths every 5 s instead of every 60 s (§6.2).
    fn report_activity(&mut self) {
        const KEEPALIVES_ONLY: u64 = 128;
        let (Some(relay), Some(d)) = (self.relay.as_ref(), self.daemon.as_mut()) else { return };
        let Ok(stats) = d.plane_mut().peer_stats() else { return };
        let mut active = vec![];
        for s in &stats {
            let total = s.rx_bytes + s.tx_bytes;
            let before = self.traffic_seen.insert(s.node_key.clone(), total);
            if before.is_some_and(|b| total.saturating_sub(b) > KEEPALIVES_ONLY)
                && let Some(k) = crate::relay::key32(&s.node_key)
            {
                active.push(k);
            }
        }
        self.traffic_seen.retain(|k, _| stats.iter().any(|s| &s.node_key == k));
        if !active.is_empty() {
            relay.set_active(active);
        }
    }

    /// One status-socket request (read only; no uid check beyond the socket's group).
    pub fn handle_status(&mut self, input: &[u8], now_ms: i64) -> Value {
        let Ok(req) = serde_json::from_slice::<Value>(input) else { return reply_err("bad-request") };
        match req.get("op").and_then(Value::as_str) {
            Some("status") => self.status_json(),
            Some("peers") => json!({ "ok": true, "peers": self.peers_json(now_ms) }),
            Some("path") => {
                let id = req.get("nodeId").and_then(Value::as_str).unwrap_or_default();
                match self.peers_json(now_ms).into_iter().find(|p| p["nodeId"] == id) {
                    Some(p) => json!({ "ok": true, "nodeId": id, "name": p["name"], "path": p["path"], "endpoint": p["endpoint"],
                        "lastHandshakeMs": p["lastHandshakeMs"], "rxBytes": p["rxBytes"], "txBytes": p["txBytes"] }),
                    None => reply_err("no-such-peer"),
                }
            }
            Some("has-tuple") => {
                let s = |k: &str| req.get(k).and_then(Value::as_str).unwrap_or_default().to_owned();
                let t = Tuple { src: s("src"), proto: s("proto"), ports: s("ports") };
                match self.daemon.as_ref() {
                    Some(d) => json!({ "ok": true, "present": d.generation().inbound.contains(&t), "seq": d.generation().seq }),
                    None => reply_err("not-enrolled"),
                }
            }
            _ => reply_err("unknown-op"),
        }
    }

    fn status_json(&self) -> Value {
        let mut out = json!({ "ok": true, "state": self.state(), "enrolled": self.enrolment.is_some(), "nodeKey": self.identity.node_key() });
        if let Some(e) = &self.enrolment {
            out["nodeId"] = e.node_id.clone().into();
            out["addresses"] = json!(e.addresses);
        } else if let Some(err) = self.enrolment_error() {
            out["error"] = err.into();
        }
        if let Some(d) = &self.daemon {
            out["seq"] = d.last_seq().into();
            out["policyVersion"] = d.generation().policy_version.into();
            out["peerCount"] = d.generation().peers.len().into();
            out["onLastKnownGood"] = d.on_lkg.into();
            if let Some(err) = &d.error {
                out["error"] = err.clone().into();
            }
            if let Some(m) = d.map() {
                out["dnsName"] = m.self_.dns_name.clone().into();
                out["name"] = first_label(&m.self_.dns_name).into();
            }
        }
        if let Some(r) = &self.relay {
            let st = r.status();
            out["relay"] = json!({ "transport": st.transport, "edge": st.edge, "sent": st.sent, "received": st.received, "error": st.last_error,
                "reflexive": st.reflexive.map(|a| a.to_string()), "discoOff": st.disco_off, "directPeers": st.direct_peers });
        }
        out
    }

    fn peers_json(&mut self, now_ms: i64) -> Vec<Value> {
        let Some(d) = self.daemon.as_mut() else { return Vec::new() };
        let stats = d.plane_mut().peer_stats().unwrap_or_default();
        let Some(m) = d.map() else { return Vec::new() };
        let configured = &d.generation().peers;
        m.peers
            .iter()
            .filter(|p| configured.contains_key(&p.node_key))
            .map(|p| {
                let st = stats.iter().find(|s| s.node_key == p.node_key);
                let fresh = st.and_then(|s| s.last_handshake_ms).is_some_and(|t| now_ms - t < HANDSHAKE_FRESH_MS);
                // The path manager knows (P2); without a relay, judge from the handshake (P1).
                let decided = crate::relay::key32(&p.node_key).and_then(|k| self.paths.get(&k));
                let path = match (decided, fresh, st.and_then(|s| s.endpoint.as_ref())) {
                    (Some(crate::path::Path::Direct(_)), _, _) => "direct",
                    (Some(crate::path::Path::Relayed), _, _) => "relayed",
                    (None, true, Some(_)) => "direct",
                    _ if p.home_relay.is_some() => "relayed",
                    _ => "none",
                };
                json!({
                    "nodeId": p.node_id, "name": first_label(&p.dns_name), "dnsName": p.dns_name, "addresses": p.addresses,
                    "shared": p.tenant_id != m.tenant_id, "path": path,
                    "endpoint": st.and_then(|s| s.endpoint.clone()), "lastHandshakeMs": st.and_then(|s| s.last_handshake_ms),
                    "rxBytes": st.map(|s| s.rx_bytes).unwrap_or(0), "txBytes": st.map(|s| s.tx_bytes).unwrap_or(0)
                })
            })
            .collect()
    }
}
