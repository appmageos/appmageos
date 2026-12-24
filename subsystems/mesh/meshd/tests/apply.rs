//! P1-AC7 (logic) and P1-AC13 (logic): widen → swap → narrow → commit, an injected
//! failure at each step rolls back to the previous generation and leaves the LKG
//! untouched, removed tuples get their conntrack entries flushed, and a restart
//! boots onto the verified LKG with no portal.

mod common;

use std::collections::BTreeSet;

use appmage_meshd::apply::{Applier, ApplyOutcome, Generation, Step};
use appmage_meshd::daemon::{Daemon, MeshState};
use appmage_meshd::lkg::{LkgCommit, LkgLoad, LkgStore};
use appmage_meshd::map::Tuple;
use appmage_meshd::verify::{SeqRule, Verifier};
use common::*;

const NODE: &str = "n-self";
const TENANT: &str = "t-a";

fn verifier(key: &ed25519_dalek::SigningKey) -> Verifier {
    Verifier::new(NODE, TENANT, &[public_b64(key)]).unwrap()
}

/// Generation 1: peers A, B; inbound ssh from A and B.  Generation 2: A (one more IP), C;
/// B gone; ssh from B removed, https from C added.
fn gen1() -> serde_json::Value {
    map(NODE, TENANT, 1, vec![peer("a", TENANT, "100.64.0.2"), peer("b", TENANT, "100.64.0.3")],
        vec![tuple("100.64.0.2/32", "tcp", "22"), tuple("100.64.0.3/32", "tcp", "22")])
}
fn gen2() -> serde_json::Value {
    let mut a = peer("a", TENANT, "100.64.0.2");
    a["addresses"] = serde_json::json!(["100.64.0.2/32", "fd9d:f7b6:ba59::2/128"]);
    map(NODE, TENANT, 2, vec![a, peer("c", TENANT, "100.64.0.4")],
        vec![tuple("100.64.0.2/32", "tcp", "22"), tuple("100.64.0.4/32", "tcp", "443")])
}

fn plane_matches(plane: &FakePlane, want: &Generation) {
    let have: Vec<(String, BTreeSet<String>)> = plane.peers.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    let expect: Vec<(String, BTreeSet<String>)> = want.peers.iter().map(|(k, v)| (k.clone(), v.allowed_ips.clone())).collect();
    assert_eq!(have, expect, "peers and allowed-IPs");
    assert_eq!(plane.acl, want.inbound, "inbound set");
}

fn daemon_with(dir: &TempDir, key: &ed25519_dalek::SigningKey) -> Daemon<FakePlane> {
    Daemon::new(verifier(key), FakePlane::default(), dir.path())
}

#[test]
fn applies_in_order_and_cuts_removed_flows() {
    let key = signing_key(1);
    let dir = TempDir::new();
    let mut d = daemon_with(&dir, &key);
    assert_eq!(d.boot(NOW), MeshState::Enrolling);
    let ack1 = d.on_map(&envelope(&gen1(), &key), NOW);
    assert_eq!(ack1["result"], "applied");
    let ack2 = d.on_map(&envelope(&gen2(), &key), NOW);
    assert_eq!(ack2["result"], "applied", "{ack2}");
    assert_eq!(ack2["seq"], 2);
    assert_eq!(d.state, MeshState::Connected);
    let v = verifier(&key).verify(&envelope(&gen2(), &key), 1, NOW, SeqRule::Newer).unwrap();
    plane_matches(d.plane(), &Generation::from_map(&v.map, NOW));
    // The removed tuple (ssh from B) had its conntrack entries flushed; nothing else did.
    assert_eq!(d.plane().flushed, vec![Tuple { src: "100.64.0.3/32".into(), proto: "tcp".into(), ports: "22".into() }]);
    // Order within the generation: widen before swap before narrow.
    let calls = &d.plane().calls;
    let pos = |op| calls.iter().rposition(|c| *c == op).unwrap();
    assert!(pos("widen") < pos("swap_acl") && pos("swap_acl") < pos("remove_peers") && pos("remove_peers") < pos("flush_conntrack"));
    assert_eq!(LkgStore::new(dir.path()).last_seq().unwrap(), 2);
}

fn fail_at(op: &'static str, expect_step: Step) {
    let key = signing_key(2);
    let dir = TempDir::new();
    let mut d = daemon_with(&dir, &key);
    d.boot(NOW);
    assert_eq!(d.on_map(&envelope(&gen1(), &key), NOW)["result"], "applied");
    let before = d.plane().clone();
    let lkg_before = std::fs::read(dir.0.join("lkg.json")).unwrap();

    d.plane_mut().fail_once = Some(op);
    let ack = d.on_map(&envelope(&gen2(), &key), NOW);
    assert_eq!(ack["result"], "apply-failed", "{op}: {ack}");
    assert_eq!(ack["step"], expect_step.as_str(), "{op}");
    assert_ne!(d.state, MeshState::Error, "{op}: rollback succeeded, so the node keeps running");
    let d2 = &mut d;
    // Back on generation 1 exactly, and the LKG still holds generation 1.
    assert_eq!(d2.plane().peers, before.peers, "{op}: peers rolled back");
    assert_eq!(d2.plane().acl, before.acl, "{op}: acl rolled back");
    assert_eq!(std::fs::read(dir.0.join("lkg.json")).unwrap(), lkg_before, "{op}: LKG untouched");
    assert_eq!(d2.last_seq(), 1, "{op}: seq not advanced");
    // The same map applies cleanly once the fault is gone.
    assert_eq!(d2.on_map(&envelope(&gen2(), &key), NOW)["result"], "applied", "{op}: retry");
}

