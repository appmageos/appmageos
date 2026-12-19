"""OS-update signature check (release-engineering.md §7): ECDSA P-384 / SHA-384
signatures (<file>.sig, DER) verified with the openssl CLI against every PEM
key in the image's trust directory. Real keys and real openssl, no mocks of
the verification itself."""

import json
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

from appmage_dbus_server import system_update as su  # noqa: E402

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
        self._patch = mock.patch.object(su, "TRUSTED_KEYS_DIR", self.trust)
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
        self.assertEqual(su._verify_signature(self.payload, sig), "release-a.pem")

    def test_signature_by_an_untrusted_key_is_refused(self):
        self._key("release-a")
        sig = self._sign(self._key("attacker", trusted=False))
        with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
            su._verify_signature(self.payload, sig)

    def test_tampered_payload_is_refused(self):
        sig = self._sign(self._key("release-a"))
        self.payload.write_text(self.payload.read_text().replace("0.3.0", "9.9.9"))
        with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
            su._verify_signature(self.payload, sig)

    def test_tampered_signature_is_refused(self):
        sig = self._sign(self._key("release-a"))
        raw = bytearray(sig.read_bytes())
        raw[-5] ^= 0x01
        sig.write_bytes(bytes(raw))
        with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
            su._verify_signature(self.payload, sig)

    def test_missing_or_empty_signature_is_refused(self):
        self._key("release-a")
        missing = self.base / "manifest.json.sig"
        with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
            su._verify_signature(self.payload, missing)
        missing.write_bytes(b"")
        with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
            su._verify_signature(self.payload, missing)

    def test_no_trusted_key_fails_closed(self):
        sig = self._sign(self._key("release-a", trusted=False))
        with self.assertRaisesRegex(RuntimeError, "no update trust anchor"):
            su._verify_signature(self.payload, sig)

    def test_any_of_several_trusted_keys_is_accepted(self):
        # Rotation: the image trusts the old and the new key at once.
        old = self._key("release-2026")
        new = self._key("release-2027")
        self.assertEqual(su._verify_signature(self.payload, self._sign(old)), "release-2026.pem")
        self.assertEqual(su._verify_signature(self.payload, self._sign(new)), "release-2027.pem")

    def test_a_pgp_signature_is_not_accepted(self):
        # No PGP fallback: an armored PGP signature is just an invalid signature.
        self._key("release-a")
        sig = self.base / "manifest.json.sig"
        sig.write_text("-----BEGIN PGP SIGNATURE-----\n\niQEzBAABCAAdFiEE\n-----END PGP SIGNATURE-----\n")
        with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
            su._verify_signature(self.payload, sig)

    def test_check_error_codes_are_unchanged(self):
        self.assertEqual(su.check_error_code(RuntimeError("update signature is not valid")), "verify")
        self.assertEqual(su.check_error_code(RuntimeError("no update trust anchor on this system")), "failed")

    def test_discovery_fetches_and_verifies_sig_files(self):
        """The channel pointer and manifest are fetched with their .sig, both verified for real."""
        key = self._key("release-a")
        work = self.base / "pub"
        (work / "channels").mkdir(parents=True)
        (work / "releases/0.3.0").mkdir(parents=True)
        man = work / "releases/0.3.0/manifest.json"
        man.write_text(json.dumps({"version": "0.3.0"}))
        import hashlib
        ch = work / "channels/stable.json"
        ch.write_text(json.dumps({"releaseSequence": 30, "version": "0.3.0",
                                  "manifest": "releases/0.3.0/manifest.json",
                                  "manifestSha256": hashlib.sha256(man.read_bytes()).hexdigest()}))
        self._sign(key, man)
        self._sign(key, ch)
        fetched = []

        def fake_download(url, dest, timeout=120):
            rel = url.split("/artifacts/public/updates/", 1)[1]
            fetched.append(rel)
            shutil.copyfile(work / rel, dest)

        eng = su.SystemUpdateOperations.__new__(su.SystemUpdateOperations)
        with mock.patch.object(su, "_download", side_effect=fake_download), \
             mock.patch.object(su, "_portal_base", return_value="http://portal.test"), \
             mock.patch.object(su, "STAGING", self.base / "staging"), \
             mock.patch.object(eng, "_running_version", return_value="0.3.0"), \
             mock.patch.object(eng, "_antireplay", return_value={"highestTrustedRelease": 30}):
            (self.base / "staging").mkdir()
            out = eng._discover()
        self.assertEqual(out["message"], "AppMageOS is up to date.")
        self.assertEqual(fetched, ["channels/stable.json", "channels/stable.json.sig",
                                   "releases/0.3.0/manifest.json", "releases/0.3.0/manifest.json.sig"])

        # The same discovery with a manifest signed by an untrusted key is refused.
        self._sign(self._key("attacker", trusted=False), man)
        fetched.clear()
        with mock.patch.object(su, "_download", side_effect=fake_download), \
             mock.patch.object(su, "_portal_base", return_value="http://portal.test"), \
             mock.patch.object(eng, "_running_version", return_value="0.3.0"), \
             mock.patch.object(eng, "_antireplay", return_value={"highestTrustedRelease": 30}):
            with self.assertRaisesRegex(RuntimeError, "signature is not valid"):
                eng._discover()


if __name__ == "__main__":
    unittest.main()
