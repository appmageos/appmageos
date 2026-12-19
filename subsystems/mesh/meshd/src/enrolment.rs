//! The pinned enrolment (spec §5.3 steps 4-5): which node and tenant this machine is,
//! its mesh addresses, and the map-signer public keys pinned on first use (TOFU,
//! bound to the agent's authenticated session). Written once from the first
//! successful `mesh-register-result`; a later result naming another node, tenant or
//! signer is refused, so a compromised agent can't re-point meshd at its own keys.
//! Signer rotation is a map signed by the old key (§11.4), never this file.

use std::fs;
use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::fsutil::write_atomic;
use crate::verify::Verifier;

pub const ENROLMENT_FILE: &str = "enrolment.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Enrolment {
    pub v: u32,
    pub node_id: String,
    pub tenant_id: String,
    pub addresses: Vec<String>,
    pub signer_keys: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnrolOutcome {
    /// First result: pinned now.
    Pinned(Enrolment),
    /// Same node, tenant and signer as pinned: nothing changes.
    Unchanged,
    /// Refused, with the reason (the pinned enrolment stays).
    Refused(&'static str),
}

impl Enrolment {
    pub fn load(dir: &Path) -> io::Result<Option<Self>> {
        match fs::read(dir.join(ENROLMENT_FILE)) {
            Ok(b) => serde_json::from_slice(&b).map(Some).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string())),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub fn verifier(&self) -> Result<Verifier, String> {
        Verifier::new(&self.node_id, &self.tenant_id, &self.signer_keys)
    }

    /// Apply a `mesh-register-result` against what is pinned.
    pub fn on_result(dir: &Path, pinned: Option<&Enrolment>, result: &serde_json::Value) -> io::Result<EnrolOutcome> {
        if result.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            return Ok(EnrolOutcome::Refused("register-refused"));
        }
        let s = |k: &str| result.get(k).and_then(|v| v.as_str()).map(str::to_owned);
        let list = |k: &str| -> Option<Vec<String>> {
            result.get(k)?.as_array()?.iter().map(|v| v.as_str().map(str::to_owned)).collect()
        };
        let (Some(node_id), Some(tenant_id), Some(addresses), Some(signer_keys)) = (s("nodeId"), s("tenantId"), list("addresses"), list("signerKeys")) else {
            return Ok(EnrolOutcome::Refused("result-incomplete"));
        };
        let next = Enrolment { v: 1, node_id, tenant_id, addresses, signer_keys };
        if next.signer_keys.is_empty() || next.verifier().is_err() {
            return Ok(EnrolOutcome::Refused("bad-signer-key"));
        }
        match pinned {
            Some(p) if p.node_id != next.node_id || p.tenant_id != next.tenant_id => Ok(EnrolOutcome::Refused("identity-mismatch")),
            Some(p) if p.signer_keys != next.signer_keys => Ok(EnrolOutcome::Refused("signer-not-pinned")),
            Some(_) => Ok(EnrolOutcome::Unchanged),
            None => {
                fs::create_dir_all(dir)?;
                write_atomic(dir, ENROLMENT_FILE, &serde_json::to_vec(&next).map_err(io::Error::other)?)?;
                Ok(EnrolOutcome::Pinned(next))
            }
        }
    }

    pub fn wipe(dir: &Path) -> io::Result<()> {
        match fs::remove_file(dir.join(ENROLMENT_FILE)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}
