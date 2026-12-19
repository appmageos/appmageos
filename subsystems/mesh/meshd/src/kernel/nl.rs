//! Minimal netlink: message building, attribute parsing and a request/response
//! socket. Only what meshd needs (generic netlink for WireGuard, rtnetlink for the
//! interface, ctnetlink for conntrack); constants are the kernel uapi values.
//! Encoding is pure and unit-tested byte for byte; `Socket` is the only I/O.

use std::io;
use std::net::IpAddr;
use std::os::fd::OwnedFd;

use rustix::net::netlink::SocketAddrNetlink;
use rustix::net::{AddressFamily, Protocol, RecvFlags, SendFlags, SocketType};

pub const NLMSG_ERROR: u16 = 2;
pub const NLMSG_DONE: u16 = 3;
pub const NLM_F_REQUEST: u16 = 0x1;
pub const NLM_F_MULTI: u16 = 0x2;
pub const NLM_F_ACK: u16 = 0x4;
pub const NLM_F_REPLACE: u16 = 0x100;
pub const NLM_F_EXCL: u16 = 0x200;
pub const NLM_F_CREATE: u16 = 0x400;
pub const NLM_F_DUMP: u16 = 0x300;
pub const NLA_F_NESTED: u16 = 0x8000;
const NLA_TYPE_MASK: u16 = 0x3fff;
pub const AF_INET: u8 = 2;
pub const AF_INET6: u8 = 10;

const fn align4(n: usize) -> usize {
    (n + 3) & !3
}

/// One netlink message under construction.
#[derive(Debug, Clone)]
pub struct Msg {
    buf: Vec<u8>,
    nests: Vec<usize>,
}

impl Msg {
    pub fn new(ty: u16, flags: u16, seq: u32) -> Self {
        let mut buf = Vec::with_capacity(256);
        buf.extend_from_slice(&0u32.to_ne_bytes()); // length, set by finish
        buf.extend_from_slice(&ty.to_ne_bytes());
        buf.extend_from_slice(&flags.to_ne_bytes());
        buf.extend_from_slice(&seq.to_ne_bytes());
        buf.extend_from_slice(&0u32.to_ne_bytes()); // port id: the kernel fills it
        Self { buf, nests: Vec::new() }
    }

    /// A fixed family header (genlmsghdr, ifinfomsg, nfgenmsg...), padded to 4.
    pub fn header(mut self, bytes: &[u8]) -> Self {
        self.buf.extend_from_slice(bytes);
        self.pad();
        self
    }

    fn pad(&mut self) {
        let n = align4(self.buf.len());
        self.buf.resize(n, 0);
    }

    pub fn attr(&mut self, ty: u16, data: &[u8]) -> &mut Self {
        let len = 4 + data.len();
        self.buf.extend_from_slice(&(len as u16).to_ne_bytes());
        self.buf.extend_from_slice(&ty.to_ne_bytes());
        self.buf.extend_from_slice(data);
        self.pad();
        self
    }

    pub fn u8(&mut self, ty: u16, v: u8) -> &mut Self {
        self.attr(ty, &[v])
    }
    pub fn u16(&mut self, ty: u16, v: u16) -> &mut Self {
        self.attr(ty, &v.to_ne_bytes())
    }
    pub fn u32(&mut self, ty: u16, v: u32) -> &mut Self {
        self.attr(ty, &v.to_ne_bytes())
    }
    pub fn be16(&mut self, ty: u16, v: u16) -> &mut Self {
        self.attr(ty, &v.to_be_bytes())
    }
    /// A NUL-terminated string attribute.
    pub fn str(&mut self, ty: u16, s: &str) -> &mut Self {
        let mut b = s.as_bytes().to_vec();
        b.push(0);
        self.attr(ty, &b)
    }

    pub fn nest(&mut self, ty: u16) -> &mut Self {
        self.nests.push(self.buf.len());
        self.buf.extend_from_slice(&0u16.to_ne_bytes());
        self.buf.extend_from_slice(&(ty | NLA_F_NESTED).to_ne_bytes());
        self
    }

    pub fn end(&mut self) -> &mut Self {
        let start = self.nests.pop().expect("end without nest");
        let len = (self.buf.len() - start) as u16;
        self.buf[start..start + 2].copy_from_slice(&len.to_ne_bytes());
        self
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buf.len() <= 16
    }

