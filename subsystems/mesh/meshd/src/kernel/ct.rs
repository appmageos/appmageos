//! Conntrack over ctnetlink (spec §4.4.3 narrow step): after a tuple leaves the
//! inbound set, delete the tracked flows it admitted, so a revoked flow stops at
//! once instead of living on as "established". A flow matches a removed tuple when
//! its original direction comes from the tuple's source address with the tuple's
//! protocol and a destination port in its range.

use std::io;
use std::net::IpAddr;

use super::nl::{self, Msg, NLM_F_ACK, NLM_F_DUMP, NLM_F_REQUEST, Socket};
use super::wg::parse_prefix;
use crate::map::Tuple;

const NFNL_SUBSYS_CTNETLINK: u16 = 1;
const IPCTNL_MSG_CT_GET: u16 = 1;
const IPCTNL_MSG_CT_DELETE: u16 = 2;
const CTA_TUPLE_ORIG: u16 = 1;
const CTA_ZONE: u16 = 18;
const CTA_TUPLE_IP: u16 = 1;
const CTA_TUPLE_PROTO: u16 = 2;
const CTA_IP_V4_SRC: u16 = 1;
const CTA_IP_V4_DST: u16 = 2;
const CTA_IP_V6_SRC: u16 = 3;
const CTA_IP_V6_DST: u16 = 4;
const CTA_PROTO_NUM: u16 = 1;
const CTA_PROTO_SRC_PORT: u16 = 2;
const CTA_PROTO_DST_PORT: u16 = 3;
const CTA_PROTO_ICMP_ID: u16 = 4;
const CTA_PROTO_ICMP_TYPE: u16 = 5;
const CTA_PROTO_ICMP_CODE: u16 = 6;
const CTA_PROTO_ICMPV6_ID: u16 = 7;
const CTA_PROTO_ICMPV6_TYPE: u16 = 8;
const CTA_PROTO_ICMPV6_CODE: u16 = 9;
const IPPROTO_ICMP: u8 = 1;
const IPPROTO_TCP: u8 = 6;
const IPPROTO_UDP: u8 = 17;
const IPPROTO_ICMPV6: u8 = 58;

/// One tracked flow's original tuple, enough to delete it exactly.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Flow {
    pub src: IpAddr,
    pub dst: IpAddr,
    pub proto: u8,
    pub sport: u16,
    pub dport: u16,
    /// icmp id/type/code when proto is icmp or icmpv6.
    pub icmp: Option<(u16, u8, u8)>,
    pub zone: Option<u16>,
}

fn nfgenmsg(family: u8) -> [u8; 4] {
    [family, 0, 0, 0] // version NFNETLINK_V0, res_id 0 (big-endian)
}

pub fn dump(seq: u32, family: u8) -> Vec<u8> {
    Msg::new((NFNL_SUBSYS_CTNETLINK << 8) | IPCTNL_MSG_CT_GET, NLM_F_REQUEST | NLM_F_DUMP, seq).header(&nfgenmsg(family)).finish()
}

pub fn delete(seq: u32, f: &Flow) -> Vec<u8> {
    let v4 = f.src.is_ipv4();
    let mut m = Msg::new((NFNL_SUBSYS_CTNETLINK << 8) | IPCTNL_MSG_CT_DELETE, NLM_F_REQUEST | NLM_F_ACK, seq).header(&nfgenmsg(if v4 { nl::AF_INET } else { nl::AF_INET6 }));
    let octets = |a: &IpAddr| match a {
        IpAddr::V4(x) => x.octets().to_vec(),
        IpAddr::V6(x) => x.octets().to_vec(),
    };
    m.nest(CTA_TUPLE_ORIG);
    m.nest(CTA_TUPLE_IP);
    m.attr(if v4 { CTA_IP_V4_SRC } else { CTA_IP_V6_SRC }, &octets(&f.src));
    m.attr(if v4 { CTA_IP_V4_DST } else { CTA_IP_V6_DST }, &octets(&f.dst));
    m.end();
    m.nest(CTA_TUPLE_PROTO).u8(CTA_PROTO_NUM, f.proto);
    match f.icmp {
        Some((id, ty, code)) if f.proto == IPPROTO_ICMPV6 => {
            m.be16(CTA_PROTO_ICMPV6_ID, id).u8(CTA_PROTO_ICMPV6_TYPE, ty).u8(CTA_PROTO_ICMPV6_CODE, code);
        }
        Some((id, ty, code)) => {
            m.be16(CTA_PROTO_ICMP_ID, id).u8(CTA_PROTO_ICMP_TYPE, ty).u8(CTA_PROTO_ICMP_CODE, code);
        }
        None => {
            m.be16(CTA_PROTO_SRC_PORT, f.sport).be16(CTA_PROTO_DST_PORT, f.dport);
        }
    }
    m.end().end();
    if let Some(z) = f.zone {
        m.be16(CTA_ZONE, z);
    }
    m.finish()
}

