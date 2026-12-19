//! PF9 bench: the relay client alone in a process, one stream open to an edge,
//! then idle for `--seconds`. Prints the process RSS and the wake-ups over the idle window
//! (voluntary + involuntary context switches of every thread, and the relay loop's own
//! count) as one JSON line. Run by appmage-edge's `meshd_relay` test against a real edge.
//!
//! relay_idle --ip 127.0.0.1 --host relay.edge.test --tcp PORT --udp PORT --ca CA.pem --token FILE --seconds N [--peers N]

use std::collections::HashMap;
use std::time::{Duration, Instant};

use appmage_meshd::relay::{RelayEdge, RelayHandle, RelayOptions, tls_config};

fn arg(args: &[String], name: &str) -> Option<String> {
    args.windows(2).find(|w| w[0] == name).map(|w| w[1].clone())
}

fn status_kb(field: &str) -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| s.lines().find_map(|l| l.strip_prefix(field).map(|v| v.trim().trim_end_matches(" kB").trim().parse().unwrap_or(0))))
        .unwrap_or(0)
}

/// Context switches summed over this process's threads.
fn switches() -> u64 {
    let mut total = 0;
    for t in std::fs::read_dir("/proc/self/task").into_iter().flatten().flatten() {
        let s = std::fs::read_to_string(t.path().join("status")).unwrap_or_default();
        for l in s.lines() {
            if let Some(v) = l.strip_prefix("voluntary_ctxt_switches:").or_else(|| l.strip_prefix("nonvoluntary_ctxt_switches:")) {
                total += v.trim().parse::<u64>().unwrap_or(0);
            }
        }
    }
    total
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let need = |n: &str| arg(&a, n).unwrap_or_else(|| panic!("{n} required"));
    let ca = std::fs::read(need("--ca")).expect("ca");
    let token = std::fs::read_to_string(need("--token")).expect("token").trim().to_owned();
    let host = need("--host");
    let secs: u64 = need("--seconds").parse().expect("seconds");
    let peers: u8 = arg(&a, "--peers").and_then(|v| v.parse().ok()).unwrap_or(8);
    let mut opts = RelayOptions::new("127.0.0.1:9".parse().unwrap(), tls_config(Some(&ca)).expect("tls"));
    opts.static_hosts = HashMap::from([(host.clone(), need("--ip").parse().expect("ip"))]);
    opts.udp_wait = Duration::from_millis(300);
    let relay = RelayHandle::spawn(opts).expect("spawn");
    relay.set_peers(
        (0..peers).map(|i| appmage_meshd::path::PeerSpec { node_key: [i.wrapping_add(1); 32], disco_key: [i.wrapping_add(1); 32], hints: vec![] }).collect(),
    );
    relay.set_edges(vec![RelayEdge { id: "e1".into(), host, tcp: need("--tcp").parse().unwrap(), udp: need("--udp").parse().unwrap() }]);
    relay.set_token(token);
    let t0 = Instant::now();
    while relay.status().transport == "none" && t0.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(20));
    }
    let up = relay.status();
    // Settle, then measure the idle window.
    std::thread::sleep(Duration::from_millis(500));
    let (w0, s0) = (relay.status().wakeups, switches());
    std::thread::sleep(Duration::from_secs(secs));
    let (w1, s1) = (relay.status().wakeups, switches());
    // The main thread's own sleep accounts for 1 switch; report the rest.
    let out = serde_json::json!({
        "transport": up.transport, "edge": up.edge, "error": up.last_error,
        "rssKb": status_kb("VmRSS:"), "hwmKb": status_kb("VmHWM:"), "threads": std::fs::read_dir("/proc/self/task").map(|d| d.count()).unwrap_or(0),
        "idleSeconds": secs, "relayLoopWakeups": w1 - w0, "contextSwitches": (s1 - s0).saturating_sub(1),
        "wakeupsPerSecond": (s1 - s0).saturating_sub(1) as f64 / secs as f64,
    });
    println!("{out}");
}
