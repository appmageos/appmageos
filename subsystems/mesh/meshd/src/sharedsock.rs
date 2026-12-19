//! Same-port probing (spec §6.2): STUN leaves from, and is read on, WireGuard's own UDP
//! port, which the kernel's WireGuard socket owns. The usual shared-socket design:
//!
//! - **Send** through a raw IPv4 socket (`SOCK_RAW`, `IPPROTO_UDP`, CAP_NET_RAW): we write
//!   the UDP header with source port = WireGuard's port, the kernel adds the IP header and
//!   picks the source address. The NAT then maps the probe exactly as it maps WireGuard.
//! - **Receive** on the same raw socket. The kernel hands raw sockets a copy of every UDP
//!   datagram (WireGuard still gets its own); a classic-BPF filter keeps only datagrams to
//!   WireGuard's port whose payload carries the STUN magic cookie, so meshd never sees
//!   WireGuard traffic.
//!
//! IPv4 only for now (IPv6 raw sockets don't pass the IP header; P2 follow-up).

use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};

const STUN_COOKIE: u32 = 0x2112_A442;

/// A classic-BPF instruction (`struct sock_filter`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SockFilter {
    pub code: u16,
    pub jt: u8,
    pub jf: u8,
    pub k: u32,
}

const BPF_LD: u16 = 0x00;
const BPF_LDX: u16 = 0x01;
const BPF_JMP: u16 = 0x05;
const BPF_RET: u16 = 0x06;
const BPF_W: u16 = 0x00;
const BPF_H: u16 = 0x08;
const BPF_B: u16 = 0x10;
const BPF_IND: u16 = 0x40;
const BPF_MSH: u16 = 0xa0;
const BPF_JEQ: u16 = 0x10;
const BPF_K: u16 = 0x00;

/// Accept IPv4/UDP to `port` with the STUN cookie at payload offset 4; drop everything else.
pub fn stun_filter(port: u16) -> Vec<SockFilter> {
    let ins = |code, jt, jf, k| SockFilter { code, jt, jf, k };
    vec![
        // X = IP header length.
        ins(BPF_LDX | BPF_B | BPF_MSH, 0, 0, 0),
        // A = UDP destination port.
        ins(BPF_LD | BPF_H | BPF_IND, 0, 0, 2),
        ins(BPF_JMP | BPF_JEQ | BPF_K, 0, 3, port as u32),
        // A = payload bytes 4..8 (UDP header 8 + 4).
        ins(BPF_LD | BPF_W | BPF_IND, 0, 0, 12),
        ins(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, STUN_COOKIE),
        ins(BPF_RET | BPF_K, 0, 0, 0xffff),
        ins(BPF_RET | BPF_K, 0, 0, 0),
    ]
}

/// Run the filter in software (tests prove it agrees with the parser).
pub fn filter_accepts(prog: &[SockFilter], pkt: &[u8]) -> bool {
    let (mut a, mut x, mut pc) = (0u32, 0u32, 0usize);
    let ld = |off: usize, n: usize| pkt.get(off..off + n).map(|b| b.iter().fold(0u32, |acc, v| (acc << 8) | *v as u32));
    while let Some(i) = prog.get(pc) {
        pc += 1;
        match i.code {
            c if c == BPF_LDX | BPF_B | BPF_MSH => match pkt.get(i.k as usize) {
                Some(b) => x = 4 * (*b as u32 & 0x0f),
                None => return false,
            },
            c if c == BPF_LD | BPF_H | BPF_IND => match ld(x as usize + i.k as usize, 2) {
                Some(v) => a = v,
                None => return false,
            },
            c if c == BPF_LD | BPF_W | BPF_IND => match ld(x as usize + i.k as usize, 4) {
                Some(v) => a = v,
                None => return false,
            },
            c if c == BPF_JMP | BPF_JEQ | BPF_K => pc += if a == i.k { i.jt as usize } else { i.jf as usize },
            c if c == BPF_RET | BPF_K => return i.k != 0,
            _ => return false,
        }
    }
    false
}

/// UDP header + payload for a raw send (checksum 0 is allowed over IPv4).
pub fn udp_datagram(src_port: u16, dst_port: u16, payload: &[u8]) -> Vec<u8> {
    let len = (8 + payload.len()) as u16;
    let mut out = Vec::with_capacity(len as usize);
    out.extend_from_slice(&src_port.to_be_bytes());
    out.extend_from_slice(&dst_port.to_be_bytes());
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(&[0, 0]);
    out.extend_from_slice(payload);
    out
}