#[test]
fn failure_in_widen_rolls_back() { fail_at("widen", Step::Widen); }
#[test]
fn failure_in_swap_rolls_back() { fail_at("swap_acl", Step::Swap); }
#[test]
fn failure_removing_peers_rolls_back() { fail_at("remove_peers", Step::Narrow); }
#[test]
fn failure_narrowing_allowed_ips_rolls_back() {
    // gen2 → gen1 narrows A's allowed-IPs; inject there.
    let key = signing_key(3);
    let dir = TempDir::new();
    let mut d = daemon_with(&dir, &key);
    d.boot(NOW);
    let mut g2 = gen2();
    g2["seq"] = 1.into();
    assert_eq!(d.on_map(&envelope(&g2, &key), NOW)["result"], "applied");
    let before = d.plane().clone();
    d.plane_mut().fail_once = Some("set_allowed_ips");
    let d2 = &mut d;
    let mut g1 = gen1();
    g1["seq"] = 2.into();
    let ack = d2.on_map(&envelope(&g1, &key), NOW);
    assert_eq!(ack["result"], "apply-failed");
    assert_eq!(ack["step"], "narrow");
    assert_eq!(d2.plane().peers, before.peers);
    assert_eq!(d2.plane().acl, before.acl);
}
#[test]
fn failure_flushing_conntrack_rolls_back() { fail_at("flush_conntrack", Step::Narrow); }

/// At boot the inbound set goes in before the peers; when it can't, there are no peers at all.
#[test]
fn boot_adds_no_peer_without_the_inbound_set() {
    let key = signing_key(5);
    let v = verifier(&key);
    let g1 = v.verify(&envelope(&gen1(), &key), 0, NOW, SeqRule::Newer).unwrap();
    let mut applier = Applier::new(FakePlane { fail_once: Some("swap_acl"), ..Default::default() }, FailingCommit);
    assert!(applier.boot(&g1, NOW).is_err());
    assert!(applier.plane.peers.is_empty(), "{:?}", applier.plane.peers);
    applier.boot(&g1, NOW).unwrap();
    assert!(!applier.plane.peers.is_empty());
}

/// The LKG write fails: everything applied is undone and the old LKG stays.
struct FailingCommit;
impl LkgCommit for FailingCommit {
    fn commit(&mut self, _: &[u8], _: u64) -> std::io::Result<()> {
        Err(std::io::Error::other("disk full"))
    }
}

#[test]
fn failure_in_commit_rolls_back() {
    let key = signing_key(4);
    let v = verifier(&key);
    let mut applier = Applier::new(FakePlane::default(), FailingCommit);
    let g1 = v.verify(&envelope(&gen1(), &key), 0, NOW, SeqRule::Newer).unwrap();
    applier.boot(&g1, NOW).unwrap();
    let before = applier.plane.clone();
    let g2 = v.verify(&envelope(&gen2(), &key), 1, NOW, SeqRule::Newer).unwrap();
    match applier.apply(&g2, NOW) {
        ApplyOutcome::Failed { step: Step::Commit, rolled_back: true, .. } => {}
        other => panic!("expected commit failure with rollback, got {other:?}"),
    }
    assert_eq!(applier.plane.peers, before.peers);
    assert_eq!(applier.plane.acl, before.acl);
    assert_eq!(applier.current().seq, 1);
}

#[test]
fn a_broken_plane_that_cannot_roll_back_is_an_error() {
    let key = signing_key(5);
    let dir = TempDir::new();
    let mut d = daemon_with(&dir, &key);
    d.boot(NOW);
    d.on_map(&envelope(&gen1(), &key), NOW);
    d.plane_mut().broken = true;
    let ack = d.on_map(&envelope(&gen2(), &key), NOW);
    assert_eq!(ack["result"], "apply-failed");
    assert_eq!(d.state, MeshState::Error);
    // A restart onto the LKG with the plane still broken is an error too, not a half-applied state.
    let mut plane = d.plane().clone();
    plane.broken = true;
    let mut d3 = Daemon::new(verifier(&key), plane, dir.path());
    assert_eq!(d3.boot(NOW), MeshState::Error);
}

