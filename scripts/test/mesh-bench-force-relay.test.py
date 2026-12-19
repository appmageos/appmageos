"""`just mesh-bench --force-relay` (P0-AC1, PF5/PF6 against the baseline VPN).

The guest half writes a runtime drop-in (/run, gone at reboot) that sets the baseline's
force-relay variable for its unit and restarts it; `force-relay-off` removes it and restarts.
The host half turns it on for every instance in the run, measures, and always turns it off,
then checks the baseline is back (no drop-in, no force-relay variable in the daemon's
environment, active). The baseline's real command is never written here: the tests use a
stand-in, "basevpn".
"""
import importlib.util
import json
import os
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("bench_agent", ROOT / "scripts/just/mesh-bench-agent.py")
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)


class GuestMeshdStatus(unittest.TestCase):
    """--backend appmage: meshd's status socket in the shape the bench reads from the baseline."""

    def test_meshd_status_maps_to_the_bench_fields(self):
        status = {"ok": True, "addresses": ["100.126.146.218/32", "fd9d::1/128"], "state": "connected", "relay": {"edge": "e1", "transport": "udp"}}
        peers = {"ok": True, "peers": [
            {"addresses": ["100.120.169.150/32"], "path": "direct", "endpoint": "192.168.77.11:41641", "lastHandshakeMs": 1_000_000},
            {"addresses": ["100.70.0.9/32"], "path": "relayed", "endpoint": "127.0.0.1:5000", "lastHandshakeMs": 1_000_000 - 400_000},
        ]}
        out = agent.meshd_status(lambda op: {"status": status, "peers": peers}[op], now_ms=lambda: 1_000_000 + 5_000)
        self.assertEqual(out["meshIp"], "100.126.146.218/32")
        self.assertEqual(out["daemonVersion"], "appmage-meshd")
        d = out["peers"]["details"]
        self.assertEqual(d[0], {"meshIp": "100.120.169.150", "status": "Connected", "connectionType": "P2P", "iceCandidateType": {"remote": "192.168.77.11:41641"}, "relayAddress": "", "latency": 0})
        self.assertEqual(d[1]["connectionType"], "Relayed")
        self.assertEqual(d[1]["relayAddress"], "e1")
        self.assertEqual(d[1]["status"], "Idle", "no handshake for over 3 minutes")
        self.assertEqual(out["peers"]["total"], 2)
        self.assertEqual(out["peers"]["connected"], 1)


class GuestBaselineStatus(unittest.TestCase):
    def test_the_baselines_address_fields_become_meshIp(self):
        raw = {"daemonVersion": "0.1", "basevpnIp": "100.64.0.1/16", "peers": {"total": 1, "connected": 1, "details": [{"basevpnIp": "100.64.0.2", "status": "Connected"}]}}
        calls = []
        out = agent.baseline_status("basevpn", run=lambda argv: (calls.append(argv), (0, json.dumps(raw)))[1])
        self.assertEqual(calls, [["basevpn", "status", "--json"]])
        self.assertEqual(out["meshIp"], "100.64.0.1/16")
        self.assertEqual(out["peers"]["details"][0]["meshIp"], "100.64.0.2")
        self.assertNotIn("basevpnIp", json.dumps(out))
        self.assertFalse(agent.baseline_status("basevpn", run=lambda argv: (1, "not running"))["ok"])


