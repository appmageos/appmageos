"""scripts/fetch-sherpa-onnx.sh: only the package with the SHA-256 in provenance.json is unpacked."""
import hashlib
import io
import json
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "fetch-sherpa-onnx.sh"


def package(text):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:bz2") as tar:
        info = tarfile.TarInfo("speech-v1.0.0/lib/libspeech.a")
        info.size = len(text)
        tar.addfile(info, io.BytesIO(text))
    return out.getvalue()


class FetchSherpaOnnx(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        (self.root / "scripts").mkdir()
        shutil.copy(SCRIPT, self.root / "scripts")
        self.record = self.root / "mkosi.extra/usr/share/licenses/appmage-speech/provenance.json"
        self.record.parent.mkdir(parents=True)
        self.lib = self.root / ".runtime/sherpa-onnx/1.0.0/lib/libspeech.a"
        self.served = self.root / "served.tar.bz2"
        self.served.write_bytes(package(b"checked"))
        self.pin(self.served.read_bytes())

    def pin(self, content):
        self.record.write_text(json.dumps({"version": "1.0.0", "prebuilt": {"url": self.served.as_uri(), "sha256": hashlib.sha256(content).hexdigest()}, "parts": []}, indent=2))

    def run_script(self):
        return subprocess.run(["bash", self.root / "scripts/fetch-sherpa-onnx.sh"], capture_output=True, text=True)

    def test_the_checked_package_is_unpacked_once(self):
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(self.lib.read_bytes(), b"checked")
        self.served.unlink()
        self.assertEqual(self.run_script().returncode, 0, "a second build needs no download")

    def test_a_worktree_takes_the_package_of_the_main_checkout_when_it_is_the_checked_one(self):
        git = ["git", "-c", "user.name=t", "-c", "user.email=t@example.org", "-C", self.root]
        for command in (["init", "-q"], ["add", "scripts", "mkosi.extra"], ["commit", "-qm", "x"], ["worktree", "add", "-q", self.root / "tree"]):
            subprocess.run(git + command, check=True, capture_output=True)
        kept = self.root / ".runtime/cache/sherpa-onnx" / self.served.name
        kept.parent.mkdir(parents=True)
        run = lambda: subprocess.run(["bash", self.root / "tree/scripts/fetch-sherpa-onnx.sh"], capture_output=True, text=True)
        good = self.served.read_bytes()
        self.served.unlink()
        kept.write_bytes(package(b"changed"))
        self.assertNotEqual(run().returncode, 0, "another package is not used")
        kept.write_bytes(good)
        shutil.rmtree(self.root / "tree/.runtime")
        self.assertEqual(run().returncode, 0)
        self.assertTrue((self.root / "tree/.runtime/sherpa-onnx/1.0.0/lib/libspeech.a").is_file())

    def test_another_package_is_refused(self):
        self.served.write_bytes(package(b"changed"))
        done = self.run_script()
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("is not the package we checked", done.stderr)
        self.assertFalse(self.lib.exists())
        self.assertEqual(list((self.root / ".runtime/sherpa-onnx").iterdir()), [], "nothing is left behind")

    def test_a_new_hash_replaces_the_unpacked_package(self):
        self.assertEqual(self.run_script().returncode, 0)
        self.served.write_bytes(package(b"next"))
        self.pin(self.served.read_bytes())
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(self.lib.read_bytes(), b"next")

    def test_without_a_hash_nothing_is_built(self):
        self.record.write_text(json.dumps({"version": "1.0.0", "parts": []}, indent=2))
        self.assertNotEqual(self.run_script().returncode, 0)


if __name__ == "__main__":
    unittest.main()
