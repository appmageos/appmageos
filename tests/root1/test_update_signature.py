"""OS-update signature check (release-engineering.md §7): ECDSA P-384 / SHA-384
signatures (<file>.sig, DER) verified with the openssl CLI against every PEM
key in the image's trust directory. Real keys and real openssl, no mocks of
the verification itself."""

import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import types as _types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))


class _FakeDBusException(Exception):
    def __init__(self, message="", name=None):
        super().__init__(message); self.name = name


sys.modules.setdefault("dbus", _types.SimpleNamespace(
    DBusException=_FakeDBusException,
    exceptions=_types.SimpleNamespace(DBusException=_FakeDBusException),
))

from appmage_dbus_server import signed_artifacts as sa, system_update as su  # noqa: E402

OPENSSL = shutil.which("openssl")


def _openssl(*args):
    subprocess.run([OPENSSL, *args], check=True, capture_output=True)


@unittest.skipUnless(OPENSSL, "openssl CLI not installed")
class UpdateSignatureTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = pathlib.Path(self.tmp.name)
        self.trust = self.base / "trusted-keys"
        self.trust.mkdir()
        self.keys = self.base / "keys"
        self.keys.mkdir()
        self._patch = mock.patch.multiple(sa, TRUSTED_KEYS_DIR=self.trust, IMAGE_RELEASE_FILE=self.base / "release.json",
                                         DEV_MODE_MARKER=self.base / "development-mode")
        self._patch.start()
        self.payload = self.base / "manifest.json"
        self.payload.write_text(json.dumps({"version": "0.3.0", "roothash": "ab" * 32}))

    def tearDown(self):
        self._patch.stop()
        self.tmp.cleanup()

    def _key(self, name, trusted=True):
        key = self.keys / f"{name}.key"
        _openssl("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-384",
                 "-pkeyopt", "ec_param_enc:named_curve", "-out", str(key))
        if trusted:
            _openssl("pkey", "-in", str(key), "-pubout", "-out", str(self.trust / f"{name}.pem"))
        return key

    def _sign(self, key, payload=None):
        payload = payload or self.payload
        sig = payload.with_name(payload.name + ".sig")
        _openssl("dgst", "-sha384", "-sign", str(key), "-out", str(sig), str(payload))
        return sig

    def test_valid_signature_by_the_trusted_key_is_accepted(self):
        sig = self._sign(self._key("release-a"))
        self.assertEqual(sa.check_signature(self.payload, sig), "release-a.pem")

    def test_signature_by_an_untrusted_key_is_refused(self):
        self._key("release-a")
        sig = self._sign(self._key("attacker", trusted=False))
        with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
            sa.check_signature(self.payload, sig)

    def test_tampered_payload_is_refused(self):
        sig = self._sign(self._key("release-a"))
        self.payload.write_text(self.payload.read_text().replace("0.3.0", "9.9.9"))
        with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
            sa.check_signature(self.payload, sig)

    def test_tampered_signature_is_refused(self):
        sig = self._sign(self._key("release-a"))
        raw = bytearray(sig.read_bytes())
        raw[-5] ^= 0x01
        sig.write_bytes(bytes(raw))
        with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
            sa.check_signature(self.payload, sig)

    def test_missing_or_empty_signature_is_refused(self):
        self._key("release-a")
        missing = self.base / "manifest.json.sig"
        with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
            sa.check_signature(self.payload, missing)
        missing.write_bytes(b"")
        with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
            sa.check_signature(self.payload, missing)

    def test_no_trusted_key_fails_closed(self):
        sig = self._sign(self._key("release-a", trusted=False))
        with self.assertRaisesRegex(RuntimeError, "no update trust anchor"):
            sa.check_signature(self.payload, sig)

    def test_any_of_several_trusted_keys_is_accepted(self):
        # Rotation: the image trusts the old and the new key at once.
        old = self._key("release-2026")
        new = self._key("release-2027")
        self.assertEqual(sa.check_signature(self.payload, self._sign(old)), "release-2026.pem")
        self.assertEqual(sa.check_signature(self.payload, self._sign(new)), "release-2027.pem")

    def test_a_pgp_signature_is_not_accepted(self):
        # No PGP fallback: an armored PGP signature is just an invalid signature.
        self._key("release-a")
        sig = self.base / "manifest.json.sig"
        sig.write_text("-----BEGIN PGP SIGNATURE-----\n\niQEzBAABCAAdFiEE\n-----END PGP SIGNATURE-----\n")
        with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
            sa.check_signature(self.payload, sig)

    def test_check_error_codes_are_unchanged(self):
        self.assertEqual(su.check_error_code(sa.SignedArtifactError("update signature is not valid")), "verify")
        self.assertEqual(su.check_error_code(RuntimeError("no update trust anchor on this system")), "failed")

    # ---- the published channel, as the client reads it ----
    COMMON = {"product": "AppMageOS", "profile": "release", "architecture": os.uname().machine,
              "channel": "stable", "issuedAt": "2026-12-20T10:00:00Z"}

    def _publish(self, key, *, channel=None, manifest=None, version="0.3.1", sequence=31):
        self.published = self.base / "pub"
        man = self.published / f"releases/{version}/manifest.json"
        pointer = self.published / "channels/stable.json"
        for path in (man, pointer):
            path.parent.mkdir(parents=True, exist_ok=True)
        man.write_text(json.dumps({**self.COMMON, "kind": "os-manifest", "version": version, "releaseSequence": sequence,
                                   "roothash": "ab" * 32, "root": {"payloadSize": 1}, "verity": {"size": 1},
                                   "uki": {"artifact": "x.efi"}, **(manifest or {})}))
        self._sign(key, man)
        pointer.write_text(json.dumps({**self.COMMON, "kind": "os-channel", "version": version, "releaseSequence": sequence,
                                       "expiresAt": "2999-01-01T00:00:00Z", "manifest": f"releases/{version}/manifest.json",
                                       "manifestSha256": hashlib.sha256(man.read_bytes()).hexdigest(), **(channel or {})}))
        self._sign(key, pointer)

    def _discover(self, running="0.3.0", image=30, stored=None):
        """One real check of what _publish() published, on a computer whose image has sequence ``image``."""
        (self.base / "release.json").write_text(json.dumps(
            {"releaseSequence": image, "channel": "stable", "builtAt": "2026-12-01T00:00:00Z"}))
        self.fetched = []

        def fake_download(url, dest, timeout=120):
            self.fetched.append(url.split("/artifacts/public/updates/", 1)[1])
            shutil.copyfile(self.published / self.fetched[-1], dest)

        antireplay = self.base / "anti-replay.json"
        antireplay.unlink(missing_ok=True)
        if stored is not None:
            antireplay.write_text(json.dumps({"highestTrustedRelease": stored}))
        eng = su.SystemUpdateOperations.__new__(su.SystemUpdateOperations)
        with mock.patch.object(su, "_download", side_effect=fake_download), \
             mock.patch.object(su, "_portal_base", return_value="http://portal.test"), \
             mock.patch.multiple(su, STAGING=self.base / "staging", ANTIREPLAY_FILE=antireplay), \
             mock.patch.object(eng, "_estimate_download", return_value=1), \
             mock.patch.object(eng, "_running_version", return_value=running):
            return eng._discover()

    def test_a_check_leaves_no_temporary_folder(self):
        folder = self.base / "tmp"
        folder.mkdir()
        self._publish(self._key("release-a"))
        with mock.patch.object(su.tempfile, "tempdir", str(folder)):
            self.assertEqual(self._discover()["state"], "AVAILABLE")
            eng = su.SystemUpdateOperations.__new__(su.SystemUpdateOperations)
            with mock.patch.object(su, "_download", side_effect=OSError("offline")):
                self.assertEqual(eng._estimate_download("http://portal.test", {"version": "1", "root": {"payloadSize": 7}}), 7)
        self.assertEqual(list(folder.iterdir()), [])

    def test_a_newer_signed_release_is_offered_and_kept_byte_for_byte(self):
        self._publish(self._key("release-a"))
        out = self._discover()
        self.assertEqual((out["state"], out["targetVersion"], out["releaseSequence"]), ("AVAILABLE", "0.3.1", 31))
        self.assertEqual(self.fetched, ["channels/stable.json", "channels/stable.json.sig",
                                        "releases/0.3.1/manifest.json", "releases/0.3.1/manifest.json.sig"])
        self.assertEqual(hashlib.sha256((self.base / "staging/manifest.json").read_bytes()).hexdigest(),
                         out["manifestSha256"])

    def test_the_running_release_is_up_to_date(self):
        self._publish(self._key("release-a"), version="0.3.0", sequence=30)
        self.assertEqual(self._discover()["message"], "AppMageOS is up to date.")

    def test_a_fresh_install_never_goes_back_to_a_signed_older_release(self):
        self._publish(self._key("release-a"), version="0.2.1", sequence=21)
        self.assertEqual(self._discover()["state"], "IDLE")
        self.assertEqual(len(self.fetched), 2, "nothing of the older release is fetched")

    def test_a_reverted_release_can_be_tried_again(self):
        self._publish(self._key("release-a"))
        self.assertEqual(self._discover(stored=31)["state"], "AVAILABLE")

    def test_a_pre_release_with_the_channels_sequence_is_not_moved_back(self):
        self._publish(self._key("release-a"), version="0.3.0", sequence=30)
        self.assertEqual(self._discover(running="0.3.1-alpha.1")["state"], "IDLE")

    def test_out_of_date_information_is_refused_as_such(self):
        self._publish(self._key("release-a"), channel={"expiresAt": "2026-12-02T00:00:00Z"})
        with self.assertRaises(sa.SignedArtifactError) as raised:
            self._discover()
        self.assertEqual(su.check_error_code(raised.exception), "stale")

    def test_information_from_the_future_is_refused(self):
        self._publish(self._key("release-real-clock"), channel={"issuedAt": "2990-01-01T00:00:00Z"})
        with self.assertRaises(sa.SignedArtifactError):
            self._discover()
        with mock.patch.object(sa.time, "time", return_value=sa._time("2026-12-20T10:00:00Z")):
            for where in ("channel", "manifest"):
                self._publish(self._key("release-a"), **{where: {"issuedAt": "2026-12-22T10:00:00Z"}})
                with self.assertRaises(sa.SignedArtifactError) as raised:
                    self._discover()
                self.assertEqual(su.check_error_code(raised.exception), "stale")
            self._publish(self._key("release-c"), channel={"issuedAt": "2026-12-20T20:00:00Z"})
            self.assertEqual(self._discover()["state"], "AVAILABLE", "clocks may differ by some hours")

    def test_a_clock_before_the_images_build_time_does_not_hide_an_expiry(self):
        self._publish(self._key("release-a"), channel={"expiresAt": "2026-11-30T00:00:00Z"})
        with mock.patch.object(sa.time, "time", return_value=0), self.assertRaises(sa.SignedArtifactError) as raised:
            self._discover()
        self.assertEqual(raised.exception.code, "stale")
        self._publish(self._key("release-b"))
        with mock.patch.object(sa.time, "time", return_value=0):
            self.assertEqual(self._discover()["state"], "AVAILABLE", "a lost clock never blocks updates for good")

    def test_information_for_something_else_is_refused(self):
        key = self._key("release-a")
        for where in ("channel", "manifest"):
            for change in ({"channel": "beta"}, {"architecture": "riscv64"}, {"product": "Other"},
                           {"profile": "dev"}, {"kind": "extension"}, {"issuedAt": None}, {"releaseSequence": "31"}):
                with self.subTest(where=where, change=change):
                    self._publish(key, **{where: change})
                    with self.assertRaises(sa.SignedArtifactError):
                        self._discover()
        self._publish(key, manifest={"version": "0.3.9"})
        with self.assertRaises(sa.SignedArtifactError):
            self._discover()

    def test_a_manifest_signed_by_an_unknown_key_is_refused(self):
        self._publish(self._key("release-a"))
        self._sign(self._key("other", trusted=False), self.published / "releases/0.3.1/manifest.json")
        with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
            self._discover()


if __name__ == "__main__":
    unittest.main()
