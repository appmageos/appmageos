"""`just mesh-accept` (TASK-832 P2 acceptance): the host half against a fake instance transport.

No machine is touched: run.sh and write.sh are replaced by fakes that log every call and answer
like meshd's status socket would.
"""
import json
import os
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/just/mesh-accept.sh"

FAKE_RUN = r'''#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
inst = args[args.index("--instance") + 1]
cmd = args[args.index("--") + 1:]
with open(os.environ["FAKE_LOG"], "a") as f:
    f.write(json.dumps([inst] + cmd) + "\n")
ips = {"a": "100.64.0.1", "b": "100.64.0.2"}
if cmd[-1:] == ["status"]:
    print(json.dumps({"ok": True, "addresses": [ips[inst] + "/32", "fd9d::1/128"], "nodeId": "n-" + inst, "relay": {"reflexive": "198.51.100.1:41641"}}))
elif any(c.endswith("pinggap.py") for c in cmd):
    print(json.dumps({"ip": cmd[-3], "start": 1000.0, "replies": 10, "firstReplyMs": 100, "maxGapMs": 300}))
elif any(c.endswith("waitpath.sh") for c in cmd):
    print("1000.5 direct 192.0.2.1:41641" if os.environ.get("FAKE_DIRECT") == "1" else "timeout relayed 127.0.0.1:5000")
elif any(c.endswith("ac5.sh") for c in cmd):
    print("2000.0")
'''


class MeshAccept(unittest.TestCase):
    def setUp(self):
        rt = ROOT / ".runtime"
        self.tmp = tempfile.TemporaryDirectory(dir=rt if rt.is_dir() else None)
        t = pathlib.Path(self.tmp.name)
        self.log = t / "calls.jsonl"
        run = t / "run.py"; run.write_text(FAKE_RUN); run.chmod(0o755)
        self.written = t / "written"; self.written.mkdir()
        write = t / "write.sh"
        write.write_text(f'#!/bin/sh\n# write.sh --instance N <guest> <host>: keep a copy\ncp "$4" "{self.written}/$(basename "$3")"\n')
        write.chmod(0o755)
        self.env = dict(os.environ, MESH_ACCEPT_RUN=str(run), MESH_ACCEPT_WRITE=str(write), FAKE_LOG=str(self.log), MESH_ACCEPT_STATE=str(t / "state"))

    def tearDown(self):
        self.tmp.cleanup()

    def run_cmd(self, *args, **env):
        return subprocess.run(["bash", str(SCRIPT), *args], env=dict(self.env, **env), capture_output=True, text=True, timeout=120)

    def calls(self):
        return [json.loads(l) for l in self.log.read_text().splitlines()] if self.log.exists() else []

    def test_ac1_passes_only_when_both_sides_go_direct(self):
        p = self.run_cmd("ac1", "--pair", "a:b", "--seconds", "1", FAKE_DIRECT="1")
        self.assertEqual(p.returncode, 0, p.stderr)
        rec = json.loads(p.stdout.strip().splitlines()[-1])
        self.assertTrue(rec["pass"])
        self.assertEqual(rec["relayA"]["reflexive"], "198.51.100.1:41641", "the reflexive address is recorded")
        self.assertTrue(any(c[0] == "a" and "100.64.0.2" in c for c in self.calls()), "A pings B's mesh address")
        p = self.run_cmd("ac1", "--pair", "a:b", "--seconds", "1")
        self.assertFalse(json.loads(p.stdout.strip().splitlines()[-1])["pass"])

    def test_ac5_sends_the_commands_in_a_file_as_timers_never_in_argv(self):
        p = self.run_cmd("ac5", "--instance", "a", "--peer", "b", "--toggle", "ip link set eth0 down; echo 'x'", "--undo", "ip link set eth0 up", "--seconds", "1")
        self.assertEqual(p.returncode, 0, p.stderr)
        script = (self.written / "ac5.sh").read_text()
        self.assertIn("--on-active=5", script)
        self.assertIn("--on-active=35", script)
        out = subprocess.run(["bash", "-n", str(self.written / "ac5.sh")], capture_output=True)
        self.assertEqual(out.returncode, 0, "the toggle is quoted into valid shell")
        self.assertFalse(any("eth0" in " ".join(c) for c in self.calls()), "no command text in any guest argv")
        rec = json.loads(p.stdout.strip().splitlines()[-1])
        self.assertEqual(rec["toggleAt"], 2005.0)

    def test_enrol_needs_the_stack(self):
        p = self.run_cmd("enrol", "--instance", "a", MESH_ACCEPT_APPBUILDER=self.tmp.name)
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(self.calls(), [], "nothing reaches the machine without a control plane")

    def test_unknown_command_fails(self):
        self.assertNotEqual(self.run_cmd("bogus").returncode, 0)


if __name__ == "__main__":
    unittest.main()
