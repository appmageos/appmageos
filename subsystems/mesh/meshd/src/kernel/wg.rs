//! WireGuard over generic netlink (uapi linux/wireguard.h, family "wireguard" v1).
//! Builders are pure; `Wg` resolves the family id once and sends them.

use std::io;
use std::net::{IpAddr, SocketAddr};

use super::nl::{self, Msg, NLM_F_ACK, NLM_F_DUMP, NLM_F_REQUEST, Socket};
use crate::apply::{PeerConfig, PeerStats};

const GENL_ID_CTRL: u16 = 0x10;
const CTRL_CMD_GETFAMILY: u8 = 3;
const CTRL_ATTR_FAMILY_ID: u16 = 1;
const CTRL_ATTR_FAMILY_NAME: u16 = 2;
const WG_GENL_VERSION: u8 = 1;
const WG_CMD_GET_DEVICE: u8 = 0;
const WG_CMD_SET_DEVICE: u8 = 1;
const WGDEVICE_A_IFNAME: u16 = 2;
const WGDEVICE_A_PRIVATE_KEY: u16 = 3;
const WGDEVICE_A_LISTEN_PORT: u16 = 6;
const WGDEVICE_A_PEERS: u16 = 8;
const WGPEER_A_PUBLIC_KEY: u16 = 1;
const WGPEER_A_FLAGS: u16 = 3;
const WGPEER_A_ENDPOINT: u16 = 4;
const WGPEER_A_PERSISTENT_KEEPALIVE_INTERVAL: u16 = 5;
const WGPEER_A_LAST_HANDSHAKE_TIME: u16 = 6;
const WGPEER_A_RX_BYTES: u16 = 7;
const WGPEER_A_TX_BYTES: u16 = 8;
const WGPEER_A_ALLOWEDIPS: u16 = 9;
const WGALLOWEDIP_A_FAMILY: u16 = 1;
const WGALLOWEDIP_A_IPADDR: u16 = 2;
const WGALLOWEDIP_A_CIDR_MASK: u16 = 3;
pub const WGPEER_F_REMOVE_ME: u32 = 1;
pub const WGPEER_F_REPLACE_ALLOWEDIPS: u32 = 2;
pub const WGPEER_F_UPDATE_ONLY: u32 = 4;
/// Peers per message: keeps each request well under the netlink buffer.
pub const PEERS_PER_MESSAGE: usize = 32;
/// NAT keepalive (seconds).
pub const KEEPALIVE_S: u16 = 25;

pub fn get_family(seq: u32) -> Vec<u8> {
    get_family_named(seq, "wireguard")
}

pub fn get_family_named(seq: u32, name: &str) -> Vec<u8> {
    let mut m = Msg::new(GENL_ID_CTRL, NLM_F_REQUEST | NLM_F_ACK, seq).header(&[CTRL_CMD_GETFAMILY, 1, 0, 0]);
    m.str(CTRL_ATTR_FAMILY_NAME, name);
    m.finish()
}

pub fn parse_family(payload: &[u8]) -> Option<u16> {
    nl::find(payload.get(4..)?, CTRL_ATTR_FAMILY_ID).and_then(nl::get_u16)
}

/// "100.64.0.2/32" → (family, address bytes, mask).
pub fn parse_prefix(s: &str) -> Option<(u8, Vec<u8>, u8)> {
    let (addr, mask) = s.split_once('/').unwrap_or((s, ""));
    let ip: IpAddr = addr.parse().ok()?;
    let (fam, bytes, max) = match ip {
        IpAddr::V4(a) => (nl::AF_INET, a.octets().to_vec(), 32),
        IpAddr::V6(a) => (nl::AF_INET6, a.octets().to_vec(), 128),
    };
    let mask = if mask.is_empty() { max } else { mask.parse().ok().filter(|m| *m <= max)? };
    Some((fam, bytes, mask))
}

/// sockaddr_in / sockaddr_in6 as the kernel expects in WGPEER_A_ENDPOINT.
pub fn sockaddr(ep: &SocketAddr) -> Vec<u8> {
    match ep {
        SocketAddr::V4(a) => {
            let mut b = Vec::with_capacity(16);
            b.extend_from_slice(&(nl::AF_INET as u16).to_ne_bytes());
            b.extend_from_slice(&a.port().to_be_bytes());
            b.extend_from_slice(&a.ip().octets());
            b.extend_from_slice(&[0; 8]);
            b
        }
        SocketAddr::V6(a) => {
            let mut b = Vec::with_capacity(28);
            b.extend_from_slice(&(nl::AF_INET6 as u16).to_ne_bytes());
            b.extend_from_slice(&a.port().to_be_bytes());
            b.extend_from_slice(&a.flowinfo().to_be_bytes());
            b.extend_from_slice(&a.ip().octets());
            b.extend_from_slice(&a.scope_id().to_ne_bytes());
            b
        }
    }
}

