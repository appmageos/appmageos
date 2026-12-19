//! Test helpers: signing maps the way appmage-signer does, a fake data plane with
//! failure injection, temp state directories and a seeded PRNG.
#![allow(dead_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use appmage_meshd::apply::{DataPlane, PeerConfig, PlaneError};
use appmage_meshd::jcs;
use appmage_meshd::map::Tuple;
use appmage_meshd::verify::key_id_of;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{Value, json};

pub const NOW: i64 = 1_797_156_000_000; // 2026-12-13T10:00:00Z

pub fn signing_key(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32])
}

pub fn public_b64(k: &SigningKey) -> String {
    B64.encode(k.verifying_key().to_bytes())
}

pub fn envelope(map: &Value, key: &SigningKey) -> Vec<u8> {
    let bytes = jcs::canonicalize(map).expect("canonical");
    let sig = key.sign(bytes.as_bytes());
    let env = json!({ "v": 1, "keyId": key_id_of(&key.verifying_key().to_bytes()), "map": map, "sig": B64.encode(sig.to_bytes()) });
    serde_json::to_vec(&env).unwrap()
}

pub fn fake_key(label: &str) -> String {
    use sha2::{Digest, Sha256};
    B64.encode(Sha256::digest(label.as_bytes()))
}

pub fn peer(node: &str, tenant: &str, ip: &str) -> Value {
    json!({ "nodeId": node, "tenantId": tenant, "nodeKey": fake_key(node), "discoKey": fake_key(&format!("d-{node}")),
            "addresses": [format!("{ip}/32")], "dnsName": format!("{node}.x"), "endpoints": [], "keyNotAfter": "2027-03-01T00:00:00Z" })
}

pub fn tuple(src: &str, proto: &str, ports: &str) -> Value {
    json!({ "src": src, "proto": proto, "ports": ports })
}

pub fn map(node: &str, tenant: &str, seq: u64, peers: Vec<Value>, inbound: Vec<Value>) -> Value {
    json!({
        "v": 1, "tenantId": tenant, "node": node, "seq": seq,
        "issuedAt": "2026-12-13T10:00:00Z", "notAfter": "2026-12-20T10:00:00Z",
        "self": { "addresses": ["100.64.0.1/32"], "dnsName": "me.x" },
        "peers": peers, "grants": [], "policy": { "version": seq, "hash": "0".repeat(64) },
        "inbound": inbound, "forward": [], "relays": [], "dns": { "domain": "mesh.appmage.online", "records": [] },
        "ext": {}, "revoked": []
    })
}

static COUNTER: AtomicU64 = AtomicU64::new(0);

pub struct TempDir(pub PathBuf);
impl TempDir {
    pub fn new() -> Self {
        let p = std::env::temp_dir().join(format!("meshd-test-{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&p).unwrap();
        TempDir(p)
    }
    pub fn path(&self) -> &str {
        self.0.to_str().unwrap()
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The kernel state a real plane would hold, plus failure injection by operation name.
#[derive(Debug, Default, Clone)]
pub struct FakePlane {
    pub peers: BTreeMap<String, BTreeSet<String>>,
    pub acl: BTreeSet<Tuple>,
    pub flushed: Vec<Tuple>,
    /// Fail the next call of this op ("widen", "swap_acl", "remove_peers", "set_allowed_ips", "flush_conntrack").
    pub fail_once: Option<&'static str>,
    /// Fail every call (rollback can't succeed either).
    pub broken: bool,
    pub calls: Vec<&'static str>,
    /// The private key the interface is up with, None when down.
    pub up_key: Option<[u8; 32]>,
    pub addresses: Vec<String>,
    /// What local_endpoints answers, and how often it was asked.
    pub local: Vec<String>,
    pub endpoint_reads: usize,
    /// Endpoints set by the path manager, in order: (node key, endpoint).
    pub endpoints_set: Vec<(String, String)>,
    /// What peer_stats answers.
    pub stats: Vec<appmage_meshd::apply::PeerStats>,
    /// set_hint_endpoints: widen takes the first hint (no relay thread).
    pub hint_endpoints: bool,
    /// Peers each widen call carried, in order.
    pub widened: Vec<Vec<String>>,
}

impl FakePlane {
    fn gate(&mut self, op: &'static str) -> Result<(), PlaneError> {
        self.calls.push(op);
        if self.broken {
            return Err(PlaneError(format!("{op}: broken")));
        }
        if self.fail_once == Some(op) {
            self.fail_once = None;
            return Err(PlaneError(format!("{op}: injected")));
        }
        Ok(())
    }
}

impl DataPlane for FakePlane {
    fn peer_stats(&mut self) -> Result<Vec<appmage_meshd::apply::PeerStats>, PlaneError> {
        Ok(self.stats.clone())
    }

    fn set_endpoint(&mut self, node_key: &str, endpoint: std::net::SocketAddr) -> Result<(), PlaneError> {
        self.gate("set_endpoint")?;
        self.endpoints_set.push((node_key.to_owned(), endpoint.to_string()));
        Ok(())
    }

    fn set_hint_endpoints(&mut self, on: bool) {
        self.hint_endpoints = on;
    }

    fn widen(&mut self, peers: &[PeerConfig]) -> Result<(), PlaneError> {
        self.gate("widen")?;
        self.widened.push(peers.iter().map(|p| p.node_key.clone()).collect());
        for p in peers {
            self.peers.entry(p.node_key.clone()).or_default().extend(p.allowed_ips.iter().cloned());
        }
        Ok(())
    }
    fn swap_acl(&mut self, inbound: &BTreeSet<Tuple>) -> Result<(), PlaneError> {
        self.gate("swap_acl")?;
        self.acl = inbound.clone();
        Ok(())
    }
    fn remove_peers(&mut self, keys: &[String]) -> Result<(), PlaneError> {
        self.gate("remove_peers")?;
        for k in keys {
            self.peers.remove(k);
        }
        Ok(())
    }
    fn set_allowed_ips(&mut self, peer: &PeerConfig) -> Result<(), PlaneError> {
        self.gate("set_allowed_ips")?;
        self.peers.insert(peer.node_key.clone(), peer.allowed_ips.clone());
        Ok(())
    }
    fn flush_conntrack(&mut self, removed: &[Tuple]) -> Result<(), PlaneError> {
        self.gate("flush_conntrack")?;
        self.flushed.extend(removed.iter().cloned());
        Ok(())
    }
    fn up(&mut self, key: &[u8; 32], addresses: &[String]) -> Result<(), PlaneError> {
        self.gate("up")?;
        self.up_key = Some(*key);
        self.addresses = addresses.to_vec();
        Ok(())
    }
    fn down(&mut self) -> Result<(), PlaneError> {
        self.gate("down")?;
        self.up_key = None;
        Ok(())
    }
    fn local_endpoints(&mut self) -> Vec<String> {
        self.endpoint_reads += 1;
        self.local.clone()
    }
}

/// xorshift64* for reproducible property tests.
pub struct Rng(u64);
impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng(seed.max(1))
    }
    pub fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    pub fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }
    pub fn chance(&mut self, p_percent: u64) -> bool {
        self.below(100) < p_percent
    }
}
