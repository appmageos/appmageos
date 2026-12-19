//! The mesh interface over rtnetlink: create the WireGuard link, assign the node's
//! /32 and /128, route the service ULA /48 to it, bring it up, and delete it.
//!
//! IPv4 is routed per peer (a /32 for each peer's mesh address, `host_routes`), never
//! as the whole 100.64.0.0/10: another overlay (the baseline VPN, another mesh) or a CGNAT LAN
//! may already own the /10, and replacing its route would cut it off. A /32 is more
//! specific than theirs, so mesh peers win and everything else stays where it was.

use std::io;

use super::nl::{self, Msg, NLM_F_ACK, NLM_F_CREATE, NLM_F_EXCL, NLM_F_REPLACE, NLM_F_REQUEST, Socket};
use super::wg::parse_prefix;

const RTM_NEWLINK: u16 = 16;
const RTM_DELLINK: u16 = 17;
const RTM_NEWADDR: u16 = 20;
const RTM_DELADDR: u16 = 21;
const RTM_NEWROUTE: u16 = 24;
const RTM_DELROUTE: u16 = 25;
const IFLA_IFNAME: u16 = 3;
const IFLA_MTU: u16 = 4;
const IFLA_LINKINFO: u16 = 18;
const IFLA_INFO_KIND: u16 = 1;
const IFA_ADDRESS: u16 = 1;
const IFA_LOCAL: u16 = 2;
const IFA_F_NODAD: u8 = 0x02;
const RTA_DST: u16 = 1;
const RTA_OIF: u16 = 4;
const IFF_UP: u32 = 1;
const RT_TABLE_MAIN: u8 = 254;
const RTPROT_STATIC: u8 = 4;
const RT_SCOPE_LINK: u8 = 253;
const RT_SCOPE_UNIVERSE: u8 = 0;
const RTN_UNICAST: u8 = 1;
/// Fits inside an IPv6 path with WireGuard's 80-byte overhead.
pub const MESH_MTU: u32 = 1280;

fn ifinfomsg(index: i32, flags: u32, change: u32) -> [u8; 16] {
    let mut h = [0u8; 16];
    h[4..8].copy_from_slice(&index.to_ne_bytes());
    h[8..12].copy_from_slice(&flags.to_ne_bytes());
    h[12..16].copy_from_slice(&change.to_ne_bytes());
    h
}

/// Create `ifname` of kind `kind` (EEXIST is the caller's to accept).
pub fn new_link(seq: u32, ifname: &str, kind: &str) -> Vec<u8> {
    let mut m = Msg::new(RTM_NEWLINK, NLM_F_REQUEST | NLM_F_ACK | NLM_F_CREATE | NLM_F_EXCL, seq).header(&ifinfomsg(0, 0, 0));
    m.str(IFLA_IFNAME, ifname).u32(IFLA_MTU, MESH_MTU);
    m.nest(IFLA_LINKINFO).str(IFLA_INFO_KIND, kind).end();
    m.finish()
}

pub fn set_up(seq: u32, index: i32, up: bool) -> Vec<u8> {
    Msg::new(RTM_NEWLINK, NLM_F_REQUEST | NLM_F_ACK, seq).header(&ifinfomsg(index, if up { IFF_UP } else { 0 }, IFF_UP)).finish()
}

pub fn del_link(seq: u32, index: i32) -> Vec<u8> {
    Msg::new(RTM_DELLINK, NLM_F_REQUEST | NLM_F_ACK, seq).header(&ifinfomsg(index, 0, 0)).finish()
}

/// The node's own address as a host prefix (replaced if present).
pub fn new_addr(seq: u32, index: i32, prefix: &str) -> io::Result<Vec<u8>> {
    let (fam, bytes, mask) = parse_prefix(prefix).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "bad address"))?;
    let mut h = [0u8; 8];
    h[0] = fam;
    h[1] = mask;
    h[2] = if fam == nl::AF_INET6 { IFA_F_NODAD } else { 0 };
    h[3] = RT_SCOPE_UNIVERSE;
    h[4..8].copy_from_slice(&(index as u32).to_ne_bytes());
    let mut m = Msg::new(RTM_NEWADDR, NLM_F_REQUEST | NLM_F_ACK | NLM_F_CREATE | NLM_F_REPLACE, seq).header(&h);
    m.attr(IFA_LOCAL, &bytes).attr(IFA_ADDRESS, &bytes);
    Ok(m.finish())
}

