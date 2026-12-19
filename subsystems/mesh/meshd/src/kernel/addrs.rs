//! Endpoint hints (Phase 1, before disco): which of this machine's addresses a peer
//! may reach it on, and in which order to try a peer's hints.
//!
//! The kernel takes one endpoint per peer, so order matters. meshd advertises the
//! addresses of its running interfaces with the fixed listen port, never loopback,
//! link-local, the mesh's own interface or 100.64.0.0/10 (other overlays such as
//! the baseline VPN live there). Before a peer is programmed, its hints lose any address that
//! is one of ours (two hosts behind the same NAT or hypervisor share an address) and
//! the hints on one of our subnets come first. Disco (Phase 2) replaces the ordering
//! with live probes; the hints stay. The dump is the only I/O; the rest is pure.

use std::io;
use std::net::{IpAddr, SocketAddr};

use super::nl::{self, Msg, NLM_F_DUMP, NLM_F_REQUEST, Socket};

const RTM_GETADDR: u16 = 22;
const IFA_ADDRESS: u16 = 1;
const IFA_LOCAL: u16 = 2;
const IFA_F_DEPRECATED: u8 = 0x20;
const IFA_F_TENTATIVE: u8 = 0x40;
/// At most this many hints go out (the frame allows 16).
pub const MAX_HINTS: usize = 8;

/// One address on one interface.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalAddr {
    pub ip: IpAddr,
    pub prefix: u8,
    pub ifname: String,
    /// The interface is up and carries traffic (operstate up, or unknown for tunnels).
    pub up: bool,
    /// Tentative or deprecated (IPv6 DAD, an address on its way out).
    pub unusable: bool,
}

fn cgnat(ip: &IpAddr) -> bool {
    matches!(ip, IpAddr::V4(v) if v.octets()[0] == 100 && (v.octets()[1] & 0xc0) == 64)
}

fn link_local(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => v.is_link_local(),
        IpAddr::V6(v) => (v.segments()[0] & 0xffc0) == 0xfe80,
    }
}

/// The hints this machine sends in `mesh-register` and `mesh-status`: IPv4 first.
pub fn advertised(addrs: &[LocalAddr], mesh_ifname: &str, port: u16) -> Vec<String> {
    let usable = |a: &&LocalAddr| {
        a.up && !a.unusable && a.ifname != "lo" && a.ifname != mesh_ifname
            && !a.ip.is_loopback() && !a.ip.is_unspecified() && !a.ip.is_multicast()
            && !link_local(&a.ip) && !cgnat(&a.ip)
    };
    let mut out: Vec<String> = Vec::new();
    for want_v4 in [true, false] {
        for a in addrs.iter().filter(usable).filter(|a| a.ip.is_ipv4() == want_v4) {
            let hint = SocketAddr::new(a.ip, port).to_string();
            if !out.contains(&hint) {
                out.push(hint);
            }
        }
    }
    out.truncate(MAX_HINTS);
    out
}

fn same_subnet(a: &IpAddr, b: &IpAddr, prefix: u8) -> bool {
    match (a, b) {
        (IpAddr::V4(x), IpAddr::V4(y)) => {
            let p = u32::from(prefix.min(32));
            let mask = if p == 0 { 0 } else { u32::MAX << (32 - p) };
            (u32::from(*x) & mask) == (u32::from(*y) & mask)
        }
        (IpAddr::V6(x), IpAddr::V6(y)) => {
            let p = u32::from(prefix.min(128));
            let mask = if p == 0 { 0 } else { u128::MAX << (128 - p) };
            (u128::from(*x) & mask) == (u128::from(*y) & mask)
        }
        _ => false,
    }
}