    pub fn finish(mut self) -> Vec<u8> {
        assert!(self.nests.is_empty(), "unclosed nest");
        let len = self.buf.len() as u32;
        self.buf[0..4].copy_from_slice(&len.to_ne_bytes());
        self.buf
    }
}

/// Iterate attributes: (type without flag bits, payload).
pub fn attrs(mut data: &[u8]) -> impl Iterator<Item = (u16, &[u8])> {
    std::iter::from_fn(move || {
        if data.len() < 4 {
            return None;
        }
        let len = u16::from_ne_bytes([data[0], data[1]]) as usize;
        let ty = u16::from_ne_bytes([data[2], data[3]]) & NLA_TYPE_MASK;
        if len < 4 || len > data.len() {
            return None;
        }
        let payload = &data[4..len];
        data = &data[align4(len).min(data.len())..];
        Some((ty, payload))
    })
}

pub fn find(data: &[u8], ty: u16) -> Option<&[u8]> {
    attrs(data).find(|(t, _)| *t == ty).map(|(_, p)| p)
}

pub fn get_u16(p: &[u8]) -> Option<u16> {
    Some(u16::from_ne_bytes(p.get(..2)?.try_into().ok()?))
}
pub fn get_u32(p: &[u8]) -> Option<u32> {
    Some(u32::from_ne_bytes(p.get(..4)?.try_into().ok()?))
}
pub fn get_u64(p: &[u8]) -> Option<u64> {
    Some(u64::from_ne_bytes(p.get(..8)?.try_into().ok()?))
}
pub fn get_be16(p: &[u8]) -> Option<u16> {
    Some(u16::from_be_bytes(p.get(..2)?.try_into().ok()?))
}
pub fn get_ip(p: &[u8]) -> Option<IpAddr> {
    match p.len() {
        4 => Some(IpAddr::from(<[u8; 4]>::try_from(p).ok()?)),
        16 => Some(IpAddr::from(<[u8; 16]>::try_from(p).ok()?)),
        _ => None,
    }
}

/// One received message: type, flags and the payload after the 16-byte header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    pub ty: u16,
    pub flags: u16,
    pub seq: u32,
    pub payload: Vec<u8>,
}

/// Split a receive buffer into messages.
pub fn parse_messages(mut buf: &[u8]) -> io::Result<Vec<Reply>> {
    let mut out = Vec::new();
    while buf.len() >= 16 {
        let len = u32::from_ne_bytes(buf[0..4].try_into().unwrap()) as usize;
        if len < 16 || len > buf.len() {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "netlink: bad message length"));
        }
        out.push(Reply {
            ty: u16::from_ne_bytes([buf[4], buf[5]]),
            flags: u16::from_ne_bytes([buf[6], buf[7]]),
            seq: u32::from_ne_bytes(buf[8..12].try_into().unwrap()),
            payload: buf[16..len].to_vec(),
        });
        buf = &buf[align4(len).min(buf.len())..];
    }
    Ok(out)
}

/// The errno of an NLMSG_ERROR payload (0 is an ack).
pub fn error_code(payload: &[u8]) -> i32 {
    payload.get(..4).map(|b| i32::from_ne_bytes(b.try_into().unwrap())).unwrap_or(-libc_eproto())
}

const fn libc_eproto() -> i32 {
    71
}

/// How long a request waits for each part of its reply (§7.1 W4).
pub const REPLY_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// A netlink socket that sends one request and collects its replies.
pub struct Socket {
    fd: OwnedFd,
    seq: u32,
}

impl Socket {
    /// `protocol` None is NETLINK_ROUTE.
    pub fn open(protocol: Option<Protocol>) -> io::Result<Self> {
        let fd = rustix::net::socket_with(AddressFamily::NETLINK, SocketType::RAW, rustix::net::SocketFlags::CLOEXEC, protocol)?;
        rustix::net::bind(&fd, &SocketAddrNetlink::new(0, 0))?;
        // A lost reply ends in an error, not an endless wait (spec §7.1 W4).
        rustix::net::sockopt::set_socket_timeout(&fd, rustix::net::sockopt::Timeout::Recv, Some(REPLY_WAIT))?;
        Ok(Self { fd, seq: (std::process::id() << 12) ^ 0x5a5 })
    }

