"""Custom package image allowlist (image-size-and-partition-layout.md §7).
Run: python3 scripts/test/custom-package-allowlist.test.py
"""
import hashlib
import importlib.util
import io
import json
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


check = load("allowlist", REPO / "scripts/check-custom-package-allowlist.py")
ALLOWLIST = json.loads((REPO / "mkosi.custom-packages/image-allowlist.json").read_text())


def make_package(directory, file_name, pkgname, pkgver):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w") as bundle:
        data = f"pkgname = {pkgname}\npkgver = {pkgver}\narch = x86_64\n".encode()
        member = tarfile.TarInfo(".PKGINFO")
        member.size = len(data)
        bundle.addfile(member, io.BytesIO(data))
    path = Path(directory) / file_name
    path.write_bytes(subprocess.run(["zstd", "-q", "-c"], input=raw.getvalue(), capture_output=True, check=True).stdout)
    return path, hashlib.sha256(path.read_bytes()).hexdigest()


class AllowlistTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.path, digest = make_package(self.dir, "demo-1.0-1-x86_64.pkg.tar.zst", "demo", "1.0-1")
        self.allow = {"packages": [{"file": self.path.name, "name": "demo", "version": "1.0-1", "sha256": digest}]}

    def tearDown(self):
        self.tmp.cleanup()

    def test_missing_or_empty_directory_passes(self):
        self.assertEqual(check.problems(self.dir / "absent", self.allow), [])
        empty = self.dir / "empty"
        empty.mkdir()
        self.assertEqual(check.problems(empty, self.allow), [])

    def test_listed_package_passes(self):
        self.assertEqual(check.problems(self.dir, self.allow), [])

    def test_unlisted_file_fails(self):
        make_package(self.dir, "webkitgtk-6.0-2.54.3-1.5-x86_64.pkg.tar.zst", "webkitgtk-6.0", "2.54.3-1.5")
        found = check.problems(self.dir, self.allow)
        self.assertEqual(len(found), 1)
        self.assertIn("2.54.3-1.5", found[0])

    def test_digest_mismatch_fails(self):
        self.allow["packages"][0]["sha256"] = "0" * 64
        self.assertIn("sha256", check.problems(self.dir, self.allow)[0])

    def test_required_package_must_be_present(self):
        self.allow["packages"][0]["required"] = True
        self.assertEqual(check.problems(self.dir, self.allow), [])
        self.path.unlink()
        self.assertIn("missing", check.problems(self.dir, self.allow)[0])
        self.assertIn("missing", check.problems(self.dir / "absent", self.allow)[0])

    def test_pkginfo_version_mismatch_fails(self):
        self.allow["packages"][0]["version"] = "1.0-2"
        self.assertIn(".PKGINFO", check.problems(self.dir, self.allow)[0])


class CommittedAllowlistTest(unittest.TestCase):
    def test_webkit_candidate_1_5_is_not_approved(self):
        self.assertFalse(any("1.5" in entry["version"].split("-")[-1] and entry["name"] == "webkitgtk-6.0"
                             for entry in ALLOWLIST["packages"]))

    def test_webkit_pins_match_the_admission_script(self):
        admission = load("admission", REPO / "scripts/just/webkit-admission.py")
        listed = {e["file"]: e["sha256"] for e in ALLOWLIST["packages"]
                  if e["name"] in ("webkitgtk-6.0", "appmage-librice", "libsoup3")}
        self.assertEqual(set(listed), {"webkitgtk-6.0-2.54.5-1.1-x86_64.pkg.tar.zst",
                                       "libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst",
                                       "appmage-librice-0.4.3-3-x86_64.pkg.tar.zst"})
        self.assertEqual(listed, admission.PINS)

    def test_pyclip_pin_matches_its_pkgbuild_and_mkosi_conf(self):
        pkgbuild = (REPO / "mkosi.custom-packages/python-pyclip/PKGBUILD").read_text()
        fields = dict(line.split("=", 1) for line in pkgbuild.splitlines() if line[:6] in ("pkgver", "pkgrel"))
        entry = next(e for e in ALLOWLIST["packages"] if e["name"] == "python-pyclip")
        self.assertEqual(entry["version"], f"{fields['pkgver']}-{fields['pkgrel']}")
        self.assertEqual(entry["file"], f"python-pyclip-{entry['version']}-any.pkg.tar.zst")
        self.assertTrue(entry["required"])
        self.assertRegex((REPO / "mkosi.conf").read_text(), r"(?m)^    python-pyclip$")


if __name__ == "__main__":
    unittest.main()