fn parse_sockaddr(b: &[u8]) -> Option<SocketAddr> {
    let fam = nl::get_u16(b)? as u8;
    let port = u16::from_be_bytes(b.get(2..4)?.try_into().ok()?);
    match fam {
        nl::AF_INET => Some(SocketAddr::from((<[u8; 4]>::try_from(b.get(4..8)?).ok()?, port))),
        nl::AF_INET6 => Some(SocketAddr::from((<[u8; 16]>::try_from(b.get(8..24)?).ok()?, port))),
        _ => None,
    }
}

/// What to do with one peer in a SET_DEVICE.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerOp {
    /// Add the peer, or add allowed-IPs to it (never removes). No endpoint and no keepalive:
    /// a new peer stays silent until `Endpoint` gives it the path meshd decided. Linux sends
    /// one handshake initiation per 5 s (REKEY_TIMEOUT), and the keepalive that adding a peer
    /// fires would spend it on the map's first hint, often unreachable (a NATed host
    /// address); the peer's own initiation, arriving before this map, was dropped too. Both
    /// sides then waited 5 s (PF7, acceptance run 2026-12-14). With no endpoint, packets are
    /// dropped before they can start a handshake.
    Widen,
    /// `Widen` plus the map's first hint as endpoint and the keepalive: only when meshd has
    /// no relay thread, so no path manager will ever set an endpoint (the pre-P2 behaviour).
    WidenHinted,
    /// Point an existing peer at an endpoint, with the NAT keepalive. On a peer that had none
    /// (just added) the keepalive goes out at once, so the first handshake takes this path.
    Endpoint,
    /// Set its allowed-IPs to exactly the given set (peer must exist).
    Replace,
    Remove,
}

pub struct DeviceSet<'a> {
    pub ifname: &'a str,
    pub private_key: Option<&'a [u8; 32]>,
    pub listen_port: Option<u16>,
}

/// One SET_DEVICE message for these peers. Keys that don't decode are an error.
pub fn set_device(family: u16, seq: u32, dev: &DeviceSet, peers: &[PeerConfig], op: PeerOp) -> io::Result<Vec<u8>> {
    let mut m = Msg::new(family, NLM_F_REQUEST | NLM_F_ACK, seq).header(&[WG_CMD_SET_DEVICE, WG_GENL_VERSION, 0, 0]);
    m.str(WGDEVICE_A_IFNAME, dev.ifname);
    if let Some(k) = dev.private_key {
        m.attr(WGDEVICE_A_PRIVATE_KEY, k);
    }
    if let Some(p) = dev.listen_port {
        m.u16(WGDEVICE_A_LISTEN_PORT, p);
    }
    if !peers.is_empty() {
        m.nest(WGDEVICE_A_PEERS);
        for p in peers {
            let key = crate::map::key32(&p.node_key).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "wireguard: bad peer key"))?;
            m.nest(0);
            m.attr(WGPEER_A_PUBLIC_KEY, &key);
            let flags = match op {
                PeerOp::Widen | PeerOp::WidenHinted => 0,
                PeerOp::Endpoint => WGPEER_F_UPDATE_ONLY,
                PeerOp::Replace => WGPEER_F_REPLACE_ALLOWEDIPS | WGPEER_F_UPDATE_ONLY,
                PeerOp::Remove => WGPEER_F_REMOVE_ME,
            };
            m.u32(WGPEER_A_FLAGS, flags);
            if op == PeerOp::Endpoint {
                let ep = p.endpoints.iter().find_map(|e| e.parse::<SocketAddr>().ok()).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "wireguard: no endpoint"))?;
                m.attr(WGPEER_A_ENDPOINT, &sockaddr(&ep));
                m.u16(WGPEER_A_PERSISTENT_KEEPALIVE_INTERVAL, KEEPALIVE_S);
            } else if op != PeerOp::Remove {
                if op == PeerOp::WidenHinted {
                    if let Some(ep) = p.endpoints.iter().find_map(|e| e.parse::<SocketAddr>().ok()) {
                        m.attr(WGPEER_A_ENDPOINT, &sockaddr(&ep));
                    }
                    m.u16(WGPEER_A_PERSISTENT_KEEPALIVE_INTERVAL, KEEPALIVE_S);
                }
                m.nest(WGPEER_A_ALLOWEDIPS);
                for ip in &p.allowed_ips {
                    let (fam, bytes, mask) = parse_prefix(ip).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "wireguard: bad allowed-ip"))?;
                    m.nest(0);
                    m.u16(WGALLOWEDIP_A_FAMILY, fam as u16);
                    m.attr(WGALLOWEDIP_A_IPADDR, &bytes);
                    m.u8(WGALLOWEDIP_A_CIDR_MASK, mask);
                    m.end();
                }
                m.end();
            }
            m.end();
        }
        m.end();
    }
    Ok(m.finish())
}

