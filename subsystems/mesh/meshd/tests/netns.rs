//! Real-kernel checks of the netlink code, run only inside a throwaway unprivileged
//! network namespace (no root, nothing on the host's own network):
//!   unshare -rn target/debug/deps/netns-<hash> --ignored
//! It never creates a WireGuard link: a `dummy` link stands in for the rtnetlink path.
use std::net::IpAddr;
use std::process::Command;

use appmage_meshd::kernel::{ct, nl, rtnl, wg};

fn in_private_netns() -> bool {
    // A fresh namespace has only `lo`.
    std::fs::read_dir("/sys/class/net").map(|d| d.count() == 1).unwrap_or(false)
}

#[test]
#[ignore = "run under `unshare -rn`"]
fn netlink_against_the_real_kernel_in_a_private_netns() {
    assert!(in_private_netns(), "refusing to run outside a fresh network namespace");

    // Generic netlink request/response: the controller resolves itself.
    let mut g = nl::Socket::open(Some(rustix::net::netlink::GENERIC)).unwrap();
    let seq = g.next_seq();
    let replies = g.request(&wg::get_family_named(seq, "nlctrl")).unwrap();
    assert_eq!(replies.iter().find_map(|r| wg::parse_family(&r.payload)), Some(0x10));
    let seq = g.next_seq();
    let missing = g.request(&wg::get_family_named(seq, "nosuchfam")).unwrap_err();
    assert_eq!(missing.raw_os_error(), Some(2), "ENOENT is surfaced as an error");

    // rtnetlink: the same ensure() meshd runs, on a dummy link.
    let mut r = rtnl::Rtnl::open().unwrap();
    // Another overlay already owns 100.64.0.0/10 (the baseline VPN's wt0): the mesh must not take it over.
    let other = Command::new("ip").args(["link", "add", "wt0", "type", "dummy"]).status().map(|s| s.success()).unwrap_or(false)
        && Command::new("ip").args(["addr", "add", "100.94.243.70/10", "dev", "wt0"]).status().map(|s| s.success()).unwrap_or(false)
        && Command::new("ip").args(["link", "set", "wt0", "up"]).status().map(|s| s.success()).unwrap_or(false);
    match r.ensure("amesh0", "dummy", &["100.64.7.9/32".into(), "fd9d:f7b6:ba59::79/128".into()]) {
        Ok(index) => {
            assert_eq!(rtnl::ifindex("amesh0").unwrap(), Some(index));
            assert_eq!(std::fs::read_to_string("/sys/class/net/amesh0/mtu").unwrap().trim(), "1280");
            let a = Command::new("ip").args(["-o", "addr", "show", "dev", "amesh0"]).output().unwrap();
            let a = String::from_utf8_lossy(&a.stdout);
            assert!(a.contains("100.64.7.9/32") && a.contains("fd9d:f7b6:ba59::79/128"), "{a}");
            let ro = String::from_utf8_lossy(&Command::new("ip").args(["route", "show", "dev", "amesh0"]).output().unwrap().stdout).to_string();
            assert!(!ro.contains("100.64.0.0/10"), "the mesh never claims the whole range: {ro}");
            if other {
                let theirs = String::from_utf8_lossy(&Command::new("ip").args(["route", "show", "100.64.0.0/10"]).output().unwrap().stdout).to_string();
                assert!(theirs.contains("dev wt0"), "the other overlay keeps its route: {theirs}");
            }
            // Peers are routed per host, more specific than any /10, and removed with them.
            r.add_routes("amesh0", &["100.94.0.5/32".into()]).unwrap();
            let get = String::from_utf8_lossy(&Command::new("ip").args(["route", "get", "100.94.0.5"]).output().unwrap().stdout).to_string();
            assert!(get.contains("dev amesh0"), "{get}");
            if other {
                let rest = String::from_utf8_lossy(&Command::new("ip").args(["route", "get", "100.94.0.6"]).output().unwrap().stdout).to_string();
                assert!(rest.contains("dev wt0"), "everything else still goes to the other overlay: {rest}");
            }
            r.remove_routes("amesh0", &["100.94.0.5/32".into()]).unwrap();
            r.remove_routes("amesh0", &["100.94.0.5/32".into()]).unwrap(); // already gone is fine
            let after = String::from_utf8_lossy(&Command::new("ip").args(["route", "show", "dev", "amesh0"]).output().unwrap().stdout).to_string();
            assert!(!after.contains("100.94.0.5"), "{after}");
            let r6 = String::from_utf8_lossy(&Command::new("ip").args(["-6", "route", "show", "dev", "amesh0"]).output().unwrap().stdout).to_string();
            assert!(r6.contains("fd9d:f7b6:ba59::/48"), "{r6}");
            // Idempotent.
            assert_eq!(r.ensure("amesh0", "dummy", &["100.64.7.9/32".into(), "fd9d:f7b6:ba59::79/128".into()]).unwrap(), index);
            // New addresses on a link that survived (meshd restarted, or this machine enrolled
            // again): the old ones go, or the kernel keeps sourcing from an address no peer
            // accepts (acceptance run 2026-12-13: pings died after a re-enrolment).
            assert_eq!(r.ensure("amesh0", "dummy", &["100.64.9.1/32".into(), "fd9d:f7b6:ba59::91/128".into()]).unwrap(), index);
            let a = String::from_utf8_lossy(&Command::new("ip").args(["-o", "addr", "show", "dev", "amesh0"]).output().unwrap().stdout).to_string();
            assert!(a.contains("100.64.9.1/32") && a.contains("fd9d:f7b6:ba59::91/128"), "{a}");
            assert!(!a.contains("100.64.7.9") && !a.contains("fd9d:f7b6:ba59::79/"), "stale addresses removed: {a}");
            r.delete("amesh0").unwrap();
            assert_eq!(rtnl::ifindex("amesh0").unwrap(), None);
            r.delete("amesh0").unwrap();
        }
        Err(e) if e.raw_os_error() == Some(95) || e.raw_os_error() == Some(1) => {
            eprintln!("dummy links unavailable here: {e}")
        }
        Err(e) => panic!("rtnetlink: {e}"),
    }

    // ctnetlink: a dump parses (empty in a fresh namespace) when conntrack is present.
    match ct::Conntrack::open().and_then(|mut c| c.flows(nl::AF_INET)) {
        Ok(flows) => assert!(flows.iter().all(|f| matches!(f.src, IpAddr::V4(_)))),
        Err(e) => eprintln!("conntrack unavailable here: {e}"),
    }
}