/// A peer's hints as the kernel should try them: never one of our own addresses,
/// hints on one of our running subnets first, otherwise in the peer's order.
pub fn order_for_peer(hints: &[String], local: &[LocalAddr]) -> Vec<String> {
    let mut parsed: Vec<(usize, SocketAddr)> = hints
        .iter()
        .filter_map(|h| h.parse::<SocketAddr>().ok())
        .filter(|s| !local.iter().any(|l| l.ip == s.ip()))
        .map(|s| {
            let on_link = local.iter().any(|l| l.up && !link_local(&l.ip) && same_subnet(&l.ip, &s.ip(), l.prefix));
            (if on_link { 0 } else { 1 }, s)
        })
        .collect();
    parsed.sort_by_key(|(rank, _)| *rank); // stable: the peer's order within a rank
    parsed.into_iter().map(|(_, s)| s.to_string()).collect()
}

fn ifname_and_state(index: u32) -> (String, bool) {
    let Ok(dir) = std::fs::read_dir("/sys/class/net") else { return (String::new(), false) };
    for entry in dir.flatten() {
        let path = entry.path();
        let idx = std::fs::read_to_string(path.join("ifindex")).ok().and_then(|s| s.trim().parse::<u32>().ok());
        if idx == Some(index) {
            let state = std::fs::read_to_string(path.join("operstate")).unwrap_or_default();
            let up = matches!(state.trim(), "up" | "unknown");
            return (entry.file_name().to_string_lossy().into_owned(), up);
        }
    }
    (String::new(), false)
}

/// One RTM_GETADDR dump request (all families).
pub fn get_addrs(seq: u32) -> Vec<u8> {
    // ifaddrmsg: family (AF_UNSPEC), prefixlen, flags, scope, index (u32).
    Msg::new(RTM_GETADDR, NLM_F_REQUEST | NLM_F_DUMP, seq).header(&[0u8; 8]).finish()
}

/// Parse one RTM_NEWADDR payload into (ip, prefix, flags, ifindex).
pub fn parse_addr(payload: &[u8]) -> Option<(IpAddr, u8, u8, u32)> {
    if payload.len() < 8 {
        return None;
    }
    let (family, prefix, flags) = (payload[0], payload[1], payload[2]);
    if family != nl::AF_INET && family != nl::AF_INET6 {
        return None;
    }
    let index = u32::from_ne_bytes(payload[4..8].try_into().ok()?);
    let attrs = &payload[8..];
    let ip = nl::find(attrs, IFA_LOCAL).or_else(|| nl::find(attrs, IFA_ADDRESS)).and_then(nl::get_ip)?;
    Some((ip, prefix, flags, index))
}

