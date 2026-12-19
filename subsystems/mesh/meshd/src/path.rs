//! Path manager (spec §6.2): start relayed, upgrade to direct.
//!
//! Sans-IO, like the `is` agents it drives, so it runs inside the relay thread's poll loop
//! and in tests over a simulated network. One `IceAgent` per peer, keyed by WireGuard node
//! key; the ICE credentials come from the two disco keys (`disco::ice_creds`). The smaller
//! node key is the controlling side.
//!
//! - Every peer starts `Relayed` (the relay's loopback endpoint).
//! - Local candidates (interface addresses on WireGuard's port, and the STUN-reflexive
//!   address from the edge) and the peer's candidates (map hints, `call-me-maybe`) feed
//!   the agent. Checks leave from WireGuard's port (`PathOut::Stun`).
//! - When a peer appears, or our candidates change, we send it `call-me-maybe` through the
//!   relay (`PathOut::Disco`); receiving one adds its candidates and answers with ours
//!   (at most once per `CMM_EVERY`), so both sides probe at the same time.
//! - A nominated pair makes the peer `Direct(addr)`; a disconnect drops it back to
//!   `Relayed` at once (`PathOut::Endpoint`).
//! - A peer with no traffic for `DORMANT_AFTER` (5 min) stops all checks (PF9; WireGuard's
//!   keepalive holds the NAT mapping). Traffic (`set_active(true)`), a call-me-maybe or an
//!   authenticated check from it wakes it.

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::time::{Duration, Instant};

use is::stun::{StunMessage, StunPacket};
use is::{Candidate, IceAgent, IceAgentEvent, IceConnectionState, Protocol};

use crate::disco::{self, DiscoMsg, Opener};

pub type NodeKey = [u8; 32];