/// On the real kernel: two meshd relay workers with same-port probing
/// (raw sockets + the STUN-only BPF filter, CAP_NET_RAW inside the namespace) reach a direct
/// path from map hints alone, with no relay up. Each starts relayed, then goes direct.
/// The filter is checked against the kernel: a non-STUN datagram to the port never reaches
/// the raw socket, a STUN one does.
#[test]
#[ignore = "run in a private network namespace with CAP_NET_RAW (just mesh-netns-test)"]
fn same_port_probing_goes_direct_on_raw_sockets_and_the_kernel_filter_passes_only_stun() {
    use std::net::{SocketAddr, UdpSocket};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use appmage_meshd::disco::disco_public;
    use appmage_meshd::path::{Path, PeerSpec};
    use appmage_meshd::relay::{RelayHandle, RelayOptions, tls_config};
    use appmage_meshd::sharedsock::SharedSock;

    // Fresh, or only what the netlink test above leaves behind (it runs first in one process).
    let links: Vec<String> = std::fs::read_dir("/sys/class/net").unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert!(links.iter().all(|l| l == "lo" || l == "wt0"), "refusing to run outside a private network namespace: {links:?}");
    let ip = |args: &[&str]| assert!(Command::new("ip").args(args).status().unwrap().success(), "ip {args:?}");
    ip(&["link", "set", "lo", "up"]);
    ip(&["addr", "add", "10.0.0.1/32", "dev", "lo"]);
    ip(&["addr", "add", "10.0.0.2/32", "dev", "lo"]);

    // The kernel runs the filter: only STUN to the port gets through.
    let raw = SharedSock::open(41700).expect("raw socket (CAP_NET_RAW in this namespace)");
    let plain = UdpSocket::bind("10.0.0.1:0").unwrap();
    plain.send_to(b"\x01\x00\x00\x00not stun, a WireGuard-ish datagram", "10.0.0.2:41700").unwrap();
    let mut stun = vec![0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xA4, 0x42];
    stun.extend_from_slice(&[7u8; 12]);
    plain.send_to(&stun, "10.0.0.2:41700").unwrap();
    plain.send_to(&stun, "10.0.0.2:41701").unwrap(); // another port: not ours
    std::thread::sleep(Duration::from_millis(100));
    let mut buf = vec![0u8; 2048];
    let got = raw.recv(&mut buf).unwrap().map(|(_, l, p)| (l, p.to_vec()));
    assert_eq!(got, Some(("10.0.0.2:41700".parse().unwrap(), stun.clone())));
    assert!(raw.recv(&mut buf).unwrap().is_none(), "nothing else passed the filter");

    // Two nodes in their own namespaces joined by a veth pair (real source-address selection,
    // as between two machines on a LAN), ports 41641 and 41642, each knowing the other only
    // from a map hint. A thread enters a namespace; the relay thread it spawns inherits it.
    ip(&["netns", "add", "na"]);
    ip(&["netns", "add", "nb"]);
    ip(&["link", "add", "va", "netns", "na", "type", "veth", "peer", "name", "vb", "netns", "nb"]);
    for (ns, dev, addr) in [("na", "va", "10.0.0.1/24"), ("nb", "vb", "10.0.0.2/24")] {
        ip(&["-n", ns, "addr", "add", addr, "dev", dev]);
        ip(&["-n", ns, "link", "set", dev, "up"]);
        ip(&["-n", ns, "link", "set", "lo", "up"]);
    }
    let tls = tls_config(None).unwrap();
    let mk = |ns: &'static str, port: u16| {
        let tls = tls.clone();
        std::thread::spawn(move || {
            let f = std::fs::File::open(format!("/run/netns/{ns}")).unwrap();
            rustix::thread::move_into_link_name_space(std::os::fd::AsFd::as_fd(&f), Some(rustix::thread::LinkNameSpaceType::Network)).unwrap();
            let (tx, rx) = mpsc::channel();
            let mut o = RelayOptions::new(SocketAddr::from(([127, 0, 0, 1], port)), tls);
            o.shared_port = Some(port);
            o.path_events = Some(tx);
            (RelayHandle::spawn(o).unwrap(), rx)
        })
        .join()
        .unwrap()
    };
    let (ka, da, kb, db) = ([0xa1u8; 32], [0x11u8; 32], [0xb2u8; 32], [0x22u8; 32]);
    let (a, rxa) = mk("na", 41641);
    let (b, rxb) = mk("nb", 41642);
    let (ea, eb): (SocketAddr, SocketAddr) = ("10.0.0.1:41641".parse().unwrap(), "10.0.0.2:41642".parse().unwrap());
    a.set_identity(ka, da);
    b.set_identity(kb, db);
    a.set_local(vec![ea]);
    b.set_local(vec![eb]);
    let t0 = Instant::now();
    a.set_peers(vec![PeerSpec { node_key: kb, disco_key: disco_public(&db), hints: vec![eb] }]);
    b.set_peers(vec![PeerSpec { node_key: ka, disco_key: disco_public(&da), hints: vec![ea] }]);

    let until_direct = |rx: &mpsc::Receiver<([u8; 32], Path)>| {
        let mut seen = vec![];
        while let Ok((_, p)) = rx.recv_timeout(Duration::from_secs(5)) {
            seen.push(p);
            if matches!(p, Path::Direct(_)) {
                break;
            }
        }
        seen
    };
    let (sa, sb) = (until_direct(&rxa), until_direct(&rxb));
    eprintln!("netns: A saw {sa:?}, B saw {sb:?}");
    let took = t0.elapsed();
    assert_eq!(sa.first(), Some(&Path::Relayed), "starts relayed: {sa:?}");
    assert_eq!(sb.first(), Some(&Path::Relayed), "starts relayed: {sb:?}");
    assert!(matches!(sa.last(), Some(Path::Direct(x)) if x.port() == 41642), "A goes direct to B's port: {sa:?}");
    assert!(matches!(sb.last(), Some(Path::Direct(x)) if x.port() == 41641), "B goes direct to A's port: {sb:?}");
    assert!(took < Duration::from_secs(3), "direct in {took:?}");
    eprintln!("netns: direct both ways in {took:?}; status {:?}", a.status());
    assert_eq!(a.status().disco_off, None);
    assert_eq!(a.status().direct_peers, 1);
}

