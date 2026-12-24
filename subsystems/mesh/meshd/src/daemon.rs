//! The daemon core without I/O loops: boot onto the LKG, then verify and apply
//! each incoming map, producing the `mesh-map-ack` for the portal.

use serde_json::{Value, json};

use crate::apply::{ApplyOutcome, Applier, DataPlane};
use crate::lkg::{LkgLoad, LkgStore};
use crate::map::PeerMap;
use crate::verify::{SeqRule, Verifier};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MeshState {
    Enrolling,
    Connected,
    Degraded,
    Error,
}

impl MeshState {
    pub fn as_str(self) -> &'static str {
        match self {
            MeshState::Enrolling => "enrolling",
            MeshState::Connected => "connected",
            MeshState::Degraded => "degraded",
            MeshState::Error => "error",
        }
    }
}

pub struct Daemon<P: DataPlane> {
    verifier: Verifier,
    applier: Applier<P, LkgStore>,
    last_seq: u64,
    pub state: MeshState,
    /// Running on the LKG and not yet confirmed by the control plane (§13.4).
    pub on_lkg: bool,
    pub error: Option<String>,
    /// The applied map (for status, peers and has-tuple), None before the first one.
    map: Option<PeerMap>,
}

impl<P: DataPlane> Daemon<P> {
    pub fn new(verifier: Verifier, plane: P, state_dir: &str) -> Self {
        Self {
            verifier,
            applier: Applier::new(plane, LkgStore::new(state_dir)),
            last_seq: 0,
            state: MeshState::Enrolling,
            on_lkg: false,
            error: None,
            map: None,
        }
    }

    /// The applied map, if any.
    pub fn map(&self) -> Option<&PeerMap> {
        self.map.as_ref()
    }

    pub fn generation(&self) -> &crate::apply::Generation {
        self.applier.current()
    }

    /// Disable or leave: drop peers and ACL. `forget` also wipes the LKG (leave).
    pub fn teardown(&mut self, forget: bool) -> Result<(), String> {
        self.applier.reset().map_err(|e| e.0)?;
        self.applier.plane.down().map_err(|e| e.0)?;
        if forget {
            self.applier.lkg.wipe().map_err(|e| e.to_string())?;
            self.last_seq = 0;
        }
        self.map = None;
        Ok(())
    }

    /// Re-enable after a disable: boot again from the LKG.
    pub fn reload(&mut self, now_ms: i64) -> MeshState {
        self.boot(now_ms)
    }

    /// Give the data plane back (leave: the daemon is rebuilt on the next enrolment).
    pub fn into_plane(self) -> P {
        self.applier.plane
    }

    pub fn plane(&self) -> &P {
        &self.applier.plane
    }

    /// For fault injection in tests and for the backends' own maintenance.
    pub fn plane_mut(&mut self) -> &mut P {
        &mut self.applier.plane
    }

    pub fn last_seq(&self) -> u64 {
        self.last_seq
    }

    /// At boot, before the agent channel is up: re-verify and apply the LKG.
    pub fn boot(&mut self, now_ms: i64) -> MeshState {
        // What was applied before stays the floor also when the stored map is missing or refused:
        // an older signed map is never accepted again.
        self.last_seq = self.last_seq.max(self.applier.lkg.last_seq().unwrap_or(0));
        let loaded = self.applier.lkg.load(&self.verifier, now_ms);
        match loaded {
            Ok(LkgLoad::Empty) => self.state = MeshState::Enrolling,
            Ok(LkgLoad::Valid(v)) => match self.applier.boot(&v, now_ms) {
                Ok(()) => {
                    self.last_seq = v.map.seq;
                    self.map = Some(v.map.clone());
                    self.on_lkg = true;
                    self.state = MeshState::Degraded; // until the portal confirms (§7.6)
                }
                Err(e) => {
                    self.state = MeshState::Error;
                    self.error = Some(format!("lkg apply failed: {}", e.0));
                }
            },
            Ok(LkgLoad::Rejected(r)) => {
                self.state = MeshState::Error;
                self.error = Some(format!("lkg rejected: {}", r.code()));
            }
            Err(e) => {
                self.state = MeshState::Error;
                self.error = Some(format!("lkg unreadable: {e}"));
            }
        }
        self.state
    }

    /// A `mesh-map` envelope from the agent. Returns the ack frame for the portal.
    pub fn on_map(&mut self, envelope: &[u8], now_ms: i64) -> Value {
        // Booted from the LKG: the portal resending the very map in force (same seq, same
        // content) confirms it is current. Nothing is re-applied; only the state leaves degraded.
        if self.on_lkg
            && let Ok(v) = self.verifier.verify(envelope, self.last_seq, now_ms, SeqRule::AtLeast)
            && v.map.seq == self.last_seq
            && self.map.as_ref() == Some(&v.map)
        {
            self.on_lkg = false;
            self.state = if v.stale { MeshState::Degraded } else { MeshState::Connected };
            return json!({ "type": "mesh-map-ack", "seq": self.last_seq, "policyVersion": self.applier.current().policy_version, "result": "applied" });
        }
        let verified = match self.verifier.verify(envelope, self.last_seq, now_ms, SeqRule::Newer) {
            Ok(v) => v,
            Err(r) => {
                // A rejected map changes nothing: the current generation stays in force.
                return json!({ "type": "mesh-map-ack", "seq": self.last_seq.max(1), "policyVersion": self.applier.current().policy_version, "result": "rejected", "code": r.code() });
            }
        };
        match self.applier.apply(&verified, now_ms) {
            ApplyOutcome::Applied { seq, policy_version } => {
                self.last_seq = seq;
                self.map = Some(verified.map.clone());
                self.on_lkg = false;
                self.state = if verified.stale { MeshState::Degraded } else { MeshState::Connected };
                self.error = None;
                json!({ "type": "mesh-map-ack", "seq": seq, "policyVersion": policy_version, "result": "applied" })
            }
            ApplyOutcome::Failed { step, error, rolled_back } => {
                if !rolled_back {
                    self.state = MeshState::Error;
                }
                self.error = Some(format!("apply failed at {}: {error}", step.as_str()));
                json!({ "type": "mesh-map-ack", "seq": verified.map.seq, "policyVersion": verified.map.policy.version, "result": "apply-failed", "step": step.as_str() })
            }
        }
    }
}