/// Remove an address from `index`.
pub fn del_addr(seq: u32, index: i32, prefix: &str) -> io::Result<Vec<u8>> {
    let (fam, bytes, mask) = parse_prefix(prefix).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "bad address"))?;
    let mut h = [0u8; 8];
    h[0] = fam;
    h[1] = mask;
    h[4..8].copy_from_slice(&(index as u32).to_ne_bytes());
    let mut m = Msg::new(RTM_DELADDR, NLM_F_REQUEST | NLM_F_ACK, seq).header(&h);
    m.attr(IFA_LOCAL, &bytes).attr(IFA_ADDRESS, &bytes);
    Ok(m.finish())
}

/// The addresses on the link that the node no longer holds (link-local ones are the kernel's).
pub fn stale_addresses(present: &[(std::net::IpAddr, u8)], wanted: &[String]) -> Vec<String> {
    let wanted: Vec<_> = wanted.iter().filter_map(|w| parse_prefix(w)).collect();
    present
        .iter()
        .filter(|(ip, _)| !matches!(ip, std::net::IpAddr::V6(v6) if (v6.segments()[0] & 0xffc0) == 0xfe80))
        .filter(|(ip, len)| {
            let (fam, bytes) = match ip {
                std::net::IpAddr::V4(v4) => (nl::AF_INET, v4.octets().to_vec()),
                std::net::IpAddr::V6(v6) => (nl::AF_INET6, v6.octets().to_vec()),
            };
            !wanted.iter().any(|(f, b, m)| *f == fam && b[..] == bytes[..] && m == len)
        })
        .map(|(ip, len)| format!("{ip}/{len}"))
        .collect()
}

/// A link-scope route for `prefix` out of `index`.
pub fn new_route(seq: u32, index: i32, prefix: &str) -> io::Result<Vec<u8>> {
    let (fam, bytes, mask) = parse_prefix(prefix).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "bad route"))?;
    let mut h = [0u8; 12];
    h[0] = fam;
    h[1] = mask;
    h[4] = RT_TABLE_MAIN;
    h[5] = RTPROT_STATIC;
    h[6] = RT_SCOPE_LINK;
    h[7] = RTN_UNICAST;
    let mut m = Msg::new(RTM_NEWROUTE, NLM_F_REQUEST | NLM_F_ACK | NLM_F_CREATE | NLM_F_REPLACE, seq).header(&h);
    m.attr(RTA_DST, &bytes).u32(RTA_OIF, index as u32);
    Ok(m.finish())
}

/// Remove the route for `prefix` out of `index`.
pub fn del_route(seq: u32, index: i32, prefix: &str) -> io::Result<Vec<u8>> {
    let (fam, bytes, mask) = parse_prefix(prefix).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "bad route"))?;
    let mut h = [0u8; 12];
    h[0] = fam;
    h[1] = mask;
    h[4] = RT_TABLE_MAIN;
    h[5] = RTPROT_STATIC;
    h[6] = RT_SCOPE_LINK;
    h[7] = RTN_UNICAST;
    let mut m = Msg::new(RTM_DELROUTE, NLM_F_REQUEST | NLM_F_ACK, seq).header(&h);
    m.attr(RTA_DST, &bytes).u32(RTA_OIF, index as u32);
    Ok(m.finish())
}

/// The routes a peer needs: a /32 for each IPv4 mesh host in its allowed-IPs. IPv6 is
/// covered by the service /48; anything that is not one 100.64.0.0/10 host is never routed.
pub fn host_routes(allowed_ips: &std::collections::BTreeSet<String>) -> Vec<String> {
    allowed_ips
        .iter()
        .filter_map(|p| parse_prefix(p))
        .filter(|(fam, b, mask)| *fam == nl::AF_INET && *mask == 32 && b[0] == 100 && (b[1] & 0xc0) == 64)
        .map(|(_, b, _)| format!("{}.{}.{}.{}/32", b[0], b[1], b[2], b[3]))
        .collect()
}

