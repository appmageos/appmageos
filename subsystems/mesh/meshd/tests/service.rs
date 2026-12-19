//! P1-AC11 logic and the service loop: control/status sockets with SO_PEERCRED,
//! pinned enrolment, map → ack, disable/enable, leave, rotation.
mod common;

use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::thread;

use appmage_meshd::jcs;
use appmage_meshd::server::{self, SocketRole};
use appmage_meshd::service::{Config, MeshService};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use common::*;
use ed25519_dalek::{Signature, Verifier as _, VerifyingKey};
use serde_json::{Value, json};

const AGENT: u32 = 961;
const NODE: &str = "n-me";
const TENANT: &str = "t-1";

fn cfg(dir: &TempDir, agent_uid: u32) -> Config {
    Config { state_dir: PathBuf::from(dir.path()), agent_uid, os_version: "0.3.0".into(), name: Some("studio-pc".into()) }
}

fn send<P: appmage_meshd::apply::DataPlane>(svc: &mut MeshService<P>, uid: u32, req: Value) -> Value {
    svc.handle_control(uid, &serde_json::to_vec(&req).unwrap(), NOW)
}

fn result_for(key: &ed25519_dalek::SigningKey) -> Value {
    json!({ "type": "mesh-register-result", "ok": true, "nodeId": NODE, "tenantId": TENANT,
            "addresses": ["100.64.0.1/32", "fd9d:f7b6:ba59::1/128"], "signerKeys": [public_b64(key)] })
}

fn map_frame(seq: u64, key: &ed25519_dalek::SigningKey, inbound: Vec<Value>) -> Value {
    let m = map(NODE, TENANT, seq, vec![peer("n-a", TENANT, "100.64.0.2"), peer("n-b", TENANT, "100.64.0.3")], inbound);
    json!({ "type": "mesh-map", "envelope": serde_json::from_slice::<Value>(&envelope(&m, key)).unwrap() })
}

fn enrolled(dir: &TempDir) -> MeshService<FakePlane> {
    let mut svc = MeshService::start(cfg(dir, AGENT), FakePlane::default(), NOW).unwrap();
    assert_eq!(send(&mut svc, AGENT, result_for(&signing_key(7)))["enrolment"], "pinned");
    svc
}

#[test]
fn ac11_frames_only_from_the_agent_uid_and_mutations_only_from_root() {
    let dir = TempDir::new();
    let mut svc = MeshService::start(cfg(&dir, AGENT), FakePlane::default(), NOW).unwrap();
    // A desktop user (1000) or root can't inject portal frames or a forged enrolment.
    for uid in [1000, 0] {
        assert_eq!(send(&mut svc, uid, result_for(&signing_key(9)))["code"], "agent-only");
        assert_eq!(send(&mut svc, uid, map_frame(1, &signing_key(9), vec![]))["code"], "agent-only");
        assert_eq!(send(&mut svc, uid, json!({"type": "agent-poll"}))["code"], "agent-only");
    }
    // The agent and other users can't mutate; root can.
    for uid in [AGENT, 1000] {
        assert_eq!(send(&mut svc, uid, json!({"type": "mesh-set-enabled", "enabled": false}))["code"], "mutation-needs-root");
        assert_eq!(send(&mut svc, uid, json!({"type": "mesh-leave"}))["code"], "mutation-needs-root");
        assert_eq!(send(&mut svc, uid, json!({"type": "mesh-rotate-now"}))["code"], "mutation-needs-root");
    }
    assert_eq!(send(&mut svc, 0, json!({"type": "mesh-set-enabled", "enabled": false}))["state"], "disabled");
    // Unknown fields and unknown types are refused before authorization matters.
    assert_eq!(send(&mut svc, 0, json!({"type": "mesh-leave", "x": 1}))["code"], "bad-request");
    assert_eq!(send(&mut svc, AGENT, json!({"type": "mesh-register", "nodeKey": "x"}))["code"], "bad-request");
}

