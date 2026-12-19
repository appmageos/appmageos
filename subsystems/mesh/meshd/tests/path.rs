//! Start relayed, upgrade to direct (P2-AC4), over a simulated network
//! with NATs. Two `PathManager`s exchange STUN checks addressed by IP and `call-me-maybe`
//! through a "relay" that always delivers.
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::time::{Duration, Instant};

use appmage_meshd::disco::{self, disco_public};
use appmage_meshd::path::{Path, PathManager, PathOut, PeerSpec};

#[derive(Clone, Copy, PartialEq)]
enum Nat {
    /// Reachable at its host address.
    Open,
    /// Port-restricted cone: one public port per host port; inbound only from a destination
    /// it has sent to.
    Cone,
    /// A new public port per destination.
    Symmetric,
}

struct Node {
    pm: PathManager,
    key: [u8; 32],
    host: SocketAddr,
    nat: Nat,
    public_ip: std::net::IpAddr,
    /// (external port) → (internal, allowed remotes) for NATed nodes.
    sent_to: HashSet<SocketAddr>,
    sym_ports: HashMap<SocketAddr, u16>,
    paths: Vec<Path>,
}

impl Node {
    fn new(seed: u8, host: &str, nat: Nat, public_ip: &str) -> Self {
        let key = [seed; 32];
        let pm = PathManager::with_clock(key, [seed + 100; 32], Box::new(|| 1_797_156_000));
        Self {
            pm,
            key,
            host: host.parse().unwrap(),
            nat,
            public_ip: public_ip.parse().unwrap(),
            sent_to: HashSet::new(),
            sym_ports: HashMap::new(),
            paths: vec![],
        }
    }

    fn disco_pub(&self) -> [u8; 32] {
        disco_public(&[self.key[0] + 100; 32])
    }

    /// The source address the other side sees for a packet to `to`.
    fn source_for(&mut self, to: SocketAddr) -> SocketAddr {
        match self.nat {
            Nat::Open => self.host,
            Nat::Cone => SocketAddr::new(self.public_ip, 50_000),
            Nat::Symmetric => {
                let n = self.sym_ports.len() as u16;
                let p = *self.sym_ports.entry(to).or_insert(51_000 + n);
                SocketAddr::new(self.public_ip, p)
            }
        }
    }

    /// Whether a packet from `from` to `to` gets in, and at which local address.
    fn admits(&self, from: SocketAddr, to: SocketAddr) -> Option<SocketAddr> {
        match self.nat {
            Nat::Open => (to == self.host).then_some(self.host),
            Nat::Cone => (to == SocketAddr::new(self.public_ip, 50_000) && self.sent_to.contains(&from)).then_some(self.host),
            Nat::Symmetric => (to.ip() == self.public_ip && self.sym_ports.get(&from) == Some(&to.port()) && self.sent_to.contains(&from)).then_some(self.host),
        }
    }

    fn reflexive(&self) -> Vec<(SocketAddr, SocketAddr)> {
        match self.nat {
            Nat::Open => vec![],
            Nat::Cone => vec![(SocketAddr::new(self.public_ip, 50_000), self.host)],
            // What a STUN server saw: a port no peer will ever reach.
            Nat::Symmetric => vec![(SocketAddr::new(self.public_ip, 59_999), self.host)],
        }
    }
}

struct Net {
    nodes: [Node; 2],
    now: Instant,
    link_up: bool,
    disco_delivered: usize,
    stun_sent: usize,
}

impl Net {
    fn new(a: Node, b: Node) -> Self {
        let now = Instant::now();
        let mut n = Self { nodes: [a, b], now, link_up: true, disco_delivered: 0, stun_sent: 0 };
        for node in n.nodes.iter_mut() {
            let (host, refl) = (node.host, node.reflexive());
            node.pm.set_local(vec![host], refl, now);
        }
        for i in 0..2 {
            let other = &n.nodes[1 - i];
            let spec = PeerSpec { node_key: other.key, disco_key: other.disco_pub(), hints: vec![] };
            n.nodes[i].pm.set_peers(&[spec], now);
        }
        n
    }

    fn step(&mut self, dt: Duration) {
        self.now += dt;
        for i in 0..2 {
            if self.nodes[i].pm.poll_timeout().is_some_and(|t| t <= self.now) {
                self.nodes[i].pm.handle_timeout(self.now);
            }
        }
        for _ in 0..100 {
            let mut moved = false;
            for i in 0..2 {
                while let Some(o) = self.nodes[i].pm.poll_output(self.now) {
                    moved = true;
                    match o {
                        PathOut::Endpoint { path, .. } => self.nodes[i].paths.push(path),
                        PathOut::Disco { bytes, .. } => {
                            if self.nodes[1 - i].pm.on_disco(&bytes, self.now) {
                                self.disco_delivered += 1;
                            }
                        }
                        PathOut::Stun { to, bytes } => {
                            self.stun_sent += 1;
                            let from = self.nodes[i].source_for(to);
                            self.nodes[i].sent_to.insert(to);
                            if !self.link_up {
                                continue;
                            }
                            if let Some(local) = self.nodes[1 - i].admits(from, to) {
                                self.nodes[1 - i].pm.on_stun(&bytes, from, local, self.now);
                            }
                        }
                    }
                }
            }
            if !moved {
                break;
            }
        }
    }