/// One dumped conntrack entry → its original-direction flow.
pub fn parse_flow(payload: &[u8]) -> Option<Flow> {
    let attrs = payload.get(4..)?;
    let orig = nl::find(attrs, CTA_TUPLE_ORIG)?;
    let ip = nl::find(orig, CTA_TUPLE_IP)?;
    let (src, dst) = match (nl::find(ip, CTA_IP_V4_SRC), nl::find(ip, CTA_IP_V4_DST)) {
        (Some(s), Some(d)) => (nl::get_ip(s)?, nl::get_ip(d)?),
        _ => (nl::get_ip(nl::find(ip, CTA_IP_V6_SRC)?)?, nl::get_ip(nl::find(ip, CTA_IP_V6_DST)?)?),
    };
    let proto = nl::find(orig, CTA_TUPLE_PROTO)?;
    let num = *nl::find(proto, CTA_PROTO_NUM)?.first()?;
    let (sport, dport, icmp) = match num {
        IPPROTO_ICMP => (0, 0, Some((nl::get_be16(nl::find(proto, CTA_PROTO_ICMP_ID)?)?, *nl::find(proto, CTA_PROTO_ICMP_TYPE)?.first()?, *nl::find(proto, CTA_PROTO_ICMP_CODE)?.first()?))),
        IPPROTO_ICMPV6 => (0, 0, Some((nl::get_be16(nl::find(proto, CTA_PROTO_ICMPV6_ID)?)?, *nl::find(proto, CTA_PROTO_ICMPV6_TYPE)?.first()?, *nl::find(proto, CTA_PROTO_ICMPV6_CODE)?.first()?))),
        _ => (nl::find(proto, CTA_PROTO_SRC_PORT).and_then(nl::get_be16).unwrap_or(0), nl::find(proto, CTA_PROTO_DST_PORT).and_then(nl::get_be16).unwrap_or(0), None),
    };
    Some(Flow { src, dst, proto: num, sport, dport, icmp, zone: nl::find(attrs, CTA_ZONE).and_then(nl::get_be16) })
}

/// Whether a flow was admitted by this (removed) tuple.
pub fn admitted_by(flow: &Flow, t: &Tuple) -> bool {
    let Some((_, bytes, mask)) = parse_prefix(&t.src) else { return false };
    let src_ok = match flow.src {
        IpAddr::V4(a) => bytes.len() == 4 && mask == 32 && a.octets()[..] == bytes[..],
        IpAddr::V6(a) => bytes.len() == 16 && mask == 128 && a.octets()[..] == bytes[..],
    };
    if !src_ok {
        return false;
    }
    match t.proto.as_str() {
        "icmp" => flow.proto == IPPROTO_ICMP || flow.proto == IPPROTO_ICMPV6,
        "tcp" | "udp" => {
            let want = if t.proto == "tcp" { IPPROTO_TCP } else { IPPROTO_UDP };
            let (lo, hi) = match t.ports.split_once('-') {
                Some((a, b)) => (a.parse().unwrap_or(1), b.parse().unwrap_or(0)),
                None => {
                    let p = t.ports.parse().unwrap_or(0);
                    (p, p)
                }
            };
            flow.proto == want && (lo..=hi).contains(&flow.dport)
        }
        _ => false,
    }
}

pub struct Conntrack {
    sock: Socket,
}

