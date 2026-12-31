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


class BootImageCleanupTests(unittest.TestCase):
    """Before a slot is overwritten: the image that starts it goes, and nothing that is not ours."""

    setUp = base.SystemUpdateTests.setUp
    tearDown = base.SystemUpdateTests.tearDown

    HASHES = {"/dev/sda2": "a1" * 32, "/dev/sda5": "b2" * 32, "/dev/sda7": "c3" * 32}

    @staticmethod
    def image(roothash, system="appmageos"):
        return pe([(b".osrel", f'NAME="x"\nID={system}\nIMAGE_ID="{system}-release"\n'.encode()),
                   (b".cmdline", f"roothash={roothash} quiet".encode() if roothash else b"quiet")])

    def clean(self, files, running="/dev/sda2", target="/dev/sda5", slots=("/dev/sda2", "/dev/sda5"), version="0.3.1"):
        boot = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name, data in files.items():
            (boot / name).write_bytes(data)
        parts = [{"path": path, "parttype": su.ROOT_PARTTYPE, "partuuid": su._halves(self.HASHES[path])[0].upper()} for path in slots]
        with mock.patch.object(self.eng, "_boot_dir", return_value=(boot, "x")), \
             mock.patch.object(su, "_lsblk_parts", return_value=parts), \
             mock.patch.object(self.eng, "_running_version", return_value=version):
            self.eng._prune_stale_ukis_for(target, {"root": running, "roothash": self.HASHES[running]})
        for path in boot.iterdir():
            self.assertEqual(path.read_bytes(), files[path.name])
        return sorted(path.name for path in boot.iterdir())

    def test_files_of_other_systems_are_never_removed(self):
        a = self.HASHES["/dev/sda2"]
        others = {"arch-linux.efi": self.image("", "arch"), "fedora.efi": self.image("d4" * 32, "fedora"),
                  # Only the name, or only the contents, look like ours.
                  "appmageos-tools.efi": self.image(self.HASHES["/dev/sda5"], "arch"),
                  "appmageos_damaged.efi": b"MZ", "zz.efi": self.image(self.HASHES["/dev/sda5"]),
                  "appmageos-notes.txt": b"text"}
        self.assertEqual(self.clean({"appmageos_0.3.1.efi": self.image(a), **others}), sorted(["appmageos_0.3.1.efi", *others]))

    def test_half_a_boot_image_of_a_failed_update_goes_and_other_unfinished_files_stay(self):
        kept = {"appmageos_0.3.1.efi": self.image(self.HASHES["/dev/sda2"]), "arch-linux.efi.tmp": b"MZ", "appmageos.txt.tmp": b"x"}
        self.assertEqual(self.clean({"appmageos_0.4.0+3-0.efi.tmp": b"MZ", **kept}), sorted(kept))

    def test_the_image_of_the_slot_that_is_overwritten_goes_and_the_running_one_stays(self):
        a, b = self.image(self.HASHES["/dev/sda2"]), self.image(self.HASHES["/dev/sda5"])
        for old in ("appmageos_0.3.0.efi", "appmageos_0.4.0+0-3.efi", "appmageos_0.4.0+3.efi", "appmageos-release_0.3.0.efi"):
            for own in ("appmageos_0.3.1.efi", "appmageos_0.3.1+2-1.efi", "appmageos-release_0.3.1.efi",
                        f"appmageos-{self.HASHES['/dev/sda2']}.efi"):
                with self.subTest(old=old, own=own):
                    self.assertEqual(self.clean({old: b, own: a}), [own])

    def test_an_unreadable_running_image_stays(self):
        self.assertEqual(self.clean({"appmageos_0.3.1.efi": b"?"}), ["appmageos_0.3.1.efi"])

    def test_an_image_without_a_slot_makes_room_and_one_of_an_intact_slot_stays(self):
        files = {"appmageos-release_0.3.0.efi": self.image(self.HASHES["/dev/sda2"]),
                 "appmageos_0.3.1.efi": self.image(self.HASHES["/dev/sda5"]),
                 "appmageos_0.3.2.efi": self.image(self.HASHES["/dev/sda7"]),
                 "appmageos_0.2.0.efi": self.image("d4" * 32)}
        self.assertEqual(self.clean(files, running="/dev/sda5", target="/dev/sda7", slots=tuple(self.HASHES)),
                         ["appmageos-release_0.3.0.efi", "appmageos_0.3.1.efi"])

    def test_the_slot_is_not_overwritten_when_its_image_cannot_be_removed(self):
        su.TXN_FILE.write_text(json.dumps({"state": "AVAILABLE", "manifest": base.SlotSizesAcceptedTests.MANIFEST}))
        pair = {"root": "/dev/sda5", "verity": "/dev/sda6", "rootBytes": 10 ** 12, "verityBytes": 10 ** 12}
        real = pathlib.Path.unlink

        def unlink(path, *args, **kwargs):
            if path.suffix == ".efi":
                raise OSError("read-only")
            return real(path, *args, **kwargs)
        boot = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        (boot / "appmageos_0.3.0.efi").write_bytes(self.image(self.HASHES["/dev/sda5"]))
        part = {"path": "/dev/sda5", "parttype": su.ROOT_PARTTYPE, "partuuid": su._halves(self.HASHES["/dev/sda5"])[0]}
        with mock.patch.object(self.eng, "_is_dev_image", return_value=False), \
             mock.patch.object(su, "_portal_base", return_value="http://portal.test"), \
             mock.patch.object(self.eng, "_active_pair", return_value={"root": "/dev/sda2", "roothash": self.HASHES["/dev/sda2"]}), \
             mock.patch.object(self.eng, "_inactive_pair", return_value=pair), \
             mock.patch.object(self.eng, "_chunk_store_shortfall", return_value=None), \
             mock.patch.object(self.eng, "_boot_dir", return_value=(boot, "x")), \
             mock.patch.object(su, "_lsblk_parts", return_value=[part]), \
             mock.patch.object(pathlib.Path, "unlink", unlink):
            self.svc.download_manager._create.return_value = json.dumps({"jobId": "job-1"})
            self.eng.start_update(None)
        self.assertEqual(self.eng.state(), "FAILED")
        self.svc.download_manager._create.assert_not_called()