/// An IPv4 packet as a raw socket reads it: (source, destination, UDP payload).
pub fn parse_ipv4_udp(pkt: &[u8]) -> Option<(SocketAddr, SocketAddr, &[u8])> {
    let ihl = (*pkt.first()? & 0x0f) as usize * 4;
    if pkt[0] >> 4 != 4 || ihl < 20 || pkt.len() < ihl + 8 || pkt[9] != 17 {
        return None;
    }
    let src = Ipv4Addr::new(pkt[12], pkt[13], pkt[14], pkt[15]);
    let dst = Ipv4Addr::new(pkt[16], pkt[17], pkt[18], pkt[19]);
    let u = &pkt[ihl..];
    let sport = u16::from_be_bytes([u[0], u[1]]);
    let dport = u16::from_be_bytes([u[2], u[3]]);
    let ulen = (u16::from_be_bytes([u[4], u[5]]) as usize).min(u.len());
    if ulen < 8 {
        return None;
    }
    Some((SocketAddrV4::new(src, sport).into(), SocketAddrV4::new(dst, dport).into(), &u[8..ulen]))
}

pub struct SharedSock {
    fd: OwnedFd,
    port: u16,
}

impl AsFd for SharedSock {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.fd.as_fd()
    }
}

impl SharedSock {
    /// Needs CAP_NET_RAW (appmage-meshd.service grants it as an ambient capability).
    pub fn open(port: u16) -> io::Result<Self> {
        let sock = socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::RAW.nonblocking().cloexec(), Some(socket2::Protocol::UDP))?;
        let prog: Vec<socket2::SockFilter> = stun_filter(port).iter().map(|i| socket2::SockFilter::new(i.code, i.jt, i.jf, i.k)).collect();
        sock.attach_filter(&prog)?;
        Ok(Self { fd: sock.into(), port })
    }

    pub fn send(&self, to: SocketAddr, payload: &[u8]) -> io::Result<()> {
        let SocketAddr::V4(v4) = to else { return Err(io::Error::new(io::ErrorKind::Unsupported, "ipv6")) };
        let d = udp_datagram(self.port, v4.port(), payload);
        // The port field of a raw socket's address must be 0 (it names the protocol).
        let dst = SocketAddrV4::new(*v4.ip(), 0);
        rustix::net::sendto(&self.fd, &d, rustix::net::SendFlags::empty(), &SocketAddr::V4(dst)).map(|_| ()).map_err(io::Error::from)
    }

    /// Next STUN datagram for WireGuard's port, if any: (from, local, payload).
    pub fn recv<'b>(&self, buf: &'b mut [u8]) -> io::Result<Option<(SocketAddr, SocketAddr, &'b [u8])>> {
        loop {
            let n = match rustix::net::recv(&self.fd, &mut *buf, rustix::net::RecvFlags::empty()) {
                Ok((n, _)) => n,
                Err(rustix::io::Errno::AGAIN) => return Ok(None),
                Err(e) => return Err(e.into()),
            };
            // The filter already matched; parse defensively anyway.
            let Some((from, local, payload)) = parse_ipv4_udp(&buf[..n]) else { continue };
            if local.port() != self.port {
                continue;
            }
            let (off, len) = (payload.as_ptr() as usize - buf.as_ptr() as usize, payload.len());
            return Ok(Some((from, local, &buf[off..off + len])));
        }
    }
}

/// The mapped address in a plain STUN Binding success response to our transaction `txn`.
/// XOR-MAPPED-ADDRESS, else MAPPED-ADDRESS. An edge's STUN reply carries no
/// MESSAGE-INTEGRITY (there are no ICE credentials to sign it with), so the ICE parser,
/// which requires one on every Binding success, can't read it.
pub fn binding_reply_mapped(msg: &[u8], txn: &[u8; 12]) -> Option<SocketAddr> {
    if msg.len() < 20 || msg[0..2] != [0x01, 0x01] || msg[4..8] != STUN_COOKIE.to_be_bytes() || msg[8..20] != txn[..] {
        return None;
    }
    let len = u16::from_be_bytes([msg[2], msg[3]]) as usize;
    let attrs = msg.get(20..20 + len)?;
    let (mut xor, mut plain) = (None, None);
    let mut i = 0;
    while i + 4 <= attrs.len() {
        let typ = u16::from_be_bytes([attrs[i], attrs[i + 1]]);
        let n = u16::from_be_bytes([attrs[i + 2], attrs[i + 3]]) as usize;
        let Some(v) = attrs.get(i + 4..i + 4 + n) else { break };
        match typ {
            0x0020 => xor = address(v, Some(&msg[4..20])),
            0x0001 => plain = address(v, None),
            _ => {}
        }
        i += 4 + n.div_ceil(4) * 4;
    }
    xor.or(plain)
}

