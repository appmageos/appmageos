"""`just mesh-turn-matrix` argument handling and its remote mode (spec §6.6, P2-AC11).
Nothing is run against an edge: --dry-run prints the container command only."""
import pathlib
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/just/mesh-turn-matrix.sh"


def run(*args):
    return subprocess.run(["bash", str(SCRIPT), *args], capture_output=True, text=True, timeout=30)


class Args(unittest.TestCase):
    def test_remote_dry_run_uses_the_remote_probe_and_no_local_edge(self):
        r = run("--remote", "turn.appmage.online", "--browsers", "webkit", "--dry-run")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("matrix-remote.mjs", r.stdout)
        self.assertIn("EDGE_HOST=turn.appmage.online", r.stdout)
        self.assertIn("BROWSERS=webkit", r.stdout)
        for absent in ("appmage-edge", "--network", "TURN_SECRET", "turn.secret", "ca-certificates.crt"):
            self.assertNotIn(absent, r.stdout, absent)

    def test_bad_arguments_are_refused(self):
        for args in (["--remote", "not a host", "--dry-run"], ["--remote", "localhost", "--dry-run"],
                     ["--browsers", "chrome"], ["--hold", "x"], ["--bogus"], ["--dry-run"]):
            self.assertEqual(run(*args).returncode, 2, args)


if __name__ == "__main__":
    unittest.main()