/// PF9 with paths: one node with 30 peers on direct paths, all
/// idle. Wake-ups of its relay thread are measured while idle-paced and once the peers are
/// dormant. `dormant_after` is shortened to 15 s here; production uses 5 min.
#[test]
#[ignore = "run in a private network namespace with CAP_NET_RAW (just mesh-netns-test)"]
fn pf9_thirty_idle_direct_peers() {
    use std::net::SocketAddr;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use appmage_meshd::disco::disco_public;
    use appmage_meshd::path::PeerSpec;
    use appmage_meshd::relay::{RelayHandle, RelayOptions, tls_config};

    let links: Vec<String> = std::fs::read_dir("/sys/class/net").unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert!(links.iter().all(|l| l == "lo" || l == "wt0"), "refusing to run outside a private network namespace: {links:?}");
    let ip = |args: &[&str]| assert!(Command::new("ip").args(args).status().unwrap().success(), "ip {args:?}");
    ip(&["netns", "add", "pa"]);
    ip(&["netns", "add", "pb"]);
    ip(&["link", "add", "pva", "netns", "pa", "type", "veth", "peer", "name", "pvb", "netns", "pb"]);
    for (ns, dev, addr) in [("pa", "pva", "10.1.0.1/24"), ("pb", "pvb", "10.1.0.2/24")] {
        ip(&["-n", ns, "addr", "add", addr, "dev", dev]);
        ip(&["-n", ns, "link", "set", dev, "up"]);
        ip(&["-n", ns, "link", "set", "lo", "up"]);
    }
    const N: u8 = 30;
    let dormant = Duration::from_secs(15);
    let tls = tls_config(None).unwrap();
    let spawn = |ns: &'static str, port: u16| {
        let tls = tls.clone();
        std::thread::spawn(move || {
            let f = std::fs::File::open(format!("/run/netns/{ns}")).unwrap();
            rustix::thread::move_into_link_name_space(std::os::fd::AsFd::as_fd(&f), Some(rustix::thread::LinkNameSpaceType::Network)).unwrap();
            let (tx, rx) = mpsc::channel();
            let mut o = RelayOptions::new(SocketAddr::from(([127, 0, 0, 1], port)), tls);
            o.shared_port = Some(port);
            o.path_events = Some(tx);
            o.dormant_after = dormant;
            (RelayHandle::spawn(o).unwrap(), rx)
        })
        .join()
        .unwrap()
    };
    let (ka, da) = ([0x01u8; 32], [0x91u8; 32]);
    let ea: SocketAddr = "10.1.0.1:41641".parse().unwrap();
    let (a, _rxa) = spawn("pa", 41641);
    a.set_identity(ka, da);
    a.set_local(vec![ea]);
    let mut others = vec![];
    let mut specs = vec![];
    for i in 0..N {
        let (k, d, port) = ([0x40 + i; 32], [0xc0 - i; 32], 41700 + i as u16);
        let e: SocketAddr = format!("10.1.0.2:{port}").parse().unwrap();
        let (h, rx) = spawn("pb", port);
        h.set_identity(k, d);
        h.set_local(vec![e]);
        h.set_peers(vec![PeerSpec { node_key: ka, disco_key: disco_public(&da), hints: vec![ea] }]);
        specs.push(PeerSpec { node_key: k, disco_key: disco_public(&d), hints: vec![e] });
        others.push((h, rx));
    }
    let t0 = Instant::now();
    a.set_peers(specs);
    while a.status().direct_peers < N as usize && t0.elapsed() < Duration::from_secs(14) {
        std::thread::sleep(Duration::from_millis(50));
    }
    let up = t0.elapsed();
    assert_eq!(a.status().direct_peers, N as usize, "all 30 direct: {:?}", a.status());
    // Idle-paced, not yet dormant: from 2 s after the last pair is up, until dormancy.
    std::thread::sleep(Duration::from_secs(2));
    let (w0, s0) = (a.status().wakeups, Instant::now());
    std::thread::sleep(dormant.saturating_sub(t0.elapsed()).saturating_sub(Duration::from_millis(500)));
    let idle_rate = (a.status().wakeups - w0) as f64 / s0.elapsed().as_secs_f64();
    // Dormant: every peer stopped.
    std::thread::sleep(Duration::from_secs(3));
    let (w1, s1) = (a.status().wakeups, Instant::now());
    std::thread::sleep(Duration::from_secs(30));
    let dormant_rate = (a.status().wakeups - w1) as f64 / s1.elapsed().as_secs_f64();
    eprintln!("netns PF9: 30 peers direct in {up:?}; relay-thread wake-ups/s idle-paced {idle_rate:.2}, dormant {dormant_rate:.3}; {:?}", a.status());
    assert!(dormant_rate <= 0.1, "dormant peers cost nothing: {dormant_rate}");
    assert_eq!(a.status().direct_peers, N as usize, "dormant peers keep their direct path");
    drop(others);
}