class NormalStartIsSavedLaterTests(unittest.TestCase):
    """A normal start that could not be saved after an update is saved later."""

    setUp = base.SystemUpdateTests.setUp
    tearDown = base.SystemUpdateTests.tearDown

    def tick(self, now, running="0.4.0", engine=None):
        with mock.patch.object(su.time, "monotonic", return_value=now), \
             mock.patch.object(su.SystemUpdateOperations, "_running_version", return_value=running):
            (engine or self.eng).pump()

    def failed_once(self):
        self.keep_entry.side_effect = OSError("no space in the firmware")
        self.eng._set_txn(state="TRIAL_BOOT", targetVersion="0.4.0", releaseSequence=40)
        with mock.patch.object(su.time, "monotonic", return_value=1000), \
             mock.patch.object(self.eng, "_running_version", return_value="0.4.0"):
            self.eng.mark_boot_result(None)
        self.assertEqual(self.eng.state(), "SUCCESS")

    def test_it_is_tried_again_until_it_is_saved_and_then_never_again(self):
        self.failed_once()
        self.tick(1001)
        self.assertEqual(self.keep_entry.call_count, 1)
        self.tick(1061)
        self.assertEqual(self.keep_entry.call_count, 2)
        self.tick(1100)   # the wait grows
        self.assertEqual(self.keep_entry.call_count, 2)
        self.keep_entry.side_effect = None
        self.tick(1200)
        self.tick(99999)
        self.assertEqual(self.keep_entry.call_count, 3)
        self.assertEqual(self.eng.state(), "SUCCESS")
        # One message about the problem, one history line, nothing shown to the person.
        errors = [call for call in self.svc.log.event.call_args_list if call.args[0] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertEqual([row["event"] for row in json.loads(self.eng.get_history(None))["history"]], ["installed"])
        self.assertFalse([kind for kind, _ in self.svc.signals if kind != "status"])

    def test_the_next_start_tries_at_once_but_only_in_the_new_release(self):
        self.failed_once()
        self.keep_entry.side_effect = None
        self.tick(1, running="0.3.1", engine=su.SystemUpdateOperations(self.svc))
        self.assertEqual(self.keep_entry.call_count, 1)
        self.tick(1, engine=su.SystemUpdateOperations(self.svc))
        self.assertEqual(self.keep_entry.call_count, 2)
        self.assertIsNone(self.eng._txn()["startEntryPending"])

    def test_a_later_update_goes_on_beside_it(self):
        self.failed_once()
        self.eng._set_txn(state="PREPARING", targetVersion="0.4.1", startedAt=0)
        self.tick(1061)
        self.assertEqual((self.eng.state(), self.keep_entry.call_count), ("FAILED", 2))
        # The later release saves its own start, and the older note is gone with it.
        self.keep_entry.side_effect = None
        self.eng._set_txn(state="TRIAL_BOOT", targetVersion="0.4.1")
        with mock.patch.object(self.eng, "_running_version", return_value="0.4.1"):
            self.eng.mark_boot_result(None)
        self.assertIsNone(self.eng._txn()["startEntryPending"])


if __name__ == "__main__":
    unittest.main()