/// The covering range of a ULA host address: its /48.
pub fn ula48(v6_host: &str) -> Option<String> {
    let (fam, bytes, _) = parse_prefix(v6_host)?;
    if fam != nl::AF_INET6 || bytes[0] & 0xfe != 0xfc {
        return None;
    }
    let mut net = [0u8; 16];
    net[..6].copy_from_slice(&bytes[..6]);
    Some(format!("{}/48", std::net::Ipv6Addr::from(net)))
}

pub fn ifindex(ifname: &str) -> io::Result<Option<i32>> {
    match std::fs::read_to_string(format!("/sys/class/net/{ifname}/ifindex")) {
        Ok(s) => s.trim().parse().map(Some).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad ifindex")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

pub struct Rtnl {
    sock: Socket,
}

impl Rtnl {
    pub fn open() -> io::Result<Self> {
        Ok(Self { sock: Socket::open(None)? })
    }

    fn send(&mut self, build: impl FnOnce(u32) -> io::Result<Vec<u8>>) -> io::Result<()> {
        let seq = self.sock.next_seq();
        self.sock.request(&build(seq)?).map(|_| ())
    }

    /// Idempotent: the link exists (kind `kind`), carries exactly these addresses, routes the mesh, and is up.
    pub fn ensure(&mut self, ifname: &str, kind: &str, addresses: &[String]) -> io::Result<i32> {
        match self.send(|s| Ok(new_link(s, ifname, kind))) {
            Err(e) if e.raw_os_error() == Some(17) => {} // EEXIST
            r => r?,
        }
        let index = ifindex(ifname)?.ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "mesh link missing after create"))?;
        for a in addresses {
            self.send(|s| new_addr(s, index, a))?;
        }
        // The link may have survived from an earlier enrolment (meshd restarted, or this
        // machine joined again): addresses the node no longer holds go, or the kernel keeps
        // sourcing traffic from one that no peer accepts.
        let present = self.addresses_on(index)?;
        for stale in stale_addresses(&present, addresses) {
            match self.send(|s| del_addr(s, index, &stale)) {
                Err(e) if matches!(e.raw_os_error(), Some(99) | Some(2)) => {} // EADDRNOTAVAIL, ENOENT: already gone
                r => r?,
            }
        }
        self.send(|s| Ok(set_up(s, index, true)))?;
        let routes: Vec<String> = addresses.iter().filter_map(|a| ula48(a)).collect();
        for r in &routes {
            self.send(|s| new_route(s, index, r))?;
        }
        Ok(index)
    }

    /// The addresses on link `index`, from a kernel dump.
    fn addresses_on(&mut self, index: i32) -> io::Result<Vec<(std::net::IpAddr, u8)>> {
        let seq = self.sock.next_seq();
        let replies = self.sock.request(&super::addrs::get_addrs(seq))?;
        Ok(replies
            .iter()
            .filter_map(|r| super::addrs::parse_addr(&r.payload))
            .filter(|(_, _, _, i)| *i == index as u32)
            .map(|(ip, len, _, _)| (ip, len))
            .collect())
    }

    /// Route these host prefixes out of the mesh link (idempotent).
    pub fn add_routes(&mut self, ifname: &str, prefixes: &[String]) -> io::Result<()> {
        let Some(index) = ifindex(ifname)? else {
            return Ok(());
        };
        for r in prefixes {
            self.send(|s| new_route(s, index, r))?;
        }
        Ok(())
    }

    /// Remove them; one already gone is fine.
    pub fn remove_routes(&mut self, ifname: &str, prefixes: &[String]) -> io::Result<()> {
        let Some(index) = ifindex(ifname)? else {
            return Ok(());
        };
        for r in prefixes {
            match self.send(|s| del_route(s, index, r)) {
                Err(e) if matches!(e.raw_os_error(), Some(3) | Some(2)) => {} // ESRCH, ENOENT
                r => r?,
            }
        }
        Ok(())
    }

    pub fn delete(&mut self, ifname: &str) -> io::Result<()> {
        let Some(index) = ifindex(ifname)? else {
            return Ok(());
        };
        match self.send(|s| Ok(del_link(s, index))) {
            Err(e) if e.raw_os_error() == Some(19) => Ok(()), // ENODEV
            r => r,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_addresses_the_node_no_longer_holds_are_stale() {
        let p = |s: &str| -> (std::net::IpAddr, u8) {
            let (ip, len) = s.split_once('/').unwrap();
            (ip.parse().unwrap(), len.parse().unwrap())
        };
        let present = [p("100.64.7.9/32"), p("100.64.9.1/32"), p("fd9d:f7b6:ba59::79/128"), p("fd9d:f7b6:ba59::91/128"), p("fe80::1/64")];
        let wanted = ["100.64.9.1/32".to_string(), "fd9d:f7b6:ba59::91/128".to_string()];
        assert_eq!(stale_addresses(&present, &wanted), vec!["100.64.7.9/32".to_string(), "fd9d:f7b6:ba59::79/128".to_string()]);
        assert!(stale_addresses(&present[1..2], &wanted).is_empty());
        let d = del_addr(3, 7, "100.64.7.9/32").unwrap();
        assert_eq!(u16::from_ne_bytes([d[4], d[5]]), RTM_DELADDR);
        assert_eq!(&d[16..18], &[nl::AF_INET, 32]);
        assert_eq!(&d[20..24], &7u32.to_ne_bytes());
    }

    #[test]
    fn link_address_and_route_messages_match_the_uapi() {
        let l = new_link(1, "amesh0", "wireguard");
        assert_eq!(u16::from_ne_bytes([l[4], l[5]]), RTM_NEWLINK);
        assert_eq!(u16::from_ne_bytes([l[6], l[7]]), NLM_F_REQUEST | NLM_F_ACK | NLM_F_CREATE | NLM_F_EXCL);
        let attrs = &l[32..];
        assert_eq!(nl::find(attrs, IFLA_IFNAME).unwrap(), b"amesh0\0");
        assert_eq!(nl::get_u32(nl::find(attrs, IFLA_MTU).unwrap()), Some(1280));
        assert_eq!(nl::find(nl::find(attrs, IFLA_LINKINFO).unwrap(), IFLA_INFO_KIND).unwrap(), b"wireguard\0");

        let a = new_addr(2, 7, "fd9d:f7b6:ba59::5/128").unwrap();
        assert_eq!(&a[16..20], &[10, 128, IFA_F_NODAD, 0]);
        assert_eq!(&a[20..24], &7u32.to_ne_bytes());
        assert_eq!(nl::find(&a[24..], IFA_LOCAL).unwrap().len(), 16);

        let r = new_route(3, 7, "100.64.0.9/32").unwrap();
        assert_eq!(&r[16..24], &[2, 32, 0, 0, 254, 4, 253, 1]);
        assert_eq!(nl::find(&r[28..], RTA_DST).unwrap(), &[100, 64, 0, 9]);
        assert_eq!(nl::get_u32(nl::find(&r[28..], RTA_OIF).unwrap()), Some(7));
        let d = del_route(5, 7, "100.64.0.9/32").unwrap();
        assert_eq!(u16::from_ne_bytes([d[4], d[5]]), RTM_DELROUTE);
        assert_eq!(u16::from_ne_bytes([d[6], d[7]]), NLM_F_REQUEST | NLM_F_ACK, "a delete never creates");
        assert_eq!(&d[16..24], &r[16..24]);
        assert_eq!(nl::find(&d[28..], RTA_DST).unwrap(), &[100, 64, 0, 9]);

        let up = set_up(4, 7, true);
        assert_eq!(&up[16 + 8..16 + 16], &[1, 0, 0, 0, 1, 0, 0, 0]);
    }

    #[test]
    fn peers_are_routed_as_mesh_hosts_never_as_the_whole_range() {
        let ips = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<std::collections::BTreeSet<_>>();
        assert_eq!(host_routes(&ips(&["100.64.0.2/32", "fd9d:f7b6:ba59::2/128"])), vec!["100.64.0.2/32"]);
        assert_eq!(
            host_routes(&ips(&["100.127.255.254/32", "100.128.0.1/32", "100.63.0.1/32", "10.0.0.1/32", "100.64.0.0/10", "100.64.1.0/24"])),
            vec!["100.127.255.254/32"]
        );
        assert!(host_routes(&ips(&[])).is_empty());
    }

    #[test]
    fn the_ula_route_is_the_service_48() {
        assert_eq!(ula48("fd9d:f7b6:ba59::77:1c03/128").as_deref(), Some("fd9d:f7b6:ba59::/48"));
        assert_eq!(ula48("100.64.0.1/32"), None);
        assert_eq!(ula48("2001:db8::1/128"), None, "never route a global prefix into the mesh");
    }
}
