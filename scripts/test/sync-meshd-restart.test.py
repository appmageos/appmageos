"""`just sync` restarts a running appmage-meshd when its binary changed (2026-12-16).

The full sync copied a new /usr/bin/appmage-meshd but restarted nothing, so the test laptop ran the old
meshd until a reboot. The two snippets of sync-all.sh are run against a fake ssh_base that
answers the hash queries and logs every remote command; no machine is touched.
"""
import os
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SYNC = (ROOT / "scripts/sync-all.sh").read_text()
LINES = SYNC.splitlines()


def snippet():
    before = next(i for i, l in enumerate(LINES) if l.strip().startswith('meshd_before="$('))
    after = next(i for i, l in enumerate(LINES) if l.strip().startswith('meshd_after="$('))
    end = next(i for i in range(after, len(LINES)) if LINES[i].strip() == "fi")
    return before, after, end


FAKE = r'''#!/usr/bin/env bash
# Answers `sha256sum /usr/bin/appmage-meshd` with HASH1 then HASH2; logs everything else.
n_file="$FAKE_DIR/n"; n=$(cat "$n_file" 2>/dev/null || echo 0)
if [[ "$*" == *"sha256sum /usr/bin/appmage-meshd"* ]]; then
  n=$((n + 1)); echo "$n" >"$n_file"
  var="HASH$n"; printf '%s\n' "${!var}"
else
  printf '%s\n' "$*" >>"$FAKE_DIR/log"
fi
'''


class SyncRestartsMeshd(unittest.TestCase):
    def run_snippets(self, h1, h2):
        before, after, end = snippet()
        with tempfile.TemporaryDirectory() as d:
            fake = pathlib.Path(d, "fake-ssh")
            fake.write_text(FAKE)
            fake.chmod(0o755)
            body = "\n".join([f"ssh_base=({fake})", LINES[before], "# (copy loop)", *LINES[after:end + 1]])
            subprocess.run(["bash", "-euo", "pipefail", "-c", body], check=True, capture_output=True,
                           env={**os.environ, "FAKE_DIR": d, "HASH1": h1, "HASH2": h2})
            log = pathlib.Path(d, "log")
            return log.read_text().splitlines() if log.exists() else []

    def test_a_changed_binary_restarts_a_running_meshd(self):
        self.assertEqual(self.run_snippets("aaa", "bbb"), ["systemctl try-restart appmage-meshd.service"])

    def test_first_install_restarts_too_and_try_restart_never_starts_a_stopped_one(self):
        self.assertEqual(self.run_snippets("", "bbb"), ["systemctl try-restart appmage-meshd.service"])

    def test_an_unchanged_or_missing_binary_restarts_nothing(self):
        self.assertEqual(self.run_snippets("aaa", "aaa"), [])
        self.assertEqual(self.run_snippets("", ""), [])

    def test_the_hash_brackets_the_copy_and_the_restart_follows_root1(self):
        before, after, _ = snippet()
        copy = next(i for i, l in enumerate(LINES) if '"subsystems/mesh/target/release/appmage-meshd:/usr/bin/appmage-meshd"' in l)
        root1 = next(i for i, l in enumerate(LINES) if "systemctl restart appmage-dbus-server.service" in l)
        self.assertLess(before, copy)
        self.assertLess(copy, root1)
        self.assertLess(root1, after)


if __name__ == "__main__":
    unittest.main()