/// Slice 4 roaming, on the real kernel: A and B are direct; A's address changes (the
/// underlay moves, like Wi-Fi to wired). A's relay thread sees it on rtnetlink, re-probes,
/// and B's path follows A to the new address (PF11: direct again within 2 s).
#[test]
#[ignore = "run in a private network namespace with CAP_NET_RAW (just mesh-netns-test)"]
fn roaming_moves_the_direct_path_to_the_new_address() {
    use std::net::SocketAddr;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use appmage_meshd::disco::disco_public;
    use appmage_meshd::path::{Path, PeerSpec};
    use appmage_meshd::relay::{RelayHandle, RelayOptions, tls_config};

    let links: Vec<String> = std::fs::read_dir("/sys/class/net").unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert!(links.iter().all(|l| l == "lo" || l == "wt0"), "refusing to run outside a private network namespace: {links:?}");
    let ip = |args: &[&str]| assert!(Command::new("ip").args(args).status().unwrap().success(), "ip {args:?}");
    ip(&["netns", "add", "ra"]);
    ip(&["netns", "add", "rb"]);
    ip(&["link", "add", "rva", "netns", "ra", "type", "veth", "peer", "name", "rvb", "netns", "rb"]);
    for (ns, dev, addr) in [("ra", "rva", "10.2.0.1/24"), ("rb", "rvb", "10.2.0.2/24")] {
        ip(&["-n", ns, "addr", "add", addr, "dev", dev]);
        ip(&["-n", ns, "link", "set", dev, "up"]);
        ip(&["-n", ns, "link", "set", "lo", "up"]);
    }
    let tls = tls_config(None).unwrap();
    type Spawned = (RelayHandle, mpsc::Receiver<([u8; 32], Path)>, mpsc::Receiver<()>);
    let spawn = |ns: &'static str, port: u16| -> Spawned {
        let tls = tls.clone();
        std::thread::spawn(move || {
            let f = std::fs::File::open(format!("/run/netns/{ns}")).unwrap();
            rustix::thread::move_into_link_name_space(std::os::fd::AsFd::as_fd(&f), Some(rustix::thread::LinkNameSpaceType::Network)).unwrap();
            let (tx, rx) = mpsc::channel();
            let (rtx, rrx) = mpsc::channel();
            let mut o = RelayOptions::new(SocketAddr::from(([127, 0, 0, 1], port)), tls);
            o.shared_port = Some(port);
            o.path_events = Some(tx);
            o.watch_net = Some(vec!["lo".into()]);
            o.roam_events = Some(rtx);
            (RelayHandle::spawn(o).unwrap(), rx, rrx)
        })
        .join()
        .unwrap()
    };
    let (ka, da, kb, db) = ([0x0au8; 32], [0x1au8; 32], [0x0bu8; 32], [0x1bu8; 32]);
    let (a, _rxa, roam_a) = spawn("ra", 41641);
    let (b, rxb, _roam_b) = spawn("rb", 41642);
    let (ea, eb): (SocketAddr, SocketAddr) = ("10.2.0.1:41641".parse().unwrap(), "10.2.0.2:41642".parse().unwrap());
    a.set_identity(ka, da);
    b.set_identity(kb, db);
    a.set_local(vec![ea]);
    b.set_local(vec![eb]);
    a.set_peers(vec![PeerSpec { node_key: kb, disco_key: disco_public(&db), hints: vec![eb] }]);
    b.set_peers(vec![PeerSpec { node_key: ka, disco_key: disco_public(&da), hints: vec![ea] }]);
    let direct_to = |rx: &mpsc::Receiver<([u8; 32], Path)>, want: SocketAddr, within: Duration| {
        let t0 = Instant::now();
        while let Ok((_, p)) = rx.recv_timeout(within.saturating_sub(t0.elapsed())) {
            if p == Path::Direct(want) {
                return Some(t0.elapsed());
            }
        }
        None
    };
    direct_to(&rxb, ea, Duration::from_secs(5)).expect("B direct to A");
    while roam_a.try_recv().is_ok() {}
    let roams = a.status().roams;

    // A moves: old address gone, a new one on the same link.
    let t0 = Instant::now();
    // (Deleting a primary address first: deleting it after adding the new one would take the
    // new, secondary one with it.)
    ip(&["-n", "ra", "addr", "del", "10.2.0.1/24", "dev", "rva"]);
    ip(&["-n", "ra", "addr", "add", "10.2.0.3/24", "dev", "rva"]);
    roam_a.recv_timeout(Duration::from_secs(2)).expect("A's relay thread saw the change");
    assert!(a.status().roams > roams);
    // The service's part: the host addresses again.
    let ea2: SocketAddr = "10.2.0.3:41641".parse().unwrap();
    a.set_local(vec![ea2]);
    let took = direct_to(&rxb, ea2, Duration::from_secs(5)).map(|_| t0.elapsed()).expect("B follows A to its new address");
    eprintln!("netns roam: B direct to A's new address {took:?} after the change");
    assert!(took < Duration::from_secs(2), "PF11: {took:?}");
}
