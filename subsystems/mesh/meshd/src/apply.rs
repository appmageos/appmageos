//! Atomic apply of one map generation (spec §4.4.3 step 4):
//!   1. widen   add new peers and new allowed-IPs to WireGuard
//!   2. swap    replace the mesh nft sets in one Root1 call (one nft transaction)
//!   3. narrow  remove gone peers and allowed-IPs, then delete conntrack entries
//!      of removed tuples so a revoked flow stops at once
//!   4. commit  write the map as last-known-good (fsync), then ack {seq, policyVersion}
//!
//! If any step fails, the previous generation is re-applied and `apply-failed`
//! is reported with the step. The kernel side sits behind `DataPlane`.

use std::collections::{BTreeMap, BTreeSet};

use crate::lkg::LkgCommit;
use crate::map::{self, PeerMap, Tuple};
use crate::verify::Verified;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerConfig {
    pub node_key: String,
    pub allowed_ips: BTreeSet<String>,
    pub endpoints: Vec<String>,
}

/// What one map asks of the data plane. Peers are keyed by WireGuard public key.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Generation {
    pub seq: u64,
    pub policy_version: u64,
    pub peers: BTreeMap<String, PeerConfig>,
    pub inbound: BTreeSet<Tuple>,
}

impl Generation {
    /// Peers whose key has passed `keyNotAfter` are not configured (§13.4).
    pub fn from_map(map: &PeerMap, now_ms: i64) -> Self {
        let mut peers = BTreeMap::new();
        for p in &map.peers {
            if map::iso_ms(&p.key_not_after).is_none_or(|t| now_ms >= t) {
                continue;
            }
            let entry = peers.entry(p.node_key.clone()).or_insert_with(|| PeerConfig {
                node_key: p.node_key.clone(),
                allowed_ips: BTreeSet::new(),
                endpoints: p.endpoints.clone(),
            });
            entry.allowed_ips.extend(p.addresses.iter().cloned());
        }
        Self { seq: map.seq, policy_version: map.policy.version, peers, inbound: map.inbound.iter().cloned().collect() }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Widen,
    Swap,
    Narrow,
    Commit,
}

impl Step {
    pub fn as_str(self) -> &'static str {
        match self {
            Step::Widen => "widen",
            Step::Swap => "swap",
            Step::Narrow => "narrow",
            Step::Commit => "commit",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlaneError(pub String);

/// The kernel side: WireGuard over generic netlink, nft through Root1 typed data,
/// conntrack over netlink. Tests use an in-memory fake with failure injection.
pub trait DataPlane {
    /// Add peers, or add allowed-IPs to existing ones (never removes anything).
    fn widen(&mut self, peers: &[PeerConfig]) -> Result<(), PlaneError>;
    /// Replace the inbound set in one transaction (Root1 `FirewallSetMeshAcl`).
    fn swap_acl(&mut self, inbound: &BTreeSet<Tuple>) -> Result<(), PlaneError>;
    /// Remove peers by key.
    fn remove_peers(&mut self, keys: &[String]) -> Result<(), PlaneError>;
    /// Set a peer's allowed-IPs to exactly this set.
    fn set_allowed_ips(&mut self, peer: &PeerConfig) -> Result<(), PlaneError>;
    /// Delete conntrack entries matching removed tuples.
    fn flush_conntrack(&mut self, removed: &[Tuple]) -> Result<(), PlaneError>;
    /// Bring the interface up with this node's private key and addresses (idempotent).
    fn up(&mut self, _private_key: &[u8; 32], _addresses: &[String]) -> Result<(), PlaneError> {
        Ok(())
    }
    /// Take the interface down and drop the mesh ACL (disable, leave).
    fn down(&mut self) -> Result<(), PlaneError> {
        Ok(())
    }
    /// Live per-peer facts from the kernel (handshake, endpoint, bytes).
    fn peer_stats(&mut self) -> Result<Vec<PeerStats>, PlaneError> {
        Ok(Vec::new())
    }
    /// Where peers may reach this machine (`ip:port` hints for maps; kernel/addrs.rs).
    fn local_endpoints(&mut self) -> Vec<String> {
        Vec::new()
    }
    /// No path manager will set endpoints (meshd has no relay thread): new peers take the
    /// map's first hint, as before P2. Off by default.
    fn set_hint_endpoints(&mut self, _on: bool) {}
    /// Point a peer at this endpoint: the relay's loopback socket or a direct address
    /// (the path manager decides, §6.2). Allowed-IPs are untouched.
    fn set_endpoint(&mut self, _node_key: &str, _endpoint: std::net::SocketAddr) -> Result<(), PlaneError> {
        Ok(())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PeerStats {
    pub node_key: String,
    pub endpoint: Option<String>,
    /// Unix ms of the last handshake, None if never.
    pub last_handshake_ms: Option<i64>,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplyOutcome {
    Applied { seq: u64, policy_version: u64 },
    /// `rolled_back` false means the rollback itself failed: status `error`.
    Failed { step: Step, error: String, rolled_back: bool },
}

pub struct Applier<P: DataPlane, L: LkgCommit> {
    pub plane: P,
    pub lkg: L,
    current: Generation,
}

impl<P: DataPlane, L: LkgCommit> Applier<P, L> {
    pub fn new(plane: P, lkg: L) -> Self {
        Self { plane, lkg, current: Generation::default() }
    }

    pub fn current(&self) -> &Generation {
        &self.current
    }

    /// Bring the data plane to exactly `target` (used for rollback and for boot).
    fn converge(&mut self, from: &Generation, target: &Generation) -> Result<(), PlaneError> {
        // The inbound set first: a peer never exists before the list that limits it. When the
        // list can't be installed no peer is added.
        self.plane.swap_acl(&target.inbound)?;
        let widen: Vec<PeerConfig> = target.peers.values().cloned().collect();
        self.plane.widen(&widen)?;
        let gone: Vec<String> = from.peers.keys().filter(|k| !target.peers.contains_key(*k)).cloned().collect();
        if !gone.is_empty() {
            self.plane.remove_peers(&gone)?;
        }
        for p in target.peers.values() {
            self.plane.set_allowed_ips(p)?;
        }
        Ok(())
    }

    /// Apply a verified map as the next generation; on any failure re-apply the previous one.
    pub fn apply(&mut self, verified: &Verified, now_ms: i64) -> ApplyOutcome {
        let next = Generation::from_map(&verified.map, now_ms);
        let prev = self.current.clone();
        match self.steps(&prev, &next, verified) {
            Ok(()) => {
                self.current = next;
                ApplyOutcome::Applied { seq: self.current.seq, policy_version: self.current.policy_version }
            }
            Err((step, error)) => {
                // The plane may hold any mix of prev and next: converge from their union.
                let mut union = prev.clone();
                for (k, p) in &next.peers {
                    union.peers.entry(k.clone()).or_insert_with(|| p.clone());
                }
                let rolled_back = self.converge(&union, &prev).is_ok();
                ApplyOutcome::Failed { step, error: error.0, rolled_back }
            }
        }
    }

    fn steps(&mut self, prev: &Generation, next: &Generation, verified: &Verified) -> Result<(), (Step, PlaneError)> {
        // 1. Widen: new peers, and union of allowed-IPs for peers in both.
        let mut widen = Vec::new();
        for (k, p) in &next.peers {
            match prev.peers.get(k) {
                None => widen.push(p.clone()),
                Some(old) if !p.allowed_ips.is_subset(&old.allowed_ips) || old.endpoints != p.endpoints => {
                    let mut merged = p.clone();
                    merged.allowed_ips.extend(old.allowed_ips.iter().cloned());
                    widen.push(merged);
                }
                Some(_) => {}
            }
        }
        if !widen.is_empty() {
            self.plane.widen(&widen).map_err(|e| (Step::Widen, e))?;
        }
        // 2. Swap the inbound set (all or nothing).
        if prev.inbound != next.inbound || prev.seq == 0 {
            self.plane.swap_acl(&next.inbound).map_err(|e| (Step::Swap, e))?;
        }
        // 3. Narrow: gone peers, shrunk allowed-IPs, then conntrack of removed tuples.
        let gone: Vec<String> = prev.peers.keys().filter(|k| !next.peers.contains_key(*k)).cloned().collect();
        if !gone.is_empty() {
            self.plane.remove_peers(&gone).map_err(|e| (Step::Narrow, e))?;
        }
        for (k, p) in &next.peers {
            if let Some(old) = prev.peers.get(k)
                && !old.allowed_ips.is_subset(&p.allowed_ips) {
                    self.plane.set_allowed_ips(p).map_err(|e| (Step::Narrow, e))?;
                }
        }
        let removed: Vec<Tuple> = prev.inbound.difference(&next.inbound).cloned().collect();
        if !removed.is_empty() {
            self.plane.flush_conntrack(&removed).map_err(|e| (Step::Narrow, e))?;
        }
        // 4. Commit as last-known-good.
        self.lkg.commit(&verified.envelope, next.seq).map_err(|e| (Step::Commit, PlaneError(e.to_string())))?;
        Ok(())
    }

    /// Forget every peer and the inbound set (disable, leave). The LKG is the caller's.
    pub fn reset(&mut self) -> Result<(), PlaneError> {
        let from = self.current.clone();
        let gone: Vec<String> = from.peers.keys().cloned().collect();
        if !gone.is_empty() {
            self.plane.remove_peers(&gone)?;
        }
        self.plane.swap_acl(&BTreeSet::new())?;
        self.current = Generation::default();
        Ok(())
    }

    /// Boot onto the LKG before the agent channel is up (§4.4.4). Nothing is committed.
    pub fn boot(&mut self, lkg: &Verified, now_ms: i64) -> Result<(), PlaneError> {
        let next = Generation::from_map(&lkg.map, now_ms);
        let empty = Generation::default();
        self.converge(&empty, &next)?;
        self.current = next;
        Ok(())
    }
}
