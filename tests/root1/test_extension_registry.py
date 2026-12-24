"""Extensions are activated only from an image that a signed description names."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import signed_artifacts, subsystems as ext
sys.path.insert(0, str(Path(__file__).resolve().parent))
from root1_call import administrator  # noqa: E402

NAME, IMAGE, DESCRIPTION = "linux-apps", "appmage-linux-apps.raw.zst", "appmage-linux-apps.payload.json"
REFUSED = ext.dbus.exceptions.DBusException


@unittest.skipUnless(shutil.which("openssl") and shutil.which("zstd"), "needs openssl and zstd")
class SignedExtensionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.portal, self.archive, self.trust = (self.tmp / n for n in ("portal", "archive", "trust"))
        for folder in (self.portal, self.archive, self.trust, self.tmp / "dev-trust"):
            folder.mkdir()
        self.enterContext(patch.multiple(ext, ARCHIVE=self.archive, ACCEPTED=self.tmp / "accepted.json",
                                         download_resumable=self.fetch))
        self.enterContext(patch.multiple(signed_artifacts, TRUSTED_KEYS_DIR=self.trust,
                                         DEVELOPMENT_KEYS_DIR=self.tmp / "dev-trust",
                                         DEV_MODE_MARKER=self.tmp / "development-mode",
                                         IMAGE_RELEASE_FILE=self.tmp / "release.json"))
        self.url = "https://portal.invalid"
        self.enterContext(patch.object(ext.system_config, "resolve_portal_url", side_effect=lambda: self.url))
        self.service, self.fetched = Mock(), []
        self.ops = ext.SubsystemOperations(self.service)
        self.key = self.make_key("release", self.trust)
        self.publish()

    def make_key(self, name, trust=None):
        key = self.tmp / f"{name}.key"
        subprocess.run(["openssl", "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-384",
                        "-pkeyopt", "ec_param_enc:named_curve", "-out", key], check=True, capture_output=True)
        if trust:
            subprocess.run(["openssl", "pkey", "-in", key, "-pubout", "-out", trust / f"{name}.pem"], check=True)
        return key

    def publish(self, key=None, content=b"extension", **changes):
        self.data = subprocess.check_output(["zstd", "-q", "-c"], input=content)
        (self.portal / IMAGE).write_bytes(self.data)
        description = {"schemaVersion": 1, "product": "AppMageOS", "kind": "extension", "channel": "stable",
                       "profile": "release", "architecture": os.uname().machine, "releaseSequence": 100,
                       "issuedAt": "2026-12-20T00:00:00Z", "expiresAt": "2999-01-01T00:00:00Z", "subsystem": NAME,
                       "artifacts": {"raw": {"file": IMAGE, "size": len(self.data),
                                             "sha256": hashlib.sha256(self.data).hexdigest()}}, **changes}
        (self.portal / DESCRIPTION).write_text(json.dumps(description))
        subprocess.run(["openssl", "dgst", "-sha384", "-sign", key or self.key, "-out",
                        self.portal / f"{DESCRIPTION}.sig", self.portal / DESCRIPTION], check=True)

    def fetch(self, url, path):
        self.fetched.append(url)
        shutil.copyfile(self.portal / url.rsplit("/", 1)[1], path)

    def assert_refused(self, action=None):
        before = {p.name: p.read_bytes() for p in self.archive.iterdir()}
        with self.assertRaises(REFUSED) as raised:
            (action or self.ops.install)(NAME, ":1.20")
        self.service.run_helper.assert_not_called()
        self.assertEqual({p.name: p.read_bytes() for p in self.archive.iterdir()}, before)
        return str(raised.exception)

    def test_a_signed_extension_is_staged_and_activated(self):
        root = administrator()
        root.call("Install", self.ops.install, NAME)
        self.assertEqual((self.archive / IMAGE).read_bytes(), self.data)
        self.assertEqual([("org.appmage.subsystem.install", True)], root.asked)
        self.service.run_helper.assert_called_once_with("enable", NAME, timeout=1800)
        self.assertEqual({url.rsplit("/", 1)[0] for url in self.fetched}, {"https://portal.invalid/artifacts/subsystems"})

    def test_a_consistent_but_unsigned_extension_is_refused_before_its_image_is_fetched(self):
        for sig in (b"", b"not a signature"):
            (self.portal / f"{DESCRIPTION}.sig").write_bytes(sig)
            self.assertIn(ext.UNVERIFIED, self.assert_refused())
        self.publish(self.make_key("someone-else"))
        self.assertIn(ext.UNVERIFIED, self.assert_refused())
        self.assertFalse([url for url in self.fetched if url.endswith(IMAGE)])

    def test_another_image_than_the_signed_one_is_refused_and_the_working_one_stays(self):
        for name in (IMAGE, DESCRIPTION):
            (self.archive / name).write_bytes(b"prior")
        (self.portal / IMAGE).write_bytes(subprocess.check_output(["zstd", "-q", "-c"], input=b"changed"))
        self.assertIn(ext.UNVERIFIED, self.assert_refused(self.ops.update))

    def test_a_description_for_something_else_is_refused(self):
        for change in ({"subsystem": "other"}, {"kind": "os-manifest"}, {"channel": "beta"}, {"architecture": "riscv64"},
                       {"expiresAt": "2026-12-21T00:00:00Z"}, {"artifacts": {"raw": {"file": "appmage-other.raw.zst"}}},
                       {"releaseSequence": None}):
            with self.subTest(change=change):
                self.publish(**change)
                self.assertIn(ext.UNVERIFIED, self.assert_refused())

    def test_an_older_signed_build_never_replaces_a_newer_one(self):
        self.ops.install(NAME, ":1.20")
        self.ops.install(NAME, ":1.20")
        self.service.run_helper.reset_mock()
        self.publish(releaseSequence=99)
        self.assertIn(ext.UNVERIFIED, self.assert_refused())

    def test_http_and_the_workspace_key_are_for_development_images(self):
        dev = self.make_key("dev", self.tmp / "dev-trust")
        self.publish(dev)
        self.assertIn(ext.UNVERIFIED, self.assert_refused())
        self.publish()
        self.url = "http://10.0.2.2:4035"
        self.fetched.clear()
        self.assertIn("https", self.assert_refused())
        self.assertEqual(self.fetched, [])
        (self.tmp / "development-mode").touch()
        self.publish(dev)
        self.ops.install(NAME, ":1.20")
        self.service.run_helper.assert_called_once()

    def test_retired_ids_cannot_reach_download_or_activation(self):
        for name in ("android", "windows", "../x"):
            for action in (self.ops.install, self.ops.update):
                with self.assertRaises(REFUSED):
                    action(name, ":1.20")
        self.assertEqual(self.fetched, [])
        self.service.run_helper.assert_not_called()


if __name__ == "__main__":
    unittest.main()
