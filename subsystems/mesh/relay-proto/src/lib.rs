//! Mesh relay wire format (spec §6.3 "Relay specifics": `{dstNodeKey, opaque WireGuard packet}`).
//!
//! One message per WebSocket binary frame on 443/TCP, or per datagram on 3478/UDP. A UDP
//! datagram carries `UDP_MAGIC | session(8) | message`; the magic's first byte (0xA5) is
//! outside STUN (0x00–0x3F) and TURN ChannelData (0x40–0x7F), so the UDP demultiplexer
//! can split them on the first byte (RFC 7983 ranges). `session` is zero in `Hello` and
//! the value the edge returned in `Welcome` afterwards, so a blind off-path sender can't
//! inject frames as a bound node.
//!
//! Edge-to-edge messages (`MeshMsg`) ride a length-prefixed stream over mTLS.
//!
//! This crate is the whole contract between appmage-meshd's relay client and the hosted relay:
//! no dependencies, no I/O. The relay server re-exports it as `appmage_edge_relay::frame`.
#![forbid(unsafe_code)]

pub const UDP_MAGIC: [u8; 4] = [0xA5, b'M', b'R', 0x01];
pub const UDP_HEADER: usize = UDP_MAGIC.len() + 8;
/// A WireGuard packet on a 1280 MTU fits easily; the cap keeps a hostile frame small.
pub const MAX_PAYLOAD: usize = 65_535;
pub const MAX_TOKEN: usize = 8192;