    fn run_until(&mut self, limit: Duration, done: impl Fn(&Net) -> bool) -> Option<Duration> {
        let start = self.now;
        while self.now.duration_since(start) < limit {
            self.step(Duration::from_millis(20));
            if done(self) {
                return Some(self.now.duration_since(start));
            }
        }
        None
    }

    fn path(&self, i: usize) -> Option<Path> {
        self.nodes[i].pm.path(&self.nodes[1 - i].key)
    }
}

fn both_direct(n: &Net) -> bool {
    matches!(n.path(0), Some(Path::Direct(_))) && matches!(n.path(1), Some(Path::Direct(_)))
}

#[test]
fn peers_start_relayed_and_go_direct_on_a_lan() {
    let mut n = Net::new(Node::new(1, "192.168.1.10:41641", Nat::Open, "0.0.0.0"), Node::new(2, "192.168.1.20:41641", Nat::Open, "0.0.0.0"));
    assert_eq!(n.path(0), Some(Path::Relayed));
    n.step(Duration::ZERO);
    assert_eq!(n.nodes[0].paths.first(), Some(&Path::Relayed), "relayed is announced first");
    let t = n.run_until(Duration::from_secs(10), both_direct).expect("direct");
    eprintln!("LAN direct after {t:?}");
    assert!(t < Duration::from_secs(2));
    assert_eq!(n.path(0), Some(Path::Direct("192.168.1.20:41641".parse().unwrap())));
    assert_eq!(n.path(1), Some(Path::Direct("192.168.1.10:41641".parse().unwrap())));
    assert!(n.disco_delivered >= 2, "call-me-maybe both ways");
}

#[test]
fn two_cone_nats_punch_through_with_reflexive_candidates() {
    let mut n = Net::new(Node::new(1, "10.0.0.2:41641", Nat::Cone, "198.51.100.1"), Node::new(2, "10.9.0.2:41641", Nat::Cone, "203.0.113.7"));
    let t = n.run_until(Duration::from_secs(10), both_direct).expect("direct through two cone NATs");
    eprintln!("cone/cone direct after {t:?}");
    assert!(t < Duration::from_secs(5), "PF7-class upgrade: {t:?}");
    assert_eq!(n.path(0), Some(Path::Direct("203.0.113.7:50000".parse().unwrap())));
}

#[test]
fn symmetric_against_cone_stays_relayed() {
    let mut n = Net::new(Node::new(1, "10.0.0.2:41641", Nat::Symmetric, "198.51.100.1"), Node::new(2, "10.9.0.2:41641", Nat::Cone, "203.0.113.7"));
    // Port-restricted vs symmetric can't punch; traffic stays on the relay.
    assert_eq!(n.run_until(Duration::from_secs(15), both_direct), None);
    assert_eq!(n.path(0), Some(Path::Relayed));
    assert_eq!(n.path(1), Some(Path::Relayed));
    assert!(n.nodes[0].paths.iter().all(|p| *p == Path::Relayed));
}

#[test]
fn a_dead_direct_path_falls_back_to_the_relay_quickly_and_recovers() {
    let mut n = Net::new(Node::new(1, "192.168.1.10:41641", Nat::Open, "0.0.0.0"), Node::new(2, "192.168.1.20:41641", Nat::Open, "0.0.0.0"));
    n.run_until(Duration::from_secs(10), both_direct).expect("direct");
    // Traffic flows (the relay thread or the service says so): active pacing.
    let (k0, k1) = (n.nodes[0].key, n.nodes[1].key);
    n.nodes[0].pm.set_active(&k1, true, n.now);
    n.nodes[1].pm.set_active(&k0, true, n.now);
    // Settle into steady-state pacing, then cut the link.
    assert_eq!(n.run_until(Duration::from_secs(20), |n| !both_direct(n)), None, "a working path stays direct");
    n.link_up = false;
    let t = n.run_until(Duration::from_secs(30), |n| n.path(0) == Some(Path::Relayed) && n.path(1) == Some(Path::Relayed)).expect("back to relay");
    eprintln!("fallback to relay after {t:?}");
    // At most one check interval to notice, plus 2 × RTT + 500 ms.
    assert!(t <= appmage_meshd::path::ACTIVE_EVERY + Duration::from_millis(800), "{t:?}");
    n.link_up = true;
    n.run_until(Duration::from_secs(30), both_direct).expect("direct again when the path heals");
}