pub fn get_device(family: u16, seq: u32, ifname: &str) -> Vec<u8> {
    let mut m = Msg::new(family, NLM_F_REQUEST | NLM_F_ACK | NLM_F_DUMP, seq).header(&[WG_CMD_GET_DEVICE, WG_GENL_VERSION, 0, 0]);
    m.str(WGDEVICE_A_IFNAME, ifname);
    m.finish()
}

/// Peers from GET_DEVICE replies (a device may span several messages).
pub fn parse_peers(payloads: &[Vec<u8>]) -> Vec<PeerStats> {
    use base64::Engine;
    let mut out = Vec::new();
    for payload in payloads {
        let Some(attrs) = payload.get(4..) else { continue };
        let Some(peers) = nl::find(attrs, WGDEVICE_A_PEERS) else { continue };
        for (_, peer) in nl::attrs(peers) {
            let Some(key) = nl::find(peer, WGPEER_A_PUBLIC_KEY).filter(|k| k.len() == 32) else { continue };
            let hs = nl::find(peer, WGPEER_A_LAST_HANDSHAKE_TIME).and_then(|t| {
                let sec = i64::from_ne_bytes(t.get(..8)?.try_into().ok()?);
                let nsec = i64::from_ne_bytes(t.get(8..16)?.try_into().ok()?);
                (sec > 0).then_some(sec * 1000 + nsec / 1_000_000)
            });
            out.push(PeerStats {
                node_key: base64::engine::general_purpose::STANDARD.encode(key),
                endpoint: nl::find(peer, WGPEER_A_ENDPOINT).and_then(parse_sockaddr).map(|a| a.to_string()),
                last_handshake_ms: hs,
                rx_bytes: nl::find(peer, WGPEER_A_RX_BYTES).and_then(nl::get_u64).unwrap_or(0),
                tx_bytes: nl::find(peer, WGPEER_A_TX_BYTES).and_then(nl::get_u64).unwrap_or(0),
            });
        }
    }
    out
}

/// The live WireGuard device: generic netlink socket and the resolved family.
pub struct Wg {
    sock: Socket,
    family: u16,
}

