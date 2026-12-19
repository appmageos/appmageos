//! Disco (spec §6.2): what two nodes say to each other to find a direct
//! path, keyed by their disco keys (X25519, `discoKey` in the map).
//!
//! - **Ping/pong are ICE connectivity checks** (the `is` crate): a STUN Binding request
//!   with a transaction id, answered with the observed source (XOR-MAPPED-ADDRESS).
//!   Both sides derive the ICE credentials from their disco keys (`ice_creds`), so a check
//!   carries MESSAGE-INTEGRITY that only the two peers can produce, and nothing has to be
//!   exchanged first. A response is accepted only for a transaction the agent sent.
//! - **`call-me-maybe`** carries a node's candidates. It travels through the relay (as a
//!   relay payload starting with `DISCO_MAGIC`, which WireGuard never sends) or through the
//!   portal frame. It is a NaCl box (X25519 + XSalsa20-Poly1305, `crypto_box`) with a
//!   24-byte random nonce and a timestamp; `Opener` drops a box older than 60 s or one whose
//!   nonce it has already seen.

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;

use crypto_box::aead::Aead;
use crypto_box::{PublicKey, SalsaBox, SecretKey};
use hmac::{Hmac, Mac};
use sha2::Sha256;

/// First bytes of a disco packet: not WireGuard (types 1–4), not STUN (top bits 00), not
/// the relay's UDP magic (`A5 4D 52`).
pub const DISCO_MAGIC: [u8; 4] = [0xA5, b'M', b'D', 0x01];
pub const MAX_AGE_S: u64 = 60;
const NONCE_LEN: usize = 24;
const REPLAY_WINDOW: usize = 512;
/// A box carries at most this many candidates.
pub const MAX_CANDIDATES: usize = 16;

