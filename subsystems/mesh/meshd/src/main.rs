//! appmage-meshd entry point.
//!
//! `appmage-meshd serve` is the system service (appmage-meshd.service, user
//! appmage-mesh): identity, enrolment, LKG boot, the control and status sockets,
//! and the kernel data plane.
//!
//! `appmage-meshd check-lkg --state-dir DIR --node NODE --tenant TENANT --trust KEY [--trust KEY]`
//! re-verifies the stored last-known-good exactly as boot does and prints a JSON
//! verdict.

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use appmage_meshd::kernel::{KernelPlane, root1::Root1Busctl};
use appmage_meshd::server::{self, SocketRole};
use appmage_meshd::service::{Config, MeshService};

use appmage_meshd::lkg::{LkgLoad, LkgStore};
use appmage_meshd::verify::Verifier;
use serde_json::json;

fn arg_values(args: &[String], name: &str) -> Vec<String> {
    args.windows(2).filter(|w| w[0] == name).map(|w| w[1].clone()).collect()
}

const STATE_DIR: &str = "/var/lib/appmage/mesh";
/// An extra CA for the relay's TLS (local stacks); production edges use public certificates.
const RELAY_CA_FILE: &str = "/etc/appmage/mesh/relay-ca.pem";

fn os_version() -> String {
    std::fs::read_to_string("/etc/os-release")
        .ok()
        .and_then(|t| t.lines().find_map(|l| l.strip_prefix("VERSION_ID=").map(|v| v.trim_matches('"').to_owned())))
        .unwrap_or_else(|| "unknown".into())
}