/// This machine's addresses, from the kernel.
pub fn local_addrs() -> io::Result<Vec<LocalAddr>> {
    let mut sock = Socket::open(None)?;
    let seq = sock.next_seq();
    let replies = sock.request(&get_addrs(seq))?;
    Ok(replies
        .iter()
        .filter_map(|r| parse_addr(&r.payload))
        .map(|(ip, prefix, flags, index)| {
            let (ifname, up) = ifname_and_state(index);
            LocalAddr { ip, prefix, ifname, up, unusable: flags & (IFA_F_DEPRECATED | IFA_F_TENTATIVE) != 0 }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn a(ip: &str, prefix: u8, ifname: &str, up: bool) -> LocalAddr {
        LocalAddr { ip: ip.parse().unwrap(), prefix, ifname: ifname.into(), up, unusable: false }
    }

    fn host() -> Vec<LocalAddr> {
        vec![
            a("127.0.0.1", 8, "lo", true),
            a("::1", 128, "lo", true),
            a("10.0.2.15", 24, "enp0s2", true),
            a("fe80::5054:ff:fe12:3456", 64, "enp0s2", true),
            a("100.92.10.4", 16, "wt0", true),       // the baseline VPN
            a("100.64.0.7", 32, "amesh0", true),      // the mesh itself
            a("fd9d:f7b6:ba59::7", 128, "amesh0", true),
            a("10.66.1.1", 24, "incusbr0", false),    // bridge without carrier
            a("192.168.77.12", 24, "enp0s4u1", true),
            a("2001:db8:1::12", 64, "enp0s4u1", true),
        ]
    }

    #[test]
    fn only_running_lan_and_global_addresses_are_advertised_ipv4_first() {
        assert_eq!(
            advertised(&host(), "amesh0", 41641),
            vec!["10.0.2.15:41641", "192.168.77.12:41641", "[2001:db8:1::12]:41641"]
        );
        let mut tentative = host();
        tentative[9].unusable = true;
        assert!(!advertised(&tentative, "amesh0", 41641).iter().any(|h| h.contains("2001:db8")));
    }

    #[test]
    fn hints_are_capped_and_deduplicated() {
        let many: Vec<LocalAddr> = (1..=20).map(|i| a(&format!("192.168.{i}.2"), 24, "eth0", true)).chain([a("192.168.1.2", 24, "eth1", true)]).collect();
        let out = advertised(&many, "amesh0", 41641);
        assert_eq!(out.len(), MAX_HINTS);
        assert_eq!(out.iter().filter(|h| *h == "192.168.1.2:41641").count(), 1);
    }

    #[test]
    fn a_peer_behind_the_same_nat_is_tried_on_our_shared_lan_first() {
        // The peer is also 10.0.2.15 behind its own hypervisor NAT: that hint is our own address.
        let peer = ["10.0.2.15:41641", "203.0.113.9:41641", "192.168.77.11:41641", "[2001:db8:1::11]:41641"].map(String::from);
        assert_eq!(
            order_for_peer(&peer, &host()),
            vec!["192.168.77.11:41641", "[2001:db8:1::11]:41641", "203.0.113.9:41641"]
        );
    }

    #[test]
    fn subnets_come_from_running_interfaces_only_and_bad_hints_are_dropped() {
        let peer = ["198.51.100.4:41641", "not-an-endpoint", "10.66.1.9:41641"].map(String::from);
        // incusbr0 is down: its subnet is not "ours", so the peer's own order stands.
        assert_eq!(order_for_peer(&peer, &host()), vec!["198.51.100.4:41641", "10.66.1.9:41641"]);
        assert!(order_for_peer(&[], &host()).is_empty());
    }

    #[test]
    fn subnet_masks_hold_at_the_edges() {
        let x: IpAddr = "192.168.77.1".parse().unwrap();
        assert!(same_subnet(&x, &"192.168.77.254".parse().unwrap(), 24));
        assert!(!same_subnet(&x, &"192.168.78.1".parse().unwrap(), 24));
        assert!(same_subnet(&x, &"10.1.2.3".parse().unwrap(), 0));
        assert!(!same_subnet(&x, &"192.168.77.2".parse().unwrap(), 32));
        assert!(!same_subnet(&x, &"::1".parse().unwrap(), 0), "families never match");
        let v6: IpAddr = "2001:db8:1::1".parse().unwrap();
        assert!(same_subnet(&v6, &"2001:db8:1::ffff".parse().unwrap(), 64));
        assert!(!same_subnet(&v6, &"2001:db8:2::1".parse().unwrap(), 64));
    }

    #[test]
    fn the_address_dump_and_reply_match_the_uapi() {
        let m = get_addrs(7);
        assert_eq!(u16::from_ne_bytes([m[4], m[5]]), RTM_GETADDR);
        assert_eq!(u16::from_ne_bytes([m[6], m[7]]), NLM_F_REQUEST | NLM_F_DUMP);
        assert_eq!(m.len(), 16 + 8);
        // RTM_NEWADDR payload: AF_INET /24, tentative, ifindex 3, IFA_ADDRESS then IFA_LOCAL.
        let mut p = vec![nl::AF_INET, 24, IFA_F_TENTATIVE, 0];
        p.extend_from_slice(&3u32.to_ne_bytes());
        for (ty, ip) in [(IFA_ADDRESS, [10, 0, 0, 1]), (IFA_LOCAL, [192, 168, 77, 12])] {
            p.extend_from_slice(&8u16.to_ne_bytes());
            p.extend_from_slice(&ty.to_ne_bytes());
            p.extend_from_slice(&ip);
        }
        assert_eq!(parse_addr(&p), Some(("192.168.77.12".parse().unwrap(), 24, IFA_F_TENTATIVE, 3)));
        assert_eq!(parse_addr(&p[..6]), None);
        let mut other = p.clone();
        other[0] = 17; // AF_PACKET
        assert_eq!(parse_addr(&other), None);
    }
}