    pub fn next_seq(&mut self) -> u32 {
        self.seq = self.seq.wrapping_add(1);
        self.seq
    }

    /// Send a finished message (built with this socket's `next_seq`) and read until
    /// the ack, the error, or the end of a dump. Data messages are returned.
    pub fn request(&mut self, msg: &[u8]) -> io::Result<Vec<Reply>> {
        let seq = u32::from_ne_bytes(msg[8..12].try_into().unwrap());
        let dump = u16::from_ne_bytes([msg[6], msg[7]]) & NLM_F_DUMP == NLM_F_DUMP;
        rustix::net::sendto(&self.fd, msg, SendFlags::empty(), &SocketAddrNetlink::new(0, 0))?;
        let mut data = Vec::new();
        let mut buf = vec![0u8; 1 << 16];
        loop {
            let (_, n) = rustix::net::recv(&self.fd, &mut buf[..], RecvFlags::empty())?;
            for r in parse_messages(&buf[..n.min(buf.len())])? {
                if r.seq != seq {
                    continue;
                }
                match r.ty {
                    NLMSG_ERROR => {
                        let code = error_code(&r.payload);
                        return if code == 0 { Ok(data) } else { Err(io::Error::from_raw_os_error(-code)) };
                    }
                    NLMSG_DONE => return Ok(data),
                    _ => {
                        let multi = r.flags & NLM_F_MULTI != 0;
                        data.push(r);
                        if !multi && !dump {
                            // A single reply without ACK requested.
                            if u16::from_ne_bytes([msg[6], msg[7]]) & NLM_F_ACK == 0 {
                                return Ok(data);
                            }
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_socket_waits_for_a_reply_at_most_reply_wait() {
        let s = Socket::open(None).unwrap();
        let t = rustix::net::sockopt::socket_timeout(&s.fd, rustix::net::sockopt::Timeout::Recv).unwrap();
        assert_eq!(t, Some(REPLY_WAIT));
    }

    #[test]
    fn message_layout_matches_the_kernel_uapi() {
        let mut m = Msg::new(0x10, NLM_F_REQUEST | NLM_F_ACK, 7).header(&[3, 1, 0, 0]);
        m.str(2, "wireguard");
        let b = m.finish();
        // nlmsghdr(16) + genlmsghdr(4) + nla(4 + "wireguard\0" = 14, padded 16)
        assert_eq!(b.len(), 36);
        assert_eq!(&b[0..4], &36u32.to_ne_bytes());
        assert_eq!(&b[4..6], &0x10u16.to_ne_bytes());
        assert_eq!(&b[6..8], &5u16.to_ne_bytes());
        assert_eq!(&b[8..12], &7u32.to_ne_bytes());
        assert_eq!(&b[16..20], &[3, 1, 0, 0]);
        assert_eq!(&b[20..22], &14u16.to_ne_bytes());
        assert_eq!(&b[22..24], &2u16.to_ne_bytes());
        assert_eq!(&b[24..34], b"wireguard\0");
        assert_eq!(&b[34..36], &[0, 0], "padding");
    }

    #[test]
    fn nests_carry_the_nested_flag_and_their_full_length() {
        let mut m = Msg::new(1, 0, 0);
        m.nest(8).nest(0).u32(3, 2).end().end();
        let b = m.finish();
        let outer: Vec<_> = attrs(&b[16..]).collect();
        assert_eq!(outer.len(), 1);
        assert_eq!(u16::from_ne_bytes([b[18], b[19]]), 8 | NLA_F_NESTED);
        assert_eq!(u16::from_ne_bytes([b[16], b[17]]), 4 + 4 + 8);
        let inner: Vec<_> = attrs(outer[0].1).collect();
        assert_eq!(inner[0].0, 0);
        assert_eq!(get_u32(find(inner[0].1, 3).unwrap()), Some(2));
    }

    #[test]
    fn parser_refuses_truncated_or_lying_lengths() {
        assert!(parse_messages(&[255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]).is_err());
        assert_eq!(attrs(&[200, 0, 1, 0, 1, 2]).count(), 0);
        assert_eq!(attrs(&[2, 0, 1, 0]).count(), 0, "an attribute shorter than its header ends parsing");
    }
}
