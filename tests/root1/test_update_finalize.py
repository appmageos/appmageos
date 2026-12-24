"""The finalize step commits only the manifest that was verified, only the UKI that belongs to it, and
nothing after a person cancelled."""
import hashlib
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
import json
import pathlib
import struct
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import test_system_update as base  # noqa: E402

su = base.su
_loader = SourceFileLoader("appmage_os_update_finalize",
                           str(base.ROOT / "mkosi.extra/usr/lib/appmage/appmage-os-update-finalize"))
fin = module_from_spec(spec_from_loader(_loader.name, _loader))
_loader.exec_module(fin)
ROOTHASH = "ab" * 32


def pe(sections):
    """A minimal PE file with these named sections."""
    head = b"MZ" + bytes(0x3a) + struct.pack("<I", 0x40)
    head += struct.pack("<4sHHIIIHH", b"PE\0\0", 0x8664, len(sections), 0, 0, 0, 16, 0) + bytes(16)
    offset, table, body = len(head) + 40 * len(sections), b"", b""
    for name, data in sections:
        table += name.ljust(8, b"\0") + struct.pack("<IIII", len(data), 0, len(data) + 8, offset + len(body)) + bytes(16)
        body += data + bytes(8)
    return head + table + body


class FinalizeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(mock.patch.multiple(fin, STAGING=self.tmp, TRANSACTION=self.tmp / "transaction.json"))
        self.said = []

        def report(ok, message="", code="verify"):
            self.said.append((ok, code, message))
            raise SystemExit(0 if ok else 1)
        self.enterContext(mock.patch.object(fin, "report", report))

    def _fetch(self, uki):
        manifest = {"version": "0.3.1", "roothash": ROOTHASH,
                    "uki": {"artifact": "u.efi", "sha256": hashlib.sha256(uki).hexdigest()}}
        with mock.patch.object(fin.subprocess, "run", side_effect=lambda *a, **k: (self.tmp / "u.efi").write_bytes(uki)):
            return fin.fetch_uki(manifest, "https://portal.invalid", self.tmp)

    def test_the_uki_must_name_the_releases_root_hash(self):
        self.assertTrue(self._fetch(pe([(b".osrel", b"x"), (b".cmdline", b"quiet roothash=" + ROOTHASH.encode())])))
        for bad in (pe([(b".cmdline", b"quiet roothash=" + b"cd" * 32)]), pe([(b".cmdline", b"quiet")]),
                    pe([(b".osrel", b"x")]), b"not a PE file", b"MZ"):
            with self.subTest(uki=bad[:20]), self.assertRaises(SystemExit):
                self._fetch(bad)
        self.assertEqual({(ok, code) for ok, code, _ in self.said}, {(False, "verify")})

    def test_a_manifest_changed_after_verification_is_refused(self):
        text = json.dumps({"version": "0.3.1"})
        (self.tmp / "manifest.json").write_text(text)
        txn = {"manifestSha256": hashlib.sha256(text.encode()).hexdigest()}
        self.assertEqual(fin.verified_manifest(txn), {"version": "0.3.1"})
        (self.tmp / "manifest.json").write_text(text + " ")
        for case in (txn, {}):
            with self.assertRaises(SystemExit):
                fin.verified_manifest(case)

    def test_a_cancelled_update_is_never_committed(self):
        manifest = json.dumps({"version": "0.3.1", "roothash": ROOTHASH, "uki": {}})
        (self.tmp / "manifest.json").write_text(manifest)
        (self.tmp / "root.verity").write_bytes(b"tree")
        txn = {"state": "VERIFYING", "transactionId": "t1", "targetRootPartition": "/dev/null",
               "targetVerityPartition": str(self.tmp / "slot"), "manifestSha256": hashlib.sha256(manifest.encode()).hexdigest()}
        fin.TRANSACTION.write_text(json.dumps(txn))
        cancel = lambda *a: fin.TRANSACTION.write_text(json.dumps({**txn, "state": "CANCELLED"}))  # noqa: E731
        with mock.patch.object(fin.sys, "argv", ["finalize", "t1"]), mock.patch.object(fin, "check_manifest_uuids", return_value=("a", "b")), \
             mock.patch.object(fin, "fetch_verity", return_value=self.tmp / "root.verity"), \
             mock.patch.object(fin, "fetch_uki"), mock.patch.object(fin, "verify_root", side_effect=cancel), \
             mock.patch.object(fin.os, "fsync"), mock.patch.object(fin, "parts") as parts, \
             mock.patch.object(fin.subprocess, "run") as run, self.assertRaises(SystemExit):
            fin.main()
        parts.assert_not_called()
        run.assert_not_called()


class CancelTests(unittest.TestCase):
    setUp = base.SystemUpdateTests.setUp
    tearDown = base.SystemUpdateTests.tearDown

    def test_cancel_during_verification_stops_the_worker_and_leaves_the_boot_order(self):
        boot = pathlib.Path(self.tmp.name) / "boot"
        boot.mkdir()
        for name in ("appmageos_0.3.1+3-0.efi", "appmageos_0.3.1+3-0.efi.tmp", "appmageos_0.3.0.efi"):
            (boot / name).touch()
        self.svc.run_command = mock.Mock(return_value="")
        self.eng._set_txn(state="VERIFYING", transactionId="t1", targetVersion="0.3.1", releaseSequence=31)
        with mock.patch.object(self.eng, "_running_version", return_value="0.3.0"), \
             mock.patch.object(self.eng, "_boot_dir", return_value=(boot, "/dev/x")):
            self.eng.cancel_update(None)
            # The worker's answer was already on its way.
            self.eng.finalize_result(json.dumps({"ok": True}), None)
        self.assertEqual([c.args[0] for c in self.svc.run_command.call_args_list],
                         [["systemctl", "stop", "appmage-os-update-finalize@t1.service"]])
        self.assertEqual([p.name for p in boot.iterdir()], ["appmageos_0.3.0.efi"])
        self.assertEqual(self.eng._txn()["state"], "CANCELLED")
        self.assertFalse(su.ANTIREPLAY_FILE.exists())


if __name__ == "__main__":
    unittest.main()
