//! P1-AC9 on meshd: 10k random signed maps with tenants, grants and revocations.
//! The verifier accepts a map exactly when an independent statement of I1 over the
//! map's claims holds (and no peer uses a revoked key). MESH_PROPERTY_TRIALS overrides.

mod common;

use appmage_meshd::verify::{SeqRule, Verifier};
use common::*;
use serde_json::{Value, json};

const SELF_NODE: &str = "t0-self";
const SELF_TENANT: &str = "t0";

fn random_map(r: &mut Rng) -> Value {
    let mut peers = Vec::new();
    let mut grants = Vec::new();
    let mut revoked = Vec::new();
    for i in 0..r.below(6) {
        let tenant = if r.chance(60) { SELF_TENANT.to_owned() } else { format!("t{}", 1 + r.below(3)) };
        let node = format!("{tenant}-n{i}");
        let mut p = peer(&node, &tenant, &format!("100.64.{}.{}", r.below(250), 1 + r.below(250)));
        if r.chance(5) {
            revoked.push(p["nodeKey"].clone());
        }
        let wants_grant = if tenant == SELF_TENANT { r.chance(5) } else { r.chance(80) };
        if wants_grant {
            let gid = format!("g{i}");
            p["grantId"] = gid.clone().into();
            let port = if r.chance(85) { 445 } else { 22 };
            p["ports"] = json!([{ "proto": "tcp", "port": port }]);
            if r.chance(85) {
                // Which side is shared, who it is for, and whether it is live.
                let self_shared = r.chance(30);
                let (from, to, nodes) = if self_shared {
                    (SELF_TENANT.to_owned(), if r.chance(85) { tenant.clone() } else { "t9".into() }, vec![if r.chance(90) { SELF_NODE.to_owned() } else { "other".into() }])
                } else {
                    (if r.chance(90) { tenant.clone() } else { "t8".into() }, if r.chance(90) { SELF_TENANT.to_owned() } else { "t9".into() }, vec![if r.chance(90) { node.clone() } else { "other".into() }])
                };
                let to_node = match r.below(5) {
                    0 => if self_shared { node.clone() } else { SELF_NODE.to_owned() },
                    1 => "someone-else".to_owned(),
                    _ => String::new(),
                };
                let mut accepted = vec![json!({ "tenantId": from, "memberId": "m" })];
                if r.chance(85) {
                    accepted.push(json!({ "tenantId": to, "memberId": "m" }));
                }
                let not_after = if r.chance(85) { "2027-01-01T00:00:00Z" } else { "2026-12-01T00:00:00Z" };
                grants.push(json!({ "id": gid, "fromTenant": from, "toTenant": to, "nodes": nodes, "toNode": to_node,
                    "ports": [{ "proto": "tcp", "port": 445 }], "notAfter": not_after, "acceptedBy": accepted }));
            }
        }
        peers.push(p);
    }
    let mut m = map(SELF_NODE, SELF_TENANT, 1 + r.below(1000), peers, vec![]);
    m["grants"] = Value::Array(grants);
    m["revoked"] = Value::Array(revoked);
    m
}

/// I1 as the spec states it, written without reference to src/verify.rs.
fn oracle(m: &Value, now_ms: i64) -> bool {
    let revoked: Vec<&Value> = m["revoked"].as_array().unwrap().iter().collect();
    for e in m["peers"].as_array().unwrap() {
        if revoked.contains(&&e["nodeKey"]) {
            return false;
        }
        let et = e["tenantId"].as_str().unwrap();
        if et == SELF_TENANT {
            if e.get("grantId").is_some() {
                return false;
            }
            continue;
        }
        let Some(gid) = e.get("grantId") else { return false };
        let Some(g) = m["grants"].as_array().unwrap().iter().find(|g| &g["id"] == gid) else { return false };
        let not_after = if g["notAfter"] == "2027-01-01T00:00:00Z" { 1_798_761_600_000 } else { 1_796_083_200_000 };
        if now_ms >= not_after {
            return false;
        }
        let acc: Vec<&str> = g["acceptedBy"].as_array().unwrap().iter().map(|a| a["tenantId"].as_str().unwrap()).collect();
        let (from, to) = (g["fromTenant"].as_str().unwrap(), g["toTenant"].as_str().unwrap());
        if !acc.contains(&from) || !acc.contains(&to) || from == to {
            return false;
        }
        let nodes: Vec<&str> = g["nodes"].as_array().unwrap().iter().map(|n| n.as_str().unwrap()).collect();
        let to_node = g["toNode"].as_str().unwrap();
        let en = e["nodeId"].as_str().unwrap();
        let e_shared = nodes.contains(&en) && et == from && SELF_TENANT == to && (to_node.is_empty() || to_node == SELF_NODE);
        let n_shared = nodes.contains(&SELF_NODE) && SELF_TENANT == from && et == to && (to_node.is_empty() || to_node == en);
        if !e_shared && !n_shared {
            return false;
        }
        if !e["ports"].as_array().unwrap().iter().all(|p| g["ports"].as_array().unwrap().contains(p)) {
            return false;
        }
    }
    true
}

#[test]
fn verifier_accepts_exactly_the_maps_where_i1_holds() {
    let trials: u64 = std::env::var("MESH_PROPERTY_TRIALS").ok().and_then(|s| s.parse().ok()).unwrap_or(10_000);
    let key = signing_key(42);
    let verifier = Verifier::new(SELF_NODE, SELF_TENANT, &[public_b64(&key)]).unwrap();
    let mut r = Rng::new(0x1A2B_3C4D);
    let (mut accepted, mut rejected, mut foreign_ok) = (0, 0, 0);
    for i in 0..trials {
        let m = random_map(&mut r);
        let expect = oracle(&m, NOW);
        let got = verifier.verify(&envelope(&m, &key), 0, NOW, SeqRule::Newer);
        match (&got, expect) {
            (Ok(v), true) => {
                accepted += 1;
                if v.map.peers.iter().any(|p| p.tenant_id != SELF_TENANT) {
                    foreign_ok += 1;
                }
            }
            (Err(e), false) => {
                assert!(matches!(e.code(), "isolation" | "revoked-peer"), "trial {i}: unexpected {e:?}");
                rejected += 1;
            }
            _ => panic!("trial {i}: verifier {:?} but I1 oracle says {expect}\n{m}", got.as_ref().map(|_| "ok").map_err(|e| e.code())),
        }
    }
    assert!(accepted > trials / 10 && rejected > trials / 10 && foreign_ok > 0, "accepted={accepted} rejected={rejected} shares={foreign_ok}");
}
