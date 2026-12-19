//! On-device map verification (spec §4.3c, §5.4, §11.2 T5): signature by a pinned
//! signer key, this node and tenant, strictly increasing `seq`, and I1 over the
//! map's own claims. Verdicts match the portal's JS reference (`MapVerifier`) on
//! the shared vectors.

use std::collections::{HashMap, HashSet};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use ed25519_dalek::{Signature, VerifyingKey};
use sha2::{Digest, Sha256};

use crate::map::{self, Envelope, Grant, PeerEntry, PeerMap};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reject {
    Malformed(String),
    UnknownKey,
    BadSignature,
    WrongNode,
    WrongTenant,
    StaleSeq { seq: u64, last: u64 },
    Isolation(Vec<String>),
    RevokedPeer(String),
}

impl Reject {
    /// The same codes the JS reference uses.
    pub fn code(&self) -> &'static str {
        match self {
            Reject::Malformed(_) => "malformed",
            Reject::UnknownKey => "unknown-key",
            Reject::BadSignature => "bad-signature",
            Reject::WrongNode => "wrong-node",
            Reject::WrongTenant => "wrong-tenant",
            Reject::StaleSeq { .. } => "stale-seq",
            Reject::Isolation(_) => "isolation",
            Reject::RevokedPeer(_) => "revoked-peer",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Verified {
    pub map: PeerMap,
    /// Past `notAfter`: still applied, but meshd asks for a fresh map first (§13.4).
    pub stale: bool,
    /// The verified envelope bytes, kept as last-known-good on commit.
    pub envelope: Vec<u8>,
}

/// How strictly `seq` is compared with the last applied one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeqRule {
    /// A new map: seq must be greater than the last applied (replay protection).
    Newer,
    /// Re-loading our own last-known-good at boot: seq may equal the last applied.
    AtLeast,
}

pub fn key_id_of(raw: &[u8; 32]) -> String {
    let digest = Sha256::digest(raw);
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

pub struct Verifier {
    node_id: String,
    tenant_id: String,
    keys: HashMap<String, VerifyingKey>,
}

impl Verifier {
    /// `trusted`: base64 raw public keys of the pinned signer (more than one during rotation, §11.4).
    pub fn new(node_id: &str, tenant_id: &str, trusted: &[String]) -> Result<Self, String> {
        let mut keys = HashMap::new();
        for b64 in trusted {
            let raw = map::key32(b64).ok_or("trusted key is not 32 bytes of base64")?;
            let key = VerifyingKey::from_bytes(&raw).map_err(|e| format!("trusted key invalid: {e}"))?;
            keys.insert(key_id_of(&raw), key);
        }
        Ok(Self { node_id: node_id.into(), tenant_id: tenant_id.into(), keys })
    }

    pub fn verify(&self, input: &[u8], last_seq: u64, now_ms: i64, rule: SeqRule) -> Result<Verified, Reject> {
        let env = map::decode_envelope(input).map_err(|m| Reject::Malformed(m.0))?;
        self.verify_envelope(env, input, last_seq, now_ms, rule)
    }

    fn verify_envelope(&self, env: Envelope, input: &[u8], last_seq: u64, now_ms: i64, rule: SeqRule) -> Result<Verified, Reject> {
        // Signature first: nothing in the map is trusted before it checks out.
        let key = self.keys.get(&env.key_id).ok_or(Reject::UnknownKey)?;
        let sig = Signature::from_bytes(&env.signature);
        key.verify_strict(&env.signed_bytes, &sig).map_err(|_| Reject::BadSignature)?;
        let map = env.map;
        if map.node != self.node_id {
            return Err(Reject::WrongNode);
        }
        if map.tenant_id != self.tenant_id {
            return Err(Reject::WrongTenant);
        }
        let seq_ok = match rule {
            SeqRule::Newer => map.seq > last_seq,
            SeqRule::AtLeast => map.seq >= last_seq,
        };
        if !seq_ok {
            return Err(Reject::StaleSeq { seq: map.seq, last: last_seq });
        }
        let violations = isolation_violations(&map, &self.tenant_id, now_ms);
        if !violations.is_empty() {
            return Err(Reject::Isolation(violations));
        }
        let revoked: HashSet<&str> = map.revoked.iter().map(String::as_str).collect();
        let mut seen = HashSet::new();
        for p in &map.peers {
            if revoked.contains(p.node_key.as_str()) {
                return Err(Reject::RevokedPeer(p.node_id.clone()));
            }
            if p.node_id == map.node {
                return Err(Reject::Malformed("map lists the node as its own peer".into()));
            }
            if !seen.insert((p.node_id.clone(), p.grant_id.clone())) {
                return Err(Reject::Malformed(format!("duplicate peer {}", p.node_id)));
            }
        }
        let not_after = map::iso_ms(&map.not_after).unwrap_or(i64::MIN);
        Ok(Verified { stale: now_ms >= not_after, map, envelope: input.to_vec() })
    }
}

fn grant_live(g: &Grant, now_ms: i64) -> bool {
    let Some(not_after) = map::iso_ms(&g.not_after) else { return false };
    if now_ms >= not_after || g.from_tenant == g.to_tenant {
        return false;
    }
    let accepted: HashSet<&str> = g.accepted_by.iter().map(|a| a.tenant_id.as_str()).collect();
    accepted.contains(g.from_tenant.as_str()) && accepted.contains(g.to_tenant.as_str())
}

fn grant_covers(g: &Grant, self_node: &str, self_tenant: &str, e: &PeerEntry) -> bool {
    let shared_side = |shared_node: &str, shared_tenant: &str, other_node: &str, other_tenant: &str| {
        g.nodes.iter().any(|n| n == shared_node)
            && shared_tenant == g.from_tenant
            && other_tenant == g.to_tenant
            && (g.to_node.is_empty() || g.to_node == other_node)
    };
    shared_side(&e.node_id, &e.tenant_id, self_node, self_tenant) || shared_side(self_node, self_tenant, &e.node_id, &e.tenant_id)
}

/// I1 over the map's claims, against this node's enrolled tenant. Empty when it holds.
pub fn isolation_violations(map: &PeerMap, self_tenant: &str, now_ms: i64) -> Vec<String> {
    let mut out = Vec::new();
    if map.tenant_id != self_tenant {
        out.push(format!("{}:wrong-tenant", map.node));
        return out;
    }
    let grants: HashMap<&str, &Grant> = map.grants.iter().map(|g| (g.id.as_str(), g)).collect();
    for e in &map.peers {
        if e.tenant_id == self_tenant {
            if e.grant_id.is_some() {
                out.push(format!("{}:grant-on-own-tenant", e.node_id));
            }
            continue;
        }
        let Some(gid) = &e.grant_id else {
            out.push(format!("{}:foreign-without-grant", e.node_id));
            continue;
        };
        let Some(g) = grants.get(gid.as_str()) else {
            out.push(format!("{}:grant-not-in-map", e.node_id));
            continue;
        };
        if !grant_live(g, now_ms) {
            out.push(format!("{}:grant-not-live", e.node_id));
            continue;
        }
        if !grant_covers(g, &map.node, self_tenant, e) {
            out.push(format!("{}:grant-does-not-cover", e.node_id));
            continue;
        }
        let within = e.ports.as_ref().is_some_and(|ports| ports.iter().all(|p| g.ports.iter().any(|q| q.proto == p.proto && q.port == p.port)));
        if !within {
            out.push(format!("{}:grant-ports-exceeded", e.node_id));
        }
    }
    out
}

/// Base64 public key → key id, for status output.
pub fn key_id_of_b64(b64: &str) -> Option<String> {
    let raw: [u8; 32] = B64.decode(b64).ok()?.try_into().ok()?;
    Some(key_id_of(&raw))
}