pub type NodeKey = [u8; 32];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientMsg {
    Hello { token: String },
    Send { dst: NodeKey, payload: Vec<u8> },
    Renew { token: String },
    Ping([u8; 8]),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum ErrorCode {
    AuthFailed = 1,
    Expired = 2,
    NotAuthenticated = 3,
    Replaced = 4,
    RateLimited = 5,
    Revoked = 6,
}

impl ErrorCode {
    fn from_u8(v: u8) -> Option<Self> {
        Some(match v {
            1 => ErrorCode::AuthFailed,
            2 => ErrorCode::Expired,
            3 => ErrorCode::NotAuthenticated,
            4 => ErrorCode::Replaced,
            5 => ErrorCode::RateLimited,
            6 => ErrorCode::Revoked,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EdgeMsg {
    Welcome { session: [u8; 8], token_exp: u64 },
    Recv { src: NodeKey, payload: Vec<u8> },
    Error(ErrorCode),
    Pong([u8; 8]),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameError(pub &'static str);

impl std::fmt::Display for FrameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "relay frame: {}", self.0)
    }
}

impl std::error::Error for FrameError {}

fn key(b: &[u8]) -> Result<NodeKey, FrameError> {
    b.get(..32).and_then(|k| k.try_into().ok()).ok_or(FrameError("short key"))
}

fn token(b: &[u8]) -> Result<String, FrameError> {
    if b.is_empty() || b.len() > MAX_TOKEN {
        return Err(FrameError("token length"));
    }
    String::from_utf8(b.to_vec()).map_err(|_| FrameError("token not utf-8"))
}

fn payload(b: &[u8]) -> Result<Vec<u8>, FrameError> {
    if b.len() > MAX_PAYLOAD {
        return Err(FrameError("payload too large"));
    }
    Ok(b.to_vec())
}

impl ClientMsg {
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::new();
        match self {
            ClientMsg::Hello { token } => {
                out.push(0x01);
                out.extend_from_slice(token.as_bytes());
            }
            ClientMsg::Send { dst, payload } => {
                out.push(0x02);
                out.extend_from_slice(dst);
                out.extend_from_slice(payload);
            }
            ClientMsg::Renew { token } => {
                out.push(0x03);
                out.extend_from_slice(token.as_bytes());
            }
            ClientMsg::Ping(p) => {
                out.push(0x04);
                out.extend_from_slice(p);
            }
        }
        out
    }

    pub fn decode(b: &[u8]) -> Result<Self, FrameError> {
        let (&t, rest) = b.split_first().ok_or(FrameError("empty"))?;
        Ok(match t {
            0x01 => ClientMsg::Hello { token: token(rest)? },
            0x02 => ClientMsg::Send { dst: key(rest)?, payload: payload(&rest[32..])? },
            0x03 => ClientMsg::Renew { token: token(rest)? },
            0x04 => ClientMsg::Ping(rest.try_into().map_err(|_| FrameError("ping length"))?),
            _ => return Err(FrameError("unknown client message")),
        })
    }
}

impl EdgeMsg {
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::new();
        match self {
            EdgeMsg::Welcome { session, token_exp } => {
                out.push(0x81);
                out.extend_from_slice(session);
                out.extend_from_slice(&token_exp.to_be_bytes());
            }
            EdgeMsg::Recv { src, payload } => {
                out.push(0x82);
                out.extend_from_slice(src);
                out.extend_from_slice(payload);
            }
            EdgeMsg::Error(code) => {
                out.push(0x83);
                out.push(*code as u8);
            }
            EdgeMsg::Pong(p) => {
                out.push(0x84);
                out.extend_from_slice(p);
            }
        }
        out
    }

    pub fn decode(b: &[u8]) -> Result<Self, FrameError> {
        let (&t, rest) = b.split_first().ok_or(FrameError("empty"))?;
        Ok(match t {
            0x81 if rest.len() == 16 => EdgeMsg::Welcome {
                session: rest[..8].try_into().map_err(|_| FrameError("welcome"))?,
                token_exp: u64::from_be_bytes(rest[8..].try_into().map_err(|_| FrameError("welcome"))?),
            },
            0x82 => EdgeMsg::Recv { src: key(rest)?, payload: payload(&rest[32..])? },
            0x83 if rest.len() == 1 => EdgeMsg::Error(ErrorCode::from_u8(rest[0]).ok_or(FrameError("error code"))?),
            0x84 => EdgeMsg::Pong(rest.try_into().map_err(|_| FrameError("pong length"))?),
            _ => return Err(FrameError("unknown edge message")),
        })
    }
}

/// `UDP_MAGIC | session | message`.
pub fn udp_wrap(session: &[u8; 8], msg: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(UDP_HEADER + msg.len());
    out.extend_from_slice(&UDP_MAGIC);
    out.extend_from_slice(session);
    out.extend_from_slice(msg);
    out
}

/// Split a relay datagram into `(session, message)`; `None` if it is not ours.
pub fn udp_unwrap(b: &[u8]) -> Option<([u8; 8], &[u8])> {
    if b.len() <= UDP_HEADER || b[..4] != UDP_MAGIC {
        return None;
    }
    Some((b[4..12].try_into().ok()?, &b[UDP_HEADER..]))
}

/// Edge-to-edge messages (DERP-style mesh, spec §6.3 "Relay-to-relay forwarding").
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MeshMsg {
    /// First message on a link: who is speaking (must match the mTLS certificate).
    Hello {
        edge_id: String,
    },
    /// A node holds a stream on the sending edge, with the identity from its token.
    Present {
        node: NodeKey,
        tenant: String,
        grants: Vec<String>,
    },
    Gone {
        node: NodeKey,
    },
    Fwd {
        src: NodeKey,
        dst: NodeKey,
        payload: Vec<u8>,
    },
    /// Sent every heartbeat so a dead link is noticed without waiting for TCP.
    Keepalive,
}

/// Largest edge-to-edge message body (a `Present` with 256 grants of 128 bytes).
pub const MAX_MESH_MSG: usize = 128 * 1024;

fn put_str(out: &mut Vec<u8>, s: &str) {
    let b = s.as_bytes();
    out.extend_from_slice(&(b.len().min(u16::MAX as usize) as u16).to_be_bytes());
    out.extend_from_slice(&b[..b.len().min(u16::MAX as usize)]);
}

fn get_str(b: &mut &[u8]) -> Result<String, FrameError> {
    if b.len() < 2 {
        return Err(FrameError("short string"));
    }
    let n = u16::from_be_bytes([b[0], b[1]]) as usize;
    let s = b.get(2..2 + n).ok_or(FrameError("short string"))?;
    *b = &b[2 + n..];
    String::from_utf8(s.to_vec()).map_err(|_| FrameError("string not utf-8"))
}

impl MeshMsg {
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::new();
        match self {
            MeshMsg::Hello { edge_id } => {
                out.push(0x01);
                put_str(&mut out, edge_id);
            }
            MeshMsg::Present { node, tenant, grants } => {
                out.push(0x02);
                out.extend_from_slice(node);
                put_str(&mut out, tenant);
                out.extend_from_slice(&(grants.len().min(u16::MAX as usize) as u16).to_be_bytes());
                for g in grants.iter().take(u16::MAX as usize) {
                    put_str(&mut out, g);
                }
            }
            MeshMsg::Gone { node } => {
                out.push(0x03);
                out.extend_from_slice(node);
            }
            MeshMsg::Fwd { src, dst, payload } => {
                out.push(0x04);
                out.extend_from_slice(src);
                out.extend_from_slice(dst);
                out.extend_from_slice(payload);
            }
            MeshMsg::Keepalive => out.push(0x05),
        }
        out
    }

    pub fn decode(b: &[u8]) -> Result<Self, FrameError> {
        let (&t, mut rest) = b.split_first().ok_or(FrameError("empty"))?;
        Ok(match t {
            0x01 => MeshMsg::Hello { edge_id: get_str(&mut rest)? },
            0x02 => {
                let node = key(rest)?;
                rest = &rest[32..];
                let tenant = get_str(&mut rest)?;
                if rest.len() < 2 {
                    return Err(FrameError("grants"));
                }
                let n = u16::from_be_bytes([rest[0], rest[1]]) as usize;
                rest = &rest[2..];
                if n > 256 {
                    return Err(FrameError("too many grants"));
                }
                let mut grants = Vec::with_capacity(n);
                for _ in 0..n {
                    grants.push(get_str(&mut rest)?);
                }
                MeshMsg::Present { node, tenant, grants }
            }
            0x03 => MeshMsg::Gone { node: key(rest)? },
            0x04 => {
                let src = key(rest)?;
                let dst = key(&rest[32..])?;
                MeshMsg::Fwd { src, dst, payload: payload(&rest[64..])? }
            }
            0x05 if rest.is_empty() => MeshMsg::Keepalive,
            _ => return Err(FrameError("unknown mesh message")),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips() {
        for m in [
            ClientMsg::Hello { token: "a.b.c".into() },
            ClientMsg::Send { dst: [3; 32], payload: vec![1, 2, 3] },
            ClientMsg::Renew { token: "x".into() },
            ClientMsg::Ping([9; 8]),
        ] {
            assert_eq!(ClientMsg::decode(&m.encode()).unwrap(), m);
        }
        for m in [
            EdgeMsg::Welcome { session: [1; 8], token_exp: 77 },
            EdgeMsg::Recv { src: [4; 32], payload: vec![] },
            EdgeMsg::Error(ErrorCode::Replaced),
            EdgeMsg::Pong([2; 8]),
        ] {
            assert_eq!(EdgeMsg::decode(&m.encode()).unwrap(), m);
        }
        for m in [
            MeshMsg::Hello { edge_id: "e1".into() },
            MeshMsg::Present { node: [5; 32], tenant: "t".into(), grants: vec!["g-1".into()] },
            MeshMsg::Gone { node: [6; 32] },
            MeshMsg::Fwd { src: [7; 32], dst: [8; 32], payload: vec![0; 100] },
            MeshMsg::Keepalive,
        ] {
            assert_eq!(MeshMsg::decode(&m.encode()).unwrap(), m);
        }
    }

    #[test]
    fn short_or_hostile_frames_are_errors_not_panics() {
        for b in [&[][..], &[0x02, 1, 2], &[0x04, 1], &[0x83], &[0x83, 99], &[0x7f], &[0x81, 0, 0]] {
            assert!(ClientMsg::decode(b).is_err() || EdgeMsg::decode(b).is_err());
        }
        assert!(MeshMsg::decode(&[0x02]).is_err());
        assert!(MeshMsg::decode(&[0x01, 0xff, 0xff, b'a']).is_err());
        assert!(ClientMsg::decode(&[0x02].iter().chain([0u8; 32].iter()).chain(vec![0u8; MAX_PAYLOAD + 1].iter()).copied().collect::<Vec<_>>()).is_err());
    }

    #[test]
    fn udp_magic_is_outside_stun_and_channel_data() {
        // RFC 7983: 0–3 STUN, 64–79 ChannelData; RFC 8656 channel numbers 0x4000–0x4FFF.
        assert!(UDP_MAGIC[0] > 0x7F);
        let wrapped = udp_wrap(&[1; 8], &[0x04, 0, 0, 0, 0, 0, 0, 0, 0]);
        let (s, m) = udp_unwrap(&wrapped).unwrap();
        assert_eq!(s, [1; 8]);
        assert_eq!(ClientMsg::decode(m).unwrap(), ClientMsg::Ping([0; 8]));
        assert!(udp_unwrap(&wrapped[..UDP_HEADER]).is_none());
        assert!(udp_unwrap(&[0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42, 0, 0, 0, 0, 0]).is_none());
    }
}
