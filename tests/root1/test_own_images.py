"""A container image counts as AppMageOS only when a description signed by the release key names its fingerprint."""
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import authorization, own_images, signed_artifacts, subsystems  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parent))
from root1_call import Root, denied, refused_callers  # noqa: E402

REFUSED = own_images.dbus.exceptions.DBusException
ONE, TWO, THREE = ("a" * 64, "b" * 64, "c" * 64)


@unittest.skipUnless(shutil.which("openssl"), "needs openssl")
class OwnImageTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.portal, self.trust, dev = (self.tmp / n for n in ("portal", "trust", "dev-trust"))
        for folder in (self.portal, self.trust, dev):
            folder.mkdir()
        self.record = self.tmp / "own-container-images.json"
        self.enterContext(patch.object(own_images, "RECORD", self.record))
        self.enterContext(patch.object(subsystems, "download_resumable", self.fetch))
        self.enterContext(patch.multiple(signed_artifacts, TRUSTED_KEYS_DIR=self.trust, DEVELOPMENT_KEYS_DIR=dev,
                                         DEV_MODE_MARKER=self.tmp / "development-mode",
                                         IMAGE_RELEASE_FILE=self.tmp / "release.json"))
        self.url, self.fetched, self.offline = "https://portal.invalid", [], False
        self.enterContext(patch.object(subsystems.system_config, "resolve_portal_url", side_effect=lambda: self.url))
        self.ops = own_images.OwnImageOperations(Mock())
        self.key = self.make_key("release", self.trust)

    def make_key(self, name, trust=None):
        key = self.tmp / f"{name}.key"
        subprocess.run(["openssl", "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-384",
                        "-pkeyopt", "ec_param_enc:named_curve", "-out", key], check=True, capture_output=True)
        if trust:
            subprocess.run(["openssl", "pkey", "-in", key, "-pubout", "-out", trust / f"{name}.pem"], check=True)
        return key

    def publish(self, version="0.4.0", fingerprint=ONE, sequence=10, key=None, **changes):
        name = self.portal / version / "container.json"
        name.parent.mkdir(exist_ok=True)
        artifact = {"file": "x.squashfs", "sha256": TWO, "size": 5}
        name.write_text(json.dumps({
            "schemaVersion": 1, "product": "AppMageOS", "kind": "container-image", "channel": "stable",
            "profile": "release", "architecture": os.uname().machine, "releaseSequence": sequence,
            "issuedAt": "2026-12-20T00:00:00Z", "expiresAt": "2999-01-01T00:00:00Z", "version": version,
            "fingerprint": fingerprint, "artifacts": {"metadata": {**artifact, "file": "meta.tar.gz"}, "rootfs": artifact},
            **changes}))
        subprocess.run(["openssl", "dgst", "-sha384", "-sign", key or self.key, "-out", f"{name}.sig", name], check=True)

    def fetch(self, url, path):
        self.fetched.append(url)
        if self.offline:
            raise OSError("download failed after 5 attempts: no route to host")
        shutil.copyfile(self.portal / "/".join(url.rsplit("/", 2)[1:]), path)

    def recorded(self):
        return [one["fingerprint"] for one in json.loads(self.record.read_text())["images"]] if self.record.exists() else []

    def refused(self, version="0.4.0"):
        before = self.record.read_bytes() if self.record.exists() else None
        with self.assertRaises(REFUSED) as raised:
            self.ops.record(version, ":1.9")
        self.assertEqual(before, self.record.read_bytes() if self.record.exists() else None)
        return str(raised.exception)

    def test_a_signed_image_is_recorded_and_its_files_are_named(self):
        self.publish()
        answer = json.loads(self.ops.record("0.4.0", ":1.9"))
        self.assertEqual((answer["fingerprint"], answer["rootfs"]), (ONE, {"file": "x.squashfs", "sha256": TWO, "size": 5}))
        self.assertEqual(self.recorded(), [ONE])
        self.assertEqual(stat.S_IMODE(self.record.stat().st_mode), 0o644)
        self.assertEqual({url.rsplit("/", 1)[0] for url in self.fetched}, {"https://portal.invalid/artifacts/public/updates/releases/0.4.0"})
        self.ops.record("0.4.0", ":1.9")
        self.assertEqual(self.recorded(), [ONE])

    def test_what_the_release_key_did_not_sign_is_never_recorded(self):
        self.publish(key=self.make_key("someone-else"))
        self.assertIn(own_images.UNVERIFIED, self.refused())
        self.publish()
        (self.portal / "0.4.0/container.json.sig").write_bytes(b"")
        self.assertIn(own_images.UNVERIFIED, self.refused())
        self.publish()
        text = self.portal / "0.4.0/container.json"
        text.write_text(text.read_text().replace(ONE, TWO))
        self.assertIn(own_images.UNVERIFIED, self.refused())

    def test_a_signed_description_of_something_else_is_refused(self):
        for change in ({"kind": "extension"}, {"channel": "beta"}, {"architecture": "riscv64"}, {"fingerprint": "abc"},
                       {"expiresAt": "2026-12-21T00:00:00Z"}, {"artifacts": {"rootfs": {}}},
                       {"artifacts": {n: {"file": "../x", "sha256": TWO, "size": 5} for n in ("metadata", "rootfs")}}):
            with self.subTest(change=change):
                self.publish(**change)
                self.assertIn(own_images.UNVERIFIED, self.refused())
        self.publish("0.3.9")
        for name in ("container.json", "container.json.sig"):
            shutil.copyfile(self.portal / "0.3.9" / name, self.portal / "0.4.0" / name)
        self.assertIn(own_images.UNVERIFIED, self.refused())

    def test_a_caller_names_a_version_and_nothing_else(self):
        for version in ("", "../x", "0.4.0/../../y", "https://x.invalid/", "0.4.0 ", ONE):
            with self.assertRaises(REFUSED):
                self.ops.record(version, ":1.9")
        self.url = "http://portal.invalid"
        self.publish()
        self.refused()
        self.assertEqual(self.fetched, [])

    def test_an_older_image_than_one_recorded_before_is_refused(self):
        self.publish("0.4.0", ONE, 10)
        self.publish("0.4.1", TWO, 11)
        self.ops.record("0.4.1", ":1.9")
        self.assertIn(own_images.UNVERIFIED, self.refused("0.4.0"))
        self.ops.forget(TWO, ":1.9")  # the newest one taken off does not open the way for older ones
        self.assertIn(own_images.UNVERIFIED, self.refused("0.4.0"))

    def test_a_new_host_takes_no_image_older_than_its_own_release(self):
        self.publish("0.4.0", ONE, 10)
        (self.tmp / "release.json").write_text(json.dumps({"releaseSequence": 11}))
        self.assertIn(own_images.UNVERIFIED, self.refused("0.4.0"))
        (self.tmp / "release.json").write_text(json.dumps({"releaseSequence": 10}))
        self.ops.record("0.4.0", ":1.9")
        self.assertEqual([ONE], self.recorded())

    def test_the_newest_two_stay_and_the_pool_can_go_back_to_the_other_one(self):
        for version, fingerprint, sequence in (("0.4.0", ONE, 10), ("0.4.1", TWO, 11), ("0.4.2", THREE, 12)):
            self.publish(version, fingerprint, sequence)
            self.ops.record(version, ":1.9")
        self.assertEqual(self.recorded(), [TWO, THREE])
        self.ops.record("0.4.1", ":1.9")
        self.assertEqual(self.recorded(), [TWO, THREE])
        self.assertIn(own_images.UNVERIFIED, self.refused("0.4.0"))

    def test_without_the_portal_nothing_is_added_and_what_was_recorded_stays(self):
        self.publish()
        self.offline = True
        self.assertNotIn(own_images.UNVERIFIED, self.refused())  # not reachable is not the same as not genuine
        self.assertFalse(self.record.exists())
        self.offline = False
        self.ops.record("0.4.0", ":1.9")
        self.offline = True
        self.refused()
        self.assertEqual(self.recorded(), [ONE])

    def test_the_key_of_a_test_release_opens_nothing_on_a_release_image(self):
        self.publish(key=self.make_key("test-release"))
        self.assertIn(own_images.UNVERIFIED, self.refused())
        dev = self.make_key("dev", self.tmp / "dev-trust")
        self.publish(key=dev)
        self.assertIn(own_images.UNVERIFIED, self.refused())
        (self.tmp / "development-mode").touch()  # a development image, never a release image
        self.ops.record("0.4.0", ":1.9")
        self.assertEqual(self.recorded(), [ONE])

    def test_an_image_taken_off_stays_off(self):
        self.publish()
        self.ops.record("0.4.0", ":1.9")
        self.ops.forget(ONE, ":1.9")
        self.assertEqual(self.recorded(), [])
        self.assertIn(own_images.UNVERIFIED, self.refused())
        with self.assertRaises(REFUSED):
            self.ops.forget("abc", ":1.9")

    def test_a_damaged_record_is_not_replaced_by_an_empty_one(self):
        self.publish()
        for text in ("not json", "{}", '{"images": [{"fingerprint": "abc"}], "withdrawn": [], "highestRelease": 1}'):
            self.record.write_text(text)
            self.refused()

    def test_who_may_ask(self):
        agent = types.SimpleNamespace(pw_uid=961)
        with patch.object(authorization.pwd, "getpwnam", return_value=agent):
            machine_agent = Root(uid=961, agent=False, admin=False)
            self.assertTrue(machine_agent.call("OwnImageRecord", lambda *_: True, "0.4.0"))
            # A program other than the session agent is asked for a password by polkit, which decides.
            people = [caller for name, caller in refused_callers().items() if "not the session agent" not in name]
            for caller in (Root(uid=961, agent=False, admin=False), Root(agent=False, polkit=False), *people):
                with self.assertRaises(denied(own_images.dbus)):
                    caller.call("OwnImageForget", lambda *_: True, ONE)
            with self.assertRaises(denied(own_images.dbus)):
                Root(admin=False, window=True).call("OwnImageRecord", lambda *_: True, "0.4.0")


if __name__ == "__main__":
    unittest.main()