const TYPE_CALL_ME_MAYBE: u8 = 0x01;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiscoMsg {
    CallMeMaybe { candidates: Vec<SocketAddr> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenError {
    Malformed,
    UnknownSender,
    BadBox,
    Stale,
    Replay,
}

pub fn is_disco(packet: &[u8]) -> bool {
    packet.len() > DISCO_MAGIC.len() && packet[..4] == DISCO_MAGIC
}

fn encode_addr(out: &mut Vec<u8>, a: &SocketAddr) {
    match a {
        SocketAddr::V4(v) => {
            out.push(4);
            out.extend_from_slice(&v.ip().octets());
        }
        SocketAddr::V6(v) => {
            out.push(6);
            out.extend_from_slice(&v.ip().octets());
        }
    }
    out.extend_from_slice(&a.port().to_be_bytes());
}

fn decode_addrs(mut b: &[u8]) -> Option<Vec<SocketAddr>> {
    let mut out = vec![];
    while !b.is_empty() {
        let (ip, rest): (std::net::IpAddr, &[u8]) = match b[0] {
            4 if b.len() >= 7 => (<[u8; 4]>::try_from(&b[1..5]).ok()?.into(), &b[5..]),
            6 if b.len() >= 19 => (<[u8; 16]>::try_from(&b[1..17]).ok()?.into(), &b[17..]),
            _ => return None,
        };
        let port = u16::from_be_bytes([rest[0], rest[1]]);
        out.push(SocketAddr::new(ip, port));
        b = &rest[2..];
        if out.len() > MAX_CANDIDATES {
            return None;
        }
    }
    Some(out)
}

impl DiscoMsg {
    fn encode(&self) -> Vec<u8> {
        match self {
            DiscoMsg::CallMeMaybe { candidates } => {
                let mut out = vec![TYPE_CALL_ME_MAYBE];
                for c in candidates.iter().take(MAX_CANDIDATES) {
                    encode_addr(&mut out, c);
                }
                out
            }
        }
    }

    fn decode(b: &[u8]) -> Option<Self> {
        match b.first()? {
            &TYPE_CALL_ME_MAYBE => Some(DiscoMsg::CallMeMaybe { candidates: decode_addrs(&b[1..])? }),
            _ => None,
        }
    }
}

/// Seal a message from `me` (our disco secret) to `peer` (their disco public key).
/// Layout: magic(4) | sender disco public(32) | nonce(24) | box(ts u64 BE | message).
pub fn seal(me: &[u8; 32], peer: &[u8; 32], now_s: u64, msg: &DiscoMsg) -> Vec<u8> {
    let secret = SecretKey::from(*me);
    let b = SalsaBox::new(&PublicKey::from(*peer), &secret);
    let mut nonce = [0u8; NONCE_LEN];
    getrandom::fill(&mut nonce).expect("getrandom");
    let mut plain = now_s.to_be_bytes().to_vec();
    plain.extend(msg.encode());
    let sealed = b.encrypt(&nonce.into(), plain.as_slice()).unwrap_or_default();
    let mut out = DISCO_MAGIC.to_vec();
    out.extend_from_slice(secret.public_key().as_bytes());
    out.extend_from_slice(&nonce);
    out.extend(sealed);
    out
}

/// Opens boxes for one local disco key, from the peers it knows, with a replay window.
pub struct Opener {
    me: [u8; 32],
    peers: HashMap<[u8; 32], SalsaBox>,
    seen: VecDeque<[u8; NONCE_LEN]>,
}

impl Opener {
    pub fn new(me: [u8; 32]) -> Self {
        Self { me, peers: HashMap::new(), seen: VecDeque::new() }
    }

    /// The disco keys boxes may come from (the map's peers).
    pub fn set_peers(&mut self, peers: impl IntoIterator<Item = [u8; 32]>) {
        let secret = SecretKey::from(self.me);
        let mut next = HashMap::new();
        for p in peers {
            let b = self.peers.remove(&p).unwrap_or_else(|| SalsaBox::new(&PublicKey::from(p), &secret));
            next.insert(p, b);
        }
        self.peers = next;
    }

    /// Returns the sender's disco key and the message.
    pub fn open(&mut self, packet: &[u8], now_s: u64) -> Result<([u8; 32], DiscoMsg), OpenError> {
        if !is_disco(packet) || packet.len() < 4 + 32 + NONCE_LEN + 16 + 8 {
            return Err(OpenError::Malformed);
        }
        let sender: [u8; 32] = packet[4..36].try_into().map_err(|_| OpenError::Malformed)?;
        let nonce: [u8; NONCE_LEN] = packet[36..60].try_into().map_err(|_| OpenError::Malformed)?;
        let b = self.peers.get(&sender).ok_or(OpenError::UnknownSender)?;
        let plain = b.decrypt(&nonce.into(), &packet[60..]).map_err(|_| OpenError::BadBox)?;
        if plain.len() < 9 {
            return Err(OpenError::Malformed);
        }
        let ts = u64::from_be_bytes(plain[..8].try_into().map_err(|_| OpenError::Malformed)?);
        if ts.abs_diff(now_s) > MAX_AGE_S {
            return Err(OpenError::Stale);
        }
        if self.seen.contains(&nonce) {
            return Err(OpenError::Replay);
        }
        self.seen.push_back(nonce);
        while self.seen.len() > REPLAY_WINDOW {
            self.seen.pop_front();
        }
        let msg = DiscoMsg::decode(&plain[8..]).ok_or(OpenError::Malformed)?;
        Ok((sender, msg))
    }
}

pub fn disco_public(secret: &[u8; 32]) -> [u8; 32] {
    *SecretKey::from(*secret).public_key().as_bytes()
}

/// ICE credentials for the checks between two nodes: (ours, theirs). Each side's ufrag and
/// password are HMAC-SHA256 of the X25519 shared secret over a label and the two public
/// keys in sender → receiver order, so both ends compute the same pair, swapped.
pub fn ice_creds(me: &[u8; 32], peer: &[u8; 32]) -> (is::IceCreds, is::IceCreds) {
    let shared = x25519_dalek::StaticSecret::from(*me).diffie_hellman(&x25519_dalek::PublicKey::from(*peer));
    let mine = disco_public(me);
    let derive = |from: &[u8; 32], to: &[u8; 32]| {
        let mut m = <Hmac<Sha256> as Mac>::new_from_slice(shared.as_bytes()).expect("hmac key");
        m.update(b"appmage-mesh ice v1");
        m.update(from);
        m.update(to);
        let h = m.finalize().into_bytes();
        let hex: String = h.iter().map(|b| format!("{b:02x}")).collect();
        is::IceCreds { ufrag: hex[..8].to_owned(), pass: hex[8..40].to_owned() }
    };
    (derive(&mine, peer), derive(peer, &mine))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(n: u8) -> ([u8; 32], [u8; 32]) {
        let s = [n; 32];
        (s, disco_public(&s))
    }

    #[test]
    fn call_me_maybe_round_trips_once_from_a_known_peer_only() {
        let (a, a_pub) = keys(1);
        let (b, b_pub) = keys(2);
        let (_, c_pub) = keys(3);
        let cands: Vec<SocketAddr> = vec!["192.168.1.5:41641".parse().unwrap(), "[2001:db8::5]:41641".parse().unwrap(), "203.0.113.9:6000".parse().unwrap()];
        let pkt = seal(&a, &b_pub, 1000, &DiscoMsg::CallMeMaybe { candidates: cands.clone() });
        assert!(is_disco(&pkt));
        let mut ob = Opener::new(b);
        assert_eq!(ob.open(&pkt, 1000), Err(OpenError::UnknownSender), "only map peers");
        ob.set_peers([a_pub, c_pub]);
        assert_eq!(ob.open(&pkt, 1030), Ok((a_pub, DiscoMsg::CallMeMaybe { candidates: cands })));
        assert_eq!(ob.open(&pkt, 1030), Err(OpenError::Replay));
        // Too old, or from the future.
        let old = seal(&a, &b_pub, 1000, &DiscoMsg::CallMeMaybe { candidates: vec![] });
        assert_eq!(ob.open(&old, 1061), Err(OpenError::Stale));
        let fut = seal(&a, &b_pub, 1100, &DiscoMsg::CallMeMaybe { candidates: vec![] });
        assert_eq!(ob.open(&fut, 1000), Err(OpenError::Stale));
        // Tampered, or sealed for someone else.
        let mut bad = seal(&a, &b_pub, 1000, &DiscoMsg::CallMeMaybe { candidates: vec![] });
        let n = bad.len() - 1;
        bad[n] ^= 1;
        assert_eq!(ob.open(&bad, 1000), Err(OpenError::BadBox));
        let other = seal(&a, &c_pub, 1000, &DiscoMsg::CallMeMaybe { candidates: vec![] });
        assert_eq!(ob.open(&other, 1000), Err(OpenError::BadBox));
        // A forged sender key (c's) doesn't open with a's box.
        let mut forged = seal(&a, &b_pub, 1000, &DiscoMsg::CallMeMaybe { candidates: vec![] });
        forged[4..36].copy_from_slice(&c_pub);
        assert_eq!(ob.open(&forged, 1000), Err(OpenError::BadBox));
    }

    #[test]
    fn both_ends_derive_the_same_ice_credentials_swapped_and_others_differ() {
        let (a, a_pub) = keys(1);
        let (b, b_pub) = keys(2);
        let (c, _) = keys(3);
        let (a_mine, a_theirs) = ice_creds(&a, &b_pub);
        let (b_mine, b_theirs) = ice_creds(&b, &a_pub);
        assert_eq!(a_mine, b_theirs);
        assert_eq!(a_theirs, b_mine);
        assert_ne!(a_mine, a_theirs);
        assert_ne!(ice_creds(&c, &b_pub).0, a_mine);
        assert!(a_mine.ufrag.len() >= 4 && a_mine.pass.len() >= 22);
    }

    #[test]
    fn junk_never_decodes() {
        assert_eq!(DiscoMsg::decode(&[0x01, 9, 1, 2]), None);
        assert_eq!(DiscoMsg::decode(&[0x7F]), None);
        let mut many = vec![TYPE_CALL_ME_MAYBE];
        for _ in 0..=MAX_CANDIDATES {
            encode_addr(&mut many, &"1.2.3.4:5".parse().unwrap());
        }
        assert_eq!(DiscoMsg::decode(&many), None);
        assert!(!is_disco(&[1, 0, 0, 0, 9]));
    }
}