#[test]
fn register_and_status_carry_endpoint_hints_read_at_most_every_10s() {
    let dir = TempDir::new();
    let plane = FakePlane { local: vec!["192.168.77.12:41641".into(), "[2001:db8:1::12]:41641".into()], ..FakePlane::default() };
    let mut svc = MeshService::start(cfg(&dir, AGENT), plane, NOW).unwrap();
    let at = |svc: &mut MeshService<FakePlane>, ms: i64, req: Value| svc.handle_control(AGENT, &serde_json::to_vec(&req).unwrap(), ms);
    let hello = at(&mut svc, NOW, json!({"type": "agent-hello"}));
    assert_eq!(hello["send"][0]["endpoints"], json!(["192.168.77.12:41641", "[2001:db8:1::12]:41641"]));
    assert_eq!(hello["send"][1]["endpoints"], hello["send"][0]["endpoints"]);
    assert_eq!(send(&mut svc, AGENT, result_for(&signing_key(7)))["enrolment"], "pinned");
    let reads = svc.daemon().unwrap().plane().endpoint_reads;
    // Polls inside 10 s reuse the hints; the next one after reads them again and status shows the change.
    svc.daemon_mut().unwrap().plane_mut().local = vec!["192.168.77.40:41641".into()];
    assert_eq!(at(&mut svc, NOW + 9_999, json!({"type": "agent-poll"}))["send"].as_array().unwrap().last().unwrap()["endpoints"][0], "192.168.77.12:41641");
    assert_eq!(svc.daemon().unwrap().plane().endpoint_reads, reads);
    let poll = at(&mut svc, NOW + 10_000, json!({"type": "agent-poll"}));
    assert_eq!(poll["send"].as_array().unwrap().last().unwrap()["endpoints"], json!(["192.168.77.40:41641"]));
    assert_eq!(svc.endpoints(), ["192.168.77.40:41641"]);
    // A new link reads them at once; off, nothing is advertised.
    svc.daemon_mut().unwrap().plane_mut().local = vec!["10.9.9.9:41641".into()];
    assert_eq!(at(&mut svc, NOW + 10_001, json!({"type": "agent-hello"}))["send"][0]["endpoints"][0], "10.9.9.9:41641");
    assert_eq!(svc.handle_control(0, br#"{"type":"mesh-set-enabled","enabled":false}"#, NOW + 10_002)["state"], "disabled");
    let off = at(&mut svc, NOW + 30_000, json!({"type": "agent-poll"}));
    assert!(off["send"].as_array().unwrap().iter().all(|f| f.get("endpoints").is_none()), "{off}");
    // No addresses, no field (the frame stays as before).
    let dir2 = TempDir::new();
    let mut bare = MeshService::start(cfg(&dir2, AGENT), FakePlane::default(), NOW).unwrap();
    let hello = send(&mut bare, AGENT, json!({"type": "agent-hello"}));
    assert!(hello["send"][0].get("endpoints").is_none() && hello["send"][1].get("endpoints").is_none());
}

#[test]
fn every_register_carries_this_computers_mesh_name() {
    let dir = TempDir::new();
    let mut svc = MeshService::start(cfg(&dir, AGENT), FakePlane::default(), NOW).unwrap();
    let hello = send(&mut svc, AGENT, json!({"type": "agent-hello"}));
    let reg = hello["send"].as_array().unwrap().iter().find(|f| f["type"] == "mesh-register").unwrap().clone();
    assert_eq!(reg["name"], "studio-pc");
    // The one a leave queues too.
    send(&mut svc, 0, json!({"type": "mesh-leave"}));
    let polled = send(&mut svc, AGENT, json!({"type": "agent-poll"}));
    let again = polled["send"].as_array().unwrap().iter().find(|f| f["type"] == "mesh-register").unwrap().clone();
    assert_eq!(again["name"], "studio-pc");
    // No usable hostname: no name, the portal keeps the machine's own.
    let tmp = TempDir::new();
    let mut unnamed = MeshService::start(Config { name: None, ..cfg(&tmp, AGENT) }, FakePlane::default(), NOW).unwrap();
    let h = send(&mut unnamed, AGENT, json!({"type": "agent-hello"}));
    assert!(h["send"][0].get("name").is_none());
}

#[test]
fn hello_registers_then_the_first_result_pins_tenant_and_signer() {
    let dir = TempDir::new();
    let mut svc = MeshService::start(cfg(&dir, AGENT), FakePlane::default(), NOW).unwrap();
    let hello = send(&mut svc, AGENT, json!({"type": "agent-hello"}));
    let reg = &hello["send"][0];
    assert_eq!(reg["type"], "mesh-register");
    assert_eq!(reg["nodeKey"], svc.identity().node_key().as_str());
    assert_eq!(hello["send"][1]["state"], "enrolling");
    assert_eq!(send(&mut svc, AGENT, result_for(&signing_key(7)))["enrolment"], "pinned");
    assert_eq!(svc.daemon().unwrap().plane().addresses, vec!["100.64.0.1/32", "fd9d:f7b6:ba59::1/128"], "interface up with its addresses");
    // A later result from a compromised agent naming another signer or tenant is refused.
    assert_eq!(send(&mut svc, AGENT, result_for(&signing_key(9)))["code"], "signer-not-pinned");
    let mut other = result_for(&signing_key(7));
    other["tenantId"] = "t-evil".into();
    assert_eq!(send(&mut svc, AGENT, other)["code"], "identity-mismatch");
    assert_eq!(send(&mut svc, AGENT, result_for(&signing_key(7)))["enrolment"], "unchanged");
    // Maps signed by the unpinned key are rejected; the pinned key's maps apply and ack.
    assert_eq!(send(&mut svc, AGENT, map_frame(1, &signing_key(9), vec![]))["send"][0]["code"], "unknown-key");
    let ack = send(&mut svc, AGENT, map_frame(1, &signing_key(7), vec![tuple("100.64.0.2/32", "tcp", "22")]));
    assert_eq!(ack["send"][0], json!({ "type": "mesh-map-ack", "seq": 1, "policyVersion": 1, "result": "applied" }));
    // Pinned across restarts: a new process loads the same enrolment and boots onto the LKG.
    drop(svc);
    let svc = MeshService::start(cfg(&dir, AGENT), FakePlane::default(), NOW).unwrap();
    assert_eq!(svc.daemon().unwrap().last_seq(), 1);
    assert_eq!(svc.daemon().unwrap().plane().peers.len(), 2);
}

#[test]
fn status_socket_answers_status_peers_path_and_has_tuple() {
    let dir = TempDir::new();
    let mut svc = enrolled(&dir);
    send(&mut svc, AGENT, map_frame(3, &signing_key(7), vec![tuple("100.64.0.2/32", "tcp", "22")]));
    let st = svc.handle_status(br#"{"op":"status"}"#, NOW);
    assert_eq!((st["state"].as_str(), st["seq"].as_u64(), st["peerCount"].as_u64(), st["name"].as_str()), (Some("connected"), Some(3), Some(2), Some("me")));
    let peers = svc.handle_status(br#"{"op":"peers"}"#, NOW);
    assert_eq!(peers["peers"].as_array().unwrap().len(), 2);
    assert_eq!(peers["peers"][0]["path"], "none");
    assert_eq!(svc.handle_status(br#"{"op":"path","nodeId":"n-a"}"#, NOW)["name"], "n-a");
    assert_eq!(svc.handle_status(br#"{"op":"path","nodeId":"zz"}"#, NOW)["code"], "no-such-peer");
    assert_eq!(svc.handle_status(br#"{"op":"has-tuple","src":"100.64.0.2/32","proto":"tcp","ports":"22"}"#, NOW)["present"], true);
    assert_eq!(svc.handle_status(br#"{"op":"has-tuple","src":"100.64.0.3/32","proto":"tcp","ports":"22"}"#, NOW)["present"], false);
    assert_eq!(svc.handle_status(br#"{"op":"mesh-leave"}"#, NOW)["code"], "unknown-op", "the status socket never mutates");
    assert!(svc.handle_status(br#"{"op":"status"}"#, NOW).to_string().find("\"sign\"").is_none());
}

#[test]
fn disable_drops_peers_and_refuses_maps_until_enabled_again_from_the_lkg() {
    let dir = TempDir::new();
    let mut svc = enrolled(&dir);
    send(&mut svc, AGENT, map_frame(1, &signing_key(7), vec![tuple("100.64.0.2/32", "tcp", "22")]));
    assert_eq!(send(&mut svc, 0, json!({"type": "mesh-set-enabled", "enabled": false}))["state"], "disabled");
    let plane = svc.daemon().unwrap().plane();
    assert!(plane.peers.is_empty() && plane.acl.is_empty() && plane.up_key.is_none());
    assert_eq!(send(&mut svc, AGENT, map_frame(2, &signing_key(7), vec![]))["code"], "disabled");
    // Disabled survives a restart.
    drop(svc);
    let mut svc = MeshService::start(cfg(&dir, AGENT), FakePlane::default(), NOW).unwrap();
    assert_eq!(svc.state(), "disabled");
    assert_eq!(send(&mut svc, 0, json!({"type": "mesh-set-enabled", "enabled": true}))["state"], "degraded", "back on the LKG until the portal confirms");
    assert_eq!(svc.daemon().unwrap().plane().peers.len(), 2);
}

#[test]
fn leave_wipes_keys_enrolment_and_map() {
    let dir = TempDir::new();
    let mut svc = enrolled(&dir);
    send(&mut svc, AGENT, map_frame(1, &signing_key(7), vec![]));
    send(&mut svc, 0, json!({"type": "mesh-rotate-now"})); // a pending rotate is void once we leave
    let old = svc.identity().node_key();
    let old_sign = svc.identity().sign_key();
    assert_eq!(send(&mut svc, 0, json!({"type": "mesh-leave"}))["state"], "enrolling");
    // The portal is told, signed by the identity being given up, so it can retire the node.
    let polled = send(&mut svc, AGENT, json!({"type": "agent-poll"}));
    let frames = polled["send"].as_array().unwrap();
    assert!(!frames.iter().any(|f| f["type"] == "mesh-rotate"), "no frame of the old identity but the notice");
    let notice = frames.iter().find(|f| f["type"] == "mesh-leave").expect("leave notice queued").clone();
    assert_eq!(notice["nodeKey"], old.as_str());
    let mut body = notice.clone();
    let sig = B64.decode(body.as_object_mut().unwrap().remove("sig").unwrap().as_str().unwrap()).unwrap();
    let vk = VerifyingKey::from_bytes(&B64.decode(old_sign).unwrap().try_into().unwrap()).unwrap();
    assert!(vk.verify(jcs::canonicalize(&body).unwrap().as_bytes(), &Signature::from_slice(&sig).unwrap()).is_ok());
    assert_ne!(svc.identity().node_key(), old, "the old keys never come back");
    assert!(svc.daemon().is_none());
    for f in ["enrolment.json", "lkg.json", "last-seq"] {
        assert!(!dir.0.join(f).exists(), "{f} wiped");
    }
    // Rejoining pins afresh (even another signer).
    assert_eq!(send(&mut svc, AGENT, result_for(&signing_key(9)))["enrolment"], "pinned");
    // Leaving while not enrolled tells nobody anything.
    let tmp = TempDir::new();
    let mut fresh = MeshService::start(cfg(&tmp, AGENT), FakePlane::default(), NOW).unwrap();
    send(&mut fresh, 0, json!({"type": "mesh-leave"}));
    assert!(!send(&mut fresh, AGENT, json!({"type": "agent-poll"}))["send"].as_array().unwrap().iter().any(|f| f["type"] == "mesh-leave"));
}

#[test]
fn after_leave_the_new_identity_registers_on_its_own_one_poll_after_the_notice() {
    let dir = TempDir::new();
    let mut svc = enrolled(&dir);
    send(&mut svc, 0, json!({"type": "mesh-leave"}));
    let new_key = svc.identity().node_key();
    let types = |v: &Value| v["send"].as_array().unwrap().iter().map(|f| f["type"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    // The notice goes alone first, so the portal retires the old node before the new keys arrive.
    let first = send(&mut svc, AGENT, json!({"type": "agent-poll"}));
    assert!(types(&first).contains(&"mesh-leave".to_owned()));
    assert!(!types(&first).contains(&"mesh-register".to_owned()), "no register in the same batch as the notice");
    // Then the new identity registers without waiting for the agent's link to drop and come back.
    let second = send(&mut svc, AGENT, json!({"type": "agent-poll"}));
    let reg = second["send"].as_array().unwrap().iter().find(|f| f["type"] == "mesh-register").expect("register after the notice").clone();
    assert_eq!(reg["nodeKey"], new_key.as_str());
    // Once.
    assert!(!types(&send(&mut svc, AGENT, json!({"type": "agent-poll"}))).contains(&"mesh-register".to_owned()));
    // A leave while never enrolled has no notice: the register goes at the next poll.
    let tmp = TempDir::new();
    let mut fresh = MeshService::start(cfg(&tmp, AGENT), FakePlane::default(), NOW).unwrap();
    send(&mut fresh, 0, json!({"type": "mesh-leave"}));
    assert!(types(&send(&mut fresh, AGENT, json!({"type": "agent-poll"}))).contains(&"mesh-register".to_owned()));
    // A hello registers anyway, so it settles the pending one.
    let tmp2 = TempDir::new();
    let mut other = enrolled(&tmp2);
    send(&mut other, 0, json!({"type": "mesh-leave"}));
    send(&mut other, AGENT, json!({"type": "agent-hello"}));
    send(&mut other, AGENT, json!({"type": "agent-poll"}));
    assert!(!types(&send(&mut other, AGENT, json!({"type": "agent-poll"}))).contains(&"mesh-register".to_owned()));
}

#[test]
fn a_restart_or_switch_on_from_the_lkg_asks_the_portal_for_a_fresh_map_at_the_next_poll() {
    let has_register = |v: &Value| v["send"].as_array().unwrap().iter().any(|f| f["type"] == "mesh-register");
    let dir = TempDir::new();
    let mut svc = enrolled(&dir);
    send(&mut svc, AGENT, map_frame(1, &signing_key(7), vec![]));
    drop(svc);
    // Restarted: it boots from the LKG and registers once, so the portal repushes.
    let mut again = MeshService::start(cfg(&dir, AGENT), FakePlane::default(), NOW).unwrap();
    assert!(has_register(&send(&mut again, AGENT, json!({"type": "agent-poll"}))));
    assert!(!has_register(&send(&mut again, AGENT, json!({"type": "agent-poll"}))), "once");
    // Switched off and on again by the administrator: the same.
    send(&mut again, 0, json!({"type": "mesh-set-enabled", "enabled": false}));
    send(&mut again, AGENT, json!({"type": "agent-poll"}));
    send(&mut again, 0, json!({"type": "mesh-set-enabled", "enabled": true}));
    assert!(has_register(&send(&mut again, AGENT, json!({"type": "agent-poll"}))));
    // A computer that never enrolled: a_meshd_that_never_registered_registers_at_the_next_poll_...
}

#[test]
fn queued_frames_nudge_the_agent_once_and_polls_never_do() {
    let dir = TempDir::new();
    let mut svc = enrolled(&dir);
    assert!(!svc.take_nudge(), "an enrolment answered over the agent link needs no nudge");
    send(&mut svc, AGENT, json!({"type": "agent-poll"}));
    assert!(!svc.take_nudge());
    send(&mut svc, 0, json!({"type": "mesh-rotate-now"}));
    assert!(svc.take_nudge(), "a rotate is queued");
    assert!(!svc.take_nudge(), "once");
    send(&mut svc, 0, json!({"type": "mesh-set-enabled", "enabled": false}));
    assert!(svc.take_nudge(), "a switch changes the status");
    send(&mut svc, 0, json!({"type": "mesh-set-enabled", "enabled": true}));
    assert!(svc.take_nudge());
    send(&mut svc, 0, json!({"type": "mesh-leave"}));
    assert!(svc.take_nudge(), "the leave notice is queued");
    send(&mut svc, AGENT, json!({"type": "agent-poll"}));
    assert!(!svc.take_nudge(), "the poll that takes it asks for nothing");
    // Restarted from the LKG: the register it owes the portal is a nudge too.
    let d2 = TempDir::new();
    let mut a = enrolled(&d2);
    send(&mut a, AGENT, map_frame(1, &signing_key(7), vec![]));
    drop(a);
    let mut again = MeshService::start(cfg(&d2, AGENT), FakePlane::default(), NOW).unwrap();
    assert!(again.take_nudge());
    // A computer that never enrolled owes its first register (run 6): nudge for it too.
    let d3 = TempDir::new();
    assert!(MeshService::start(cfg(&d3, AGENT), FakePlane::default(), NOW).unwrap().take_nudge());
}

#[test]
fn switched_on_before_its_enrolment_it_still_applies_maps_once_enrolled() {
    // Run 6: switching on an unenrolled meshd dropped its data plane (build_daemon took it before
    // finding no enrolment), so after the register result every map was "not-enrolled".
    let d = TempDir::new();
    let mut svc = MeshService::start(cfg(&d, AGENT), FakePlane::default(), NOW).unwrap();
    send(&mut svc, 0, json!({"type": "mesh-set-enabled", "enabled": false}));
    send(&mut svc, 0, json!({"type": "mesh-set-enabled", "enabled": true}));
    assert_eq!(send(&mut svc, AGENT, result_for(&signing_key(7)))["enrolment"], "pinned");
    let ack = send(&mut svc, AGENT, map_frame(1, &signing_key(7), vec![]));
    assert_eq!(ack["send"][0]["result"], "applied", "{ack}");
}

#[test]
fn a_meshd_that_never_registered_registers_at_the_next_poll_without_a_new_hello() {
    // Run 6: the administrator had turned the mesh off, the computer joined the account (the
    // agent's hello found no meshd), then the mesh was turned on. meshd started unenrolled and
    // waited for a hello that comes only with the next agent reconnect.
    let poll_register = |svc: &mut MeshService<FakePlane>| {
        let r = send(svc, AGENT, json!({"type": "agent-poll"}));
        r["send"].as_array().unwrap().iter().filter(|f| f["type"] == "mesh-register").count()
    };
    let d = TempDir::new();
    let mut fresh = MeshService::start(cfg(&d, AGENT), FakePlane::default(), NOW).unwrap();
    assert_eq!(poll_register(&mut fresh), 1, "started unenrolled: the first poll registers");
    assert_eq!(poll_register(&mut fresh), 0, "once");
    // Switched off and on again before any enrolment: registers again.
    let d2 = TempDir::new();
    let mut svc = MeshService::start(cfg(&d2, AGENT), FakePlane::default(), NOW).unwrap();
    send(&mut svc, 0, json!({"type": "mesh-set-enabled", "enabled": false}));
    assert_eq!(poll_register(&mut svc), 0, "off: nothing to register");
    send(&mut svc, 0, json!({"type": "mesh-set-enabled", "enabled": true}));
    assert_eq!(poll_register(&mut svc), 1, "switched on: the next poll registers");
    // A hello in between is the register: no second one at the poll.
    let d3 = TempDir::new();
    let mut h = MeshService::start(cfg(&d3, AGENT), FakePlane::default(), NOW).unwrap();
    send(&mut h, AGENT, json!({"type": "agent-hello"}));
    assert_eq!(poll_register(&mut h), 0);
    // Disabled at start (the marker): nothing owed until switched on.
    let d4 = TempDir::new();
    { let mut s = MeshService::start(cfg(&d4, AGENT), FakePlane::default(), NOW).unwrap(); send(&mut s, 0, json!({"type": "mesh-set-enabled", "enabled": false})); }
    let mut off = MeshService::start(cfg(&d4, AGENT), FakePlane::default(), NOW).unwrap();
    assert!(!off.take_nudge());
    assert_eq!(poll_register(&mut off), 0);
}

#[test]
fn the_nudge_file_is_replaced_world_readable_and_only_when_due() {
    let d = TempDir::new();
    let path = d.0.join("nudge");
    let mut svc = enrolled(&d);
    server::nudge_if_due(&mut svc, &path);
    assert!(!path.exists(), "nothing queued: no nudge");
    send(&mut svc, 0, json!({"type": "mesh-rotate-now"}));
    server::nudge_if_due(&mut svc, &path);
    assert!(path.exists());
    assert_eq!(std::fs::metadata(&path).unwrap().mode() & 0o777, 0o644);
    let first = std::fs::metadata(&path).unwrap().ino();
    send(&mut svc, 0, json!({"type": "mesh-leave"}));
    server::nudge_if_due(&mut svc, &path);
    assert_ne!(std::fs::metadata(&path).unwrap().ino(), first, "replaced, so a directory watch sees it");
    assert!(std::fs::read_to_string(&path).unwrap().trim().parse::<i64>().is_ok(), "only a timestamp");
}

#[test]
fn rotation_queues_a_signed_mesh_rotate_and_switches_the_interface_key() {
    let dir = TempDir::new();
    let mut svc = enrolled(&dir);
    let old = svc.identity().node_key();
    let sign_key = svc.identity().sign_key();
    let up_before = svc.daemon().unwrap().plane().up_key;
    send(&mut svc, 0, json!({"type": "mesh-rotate-now"}));
    let polled = send(&mut svc, AGENT, json!({"type": "agent-poll"}));
    let rot = polled["send"].as_array().unwrap().iter().find(|f| f["type"] == "mesh-rotate").unwrap().clone();
    assert_eq!(rot["oldNodeKey"], old.as_str());
    assert_eq!(rot["newNodeKey"], svc.identity().node_key().as_str());
    assert_ne!(svc.daemon().unwrap().plane().up_key, up_before);
    // The portal verifies the signature over the JCS of the frame without `sig`.
    let mut body = rot.clone();
    let sig = B64.decode(body.as_object_mut().unwrap().remove("sig").unwrap().as_str().unwrap()).unwrap();
    let vk = VerifyingKey::from_bytes(&B64.decode(sign_key).unwrap().try_into().unwrap()).unwrap();
    assert!(vk.verify(jcs::canonicalize(&body).unwrap().as_bytes(), &Signature::from_slice(&sig).unwrap()).is_ok());
    assert_eq!(send(&mut svc, AGENT, json!({"type": "agent-poll"}))["send"].as_array().unwrap().len(), 1, "sent once; only status remains");
    // Automatic at 60 days.
    svc.tick(NOW + 61 * 24 * 3600 * 1000);
    assert!(send(&mut svc, AGENT, json!({"type": "agent-poll"}))["send"].as_array().unwrap().iter().any(|f| f["type"] == "mesh-rotate"));
}

fn roundtrip(path: &std::path::Path, line: &str) -> Value {
    let mut s = UnixStream::connect(path).unwrap();
    s.write_all(format!("{line}\n").as_bytes()).unwrap();
    let mut out = String::new();
    BufReader::new(s).read_line(&mut out).unwrap();
    serde_json::from_str(&out).unwrap()
}

#[test]
fn real_sockets_use_the_kernel_peer_uid() {
    let dir = TempDir::new();
    let me = std::fs::metadata(dir.path()).unwrap().uid();
    for (agent_uid, expect) in [(me, "pinned"), (me + 1, "agent-only")] {
        let d = TempDir::new();
        let svc = Arc::new(Mutex::new(MeshService::start(cfg(&d, agent_uid), FakePlane::default(), NOW).unwrap()));
        let ctl = d.0.join("run/control.sock");
        let st = d.0.join("run/status.sock");
        let stop = Arc::new(AtomicBool::new(false));
        let (l1, l2) = (server::bind(&ctl, 0o660, None).unwrap(), server::bind(&st, 0o660, None).unwrap());
        assert_eq!(std::fs::metadata(&ctl).unwrap().mode() & 0o777, 0o660);
        let (a, b, c, e) = (svc.clone(), svc.clone(), stop.clone(), stop.clone());
        thread::spawn(move || server::accept_loop(l1, SocketRole::Control, a, c));
        thread::spawn(move || server::accept_loop(l2, SocketRole::Status, b, e));
        let r = roundtrip(&ctl, &result_for(&signing_key(7)).to_string());
        assert_eq!(r.get("enrolment").or(r.get("code")).unwrap(), expect, "agent uid {agent_uid}");
        // Mutations need uid 0, which this test never is.
        assert_eq!(roundtrip(&ctl, r#"{"type":"mesh-leave"}"#)["code"], "mutation-needs-root");
        assert_eq!(roundtrip(&st, r#"{"op":"status"}"#)["ok"], true);
        assert_eq!(roundtrip(&st, "not json")["code"], "bad-request");
    }
    // An oversized request is refused, not buffered without bound.
    let d = TempDir::new();
    let svc = Arc::new(Mutex::new(MeshService::start(cfg(&d, me), FakePlane::default(), NOW).unwrap()));
    let ctl = d.0.join("c.sock");
    let l = server::bind(&ctl, 0o660, None).unwrap();
    thread::spawn(move || server::accept_loop(l, SocketRole::Control, svc, Arc::new(AtomicBool::new(false))));
    let mut s = UnixStream::connect(&ctl).unwrap();
    let big = vec![b'a'; appmage_meshd::control::MAX_FRAME_BYTES + 10];
    let _ = s.write_all(&big);
    let mut out = String::new();
    BufReader::new(s).read_line(&mut out).unwrap();
    assert!(out.contains("bad-request"), "{out}");
}

#[test]
fn a_map_that_arrives_before_the_register_result_is_held_briefly_and_applied_once_pinned() {
    // Run 5/6: on a rejoin the portal's map could reach meshd before the register result; it was
    // refused as not-enrolled and the node waited ~70 s for a re-push. Now it is held briefly.
    let dir = TempDir::new();
    let mut svc = MeshService::start(cfg(&dir, AGENT), FakePlane::default(), NOW).unwrap();
    let early = send(&mut svc, AGENT, map_frame(3, &signing_key(7), vec![]));
    assert_eq!(early["ok"], true, "{early}");
    assert_eq!(early["queued"], true, "{early}");
    let pinned = send(&mut svc, AGENT, result_for(&signing_key(7)));
    assert_eq!(pinned["enrolment"], "pinned");
    let frames = pinned["send"].as_array().unwrap();
    assert_eq!((frames[0]["type"].as_str(), frames[0]["seq"].as_u64(), frames[0]["result"].as_str()), (Some("mesh-map-ack"), Some(3), Some("applied")), "{pinned}");
    assert_eq!(frames.last().unwrap()["type"], "mesh-status");
    assert_eq!(frames.last().unwrap()["state"], "connected");
    assert_eq!(svc.daemon().unwrap().last_seq(), 3);

    // Held only briefly: a map older than 30 s when the result comes is dropped, not applied.
    let d2 = TempDir::new();
    let mut late = MeshService::start(cfg(&d2, AGENT), FakePlane::default(), NOW).unwrap();
    send(&mut late, AGENT, map_frame(3, &signing_key(7), vec![]));
    let res = late.handle_control(AGENT, &serde_json::to_vec(&result_for(&signing_key(7))).unwrap(), NOW + 30_001);
    assert_eq!(res["enrolment"], "pinned");
    assert!(!res["send"].as_array().unwrap().iter().any(|f| f["type"] == "mesh-map-ack"), "{res}");
    assert!(late.daemon().unwrap().map().is_none());

    // At most a few are held (the newest), and a leave forgets them (they were for the old node).
    let d3 = TempDir::new();
    let mut many = MeshService::start(cfg(&d3, AGENT), FakePlane::default(), NOW).unwrap();
    for seq in 1..=6 {
        send(&mut many, AGENT, map_frame(seq, &signing_key(7), vec![]));
    }
    let res = send(&mut many, AGENT, result_for(&signing_key(7)));
    let acks: Vec<_> = res["send"].as_array().unwrap().iter().filter(|f| f["type"] == "mesh-map-ack").map(|f| f["seq"].as_u64().unwrap()).collect();
    assert_eq!(acks, vec![3, 4, 5, 6], "{res}");
    let d4 = TempDir::new();
    let mut left = enrolled(&d4);
    send(&mut left, 0, json!({"type": "mesh-leave"}));
    send(&mut left, AGENT, map_frame(1, &signing_key(7), vec![]));
    send(&mut left, 0, json!({"type": "mesh-leave"}));
    let res = send(&mut left, AGENT, result_for(&signing_key(7)));
    assert!(!res["send"].as_array().unwrap().iter().any(|f| f["type"] == "mesh-map-ack"), "{res}");
    // Switched off, a map is still refused rather than held.
    let d5 = TempDir::new();
    let mut off = MeshService::start(cfg(&d5, AGENT), FakePlane::default(), NOW).unwrap();
    send(&mut off, 0, json!({"type": "mesh-set-enabled", "enabled": false}));
    assert_eq!(send(&mut off, AGENT, map_frame(1, &signing_key(7), vec![]))["code"], "disabled");
}

/// What the service tells the relay thread.
#[derive(Default)]
struct RelayLog {
    tokens: Vec<String>,
    edges: Vec<Vec<appmage_meshd::relay::RelayEdge>>,
    peers: Vec<Vec<[u8; 32]>>,
    identity: Vec<[u8; 32]>,
    local: Vec<Vec<std::net::SocketAddr>>,
    specs: Vec<appmage_meshd::path::PeerSpec>,
    reflexive: Option<std::net::SocketAddr>,
    active: Vec<Vec<[u8; 32]>>,
}

struct Recorder(Arc<Mutex<RelayLog>>);

impl appmage_meshd::relay::RelaySink for Recorder {
    fn set_token(&self, t: String) {
        self.0.lock().unwrap().tokens.push(t);
    }
    fn set_edges(&self, e: Vec<appmage_meshd::relay::RelayEdge>) {
        self.0.lock().unwrap().edges.push(e);
    }
    fn set_peers(&self, p: Vec<appmage_meshd::path::PeerSpec>) {
        let mut l = self.0.lock().unwrap();
        l.peers.push(p.iter().map(|s| s.node_key).collect());
        l.specs = p;
    }
    fn set_identity(&self, node: [u8; 32], _disco: [u8; 32]) {
        self.0.lock().unwrap().identity.push(node);
    }
    fn set_local(&self, host: Vec<std::net::SocketAddr>) {
        self.0.lock().unwrap().local.push(host);
    }
    fn set_active(&self, peers: Vec<[u8; 32]>) {
        self.0.lock().unwrap().active.push(peers);
    }
    fn peer_endpoint(&self, p: &[u8; 32]) -> Option<std::net::SocketAddr> {
        Some(std::net::SocketAddr::from(([127, 0, 0, 1], 40000 + p[0] as u16)))
    }
    fn status(&self) -> appmage_meshd::relay::RelayStatus {
        let reflexive = self.0.lock().unwrap().reflexive;
        appmage_meshd::relay::RelayStatus { transport: "wss", edge: Some("e1".into()), reflexive, ..Default::default() }
    }
}

fn map_with_relays(seq: u64, key: &ed25519_dalek::SigningKey, relays: Value) -> Value {
    let mut m = map(NODE, TENANT, seq, vec![peer("n-a", TENANT, "100.64.0.2"), peer("n-b", TENANT, "100.64.0.3")], vec![]);
    m["relays"] = relays;
    json!({ "type": "mesh-map", "envelope": serde_json::from_slice::<Value>(&envelope(&m, key)).unwrap() })
}

#[test]
fn the_relay_follows_the_map_takes_relay_tokens_only_and_stops_when_off() {
    let dir = TempDir::new();
    let key = signing_key(7);
    let log = Arc::new(Mutex::new(RelayLog::default()));
    let mut svc = MeshService::start(cfg(&dir, AGENT), FakePlane::default(), NOW).unwrap();
    svc.set_relay(Box::new(Recorder(log.clone())));
    // Not enrolled: nothing to relay, and a token has nowhere to go.
    assert_eq!(log.lock().unwrap().edges, vec![vec![]]);
    assert_eq!(send(&mut svc, AGENT, json!({"type": "mesh-edge-token", "scope": "relay", "token": "t0"}))["code"], "not-enrolled");
    assert_eq!(send(&mut svc, AGENT, result_for(&key))["enrolment"], "pinned");

    let relays = json!([{ "id": "e1", "host": "relay.edge.test", "tcp": 443, "udp": 3478 }]);
    assert_eq!(send(&mut svc, AGENT, map_with_relays(1, &key, relays.clone()))["ok"], true);
    {
        let l = log.lock().unwrap();
        let edge = appmage_meshd::relay::RelayEdge { id: "e1".into(), host: "relay.edge.test".into(), tcp: 443, udp: 3478 };
        assert_eq!(l.edges.last().unwrap(), &vec![edge]);
        let want: Vec<[u8; 32]> = ["n-a", "n-b"].iter().map(|n| appmage_meshd::relay::key32(&fake_key(n)).unwrap()).collect();
        assert_eq!(l.peers.last().unwrap(), &want);
    }
    // Only a changed map is passed on.
    let told = log.lock().unwrap().edges.len();
    send(&mut svc, AGENT, json!({"type": "agent-poll"}));
    assert_eq!(log.lock().unwrap().edges.len(), told);

    // Relay tokens go to the relay; other scopes are not its business; a disabled meshd refuses.
    assert_eq!(send(&mut svc, AGENT, json!({"type": "mesh-edge-token", "scope": "relay", "token": "t1"}))["ok"], true);
    assert_eq!(send(&mut svc, AGENT, json!({"type": "mesh-edge-token", "scope": "turn", "token": "x"}))["ignored"], "turn");
    assert_eq!(send(&mut svc, 1000, json!({"type": "mesh-edge-token", "scope": "relay", "token": "forged"}))["ok"], false);
    assert_eq!(log.lock().unwrap().tokens, vec!["t1"]);

    let status = svc.handle_status(br#"{"op":"status"}"#, NOW);
    assert_eq!(status["relay"]["transport"], "wss");
    assert_eq!(svc.relay_endpoint(&fake_key("n-a")).map(|a| a.ip().is_loopback()), Some(true));

    // Off: the relay is told there is nothing to relay (it closes the stream).
    assert_eq!(svc.handle_control(0, br#"{"type":"mesh-set-enabled","enabled":false}"#, NOW)["state"], "disabled");
    assert_eq!(log.lock().unwrap().edges.last().unwrap(), &vec![]);
    assert_eq!(log.lock().unwrap().peers.last().unwrap(), &Vec::<[u8; 32]>::new());
    assert_eq!(send(&mut svc, AGENT, json!({"type": "mesh-edge-token", "scope": "relay", "token": "t2"}))["code"], "disabled");
    // On again from the LKG: back to the edges.
    svc.handle_control(0, br#"{"type":"mesh-set-enabled","enabled":true}"#, NOW);
    assert_eq!(log.lock().unwrap().edges.last().unwrap().len(), 1);
}

/// Path decisions reach WireGuard and survive new maps; the relay thread
/// gets this node's identity, host candidates and each peer's disco key and hints; the
/// reflexive address goes to the portal as a hint (call-me-maybe's portal fallback).
#[test]
fn paths_move_the_kernel_endpoint_survive_new_maps_and_the_reflexive_address_is_advertised() {
    use appmage_meshd::path::Path;
    let dir = TempDir::new();
    let key = signing_key(7);
    let log = Arc::new(Mutex::new(RelayLog::default()));
    let plane = FakePlane { local: vec!["192.168.1.20:41641".into()], ..Default::default() };
    let mut svc = MeshService::start(cfg(&dir, AGENT), plane, NOW).unwrap();
    svc.set_relay(Box::new(Recorder(log.clone())));
    assert_eq!(send(&mut svc, AGENT, result_for(&key))["enrolment"], "pinned");
    send(&mut svc, AGENT, json!({"type": "agent-hello"}));
    let relays = json!([{ "id": "e1", "host": "relay.edge.test", "tcp": 443, "udp": 3478 }]);
    let mut m = map(NODE, TENANT, 1, vec![peer("n-a", TENANT, "100.64.0.2"), peer("n-b", TENANT, "100.64.0.3")], vec![]);
    m["relays"] = relays.clone();
    m["peers"][0]["endpoints"] = json!(["203.0.113.7:41641"]);
    let frame = |m: &Value| json!({ "type": "mesh-map", "envelope": serde_json::from_slice::<Value>(&envelope(m, &key)).unwrap() });
    assert_eq!(send(&mut svc, AGENT, frame(&m))["ok"], true);
    {
        let l = log.lock().unwrap();
        assert_eq!(l.identity.last().copied(), appmage_meshd::relay::key32(&svc.identity().node_key()));
        assert_eq!(l.local.last().unwrap(), &vec!["192.168.1.20:41641".parse::<std::net::SocketAddr>().unwrap()]);
        let a = l.specs.iter().find(|p| p.node_key == appmage_meshd::relay::key32(&fake_key("n-a")).unwrap()).unwrap();
        assert_eq!(a.disco_key, appmage_meshd::relay::key32(&fake_key("d-n-a")).unwrap());
        assert_eq!(a.hints, vec!["203.0.113.7:41641".parse::<std::net::SocketAddr>().unwrap()]);
    }
    let ka = appmage_meshd::relay::key32(&fake_key("n-a")).unwrap();
    let direct: std::net::SocketAddr = "203.0.113.7:41641".parse().unwrap();
    // Relayed: the loopback socket for the peer; then direct: the address the checks proved.
    svc.apply_path(ka, Path::Relayed);
    svc.apply_path(ka, Path::Direct(direct));
    let set = |svc: &MeshService<FakePlane>| svc.daemon().unwrap().plane().endpoints_set.clone();
    let loopback = format!("127.0.0.1:{}", 40000 + ka[0] as u16);
    assert_eq!(set(&svc), vec![(fake_key("n-a"), loopback.clone()), (fake_key("n-a"), direct.to_string())]);
    let peers = svc.handle_status(br#"{"op":"peers"}"#, NOW);
    let pa = peers["peers"].as_array().unwrap().iter().find(|p| p["nodeId"] == "n-a").unwrap().clone();
    assert_eq!(pa["path"], "direct", "{pa}");
    // A new map, even with the same peers (its hints would move the kernel peer), is followed
    // by the path again.
    m["seq"] = json!(2);
    let before = set(&svc).len();
    assert_eq!(send(&mut svc, AGENT, frame(&m))["ok"], true);
    assert_eq!(set(&svc).len(), before + 1);
    assert_eq!(set(&svc).last().unwrap(), &(fake_key("n-a"), direct.to_string()));
    // A peer that left the map is forgotten; a path for an unknown peer touches nothing.
    m["seq"] = json!(3);
    m["peers"] = json!([peer("n-b", TENANT, "100.64.0.3")]);
    assert_eq!(send(&mut svc, AGENT, frame(&m))["ok"], true);
    assert_eq!(svc.path_of(&ka), None);
    let n = set(&svc).len();
    svc.apply_path(ka, Path::Direct(direct));
    assert_eq!(set(&svc).len(), n);

    // The reflexive address joins the hints the portal gets.
    log.lock().unwrap().reflexive = Some("198.51.100.9:41641".parse().unwrap());
    let polled = send(&mut svc, AGENT, json!({"type": "agent-poll"}));
    let status = polled["send"].as_array().unwrap().iter().find(|f| f["type"] == "mesh-status").unwrap().clone();
    assert_eq!(status["endpoints"], json!(["192.168.1.20:41641", "198.51.100.9:41641"]), "{status}");
    // And the status socket shows it (acceptance run 2026-12-13: no way to see whether a node
    // had learned one).
    let st = svc.handle_status(br#"{"op":"status"}"#, NOW);
    assert_eq!(st["relay"]["reflexive"], "198.51.100.9:41641", "{st}");
}

/// Slice 3 pacing: a peer is reported active to the relay thread only when WireGuard moved
/// more than keepalives with it since the last tick.
#[test]
fn wireguard_traffic_marks_a_peer_active_for_path_checks_keepalives_do_not() {
    let dir = TempDir::new();
    let key = signing_key(7);
    let log = Arc::new(Mutex::new(RelayLog::default()));
    let mut svc = MeshService::start(cfg(&dir, AGENT), FakePlane::default(), NOW).unwrap();
    svc.set_relay(Box::new(Recorder(log.clone())));
    assert_eq!(send(&mut svc, AGENT, result_for(&key))["enrolment"], "pinned");
    assert_eq!(send(&mut svc, AGENT, map_with_relays(1, &key, json!([])))["ok"], true);
    let stat = |node: &str, bytes: u64| appmage_meshd::apply::PeerStats { node_key: fake_key(node), rx_bytes: bytes, ..Default::default() };
    let set = |svc: &mut MeshService<FakePlane>, s: Vec<appmage_meshd::apply::PeerStats>| svc.daemon_mut().unwrap().plane_mut().stats = s;
    set(&mut svc, vec![stat("n-a", 1000), stat("n-b", 1000)]);
    svc.tick(NOW);
    assert!(log.lock().unwrap().active.is_empty(), "the first reading is a baseline");
    set(&mut svc, vec![stat("n-a", 1000 + 64), stat("n-b", 1000 + 5000)]);
    svc.tick(NOW + 10_000);
    let kb = appmage_meshd::relay::key32(&fake_key("n-b")).unwrap();
    assert_eq!(log.lock().unwrap().active, vec![vec![kb]], "keepalives (n-a) are not traffic");
    svc.tick(NOW + 20_000);
    assert_eq!(log.lock().unwrap().active.len(), 1, "no change, nothing reported");
}

/// Slice 4: after a roam the service re-reads host addresses at once and hands them on.
#[test]
fn a_roam_rereads_host_addresses_now_and_passes_them_to_the_relay() {
    let dir = TempDir::new();
    let key = signing_key(7);
    let log = Arc::new(Mutex::new(RelayLog::default()));
    let plane = FakePlane { local: vec!["192.168.1.20:41641".into()], ..Default::default() };
    let mut svc = MeshService::start(cfg(&dir, AGENT), plane, NOW).unwrap();
    svc.set_relay(Box::new(Recorder(log.clone())));
    assert_eq!(send(&mut svc, AGENT, result_for(&key))["enrolment"], "pinned");
    send(&mut svc, AGENT, json!({"type": "agent-hello"}));
    svc.daemon_mut().unwrap().plane_mut().local = vec!["10.0.0.9:41641".into()];
    // Within the 10 s refresh window nothing is re-read on its own…
    send(&mut svc, AGENT, json!({"type": "agent-poll"}));
    assert_eq!(svc.endpoints(), ["192.168.1.20:41641"]);
    // …a roam does it now.
    svc.on_roamed(NOW + 1);
    assert_eq!(svc.endpoints(), ["10.0.0.9:41641"]);
    assert_eq!(log.lock().unwrap().local.last().unwrap(), &vec!["10.0.0.9:41641".parse::<std::net::SocketAddr>().unwrap()]);
}

#[test]
fn without_a_relay_thread_peers_go_to_their_map_hints_as_before() {
    // With a relay, widen leaves endpoints to the path manager (wg.rs: Widen). meshd whose
    // relay could not start has no path manager: its peers must still get the hints.
    let dir = TempDir::new();
    let mut svc = enrolled(&dir);
    assert_eq!(send(&mut svc, AGENT, map_frame(1, &signing_key(7), vec![]))["ok"], true);
    assert!(!svc.daemon().unwrap().plane().hint_endpoints, "off while a relay may decide paths");
    let before = svc.daemon().unwrap().plane().widened.len();
    svc.relay_off();
    let plane = svc.daemon().unwrap().plane();
    assert!(plane.hint_endpoints);
    assert_eq!(plane.widened.len(), before + 1, "the current peers are widened again, now with hints");
    assert_eq!(plane.widened.last().unwrap().len(), 2);
    // Before any map: the idle plane takes the mode with it.
    let dir2 = TempDir::new();
    let mut idle = MeshService::start(cfg(&dir2, AGENT), FakePlane::default(), NOW).unwrap();
    idle.relay_off();
    assert_eq!(send(&mut idle, AGENT, result_for(&signing_key(7)))["enrolment"], "pinned");
    assert_eq!(send(&mut idle, AGENT, map_frame(1, &signing_key(7), vec![]))["ok"], true);
    assert!(idle.daemon().unwrap().plane().hint_endpoints);
}

/// A kernel plane whose `peer_stats` blocks while the gate is closed: a WireGuard netlink
/// request waiting on the RTNL lock that a wedged Wi-Fi driver holds (seen on a test VM, 2026-12-14).
struct BlockingPlane {
    inner: FakePlane,
    gate: Arc<Gate>,
}

#[derive(Default)]
struct Gate {
    closed: Mutex<bool>,
    cv: std::sync::Condvar,
    entered: std::sync::atomic::AtomicBool,
}

impl appmage_meshd::apply::DataPlane for BlockingPlane {
    fn widen(&mut self, p: &[appmage_meshd::apply::PeerConfig]) -> Result<(), appmage_meshd::apply::PlaneError> {
        self.inner.widen(p)
    }
    fn swap_acl(&mut self, i: &std::collections::BTreeSet<appmage_meshd::map::Tuple>) -> Result<(), appmage_meshd::apply::PlaneError> {
        self.inner.swap_acl(i)
    }
    fn remove_peers(&mut self, k: &[String]) -> Result<(), appmage_meshd::apply::PlaneError> {
        self.inner.remove_peers(k)
    }
    fn set_allowed_ips(&mut self, p: &appmage_meshd::apply::PeerConfig) -> Result<(), appmage_meshd::apply::PlaneError> {
        self.inner.set_allowed_ips(p)
    }
    fn flush_conntrack(&mut self, r: &[appmage_meshd::map::Tuple]) -> Result<(), appmage_meshd::apply::PlaneError> {
        self.inner.flush_conntrack(r)
    }
    fn up(&mut self, k: &[u8; 32], a: &[String]) -> Result<(), appmage_meshd::apply::PlaneError> {
        self.inner.up(k, a)
    }
    fn down(&mut self) -> Result<(), appmage_meshd::apply::PlaneError> {
        self.inner.down()
    }
    fn peer_stats(&mut self) -> Result<Vec<appmage_meshd::apply::PeerStats>, appmage_meshd::apply::PlaneError> {
        let mut closed = self.gate.closed.lock().unwrap();
        if *closed {
            self.gate.entered.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        while *closed {
            closed = self.gate.cv.wait(closed).unwrap();
        }
        self.inner.peer_stats()
    }
}

fn roundtrip_within(path: &std::path::Path, line: &str, wait: std::time::Duration) -> Result<Value, String> {
    let mut s = UnixStream::connect(path).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(wait)).map_err(|e| e.to_string())?;
    s.write_all(format!("{line}\n").as_bytes()).map_err(|e| e.to_string())?;
    let mut out = String::new();
    BufReader::new(s).read_line(&mut out).map_err(|e| format!("no reply within {wait:?}: {e}"))?;
    serde_json::from_str(&out).map_err(|e| e.to_string())
}

/// Spec §7.1 W1–W3 (P2 close-out): while a kernel call blocks with the service lock held,
/// the watchdog keeps pinging and the status socket answers from the last tick's snapshot.
/// On a test VM, a wedged Wi-Fi driver held the RTNL lock and systemd killed meshd three times.
#[test]
fn a_blocked_kernel_call_stops_neither_the_watchdog_nor_the_status_socket() {
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};
    let dir = TempDir::new();
    let key = signing_key(7);
    let gate = Arc::new(Gate::default());
    let plane = BlockingPlane { inner: FakePlane::default(), gate: gate.clone() };
    let mut svc = MeshService::start(cfg(&dir, AGENT), plane, NOW).unwrap();
    assert_eq!(send(&mut svc, AGENT, result_for(&key))["enrolment"], "pinned");
    assert_eq!(send(&mut svc, AGENT, map_frame(1, &key, vec![]))["ok"], true);
    let svc = Arc::new(Mutex::new(svc));
    let live = server::Liveness::new(server::now_ms());
    live.beat(server::now_ms(), svc.lock().unwrap().handle_status(br#"{"op":"status"}"#, NOW));
    let stop = Arc::new(AtomicBool::new(false));
    let st = dir.0.join("run/status.sock");
    let l = server::bind(&st, 0o660, None).unwrap();
    {
        let (svc, stop, live) = (svc.clone(), stop.clone(), live.clone());
        thread::spawn(move || server::accept_loop_with(l, SocketRole::Status, svc, stop, Some(live)));
    }
    {
        let (svc, stop, live) = (svc.clone(), stop.clone(), live.clone());
        thread::spawn(move || server::tick_loop(&svc, &live, Duration::from_millis(20), &stop));
    }
    let pings = Arc::new(Mutex::new(Vec::<Instant>::new()));
    {
        let (pings, stop, live) = (pings.clone(), stop.clone(), live.clone());
        thread::spawn(move || server::watchdog_loop(&live, Duration::from_millis(20), &stop, |m| {
            assert!(m.starts_with("WATCHDOG=1"), "{m}");
            pings.lock().unwrap().push(Instant::now());
        }));
    }
    // Close the gate; the next tick blocks in peer_stats holding the service lock.
    *gate.closed.lock().unwrap() = true;
    {
        let svc = svc.clone();
        thread::spawn(move || svc.lock().unwrap_or_else(|p| p.into_inner()).handle_status(br#"{"op":"peers"}"#, NOW));
    }
    let t0 = Instant::now();
    while !gate.entered.load(Ordering::SeqCst) {
        assert!(t0.elapsed() < Duration::from_secs(5), "the kernel call never started");
        thread::sleep(Duration::from_millis(5));
    }
    let blocked_at = Instant::now();
    // Status: the last tick's snapshot, marked stale, within the 2 s lock wait (plus slack).
    let r = roundtrip_within(&st, r#"{"op":"status"}"#, Duration::from_secs(4)).expect("status while the kernel call blocks");
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["stale"], true, "{r}");
    assert!(r["state"].is_string(), "{r}");
    // Anything that needs the kernel answers busy instead of hanging.
    let p = roundtrip_within(&st, r#"{"op":"peers"}"#, Duration::from_secs(4)).expect("peers while the kernel call blocks");
    assert_eq!(p["code"], "busy", "{p}");
    // The watchdog kept pinging all along (the old loop pinged only after a tick under the lock).
    let during = pings.lock().unwrap().iter().filter(|t| **t > blocked_at).count();
    assert!(during >= 20, "watchdog pings while blocked: {during}");
    // Unblocked: live answers again.
    *gate.closed.lock().unwrap() = false;
    gate.cv.notify_all();
    let t1 = Instant::now();
    loop {
        let r = roundtrip_within(&st, r#"{"op":"status"}"#, Duration::from_secs(4)).unwrap();
        if r.get("stale").is_none() {
            break;
        }
        assert!(t1.elapsed() < Duration::from_secs(5), "still stale after the kernel call returned: {r}");
    }
    stop.store(true, Ordering::SeqCst);
}

// 2026-12-16: a test laptop sat in `enrolling` with `error: null` for hours. Its portal
// dropped the register (the mesh coordinator was not running there) and meshd only registered
// again when the agent's link dropped. An unanswered or refused register now goes again with
// backoff, and the status says why the machine isn't enrolled.
fn polls_register(svc: &mut MeshService<FakePlane>, ms: i64) -> bool {
    let reply = svc.handle_control(AGENT, br#"{"type":"agent-poll"}"#, ms);
    reply["send"].as_array().unwrap().iter().any(|f| f["type"] == "mesh-register")
}

#[test]
fn an_unanswered_register_goes_again_with_backoff_and_the_status_says_why() {
    use appmage_meshd::service::{REGISTER_RETRY_MAX_MS, REGISTER_RETRY_MIN_MS};
    let dir = TempDir::new();
    let mut svc = MeshService::start(cfg(&dir, AGENT), FakePlane::default(), NOW).unwrap();
    let hello = send(&mut svc, AGENT, json!({"type": "agent-hello"}));
    assert_eq!(hello["send"][0]["type"], "mesh-register");
    // No answer yet: no retry before the wait, and no error yet.
    assert!(!polls_register(&mut svc, NOW + REGISTER_RETRY_MIN_MS - 1));
    assert_eq!(svc.handle_status(br#"{"op":"status"}"#, NOW)["error"], Value::Null);
    // After the wait the register goes again and the status explains the wait.
    assert!(polls_register(&mut svc, NOW + REGISTER_RETRY_MIN_MS));
    let st = svc.handle_status(br#"{"op":"status"}"#, NOW);
    assert_eq!(st["state"], "enrolling");
    assert!(st["error"].as_str().unwrap().contains("did not answer"), "{st}");
    let poll = svc.handle_control(AGENT, br#"{"type":"agent-poll"}"#, NOW + REGISTER_RETRY_MIN_MS + 1);
    let status = poll["send"].as_array().unwrap().iter().find(|f| f["type"] == "mesh-status").unwrap().clone();
    assert!(status["error"].as_str().unwrap().contains("did not answer"));
    // Backoff doubles (and is capped).
    let t1 = NOW + REGISTER_RETRY_MIN_MS;
    assert!(!polls_register(&mut svc, t1 + 2 * REGISTER_RETRY_MIN_MS - 1));
    assert!(polls_register(&mut svc, t1 + 2 * REGISTER_RETRY_MIN_MS));
    let mut t = t1 + 2 * REGISTER_RETRY_MIN_MS;
    for _ in 0..8 {
        t += REGISTER_RETRY_MAX_MS;
        assert!(polls_register(&mut svc, t), "the wait never grows past the cap");
    }
    // The ok result pins, clears the error and stops the retries.
    assert_eq!(send(&mut svc, AGENT, result_for(&signing_key(7)))["enrolment"], "pinned");
    assert_eq!(svc.handle_status(br#"{"op":"status"}"#, NOW)["error"], Value::Null);
    assert!(!polls_register(&mut svc, t + 10 * REGISTER_RETRY_MAX_MS));
}

#[test]
fn a_refused_register_shows_the_portal_code_and_is_retried() {
    use appmage_meshd::service::REGISTER_RETRY_MIN_MS;
    let dir = TempDir::new();
    let mut svc = MeshService::start(cfg(&dir, AGENT), FakePlane::default(), NOW).unwrap();
    send(&mut svc, AGENT, json!({"type": "agent-hello"}));
    let refused = send(&mut svc, AGENT, json!({"type": "mesh-register-result", "ok": false, "code": "signer-unavailable"}));
    assert_eq!(refused["ok"], false);
    let st = svc.handle_status(br#"{"op":"status"}"#, NOW);
    assert_eq!(st["state"], "enrolling");
    assert_eq!(st["error"], "register refused: signer-unavailable");
    assert!(polls_register(&mut svc, NOW + REGISTER_RETRY_MIN_MS));
    // A new link starts over at the short wait.
    send(&mut svc, AGENT, json!({"type": "agent-hello"}));
    assert!(polls_register(&mut svc, NOW + 2 * REGISTER_RETRY_MIN_MS));
    // Switched off: no retries and no enrolment error in the status.
    assert_eq!(send(&mut svc, 0, json!({"type": "mesh-set-enabled", "enabled": false}))["state"], "disabled");
    assert!(!polls_register(&mut svc, NOW + 100 * REGISTER_RETRY_MIN_MS));
    assert_eq!(svc.handle_status(br#"{"op":"status"}"#, NOW)["error"], Value::Null);
}

#[test]
fn an_enrolled_machine_never_retries_its_register() {
    use appmage_meshd::service::REGISTER_RETRY_MAX_MS;
    let dir = TempDir::new();
    let mut svc = enrolled(&dir);
    send(&mut svc, AGENT, json!({"type": "agent-hello"}));
    assert!(!polls_register(&mut svc, NOW + 10 * REGISTER_RETRY_MAX_MS));
}