#[test]
fn rejected_maps_change_nothing() {
    let key = signing_key(6);
    let dir = TempDir::new();
    let mut d = daemon_with(&dir, &key);
    d.boot(NOW);
    d.on_map(&envelope(&gen1(), &key), NOW);
    let before = d.plane().clone();
    // Replay of seq 1, a foreign signer, and a foreign-tenant peer without grant.
    assert_eq!(d.on_map(&envelope(&gen1(), &key), NOW)["code"], "stale-seq");
    assert_eq!(d.on_map(&envelope(&gen2(), &signing_key(99)), NOW)["code"], "unknown-key");
    let mut foreign = gen2();
    foreign["peers"].as_array_mut().unwrap().push(peer("evil", "t-evil", "100.99.0.1"));
    assert_eq!(d.on_map(&envelope(&foreign, &key), NOW)["code"], "isolation");
    assert_eq!(d.plane().peers, before.peers);
    assert_eq!(d.plane().acl, before.acl);
    assert_eq!(d.last_seq(), 1);
}

#[test]
fn boots_onto_the_lkg_without_the_portal() {
    let key = signing_key(7);
    let dir = TempDir::new();
    {
        let mut d = daemon_with(&dir, &key);
        d.boot(NOW);
        assert_eq!(d.on_map(&envelope(&gen2(), &key), NOW)["result"], "applied");
    }
    // Restart: a fresh plane (empty kernel state), no portal.
    let mut d = daemon_with(&dir, &key);
    assert_eq!(d.boot(NOW), MeshState::Degraded);
    assert!(d.on_lkg);
    let v = verifier(&key).verify(&envelope(&gen2(), &key), 0, NOW, SeqRule::Newer).unwrap();
    plane_matches(d.plane(), &Generation::from_map(&v.map, NOW));
    assert_eq!(d.last_seq(), 2);
    // The portal confirms the map in force by resending it: connected, nothing re-applied.
    let applies = d.plane().calls.len();
    assert_eq!(d.on_map(&envelope(&gen2(), &key), NOW)["result"], "applied");
    assert_eq!(d.state, MeshState::Connected);
    assert!(!d.on_lkg);
    assert_eq!(d.plane().calls.len(), applies, "a confirmation changes nothing in the kernel");
    // Once confirmed, the same seq again is a replay.
    assert_eq!(d.on_map(&envelope(&gen2(), &key), NOW)["result"], "rejected");
    // A different map under the same seq never confirms the LKG.
    let mut other = daemon_with(&dir, &key);
    other.boot(NOW);
    let mut forged = gen2();
    forged["policy"]["version"] = 99.into();
    assert_eq!(other.on_map(&envelope(&forged, &key), NOW)["result"], "rejected");
    assert_eq!(other.state, MeshState::Degraded);
    // The portal returns: the next map is applied on top and the state is connected again.
    let mut g3 = gen2();
    g3["seq"] = 3.into();
    assert_eq!(d.on_map(&envelope(&g3, &key), NOW)["result"], "applied");
    assert_eq!(d.state, MeshState::Connected);
    // The LKG never expires as a whole: a month later it still boots (stale only).
    let mut later = daemon_with(&dir, &key);
    assert_eq!(later.boot(NOW + 30 * 86_400_000), MeshState::Degraded);
}

#[test]
fn a_tampered_or_rolled_back_lkg_is_refused_at_boot() {
    let key = signing_key(8);
    let dir = TempDir::new();
    {
        let mut d = daemon_with(&dir, &key);
        d.boot(NOW);
        d.on_map(&envelope(&gen1(), &key), NOW);
        d.on_map(&envelope(&gen2(), &key), NOW);
    }
    let path = dir.0.join("lkg.json");
    let good = std::fs::read(&path).unwrap();
    // Tampered content.
    let tampered = String::from_utf8(good.clone()).unwrap().replace("\"443\"", "\"444\"");
    std::fs::write(&path, tampered).unwrap();
    let mut d = daemon_with(&dir, &key);
    assert_eq!(d.boot(NOW), MeshState::Error);
    assert!(d.plane().peers.is_empty(), "nothing applied from a bad LKG");
    // The map applied before stays the floor: an older signed one is still refused, the current one is not.
    d.on_map(&envelope(&gen1(), &key), NOW);
    assert!(d.plane().peers.is_empty(), "an older signed map is refused after a bad LKG");
    // An older (validly signed) map put back as LKG: seq below last-seq.
    std::fs::write(&path, envelope(&gen1(), &key)).unwrap();
    match LkgStore::new(dir.path()).load(&verifier(&key), NOW).unwrap() {
        LkgLoad::Rejected(r) => assert_eq!(r.code(), "stale-seq"),
        other => panic!("expected stale-seq, got {other:?}"),
    }
    std::fs::write(&path, good).unwrap();
    assert_eq!(daemon_with(&dir, &key).boot(NOW), MeshState::Degraded);
}

#[test]
fn expired_peer_keys_are_not_configured() {
    let key = signing_key(9);
    let mut g = gen1();
    g["peers"][1]["keyNotAfter"] = "2026-12-01T00:00:00Z".into();
    let v = verifier(&key).verify(&envelope(&g, &key), 0, NOW, SeqRule::Newer).unwrap();
    let generation = Generation::from_map(&v.map, NOW);
    assert_eq!(generation.peers.len(), 1);
}