/// How often `call-me-maybe` may go to one peer.
pub const CMM_EVERY: Duration = Duration::from_secs(5);
/// Check pacing on a working pair (§6.2): every 5 s while the peer is active, every 60 s
/// when idle. `is` checks a pair at least once per `max_rto`.
pub const ACTIVE_EVERY: Duration = Duration::from_secs(5);
pub const IDLE_EVERY: Duration = Duration::from_secs(60);
/// No traffic this long: no more checks until traffic or the peer wakes it (PF9).
pub const DORMANT_AFTER: Duration = Duration::from_secs(300);
/// RTT assumed before a pair has measured one.
const DEFAULT_RTT: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Path {
    Relayed,
    Direct(SocketAddr),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathOut {
    /// Send from WireGuard's port.
    Stun { to: SocketAddr, bytes: Vec<u8> },
    /// Send through the relay to this peer.
    Disco { peer: NodeKey, bytes: Vec<u8> },
    /// Set the peer's WireGuard endpoint.
    Endpoint { peer: NodeKey, path: Path },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerSpec {
    pub node_key: NodeKey,
    pub disco_key: [u8; 32],
    pub hints: Vec<SocketAddr>,
}

struct PeerPath {
    agent: IceAgent,
    disco_key: [u8; 32],
    local_ufrag: String,
    path: Path,
    /// The pair `is` last nominated (kept while the path is declared dead).
    nominated: Option<SocketAddr>,
    /// A check went out on the direct path: an answer must come by then (2 × RTT + 500 ms)
    /// or the peer falls back to the relay.
    answer_by: Option<Instant>,
    last_cmm: Option<Instant>,
    /// The candidates in the peer's last `call-me-maybe` (None until one arrives).
    peer_cands: Option<Vec<SocketAddr>>,
    remote: Vec<SocketAddr>,
    /// Idle (no traffic) since; None while active.
    idle_since: Option<Instant>,
    /// No checks at all until woken.
    dormant: bool,
}

pub struct PathManager {
    me: NodeKey,
    disco_secret: [u8; 32],
    opener: Opener,
    host: Vec<SocketAddr>,
    reflexive: Vec<(SocketAddr, SocketAddr)>,
    peers: HashMap<NodeKey, PeerPath>,
    out: VecDeque<PathOut>,
    /// Input changed an agent: tick at this time even if no agent asked to.
    kick: Option<Instant>,
    clock_s: Box<dyn Fn() -> u64 + Send>,
    dormant_after: Duration,
}

fn unix_s() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

impl PathManager {
    pub fn new(me: NodeKey, disco_secret: [u8; 32]) -> Self {
        Self::with_clock(me, disco_secret, Box::new(unix_s))
    }

    pub fn with_clock(me: NodeKey, disco_secret: [u8; 32], clock_s: Box<dyn Fn() -> u64 + Send>) -> Self {
        Self {
            me,
            disco_secret,
            opener: Opener::new(disco_secret),
            host: vec![],
            reflexive: vec![],
            peers: HashMap::new(),
            out: VecDeque::new(),
            kick: None,
            clock_s,
            dormant_after: DORMANT_AFTER,
        }
    }

    /// Tests and benches: a shorter dormancy delay.
    pub fn set_dormant_after(&mut self, d: Duration) {
        self.dormant_after = d;
    }

    /// Whether a peer has stopped checks (no traffic for `DORMANT_AFTER`).
    pub fn is_dormant(&self, peer: &NodeKey) -> bool {
        self.peers.get(peer).is_some_and(|p| p.dormant)
    }

    fn wake(&mut self, peer: &NodeKey, now: Instant) {
        if let Some(p) = self.peers.get_mut(peer)
            && p.dormant
        {
            p.dormant = false;
            p.idle_since = Some(now);
            self.kick = Some(now);
        }
    }

    pub fn path(&self, peer: &NodeKey) -> Option<Path> {
        self.peers.get(peer).map(|p| p.path)
    }

    fn candidates(&self) -> Vec<SocketAddr> {
        let mut c: Vec<SocketAddr> = self.host.clone();
        c.extend(self.reflexive.iter().map(|(a, _)| *a));
        c.dedup();
        c
    }

    fn add_locals(&self, agent: &mut IceAgent) {
        for h in &self.host {
            if let Ok(c) = Candidate::host(*h, "udp") {
                agent.add_local_candidate(c);
            }
        }
        for (addr, base) in &self.reflexive {
            if let Ok(c) = Candidate::server_reflexive(*addr, *base, "udp") {
                agent.add_local_candidate(c);
            }
        }
    }

    fn new_agent(&self, spec: &PeerSpec) -> (IceAgent, String) {
        let (mine, theirs) = disco::ice_creds(&self.disco_secret, &spec.disco_key);
        let ufrag = mine.ufrag.clone();
        let mut a = IceAgent::new(mine);
        a.set_remote_credentials(theirs);
        a.set_controlling(self.me < spec.node_key);
        a.set_initial_stun_rto(Duration::from_millis(250));
        // Idle pacing until traffic says otherwise (set_active); first checks are fast anyway.
        a.set_max_stun_rto(IDLE_EVERY);
        // Enough doublings from 250 ms that steady checks are paced by max_rto alone.
        a.set_max_stun_retransmits(9);
        self.add_locals(&mut a);
        (a, ufrag)
    }

    /// The map's peers. New ones start relayed and are sent `call-me-maybe`.
    pub fn set_peers(&mut self, specs: &[PeerSpec], now: Instant) {
        self.opener.set_peers(specs.iter().map(|s| s.disco_key));
        self.peers.retain(|k, p| specs.iter().any(|s| s.node_key == *k && s.disco_key == p.disco_key));
        for s in specs {
            if s.node_key == self.me {
                continue;
            }
            if !self.peers.contains_key(&s.node_key) {
                let (agent, local_ufrag) = self.new_agent(s);
                self.peers.insert(
                    s.node_key,
                    PeerPath {
                        agent,
                        disco_key: s.disco_key,
                        local_ufrag,
                        path: Path::Relayed,
                        nominated: None,
                        answer_by: None,
                        last_cmm: None,
                        peer_cands: None,
                        remote: vec![],
                        idle_since: Some(now),
                        dormant: false,
                    },
                );
                self.out.push_back(PathOut::Endpoint { peer: s.node_key, path: Path::Relayed });
                self.send_cmm(&s.node_key, now, true);
                self.kick = Some(now);
            }
            self.add_remote(&s.node_key, &s.hints);
        }
    }

    fn add_remote(&mut self, peer: &NodeKey, addrs: &[SocketAddr]) {
        let Some(p) = self.peers.get_mut(peer) else {
            return;
        };
        for a in addrs {
            if p.remote.contains(a) {
                continue;
            }
            if let Ok(c) = Candidate::host(*a, "udp") {
                p.remote.push(*a);
                p.agent.add_remote_candidate(c);
                self.kick = Some(Instant::now());
            }
        }
    }

    /// Our candidates: interface addresses on WireGuard's port, and STUN-reflexive
    /// `(address, base)` pairs. A change re-announces them to every peer.
    pub fn set_local(&mut self, host: Vec<SocketAddr>, reflexive: Vec<(SocketAddr, SocketAddr)>, now: Instant) {
        if host == self.host && reflexive == self.reflexive {
            return;
        }
        self.host = host;
        self.reflexive = reflexive;
        // A fresh agent per peer on the new candidates (same derived credentials, the peer's
        // known candidates again): `is` does not re-nominate after its nominated local
        // candidate is invalidated, which a roam does to it.
        let keys: Vec<NodeKey> = self.peers.keys().copied().collect();
        for k in keys {
            self.rebuild(&k, now);
            self.send_cmm(&k, now, true);
        }
    }

    /// A fresh agent for one peer on our current candidates and its known ones (same derived
    /// credentials, so the peer's agent carries on).
    fn rebuild(&mut self, k: &NodeKey, now: Instant) {
        let Some((disco_key, remote)) = self.peers.get(k).map(|p| (p.disco_key, p.remote.clone())) else {
            return;
        };
        let (mut agent, _) = self.new_agent(&PeerSpec { node_key: *k, disco_key, hints: vec![] });
        for a in &remote {
            if let Ok(c) = Candidate::host(*a, "udp") {
                agent.add_remote_candidate(c);
            }
        }
        let p = self.peers.get_mut(k).expect("peer");
        agent.set_max_stun_rto(if p.idle_since.is_none() { ACTIVE_EVERY } else { IDLE_EVERY });
        p.agent = agent;
        p.nominated = None;
        p.answer_by = None;
        self.kick = Some(now);
    }

    /// The underlay changed: forget the reflexive candidates (a re-STUN brings them back),
    /// rebuild every agent on the current host list, wake every peer and send each our
    /// candidates. A direct path that no longer works falls back on its first missed check.
    pub fn roamed(&mut self, now: Instant) {
        let host = std::mem::take(&mut self.host);
        self.reflexive.clear();
        let keys: Vec<NodeKey> = self.peers.keys().copied().collect();
        for k in &keys {
            self.wake(k, now);
        }
        self.host = vec![];
        self.set_local(host, vec![], now);
    }

    fn send_cmm(&mut self, peer: &NodeKey, now: Instant, force: bool) {
        let candidates = self.candidates();
        let now_s = (self.clock_s)();
        let Some(p) = self.peers.get_mut(peer) else {
            return;
        };
        if !force && p.last_cmm.is_some_and(|t| now.duration_since(t) < CMM_EVERY) {
            return;
        }
        if candidates.is_empty() {
            return;
        }
        p.last_cmm = Some(now);
        let bytes = disco::seal(&self.disco_secret, &p.disco_key, now_s, &DiscoMsg::CallMeMaybe { candidates });
        self.out.push_back(PathOut::Disco { peer: *peer, bytes });
    }

    /// A disco packet from the relay (or the portal). Returns false if it was refused.
    pub fn on_disco(&mut self, packet: &[u8], now: Instant) -> bool {
        let now_s = (self.clock_s)();
        let Ok((sender, msg)) = self.opener.open(packet, now_s) else {
            return false;
        };
        let Some(peer) = self.peers.iter().find(|(_, p)| p.disco_key == sender).map(|(k, _)| *k) else {
            return false;
        };
        self.wake(&peer, now);
        match msg {
            DiscoMsg::CallMeMaybe { candidates } => {
                // The peer roamed: its candidates changed and no longer include the address our
                // direct path uses. `is` keeps a nominated pair until checks on it time out
                // (about 30 s at active pacing), so leave it now: relay at once, and a fresh
                // agent on the new candidates checks and nominates again (PF11).
                let roamed = self
                    .peers
                    .get(&peer)
                    .is_some_and(|p| p.peer_cands.as_ref().is_some_and(|prev| *prev != candidates) && p.nominated.is_some_and(|n| !candidates.contains(&n)));
                if let Some(p) = self.peers.get_mut(&peer) {
                    p.peer_cands = Some(candidates.clone());
                    if roamed {
                        let gone = p.nominated;
                        p.remote.retain(|a| Some(*a) != gone);
                    }
                }
                self.add_remote(&peer, &candidates);
                if roamed {
                    self.rebuild(&peer, now);
                    let p = self.peers.get_mut(&peer).expect("peer");
                    if p.path != Path::Relayed {
                        p.path = Path::Relayed;
                        self.out.push_back(PathOut::Endpoint { peer, path: Path::Relayed });
                    }
                }
                self.send_cmm(&peer, now, false);
            }
        }
        true
    }

    /// A STUN packet that reached WireGuard's port at `local` from `from`. Returns false if
    /// no peer's agent took it.
    pub fn on_stun(&mut self, bytes: &[u8], from: SocketAddr, local: SocketAddr, now: Instant) -> bool {
        let Ok(message) = StunMessage::parse(bytes) else {
            return false;
        };
        // A request names our ufrag for that peer first; a response matches a transaction.
        let target = match message.split_username() {
            Some((ours, _)) if message.is_binding_request() => self.peers.iter().find(|(_, p)| p.local_ufrag == ours).map(|(k, _)| *k),
            _ => self.peers.iter().find(|(_, p)| p.agent.accepts_message(&message)).map(|(k, _)| *k),
        };
        let Some(k) = target else { return false };
        let dormant = self.peers.get(&k).is_some_and(|p| p.dormant);
        let p = self.peers.get_mut(&k).expect("peer");
        let ok = p.agent.handle_packet(now, StunPacket { proto: Protocol::Udp, source: from, destination: local, message });
        if ok && dormant {
            self.wake(&k, now);
        }
        let p = self.peers.get_mut(&k).expect("peer");
        if ok {
            // Anything authenticated from the peer proves the path: back to direct if it was cut.
            p.answer_by = None;
            if let (Path::Relayed, Some(addr)) = (p.path, p.nominated)
                && addr == from
            {
                p.path = Path::Direct(addr);
                self.out.push_back(PathOut::Endpoint { peer: k, path: p.path });
            }
        }
        ok
    }

    /// Pace checks for an active peer (traffic in the last minute) or an idle one.
    pub fn set_active(&mut self, peer: &NodeKey, active: bool, now: Instant) {
        if active {
            self.wake(peer, now);
        }
        if let Some(p) = self.peers.get_mut(peer) {
            p.agent.set_max_stun_rto(if active { ACTIVE_EVERY } else { IDLE_EVERY });
            p.idle_since = if active { None } else { p.idle_since.or(Some(now)) };
        }
    }

    pub fn handle_timeout(&mut self, now: Instant) {
        self.kick = None;
        let dormant_after = self.dormant_after;
        for (k, p) in self.peers.iter_mut() {
            if !p.dormant && p.idle_since.is_some_and(|t| now.duration_since(t) >= dormant_after) {
                p.dormant = true;
                p.answer_by = None;
            }
            if p.dormant {
                continue;
            }
            p.agent.handle_timeout(now);
            // No answer on the direct path in time: relay at once (§6.2 roaming step 4).
            if p.answer_by.is_some_and(|t| now >= t) {
                p.answer_by = None;
                if matches!(p.path, Path::Direct(_)) {
                    p.path = Path::Relayed;
                    self.out.push_back(PathOut::Endpoint { peer: *k, path: Path::Relayed });
                }
            }
        }
        self.drain(now);
    }

    fn drain(&mut self, now: Instant) {
        for (k, p) in self.peers.iter_mut() {
            if p.dormant {
                while p.agent.poll_transmit().is_some() {}
                continue;
            }
            while let Some(t) = p.agent.poll_transmit() {
                let bytes: Vec<u8> = t.contents.into();
                if let Path::Direct(addr) = p.path
                    && addr == t.destination
                    && p.answer_by.is_none()
                    && StunMessage::parse(&bytes).is_ok_and(|m| m.is_binding_request())
                {
                    let rtt = p.agent.nominated_pair_rtt().unwrap_or(DEFAULT_RTT);
                    p.answer_by = Some(now + rtt * 2 + Duration::from_millis(500));
                }
                self.out.push_back(PathOut::Stun { to: t.destination, bytes });
            }
            while let Some(e) = p.agent.poll_event() {
                let next = match e {
                    IceAgentEvent::NominatedSend { destination, .. } => {
                        p.nominated = Some(destination);
                        Some(Path::Direct(destination))
                    }
                    IceAgentEvent::IceConnectionStateChange(IceConnectionState::Disconnected) => Some(Path::Relayed),
                    _ => None,
                };
                if let Some(path) = next
                    && path != p.path
                {
                    p.path = path;
                    self.out.push_back(PathOut::Endpoint { peer: *k, path });
                }
            }
        }
    }

    pub fn poll_timeout(&mut self) -> Option<Instant> {
        let dormant_after = self.dormant_after;
        let dormancy: Vec<Instant> = self.peers.values().filter(|p| !p.dormant).filter_map(|p| p.idle_since.map(|t| t + dormant_after)).collect();
        let timers: Vec<Instant> = self.peers.values_mut().filter(|p| !p.dormant).flat_map(|p| [p.agent.poll_timeout(), p.answer_by]).flatten().collect();
        timers.into_iter().chain(dormancy).chain(self.kick).min()
    }

    pub fn poll_output(&mut self, now: Instant) -> Option<PathOut> {
        if self.out.is_empty() {
            self.drain(now);
        }
        self.out.pop_front()
    }
}