class GuestForceRelay(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dropin_dir = pathlib.Path(self.tmp.name) / "basevpn.service.d"
        self.calls = []

    def tearDown(self):
        self.tmp.cleanup()

    def run_cmd(self, argv):
        self.calls.append(argv)
        return 0, ""

    def test_on_writes_a_runtime_dropin_reloads_and_restarts(self):
        out = agent.force_relay(True, "basevpn", "BV_FORCE_RELAY", dropin_dir=self.dropin_dir, run=self.run_cmd)
        path = self.dropin_dir / agent.FORCE_RELAY_DROPIN
        self.assertEqual(path.read_text(), "[Service]\nEnvironment=BV_FORCE_RELAY=true\n")
        self.assertEqual(self.calls, [["systemctl", "daemon-reload"], ["systemctl", "restart", "basevpn.service"]])
        self.assertEqual(out, {"ok": True, "forceRelay": True, "changed": True})

    def test_off_removes_it_and_restarts_only_when_it_was_there(self):
        agent.force_relay(True, "basevpn", "BV_FORCE_RELAY", dropin_dir=self.dropin_dir, run=self.run_cmd)
        self.calls.clear()
        out = agent.force_relay(False, "basevpn", "BV_FORCE_RELAY", dropin_dir=self.dropin_dir, run=self.run_cmd)
        self.assertFalse((self.dropin_dir / agent.FORCE_RELAY_DROPIN).exists())
        self.assertEqual(self.calls, [["systemctl", "daemon-reload"], ["systemctl", "restart", "basevpn.service"]])
        self.assertEqual(out, {"ok": True, "forceRelay": False, "changed": True})
        self.calls.clear()
        self.assertEqual(agent.force_relay(False, "basevpn", "BV_FORCE_RELAY", dropin_dir=self.dropin_dir, run=self.run_cmd)["changed"], False)
        self.assertEqual(self.calls, [], "nothing to undo: the daemon is not restarted")

    def test_a_failed_restart_is_not_ok(self):
        out = agent.force_relay(True, "basevpn", "BV_FORCE_RELAY", dropin_dir=self.dropin_dir, run=lambda argv: (1, "boom") if argv[1] == "restart" else (0, ""))
        self.assertFalse(out["ok"])
        self.assertIn("boom", out["error"])

    def test_state_reads_the_unit_and_the_daemons_environment(self):
        environ = pathlib.Path(self.tmp.name) / "environ"
        environ.write_bytes(b"PATH=/usr/bin\0BV_FORCE_RELAY=true\0")
        show = "ActiveState=active\nMainPID=4242\nDropInPaths=/run/systemd/system/basevpn.service.d/zz-mesh-bench-force-relay.conf\n"
        st = agent.force_relay_state("basevpn", "BV_FORCE_RELAY", run=lambda argv: (0, show), environ_path=lambda pid: environ)
        self.assertEqual(st, {"ok": True, "active": True, "dropIn": True, "envForceRelay": True, "pid": 4242})
        environ.write_bytes(b"PATH=/usr/bin\0")
        st = agent.force_relay_state("basevpn", "BV_FORCE_RELAY", run=lambda argv: (0, "ActiveState=active\nMainPID=4242\nDropInPaths=\n"), environ_path=lambda pid: environ)
        self.assertEqual(st, {"ok": True, "active": True, "dropIn": False, "envForceRelay": False, "pid": 4242})


FAKE_RUN = r'''#!/usr/bin/env python3
# Fake scripts/just/run.sh: logs each guest call, answers like the baseline would.
import json, os, sys
args = sys.argv[1:]
inst = args[args.index("--instance") + 1]
cmd = args[args.index("--") + 1:]
log = os.environ["FAKE_LOG"]
with open(log, "a") as f:
    f.write(json.dumps([inst] + cmd) + "\n")
mode = os.environ.get("FAKE_MODE", "relayed")
calls = [json.loads(l) for l in open(log)]
forced = any(c[0] == inst and "force-relay-on" in c for c in calls) and not any(c[0] == inst and "force-relay-off" in c for c in calls)
if "baseline-status" in cmd and forced and sum(1 for c in calls if c[0] == inst and "baseline-status" in c) <= int(os.environ.get("FAKE_RESTARTING", "0")):
    # Just restarted: no IP and no peers yet (seen live on default and rig, 2026-12-13).
    print(json.dumps({"daemonVersion": "0.84.0", "meshIp": "", "peers": {"total": 0, "connected": 0, "details": []}}))
elif "baseline-status" in cmd:
    ips = {"a": "100.64.0.1", "b": "100.64.0.2"}
    other = "b" if inst == "a" else "a"
    relayed = forced and mode in ("relayed", "hang")
    print(json.dumps({"daemonVersion": "0.84.0", "meshIp": ips[inst] + "/16",
        "peers": {"total": 1, "connected": 1, "details": [{"meshIp": ips[other], "status": "Connected",
        "connectionType": "Relayed" if relayed else "P2P", "iceCandidateType": {"local": "", "remote": ""},
        "relayAddress": "rels://relay" if relayed else "", "latency": 1000000}]}}))
elif "force-relay-on" in cmd or "force-relay-off" in cmd:
    print(json.dumps({"ok": True, "forceRelay": "force-relay-on" in cmd, "changed": True}))
elif "force-relay-state" in cmd:
    print(json.dumps({"ok": True, "active": True, "dropIn": forced, "envForceRelay": forced, "pid": 1}))
elif "server" in cmd:
    print(json.dumps({"ok": True, "pid": 99}))
elif "tcp" in cmd:
    if mode == "hang":
        import time; time.sleep(30)
    print(json.dumps({"ok": True, "streams": 1, "seconds": 1, "bytes": 1, "mbps": 1.0}))
elif "ping" in cmd or "udprtt" in cmd:
    print(json.dumps({"ok": True, "sent": 2, "received": 2, "p50Ms": 1, "p99Ms": 2}))
elif "proc" in cmd:
    print(json.dumps({"ok": True, "cpuPct": 0.1, "rssMb": 70}))
else:
    print(json.dumps({"ok": True}))
'''


class HostForceRelay(unittest.TestCase):
    def bench(self, mode, extra_env=None):
        tmp = tempfile.mkdtemp()
        run = pathlib.Path(tmp) / "run.py"
        run.write_text(FAKE_RUN)
        run.chmod(0o755)
        write = pathlib.Path(tmp) / "write.sh"
        write.write_text("#!/bin/sh\nexit 0\n")
        write.chmod(0o755)
        log = pathlib.Path(tmp) / "calls.jsonl"
        env = dict(os.environ, MESH_BENCH_RUN=str(run), MESH_BENCH_WRITE=str(write), FAKE_LOG=str(log), FAKE_MODE=mode,
                   MESH_BENCH_RELAY_WAIT_S="9", MESH_BASELINE_DAEMON="basevpn", MESH_BASELINE_FORCE_ENV="BV_FORCE_RELAY", **(extra_env or {}))
        p = subprocess.run(["bash", str(ROOT / "scripts/just/mesh-bench.sh"), "--force-relay", "--pairs", "a:b", "--quick",
                            "--idle-seconds", "0", "--out", tmp], env=env, capture_output=True, text=True, timeout=120)
        calls = [json.loads(l) for l in log.read_text().splitlines()]
        results = list(pathlib.Path(tmp).glob("*-baseline-force-relay.json"))
        return p, calls, (json.loads(results[0].read_text()) if results else None)

    def test_forced_relay_is_measured_as_pf5_pf6_and_always_undone(self):
        p, calls, out = self.bench("relayed")
        self.assertEqual(p.returncode, 0, p.stderr)
        on = [c[0] for c in calls if "force-relay-on" in c]
        off = [c[0] for c in calls if "force-relay-off" in c]
        self.assertEqual(sorted(on), ["a", "b"])
        self.assertEqual(sorted(off), ["a", "b"])
        last_on = max(i for i, c in enumerate(calls) if "force-relay-on" in c)
        first_traffic = min(i for i, c in enumerate(calls) if "tcp" in c)
        self.assertLess(last_on, first_traffic, "both ends forced before any traffic")
        first_off = min(i for i, c in enumerate(calls) if "force-relay-off" in c)
        self.assertGreater(first_off, max(i for i, c in enumerate(calls) if "tcp" in c))
        self.assertEqual(out["mode"], "force-relay")
        pair = out["pairs"][0]
        self.assertEqual(pair["pf2"]["path"], "relayed")
        self.assertIn("pf5", pair)
        self.assertIn("pf6", pair)
        self.assertNotIn("PF5", out["notRun"])
        self.assertEqual(out["forceRelay"]["restored"], {"a": True, "b": True})

    def test_a_daemon_still_coming_back_after_the_restart_is_waited_for(self):
        p, calls, out = self.bench("relayed", {"FAKE_RESTARTING": "1"})
        self.assertEqual(p.returncode, 0, p.stderr)
        pair = out["pairs"][0]
        self.assertEqual(pair["pf2"]["path"], "relayed", pair)
        self.assertEqual(pair["meshIp"]["b"], "100.64.0.2")
        self.assertIn("pf5", pair)

    def test_no_relayed_path_measures_nothing_and_still_undoes(self):
        p, calls, out = self.bench("direct")
        self.assertFalse(any("tcp" in c for c in calls), "no traffic on a path that is not relayed")
        self.assertEqual(sorted(c[0] for c in calls if "force-relay-off" in c), ["a", "b"])
        self.assertEqual(out["pairs"][0]["result"], "error")
        self.assertIn("not relayed", out["pairs"][0]["reason"])


class HostInterrupted(unittest.TestCase):
    def test_an_interrupted_run_still_removes_the_dropins(self):
        tmp = tempfile.mkdtemp()
        run = pathlib.Path(tmp) / "run.py"
        run.write_text(FAKE_RUN)
        run.chmod(0o755)
        write = pathlib.Path(tmp) / "write.sh"
        write.write_text("#!/bin/sh\nexit 0\n")
        write.chmod(0o755)
        log = pathlib.Path(tmp) / "calls.jsonl"
        env = dict(os.environ, MESH_BENCH_RUN=str(run), MESH_BENCH_WRITE=str(write), FAKE_LOG=str(log), FAKE_MODE="hang",
                   MESH_BENCH_RELAY_WAIT_S="3", MESH_BASELINE_DAEMON="basevpn", MESH_BASELINE_FORCE_ENV="BV_FORCE_RELAY")
        p = subprocess.Popen(["bash", str(ROOT / "scripts/just/mesh-bench.sh"), "--force-relay", "--pairs", "a:b", "--quick",
                              "--idle-seconds", "0", "--out", tmp], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        import time
        for _ in range(200):
            if log.exists() and any('"tcp"' in l for l in log.read_text().splitlines()):
                break
            time.sleep(0.05)
        p.send_signal(subprocess.signal.SIGTERM)
        p.wait(timeout=60)
        calls = [json.loads(l) for l in log.read_text().splitlines()]
        self.assertEqual(sorted(c[0] for c in calls if "force-relay-off" in c), ["a", "b"])


if __name__ == "__main__":
    unittest.main()