fn serve() -> ExitCode {
    let Some(agent_uid) = server::user_uid("appmage-agent") else {
        eprintln!("appmage-meshd: user appmage-agent not found");
        return ExitCode::from(1);
    };
    let name = std::fs::read_to_string("/proc/sys/kernel/hostname").ok().and_then(|h| appmage_meshd::identity::mesh_name(&h));
    let cfg = Config { state_dir: PathBuf::from(STATE_DIR), agent_uid, os_version: os_version(), name };
    let svc = match MeshService::start(cfg, KernelPlane::new(Root1Busctl), server::now_ms()) {
        Ok(s) => Arc::new(Mutex::new(s)),
        Err(e) => {
            eprintln!("appmage-meshd: state: {e}");
            return ExitCode::from(1);
        }
    };
    // The relay client (P2): its own thread; WireGuard's port is the only one it serves.
    let extra_ca = std::fs::read(RELAY_CA_FILE).ok();
    match appmage_meshd::relay::tls_config(extra_ca.as_deref()) {
        Ok(tls) => {
            let wg = std::net::SocketAddr::from(([127, 0, 0, 1], appmage_meshd::kernel::LISTEN_PORT));
            let (tx, rx) = std::sync::mpsc::channel();
            let mut opts = appmage_meshd::relay::RelayOptions::new(wg, tls);
            // Same-port probing from WireGuard's port (needs CAP_NET_RAW; relay only without it).
            opts.shared_port = Some(appmage_meshd::kernel::LISTEN_PORT);
            opts.path_events = Some(tx);
            // Roaming: rtnetlink events, except our own interface's (meshd adds routes there).
            let (roam_tx, roam_rx) = std::sync::mpsc::channel::<()>();
            opts.watch_net = Some(vec![appmage_meshd::kernel::IFNAME.to_string(), "lo".to_string()]);
            opts.roam_events = Some(roam_tx);
            match appmage_meshd::relay::RelayHandle::spawn(opts) {
                Ok(h) => {
                    svc.lock().unwrap_or_else(|p| p.into_inner()).set_relay(Box::new(h));
                    let roam_svc = svc.clone();
                    std::thread::spawn(move || {
                        for () in roam_rx {
                            roam_svc.lock().unwrap_or_else(|p| p.into_inner()).on_roamed(appmage_meshd::server::now_ms());
                        }
                    });
                    // Path decisions reach WireGuard as they happen (start relayed, then direct).
                    let svc = svc.clone();
                    std::thread::spawn(move || {
                        for (peer, path) in rx {
                            svc.lock().unwrap_or_else(|p| p.into_inner()).apply_path(peer, path);
                        }
                    });
                }
                Err(e) => {
                    eprintln!("appmage-meshd: relay thread: {e}");
                    svc.lock().unwrap_or_else(|p| p.into_inner()).relay_off();
                }
            }
        }
        Err(e) => {
            eprintln!("appmage-meshd: relay off: {e}");
            svc.lock().unwrap_or_else(|p| p.into_inner()).relay_off();
        }
    }
    let bind = |path: &str, group: &str| server::bind(std::path::Path::new(path), 0o660, server::group_gid(group));
    let (control, status) = match (bind(server::CONTROL_SOCKET, "appmage-mesh-ctl"), bind(server::STATUS_SOCKET, "appmage-mesh-read")) {
        (Ok(c), Ok(s)) => (c, s),
        (Err(e), _) | (_, Err(e)) => {
            eprintln!("appmage-meshd: sockets: {e}");
            return ExitCode::from(1);
        }
    };
    let stop = Arc::new(AtomicBool::new(false));
    let live = server::Liveness::new(server::now_ms());
    for (listener, role) in [(control, SocketRole::Control), (status, SocketRole::Status)] {
        let (svc, stop, live) = (svc.clone(), stop.clone(), live.clone());
        std::thread::spawn(move || server::accept_loop_with(listener, role, svc, stop, Some(live)));
    }
    server::nudge_if_due(&mut svc.lock().unwrap_or_else(|p| p.into_inner()), std::path::Path::new(server::NUDGE_FILE));
    let state = svc.lock().map(|s| s.state()).unwrap_or("error");
    eprintln!("appmage-meshd: ready state={state}");
    server::sd_notify(&format!("READY=1\nSTATUS=mesh {state}"));
    live.beat(server::now_ms(), svc.lock().unwrap_or_else(|p| p.into_inner()).handle_status(br#"{"op":"status"}"#, server::now_ms()));
    // The tick may block on a stalled kernel call; the watchdog ping never waits for it
    // (spec §7.1 W1, W2).
    {
        let (svc, live, stop) = (svc.clone(), live.clone(), stop.clone());
        std::thread::Builder::new()
            .name("mesh-tick".into())
            .spawn(move || server::tick_loop(&svc, &live, Duration::from_secs(10), &stop))
            .expect("tick thread");
    }
    server::watchdog_loop(&live, Duration::from_secs(5), &stop, server::sd_notify);
    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("serve") => return serve(),
        Some("check-lkg") => {}
        _ => {
            eprintln!("appmage-meshd: usage: appmage-meshd serve | check-lkg --state-dir DIR --node NODE --tenant TENANT --trust KEY");
            return ExitCode::from(2);
        }
    }
    let one = |n: &str| arg_values(&args, n).into_iter().next();
    let (Some(dir), Some(node), Some(tenant)) = (one("--state-dir"), one("--node"), one("--tenant")) else {
        eprintln!("appmage-meshd: --state-dir, --node and --tenant are required");
        return ExitCode::from(2);
    };
    let verifier = match Verifier::new(&node, &tenant, &arg_values(&args, "--trust")) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("appmage-meshd: {e}");
            return ExitCode::from(2);
        }
    };
    let now_ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let verdict = match LkgStore::new(dir).load(&verifier, now_ms) {
        Ok(LkgLoad::Empty) => json!({ "lkg": "empty" }),
        Ok(LkgLoad::Valid(v)) => json!({ "lkg": "valid", "seq": v.map.seq, "policyVersion": v.map.policy.version, "peers": v.map.peers.len(), "stale": v.stale }),
        Ok(LkgLoad::Rejected(r)) => json!({ "lkg": "rejected", "code": r.code() }),
        Err(e) => json!({ "lkg": "unreadable", "error": e.to_string() }),
    };
    println!("{verdict}");
    if verdict["lkg"] == "valid" || verdict["lkg"] == "empty" { ExitCode::SUCCESS } else { ExitCode::from(1) }
}
