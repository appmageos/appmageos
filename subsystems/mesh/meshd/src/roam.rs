//! Roaming (spec §6.2): rtnetlink link, address and route events.
//!
//! `NetWatch` is a nonblocking NETLINK_ROUTE socket joined to the link, IPv4/IPv6 address
//! and IPv4/IPv6 route multicast groups. The relay thread polls it; `drain` says whether
//! anything relevant changed. Events about the mesh interface itself (meshd adds its own
//! routes there) and about `lo` are ignored, as are routes outside the main table.

use std::io;
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};

use rustix::net::netlink::SocketAddrNetlink;
use rustix::net::{AddressFamily, RecvFlags, SocketFlags, SocketType};

use crate::kernel::nl;

const RTMGRP_LINK: u32 = 0x1;
const RTMGRP_IPV4_IFADDR: u32 = 0x10;
const RTMGRP_IPV4_ROUTE: u32 = 0x40;
const RTMGRP_IPV6_IFADDR: u32 = 0x100;
const RTMGRP_IPV6_ROUTE: u32 = 0x400;
const RTM_NEWLINK: u16 = 16;
const RTM_DELLINK: u16 = 17;
const RTM_NEWADDR: u16 = 20;
const RTM_DELADDR: u16 = 21;
const RTM_NEWROUTE: u16 = 24;
const RTM_DELROUTE: u16 = 25;
const RTA_OIF: u16 = 4;
const RT_TABLE_MAIN: u8 = 254;

/// What one rtnetlink notification is about, if it matters for roaming.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetEvent {
    Link(i32),
    Addr(i32),
    Route(Option<i32>),
}

/// Parse one notification (header included). None: not a roaming event.
pub fn parse_event(msg: &[u8]) -> Option<NetEvent> {
    if msg.len() < 16 {
        return None;
    }
    let ty = u16::from_ne_bytes([msg[4], msg[5]]);
    let body = &msg[16..];
    let index = |b: &[u8]| b.get(4..8).map(|x| i32::from_ne_bytes([x[0], x[1], x[2], x[3]]));
    match ty {
        RTM_NEWLINK | RTM_DELLINK => index(body).map(NetEvent::Link),
        RTM_NEWADDR | RTM_DELADDR => index(body).map(NetEvent::Addr),
        RTM_NEWROUTE | RTM_DELROUTE => {
            // rtmsg: family, dst_len, src_len, tos, table, protocol, scope, type, flags(u32)
            if body.len() < 12 || body[4] != RT_TABLE_MAIN {
                return None;
            }
            let oif = nl::attrs(&body[12..]).find(|(t, _)| *t == RTA_OIF).and_then(|(_, v)| nl::get_u32(v)).map(|v| v as i32);
            Some(NetEvent::Route(oif))
        }
        _ => None,
    }
}

/// Split a datagram into netlink messages.
pub fn messages(mut buf: &[u8]) -> impl Iterator<Item = &[u8]> {
    std::iter::from_fn(move || {
        if buf.len() < 16 {
            return None;
        }
        let len = u32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
        if len < 16 || len > buf.len() {
            return None;
        }
        let (m, rest) = buf.split_at(len);
        buf = &rest[(len.next_multiple_of(4) - len).min(rest.len())..];
        Some(m)
    })
}

pub struct NetWatch {
    fd: OwnedFd,
    ignore: Vec<String>,
}

impl AsFd for NetWatch {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.fd.as_fd()
    }
}

impl NetWatch {
    /// `ignore`: interfaces whose events never count (the mesh interface, `lo`).
    pub fn open(ignore: &[&str]) -> io::Result<Self> {
        let fd = rustix::net::socket_with(AddressFamily::NETLINK, SocketType::RAW, SocketFlags::CLOEXEC | SocketFlags::NONBLOCK, None)?;
        let groups = RTMGRP_LINK | RTMGRP_IPV4_IFADDR | RTMGRP_IPV4_ROUTE | RTMGRP_IPV6_IFADDR | RTMGRP_IPV6_ROUTE;
        rustix::net::bind(&fd, &SocketAddrNetlink::new(0, groups))?;
        Ok(Self { fd, ignore: ignore.iter().map(|s| s.to_string()).collect() })
    }

    /// Read every pending notification; true if any is about an interface we don't ignore.
    pub fn drain(&self) -> bool {
        let ignored: Vec<i32> = self.ignore.iter().filter_map(|n| crate::kernel::rtnl::ifindex(n).ok().flatten()).collect();
        let mut changed = false;
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            let n = match rustix::net::recv(&self.fd, &mut buf, RecvFlags::empty()) {
                Ok((n, _)) => n,
                // ENOBUFS: we fell behind; something changed for sure.
                Err(rustix::io::Errno::NOBUFS) => {
                    changed = true;
                    continue;
                }
                Err(_) => return changed,
            };
            for m in messages(&buf[..n]) {
                changed |= match parse_event(m) {
                    Some(NetEvent::Link(i) | NetEvent::Addr(i) | NetEvent::Route(Some(i))) => !ignored.contains(&i),
                    Some(NetEvent::Route(None)) => true,
                    None => false,
                };
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(ty: u16, body: &[u8]) -> Vec<u8> {
        let mut m = Vec::new();
        m.extend(((16 + body.len()) as u32).to_ne_bytes());
        m.extend(ty.to_ne_bytes());
        m.extend([0u8; 10]);
        m.extend(body);
        m
    }

    #[test]
    fn parses_link_address_and_main_table_route_events_only() {
        let mut addr = vec![2u8, 24, 0, 0];
        addr.extend(7i32.to_ne_bytes());
        assert_eq!(parse_event(&msg(RTM_NEWADDR, &addr)), Some(NetEvent::Addr(7)));
        let mut link = vec![0u8, 0, 1, 0];
        link.extend(3i32.to_ne_bytes());
        link.extend([0u8; 8]);
        assert_eq!(parse_event(&msg(RTM_DELLINK, &link)), Some(NetEvent::Link(3)));
        let mut route = vec![2u8, 0, 0, 0, RT_TABLE_MAIN, 3, 0, 1, 0, 0, 0, 0];
        route.extend(8u16.to_ne_bytes());
        route.extend(RTA_OIF.to_ne_bytes());
        route.extend(9u32.to_ne_bytes());
        assert_eq!(parse_event(&msg(RTM_NEWROUTE, &route)), Some(NetEvent::Route(Some(9))));
        route[4] = 255; // the local table follows address changes; those come as Addr
        assert_eq!(parse_event(&msg(RTM_NEWROUTE, &route)), None);
        assert_eq!(parse_event(&msg(2, &[0; 20])), None);
        assert_eq!(parse_event(&[0; 8]), None);
        // Two messages in one datagram.
        let both = [msg(RTM_NEWADDR, &addr), msg(RTM_DELLINK, &link)].concat();
        assert_eq!(messages(&both).filter_map(parse_event).collect::<Vec<_>>(), vec![NetEvent::Addr(7), NetEvent::Link(3)]);
    }
}