impl Wg {
    pub fn open() -> io::Result<Self> {
        let mut sock = Socket::open(Some(rustix::net::netlink::GENERIC))?;
        let seq = sock.next_seq();
        let replies = sock.request(&get_family(seq))?;
        let family = replies.iter().find_map(|r| parse_family(&r.payload)).ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "wireguard genl family not found"))?;
        Ok(Self { sock, family })
    }

    pub fn set(&mut self, dev: &DeviceSet, peers: &[PeerConfig], op: PeerOp) -> io::Result<()> {
        if peers.is_empty() {
            let seq = self.sock.next_seq();
            self.sock.request(&set_device(self.family, seq, dev, &[], op)?)?;
            return Ok(());
        }
        for (i, chunk) in peers.chunks(PEERS_PER_MESSAGE).enumerate() {
            let seq = self.sock.next_seq();
            // Device fields go in the first message only.
            let d = if i == 0 { DeviceSet { ifname: dev.ifname, private_key: dev.private_key, listen_port: dev.listen_port } } else { DeviceSet { ifname: dev.ifname, private_key: None, listen_port: None } };
            self.sock.request(&set_device(self.family, seq, &d, chunk, op)?)?;
        }
        Ok(())
    }

    pub fn peers(&mut self, ifname: &str) -> io::Result<Vec<PeerStats>> {
        let seq = self.sock.next_seq();
        let replies = self.sock.request(&get_device(self.family, seq, ifname))?;
        Ok(parse_peers(&replies.into_iter().map(|r| r.payload).collect::<Vec<_>>()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn peer(key_byte: u8, ips: &[&str], ep: Option<&str>) -> PeerConfig {
        use base64::Engine;
        PeerConfig {
            node_key: base64::engine::general_purpose::STANDARD.encode([key_byte; 32]),
            allowed_ips: ips.iter().map(|s| s.to_string()).collect::<BTreeSet<_>>(),
            endpoints: ep.into_iter().map(String::from).collect(),
        }
    }

    fn peer_attrs(msg: &[u8]) -> Vec<Vec<u8>> {
        let peers = nl::find(&msg[20..], WGDEVICE_A_PEERS).unwrap();
        nl::attrs(peers).map(|(_, p)| p.to_vec()).collect()
    }

    #[test]
    fn widen_adds_peers_with_allowed_ips_only_never_an_endpoint_or_keepalive() {
        let dev = DeviceSet { ifname: "amesh0", private_key: Some(&[9; 32]), listen_port: Some(41641) };
        let msg = set_device(0x1d, 5, &dev, &[peer(1, &["100.64.0.2/32", "fd9d:f7b6:ba59::2/128"], Some("192.0.2.4:41641"))], PeerOp::Widen).unwrap();
        assert_eq!(&msg[4..6], &0x1du16.to_ne_bytes());
        assert_eq!(&msg[16..18], &[WG_CMD_SET_DEVICE, 1]);
        let attrs = &msg[20..];
        assert_eq!(nl::find(attrs, WGDEVICE_A_IFNAME).unwrap(), b"amesh0\0");
        assert_eq!(nl::find(attrs, WGDEVICE_A_PRIVATE_KEY).unwrap(), &[9; 32]);
        assert_eq!(nl::get_u16(nl::find(attrs, WGDEVICE_A_LISTEN_PORT).unwrap()), Some(41641));
        let p = &peer_attrs(&msg)[0];
        assert_eq!(nl::find(p, WGPEER_A_PUBLIC_KEY).unwrap(), &[1; 32]);
        assert_eq!(nl::get_u32(nl::find(p, WGPEER_A_FLAGS).unwrap()), Some(0), "widen never replaces allowed-ips");
        // Adding a peer with a keepalive fires a handshake at once, to the first hint: that
        // spends the kernel's one initiation per 5 s on a path that may not work.
        assert!(nl::find(p, WGPEER_A_ENDPOINT).is_none(), "the path manager sets the endpoint");
        assert!(nl::find(p, WGPEER_A_PERSISTENT_KEEPALIVE_INTERVAL).is_none(), "and the keepalive with it");
        let ips: Vec<(u16, Vec<u8>, u8)> = nl::attrs(nl::find(p, WGPEER_A_ALLOWEDIPS).unwrap())
            .map(|(_, a)| (nl::get_u16(nl::find(a, WGALLOWEDIP_A_FAMILY).unwrap()).unwrap(), nl::find(a, WGALLOWEDIP_A_IPADDR).unwrap().to_vec(), nl::find(a, WGALLOWEDIP_A_CIDR_MASK).unwrap()[0]))
            .collect();
        assert_eq!(ips[0], (2, vec![100, 64, 0, 2], 32));
        assert_eq!((ips[1].0, ips[1].1.len(), ips[1].2), (10, 16, 128));
    }

    #[test]
    fn without_a_relay_widen_takes_the_first_hint_and_the_keepalive() {
        let dev = DeviceSet { ifname: "amesh0", private_key: None, listen_port: None };
        let msg = set_device(0x1d, 3, &dev, &[peer(1, &["100.64.0.2/32"], Some("192.0.2.4:41641"))], PeerOp::WidenHinted).unwrap();
        let p = &peer_attrs(&msg)[0];
        assert_eq!(nl::get_u32(nl::find(p, WGPEER_A_FLAGS).unwrap()), Some(0));
        assert_eq!(&nl::find(p, WGPEER_A_ENDPOINT).unwrap()[2..8], &[0xa2, 0xa9, 192, 0, 2, 4]);
        assert_eq!(nl::get_u16(nl::find(p, WGPEER_A_PERSISTENT_KEEPALIVE_INTERVAL).unwrap()), Some(25));
        assert!(nl::find(p, WGPEER_A_ALLOWEDIPS).is_some());
    }

    #[test]
    fn endpoint_moves_an_existing_peer_and_sets_its_keepalive_only() {
        let dev = DeviceSet { ifname: "amesh0", private_key: None, listen_port: None };
        let msg = set_device(0x1d, 2, &dev, &[peer(1, &[], Some("192.0.2.4:41641"))], PeerOp::Endpoint).unwrap();
        let p = &peer_attrs(&msg)[0];
        assert_eq!(nl::get_u32(nl::find(p, WGPEER_A_FLAGS).unwrap()), Some(WGPEER_F_UPDATE_ONLY), "never creates a peer");
        let ep = nl::find(p, WGPEER_A_ENDPOINT).unwrap();
        assert_eq!(ep.len(), 16);
        assert_eq!(&ep[2..8], &[0xa2, 0xa9, 192, 0, 2, 4], "port big-endian then address");
        assert_eq!(nl::get_u16(nl::find(p, WGPEER_A_PERSISTENT_KEEPALIVE_INTERVAL).unwrap()), Some(25));
        assert!(nl::find(p, WGPEER_A_ALLOWEDIPS).is_none(), "routes are not touched");
        assert!(set_device(0x1d, 2, &dev, &[peer(1, &[], None)], PeerOp::Endpoint).is_err(), "an endpoint is required");
    }

    #[test]
    fn replace_and_remove_set_the_right_flags_and_nothing_else() {
        let dev = DeviceSet { ifname: "amesh0", private_key: None, listen_port: None };
        let r = set_device(0x1d, 1, &dev, &[peer(2, &["100.64.0.3/32"], Some("192.0.2.9:1"))], PeerOp::Replace).unwrap();
        assert!(nl::find(&r[20..], WGDEVICE_A_PRIVATE_KEY).is_none());
        let p = &peer_attrs(&r)[0];
        assert_eq!(nl::get_u32(nl::find(p, WGPEER_A_FLAGS).unwrap()), Some(WGPEER_F_REPLACE_ALLOWEDIPS | WGPEER_F_UPDATE_ONLY));
        assert!(nl::find(p, WGPEER_A_ENDPOINT).is_none(), "narrowing never moves the endpoint");
        let d = set_device(0x1d, 1, &dev, &[peer(3, &["100.64.0.4/32"], None)], PeerOp::Remove).unwrap();
        let p = &peer_attrs(&d)[0];
        assert_eq!(nl::get_u32(nl::find(p, WGPEER_A_FLAGS).unwrap()), Some(WGPEER_F_REMOVE_ME));
        assert!(nl::find(p, WGPEER_A_ALLOWEDIPS).is_none());
        assert!(set_device(0x1d, 1, &dev, &[peer(3, &["not-an-ip"], None)], PeerOp::Widen).is_err());
    }

    #[test]
    fn family_and_peer_replies_parse() {
        let mut m = Msg::new(0x10, 0, 1).header(&[1, 1, 0, 0]);
        m.u16(CTRL_ATTR_FAMILY_ID, 0x1d).str(CTRL_ATTR_FAMILY_NAME, "wireguard");
        let b = m.finish();
        assert_eq!(parse_family(&b[16..]), Some(0x1d));

        let mut r = Msg::new(0x1d, 0, 1).header(&[WG_CMD_GET_DEVICE, 1, 0, 0]);
        r.nest(WGDEVICE_A_PEERS).nest(0);
        r.attr(WGPEER_A_PUBLIC_KEY, &[7; 32]);
        r.attr(WGPEER_A_ENDPOINT, &sockaddr(&"[2001:db8::1]:51820".parse().unwrap()));
        let mut ts = 1_797_156_000i64.to_ne_bytes().to_vec();
        ts.extend_from_slice(&500_000_000i64.to_ne_bytes());
        r.attr(WGPEER_A_LAST_HANDSHAKE_TIME, &ts);
        r.attr(WGPEER_A_RX_BYTES, &10u64.to_ne_bytes()).attr(WGPEER_A_TX_BYTES, &20u64.to_ne_bytes());
        r.end().end();
        let b = r.finish();
        let peers = parse_peers(&[b[16..].to_vec()]);
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0].endpoint.as_deref(), Some("[2001:db8::1]:51820"));
        assert_eq!(peers[0].last_handshake_ms, Some(1_797_156_000_500));
        assert_eq!((peers[0].rx_bytes, peers[0].tx_bytes), (10, 20));
    }

    #[test]
    fn large_peer_sets_split_into_bounded_messages() {
        let dev = DeviceSet { ifname: "amesh0", private_key: None, listen_port: None };
        let peers: Vec<_> = (0..PEERS_PER_MESSAGE as u8).map(|i| peer(i, &["100.64.0.9/32"], None)).collect();
        let one = set_device(0x1d, 1, &dev, &peers, PeerOp::Widen).unwrap();
        assert!(one.len() < 16 * 1024, "{} bytes for {} peers", one.len(), PEERS_PER_MESSAGE);
    }
}