impl Conntrack {
    pub fn open() -> io::Result<Self> {
        Ok(Self { sock: Socket::open(Some(rustix::net::netlink::NETFILTER))? })
    }

    pub fn flows(&mut self, family: u8) -> io::Result<Vec<Flow>> {
        let seq = self.sock.next_seq();
        Ok(self.sock.request(&dump(seq, family))?.iter().filter_map(|r| parse_flow(&r.payload)).collect())
    }

    /// Delete every flow a removed tuple admitted; returns how many went.
    pub fn flush(&mut self, removed: &[Tuple]) -> io::Result<usize> {
        let mut gone = 0;
        for family in [nl::AF_INET, nl::AF_INET6] {
            for f in self.flows(family)?.into_iter().filter(|f| removed.iter().any(|t| admitted_by(f, t))) {
                let seq = self.sock.next_seq();
                match self.sock.request(&delete(seq, &f)) {
                    Ok(_) => gone += 1,
                    Err(e) if e.raw_os_error() == Some(2) => {} // ENOENT: it ended meanwhile
                    Err(e) => return Err(e),
                }
            }
        }
        Ok(gone)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tuple(src: &str, proto: &str, ports: &str) -> Tuple {
        Tuple { src: src.into(), proto: proto.into(), ports: ports.into() }
    }

    fn flow(src: &str, proto: u8, dport: u16) -> Flow {
        Flow { src: src.parse().unwrap(), dst: "100.64.0.1".parse().unwrap(), proto, sport: 40000, dport, icmp: None, zone: None }
    }

    #[test]
    fn a_removed_tuple_matches_only_the_flows_it_admitted() {
        let t = tuple("100.64.0.2/32", "tcp", "445");
        assert!(admitted_by(&flow("100.64.0.2", IPPROTO_TCP, 445), &t));
        assert!(!admitted_by(&flow("100.64.0.2", IPPROTO_TCP, 22), &t), "other ports stay");
        assert!(!admitted_by(&flow("100.64.0.3", IPPROTO_TCP, 445), &t), "other peers stay");
        assert!(!admitted_by(&flow("100.64.0.2", IPPROTO_UDP, 445), &t), "other protocols stay");
        let range = tuple("fd9d:f7b6:ba59::2/128", "udp", "41700-41799");
        assert!(admitted_by(&flow("fd9d:f7b6:ba59::2", IPPROTO_UDP, 41750), &range));
        assert!(!admitted_by(&flow("fd9d:f7b6:ba59::2", IPPROTO_UDP, 41800), &range));
        assert!(!admitted_by(&flow("100.64.0.2", IPPROTO_TCP, 445), &tuple("100.64.0.0/10", "tcp", "445")), "only host prefixes");
    }

    #[test]
    fn dump_and_delete_round_trip_the_original_tuple() {
        let f = Flow { src: "100.64.0.2".parse().unwrap(), dst: "100.64.0.1".parse().unwrap(), proto: IPPROTO_TCP, sport: 40000, dport: 445, icmp: None, zone: Some(3) };
        let d = delete(9, &f);
        assert_eq!(u16::from_ne_bytes([d[4], d[5]]), 0x102);
        assert_eq!(&d[16..20], &[2, 0, 0, 0]);
        // A dump entry has the same layout as the delete request: parse ours back.
        assert_eq!(parse_flow(&d[16..]), Some(f));
        let i = Flow { src: "fd9d:f7b6:ba59::2".parse().unwrap(), dst: "fd9d:f7b6:ba59::1".parse().unwrap(), proto: IPPROTO_ICMPV6, sport: 0, dport: 0, icmp: Some((77, 128, 0)), zone: None };
        assert_eq!(parse_flow(&delete(1, &i)[16..]), Some(i));
        let dmp = dump(5, nl::AF_INET6);
        assert_eq!(u16::from_ne_bytes([dmp[4], dmp[5]]), 0x101);
        assert_eq!(u16::from_ne_bytes([dmp[6], dmp[7]]), NLM_F_REQUEST | NLM_F_DUMP);
        assert_eq!(dmp[16], 10);
    }
}