#[test]
fn an_idle_peer_is_checked_once_a_minute_an_active_one_every_5_s() {
    let mut n = Net::new(Node::new(1, "192.168.1.10:41641", Nat::Open, "0.0.0.0"), Node::new(2, "192.168.1.20:41641", Nat::Open, "0.0.0.0"));
    n.run_until(Duration::from_secs(10), both_direct).expect("direct");
    let count = |n: &mut Net, secs: u64| {
        let before = n.stun_sent;
        n.run_until(Duration::from_secs(secs), |_| false);
        n.stun_sent - before
    };
    // A new peer is idle until traffic says otherwise (PF9: no 5 s checks for every peer).
    n.run_until(Duration::from_secs(70), |_| false);
    let fresh = count(&mut n, 120);
    let (k0, k1) = (n.nodes[0].key, n.nodes[1].key);
    n.nodes[0].pm.set_active(&k1, true, n.now);
    n.nodes[1].pm.set_active(&k0, true, n.now);
    n.run_until(Duration::from_secs(10), |_| false);
    let active = count(&mut n, 60);
    n.nodes[0].pm.set_active(&k1, false, n.now);
    n.nodes[1].pm.set_active(&k0, false, n.now);
    n.run_until(Duration::from_secs(70), |_| false);
    let idle = count(&mut n, 120);
    eprintln!("checks+answers: fresh {fresh}/120 s, active {active}/60 s, idle {idle}/120 s");
    assert!(fresh <= 2 * 2 * 2 + 2, "fresh {fresh}");
    assert!((60 / 5 * 2..=60 / 5 * 2 * 2 + 4).contains(&active), "active {active}");
    assert!(idle <= 2 * 2 * 2 + 2, "idle {idle}");
    assert!(both_direct(&n), "idle pacing keeps the path");
}

