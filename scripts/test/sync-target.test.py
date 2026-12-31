"""`just sync --instance <name>` reaches the machine that was named, or none (2026-12-25).

An instance the checkout didn't know (a git worktree with its own empty .runtime) meant port 2222 of this computer,
whatever listened there, and without the key ssh asked for a password on the screen. The part of sync-all.sh that
picks the machine runs against a made-up instance list; nothing is connected.
"""
import json
import os
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SYNC = (ROOT / "scripts/sync-all.sh").read_text()
PART = SYNC[SYNC.index('registry_host=""; registry_port=""'):SYNC.index('ssh_common=(-i "$VM_SSH_KEY"')]
LIST = {
    "default": {"type": "vm"},
    "t1": {"type": "vm", "sshPort": "2301"},
    "noport": {"type": "vm"},
    "laptop": {"type": "hardware", "host": "192.0.2.7", "user": "root", "port": "22"},
}


class SyncTarget(unittest.TestCase):
    def target(self, name, key=True, known=LIST, **env):
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            (root / ".runtime/ssh").mkdir(parents=True)
            if key:
                (root / ".runtime/ssh/appmage-dev").write_text("")
            store = root / "store"
            store.write_text("#!/usr/bin/env python3\nimport json, sys\nknown = " + repr(json.dumps(known)) +
                             "\nentry = json.loads(known).get(sys.argv[3])\nprint(json.dumps(entry)) if entry else sys.exit(1)\n")
            store.chmod(0o755)
            part = PART.replace("/tmp/appmage-ssh-$UID", f"{folder}/control")
            done = subprocess.run(["bash", "-c", 'set -euo pipefail\n' + part + '\necho "$VM_SSH_USER@$VM_SSH_HOST:$VM_SSH_PORT"'],
                                  env={"PATH": os.environ["PATH"], "ROOT_DIR": folder, "STORE": str(store), "INSTANCE_NAME": name, **env},
                                  capture_output=True, text=True, check=False)
            return done.returncode, done.stdout.strip(), done.stderr

    def test_the_named_machine(self):
        self.assertEqual(self.target("t1")[:2], (0, "root@localhost:2301"))
        self.assertEqual(self.target("laptop")[:2], (0, "root@192.0.2.7:22"))
        self.assertEqual(self.target("default")[:2], (0, "root@localhost:2222"))

    def test_an_unknown_one_is_refused(self):
        for known in (LIST, {}):
            code, out, err = self.target("t9", known=known)
            self.assertEqual((code, out), (2, ""))
            self.assertIn("'t9' is not in", err)
        self.assertEqual(self.target("default", known={})[0], 2)
        self.assertEqual(self.target("noport")[0], 2)

    def test_an_address_given_by_hand_still_works(self):
        self.assertEqual(self.target("t9", VM_SSH_HOST="192.0.2.8", VM_SSH_PORT="22")[:2], (0, "root@192.0.2.8:22"))

    def test_without_the_key_nobody_is_asked_for_a_password(self):
        code, out, err = self.target("t1", key=False)
        self.assertEqual((code, out), (2, ""))
        self.assertIn("is missing", err)

    def test_ssh_never_asks_for_a_password(self):
        """Also when the machine refuses the key; the copies use the same option."""
        calls = [line for line in SYNC.splitlines() if "ssh -i '$VM_SSH_KEY'" in line or line.startswith("ssh_common=(")]
        self.assertGreater(len(calls), 5)
        for line in calls:
            self.assertIn("-o BatchMode=yes", line)

    def test_write_and_pull_refuse_a_vm_without_a_port(self):
        for script in ("write", "pull"):
            with self.subTest(script), tempfile.TemporaryDirectory() as folder:
                root = pathlib.Path(folder)
                (root / "scripts/just").mkdir(parents=True)
                (root / "scripts/lib").mkdir()
                (root / "scripts/lib/ssh-control.sh").write_text('echo "connects to $PORT"; exit 0\n')
                (root / "file").write_text("")
                text = (ROOT / f"scripts/just/{script}.sh").read_text()
                (root / f"scripts/just/{script}.sh").write_text(text)
                (root / "scripts/lib/instance-args.sh").write_text((ROOT / "scripts/lib/instance-args.sh").read_text())
                store = root / "scripts/lib/instance-store.sh"
                store.write_text("#!/bin/bash\necho '{\"type\": \"vm\"}'\n")
                store.chmod(0o755)
                names = ["/x", str(root / "file")] if script == "write" else ["/x", str(root / "out")]
                done = subprocess.run(["bash", str(root / f"scripts/just/{script}.sh"), "--instance", "noport", *names],
                                      env={**os.environ, "APPMAGE_RUN_VIA": "ssh"}, capture_output=True, text=True, check=False)
                self.assertNotIn("connects to", done.stdout)
                self.assertEqual(done.returncode, 2, done.stderr)
                self.assertIn("no SSH port", done.stderr)


if __name__ == "__main__":
    unittest.main()
