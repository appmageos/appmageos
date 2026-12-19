//! The mesh inbound set goes to Root1 as typed data (spec §7.4): method
//! `org.appmage.Root1.FirewallSetMeshAcl(s json)`, which validates the tuples and
//! swaps the `inet appmage_mesh` set elements in one nft transaction. No nft syntax
//! leaves meshd. Root1 checks the caller is appmage-meshd and polkit
//! `org.appmage.mesh.manage`. The call goes through `busctl` (argv, no shell).

use std::collections::BTreeSet;
use std::process::Command;

use serde_json::json;

use crate::map::Tuple;

pub trait AclSink {
    fn set_mesh_acl(&mut self, inbound: &BTreeSet<Tuple>) -> Result<(), String>;
}

/// The JSON Root1 receives.
pub fn acl_payload(inbound: &BTreeSet<Tuple>) -> String {
    json!({ "tuples": inbound.iter().map(|t| json!({ "src": t.src, "proto": t.proto, "ports": t.ports })).collect::<Vec<_>>() }).to_string()
}

pub fn busctl_args(payload: &str) -> Vec<String> {
    ["--system", "--timeout=30", "call", "org.appmage.Root1", "/org/appmage/Root1", "org.appmage.Root1", "FirewallSetMeshAcl", "s", payload]
        .iter()
        .map(|s| s.to_string())
        .collect()
}

pub struct Root1Busctl;

impl AclSink for Root1Busctl {
    fn set_mesh_acl(&mut self, inbound: &BTreeSet<Tuple>) -> Result<(), String> {
        let out = Command::new("busctl").args(busctl_args(&acl_payload(inbound))).output().map_err(|e| format!("busctl: {e}"))?;
        if out.status.success() {
            Ok(())
        } else {
            Err(format!("FirewallSetMeshAcl: {}", String::from_utf8_lossy(&out.stderr).trim().chars().take(300).collect::<String>()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_acl_is_typed_json_in_one_argv_element() {
        let set: BTreeSet<Tuple> = [Tuple { src: "100.64.0.2/32".into(), proto: "tcp".into(), ports: "445".into() }].into();
        let p = acl_payload(&set);
        assert_eq!(p, r#"{"tuples":[{"ports":"445","proto":"tcp","src":"100.64.0.2/32"}]}"#);
        let a = busctl_args(&p);
        assert_eq!(a.last().unwrap(), &p, "never split or shell-quoted");
        assert_eq!(&a[6..8], &["FirewallSetMeshAcl".to_string(), "s".to_string()]);
        assert_eq!(acl_payload(&BTreeSet::new()), r#"{"tuples":[]}"#);
    }
}