/// A STUN address attribute value; `xor` is the cookie + transaction id to unmask it with.
fn address(v: &[u8], xor: Option<&[u8]>) -> Option<SocketAddr> {
    let mask = |b: &[u8], j: usize| b[j] ^ xor.map_or(0, |x| x[j]);
    let port = u16::from_be_bytes([mask(v.get(2..4)?, 0), mask(&v[2..4], 1)]);
    match v.get(1)? {
        1 if v.len() >= 8 => {
            Some(SocketAddr::new(std::net::IpAddr::V4(Ipv4Addr::new(mask(&v[4..8], 0), mask(&v[4..8], 1), mask(&v[4..8], 2), mask(&v[4..8], 3))), port))
        }
        2 if v.len() >= 20 => {
            let b: [u8; 16] = std::array::from_fn(|j| mask(&v[4..20], j));
            Some(SocketAddr::new(std::net::IpAddr::V6(b.into()), port))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ipv4_udp(src: [u8; 4], sport: u16, dst: [u8; 4], dport: u16, payload: &[u8], options: usize) -> Vec<u8> {
        let ihl = 20 + options;
        let mut p = vec![0u8; ihl];
        p[0] = 0x40 | (ihl / 4) as u8;
        p[9] = 17;
        p[12..16].copy_from_slice(&src);
        p[16..20].copy_from_slice(&dst);
        p.extend(udp_datagram(sport, dport, payload));
        p
    }

    fn stun_binding() -> Vec<u8> {
        let mut m = vec![0x00, 0x01, 0x00, 0x00];
        m.extend_from_slice(&STUN_COOKIE.to_be_bytes());
        m.extend_from_slice(&[7; 12]);
        m
    }

    #[test]
    fn the_filter_takes_stun_to_the_wireguard_port_only() {
        let f = stun_filter(41641);
        let stun = stun_binding();
        assert!(filter_accepts(&f, &ipv4_udp([10, 0, 0, 1], 5000, [10, 0, 0, 2], 41641, &stun, 0)));
        assert!(filter_accepts(&f, &ipv4_udp([10, 0, 0, 1], 5000, [10, 0, 0, 2], 41641, &stun, 8)), "IP options shift the offsets");
        // WireGuard's own traffic never reaches meshd.
        let wg_handshake = [1u8, 0, 0, 0, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9];
        assert!(!filter_accepts(&f, &ipv4_udp([10, 0, 0, 1], 5000, [10, 0, 0, 2], 41641, &wg_handshake, 0)));
        assert!(!filter_accepts(&f, &ipv4_udp([10, 0, 0, 1], 5000, [10, 0, 0, 2], 41642, &stun, 0)), "other ports");
        assert!(!filter_accepts(&f, &ipv4_udp([10, 0, 0, 1], 5000, [10, 0, 0, 2], 41641, &stun[..6], 0)), "short");
        assert!(!filter_accepts(&f, &[0x45, 0, 0]));
    }

    #[test]
    fn datagrams_parse_back() {
        let pkt = ipv4_udp([192, 168, 1, 5], 3478, [192, 168, 1, 9], 41641, b"hello", 4);
        let (from, to, payload) = parse_ipv4_udp(&pkt).unwrap();
        assert_eq!((from.to_string().as_str(), to.to_string().as_str(), payload), ("192.168.1.5:3478", "192.168.1.9:41641", &b"hello"[..]));
        let mut tcp = pkt.clone();
        tcp[9] = 6;
        assert!(parse_ipv4_udp(&tcp).is_none());
        assert!(parse_ipv4_udp(&pkt[..25]).is_none());
    }

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    #[test]
    fn a_plain_binding_reply_without_message_integrity_yields_the_mapped_address() {
        // The edge's real reply to meshd's STUN, captured on the dev VM (2026-12-14): no
        // MESSAGE-INTEGRITY, which the ICE parser rejects, so no node ever learned its
        // reflexive address and every pair stayed relayed (AC1).
        let reply = hex(concat!(
            "010100382112a4421856abdee04d0aa2a387926d",
            "002000080001fa22e1baa573",
            "000100080001db30c0a80131",
            "802b00080001349f00000000",
            "8022000d7475726e2d72732e342e312e35000000"
        ));
        let txn: [u8; 12] = reply[8..20].try_into().unwrap();
        assert!(is::stun::StunMessage::parse(&reply).is_err(), "the old path: the ICE parser drops it");
        assert_eq!(binding_reply_mapped(&reply, &txn), Some("192.168.1.49:56112".parse().unwrap()));
        assert_eq!(binding_reply_mapped(&reply, &[0; 12]), None, "another transaction");
        assert_eq!(binding_reply_mapped(&reply[..40], &txn), None, "truncated");
        let mut request = reply.clone();
        request[1] = 0x01;
        request[0] = 0x00;
        assert_eq!(binding_reply_mapped(&request, &txn), None, "not a success response");
        // Only MAPPED-ADDRESS (an RFC 3489 server): still usable.
        let mut old = reply[..20].to_vec();
        old[3] = 12;
        old.extend(hex("000100080001db30c0a80131"));
        assert_eq!(binding_reply_mapped(&old, &txn), Some("192.168.1.49:56112".parse().unwrap()));
    }
}
