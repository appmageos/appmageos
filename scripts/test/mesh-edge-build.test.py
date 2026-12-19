"""`just mesh-edge-build` (N1-AC1, review L3): a build from uncommitted edge/meshd sources is
refused unless --allow-dirty is given. Nothing is built: the script runs in a throwaway git
repo whose image step is a stub that exits 42, which proves the gate was passed.
"""
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/just/mesh-edge-build.sh"


class DirtyTreeGate(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="mesh-edge-build-test-"))
        (self.tmp / "scripts/just").mkdir(parents=True)
        shutil.copy(SCRIPT, self.tmp / "scripts/just/mesh-edge-build.sh")
        stub = self.tmp / "scripts/ensure-mesh-edge-build-image.sh"
        stub.write_text("#!/usr/bin/env bash\nexit 42\n")
        (self.tmp / "subsystems/mesh/edge").mkdir(parents=True)
        (self.tmp / "subsystems/mesh/edge/lib.rs").write_text("// v1\n")
        env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
        for cmd in (["init", "-q"], ["add", "-A"], ["commit", "-qm", "init"]):
            subprocess.run(["git", "-C", str(self.tmp), *cmd], check=True, env=env)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def build(self, *args):
        return subprocess.run(["bash", str(self.tmp / "scripts/just/mesh-edge-build.sh"), "--out", str(self.tmp / "out"), *args],
                              capture_output=True, text=True, timeout=60)

    def test_clean_tree_passes_the_gate(self):
        self.assertEqual(self.build().returncode, 42)

    def test_dirty_tree_is_refused(self):
        (self.tmp / "subsystems/mesh/edge/lib.rs").write_text("// v2\n")
        r = self.build()
        self.assertEqual(r.returncode, 3, r.stderr)
        self.assertIn("--allow-dirty", r.stderr)
        self.assertIn("lib.rs", r.stderr)
        self.assertFalse((self.tmp / "out").exists(), "nothing is written before the gate")

    def test_untracked_file_is_dirty_too(self):
        (self.tmp / "subsystems/mesh/edge/new.rs").write_text("\n")
        self.assertEqual(self.build().returncode, 3)

    def test_allow_dirty_passes_the_gate(self):
        (self.tmp / "subsystems/mesh/edge/lib.rs").write_text("// v2\n")
        self.assertEqual(self.build("--allow-dirty").returncode, 42)


if __name__ == "__main__":
    unittest.main()