#[test]
fn call_me_maybe_only_from_map_peers_and_never_twice() {
    let mut a = Node::new(1, "192.168.1.10:41641", Nat::Open, "0.0.0.0");
    let b = Node::new(2, "192.168.1.20:41641", Nat::Open, "0.0.0.0");
    let now = Instant::now();
    a.pm.set_peers(&[PeerSpec { node_key: b.key, disco_key: b.disco_pub(), hints: vec![] }], now);
    let stranger = [9u8; 32];
    let cmm = disco::DiscoMsg::CallMeMaybe { candidates: vec!["192.168.1.99:41641".parse().unwrap()] };
    assert!(!a.pm.on_disco(&disco::seal(&stranger, &a.disco_pub(), 1_797_156_000, &cmm), now), "not in the map");
    let from_b = disco::seal(&[102; 32], &a.disco_pub(), 1_797_156_000, &cmm);
    assert!(a.pm.on_disco(&from_b, now));
    assert!(!a.pm.on_disco(&from_b, now), "replay");
    // A STUN check that names no peer's credentials is ignored.
    let junk = [0u8, 1, 0, 0, 0x21, 0x12, 0xA4, 0x42, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    assert!(!a.pm.on_stun(&junk, "192.168.1.99:41641".parse().unwrap(), a.host, now));
}

#[test]
fn a_peer_idle_for_5_minutes_stops_checks_and_traffic_or_its_peer_wakes_it() {
    let mut n = Net::new(Node::new(1, "192.168.1.10:41641", Nat::Open, "0.0.0.0"), Node::new(2, "192.168.1.20:41641", Nat::Open, "0.0.0.0"));
    n.run_until(Duration::from_secs(10), both_direct).expect("direct");
    let (k0, k1) = (n.nodes[0].key, n.nodes[1].key);
    // No traffic: after DORMANT_AFTER both stop, and nothing is sent at all.
    n.run_until(appmage_meshd::path::DORMANT_AFTER + Duration::from_secs(5), |_| false);
    assert!(n.nodes[0].pm.is_dormant(&k1) && n.nodes[1].pm.is_dormant(&k0));
    let before = n.stun_sent;
    n.run_until(Duration::from_secs(600), |_| false);
    assert_eq!(n.stun_sent, before, "a dormant peer costs nothing");
    assert!(both_direct(&n), "the kernel keeps the direct endpoint");
    let history = (n.nodes[0].paths.len(), n.nodes[1].paths.len());
    // Traffic on one side wakes it; its first check wakes the other.
    n.nodes[0].pm.set_active(&k1, true, n.now);
    n.run_until(Duration::from_secs(2), |_| false);
    assert_eq!((n.nodes[0].paths.len(), n.nodes[1].paths.len()), history, "a working path never left Direct while dormant or on waking");
    assert!(!n.nodes[0].pm.is_dormant(&k1) && !n.nodes[1].pm.is_dormant(&k0));
    assert!(n.stun_sent > before);
    assert!(both_direct(&n));
    // A dead path found on waking falls back to the relay quickly.
    n.nodes[0].pm.set_active(&k1, false, n.now);
    n.nodes[1].pm.set_active(&k0, false, n.now);
    n.run_until(appmage_meshd::path::DORMANT_AFTER + Duration::from_secs(5), |_| false);
    assert!(n.nodes[0].pm.is_dormant(&k1));
    n.link_up = false;
    n.nodes[0].pm.set_active(&k1, true, n.now);
    let t = n.run_until(Duration::from_secs(30), |n| n.path(0) == Some(Path::Relayed)).expect("relay");
    assert!(t <= appmage_meshd::path::ACTIVE_EVERY + Duration::from_millis(800), "{t:?}");
}

#[test]
fn a_call_me_maybe_wakes_a_dormant_peer() {
    let mut n = Net::new(Node::new(1, "192.168.1.10:41641", Nat::Open, "0.0.0.0"), Node::new(2, "192.168.1.20:41641", Nat::Open, "0.0.0.0"));
    n.run_until(Duration::from_secs(10), both_direct).expect("direct");
    let (k0, k1) = (n.nodes[0].key, n.nodes[1].key);
    n.run_until(appmage_meshd::path::DORMANT_AFTER + Duration::from_secs(5), |_| false);
    assert!(n.nodes[0].pm.is_dormant(&k1) && n.nodes[1].pm.is_dormant(&k0));
    // Node 2 roams (a new candidate): its call-me-maybe wakes node 1.
    let host = n.nodes[1].host;
    let now = n.now;
    n.nodes[1].pm.set_local(vec![host, "10.20.0.2:41641".parse().unwrap()], vec![], now);
    n.run_until(Duration::from_millis(100), |_| false);
    assert!(!n.nodes[0].pm.is_dormant(&k1), "woken by the peer's call-me-maybe");
}

/// PF11 (acceptance run 2026-12-13, two VMs on one LAN): when one side changes address, the
/// other must stop using the old one at once (relayed within 1 s) and go direct to the new one
/// within 2 s, whichever side roams. On the VMs the side that did not roam kept its old
/// nominated pair: about 6 s with no traffic, then 33 s before direct came back.
fn roam_one_side(roamer: usize) -> (Option<Duration>, Option<Duration>) {
    let mut n = Net::new(Node::new(1, "192.168.77.10:41641", Nat::Open, "0.0.0.0"), Node::new(2, "192.168.77.11:41641", Nat::Open, "0.0.0.0"));
    n.run_until(Duration::from_secs(10), both_direct).expect("direct");
    let (k0, k1) = (n.nodes[0].key, n.nodes[1].key);
    n.nodes[0].pm.set_active(&k1, true, n.now);
    n.nodes[1].pm.set_active(&k0, true, n.now);
    assert_eq!(n.run_until(Duration::from_secs(12), |n| !both_direct(n)), None, "steady direct");
    let old = n.nodes[roamer].host;
    let new: SocketAddr = SocketAddr::new(format!("192.168.77.{}", 20 + roamer).parse().unwrap(), 41641);
    // meshd on the roaming side: the netlink watcher fires, then the host list is read again.
    n.nodes[roamer].host = new;
    let now = n.now;
    n.nodes[roamer].pm.roamed(now);
    n.nodes[roamer].pm.set_local(vec![new], vec![], now);
    let other = 1 - roamer;
    let left_old = n.run_until(Duration::from_secs(40), |n| n.path(other) != Some(Path::Direct(old)));
    let start_offset = left_old.unwrap_or_default();
    let direct = n
        .run_until(Duration::from_secs(40), |n| n.path(other) == Some(Path::Direct(new)) && matches!(n.path(roamer), Some(Path::Direct(_))))
        .map(|t| t + start_offset);
    (direct, left_old)
}

#[test]
fn a_roam_on_either_side_leaves_the_old_address_at_once_and_goes_direct_within_2_s() {
    for roamer in [0, 1] {
        let (direct, left_old) = roam_one_side(roamer);
        eprintln!("roamer {roamer}: off the old address after {left_old:?}, direct to the new one after {direct:?}");
        let left = left_old.unwrap_or_else(|| panic!("roamer {roamer}: the other side never left the old address"));
        assert!(left <= Duration::from_secs(1), "roamer {roamer}: PF11 relayed within 1 s, took {left:?}");
        let t = direct.unwrap_or_else(|| panic!("roamer {roamer}: never direct to the new address"));
        assert!(t <= Duration::from_secs(2), "roamer {roamer}: PF11 direct back {t:?}");
    }
}
