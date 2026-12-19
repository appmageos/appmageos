"""Slot B leaves the flashed release image (image-size-and-partition-layout.md
§5.2): a flash writes the payload, not 6 GiB of zeros, and "Keep using this
USB drive" creates root-B and B-verity next to growing var. Written before
the change; the image and portable tests fail on the old code.
"""
import configparser
import pathlib
import subprocess
import unittest
from unittest import mock

from tests.installer_test_support import load_installer

MODULE = load_installer("appmage_installerd_portable_slots")
REPO = pathlib.Path(__file__).resolve().parents[1]
LIVE_REPART = REPO / "mkosi.extra/usr/lib/appmage/live-repart.d"
RELEASE_REPART = REPO / "mkosi.profiles/release/mkosi.repart"
GIB = 1024**3
MIB = 1024**2


def _partition(path):
    parser = configparser.ConfigParser(strict=False, interpolation=None)
    parser.optionxform = str
    parser.read(path)
    return dict(parser["Partition"])


def _bytes(value):
    units = {"K": 1024, "M": MIB, "G": GIB}
    return int(value[:-1]) * units[value[-1]] if value[-1] in units else int(value)


class ReleaseImageTest(unittest.TestCase):
    def test_the_release_image_ships_no_empty_slot(self):
        for path in sorted(RELEASE_REPART.glob("*.conf")):
            with self.subTest(path=path.name):
                self.assertNotEqual(_partition(path).get("Label"), "_empty")


class LiveRepartTest(unittest.TestCase):
    def test_slot_b_definitions_match_the_installer_constants(self):
        root_b = _partition(LIVE_REPART / "16-root-b.conf")
        verity_b = _partition(LIVE_REPART / "17-root-b-verity.conf")
        self.assertEqual((root_b["Type"], root_b["Label"]), ("root", "_empty"))
        self.assertEqual(_bytes(root_b["SizeMinBytes"]), MODULE.SYSTEM_SLOT_BYTES)
        self.assertEqual(_bytes(root_b["SizeMaxBytes"]), MODULE.SYSTEM_SLOT_BYTES)
        self.assertEqual((verity_b["Type"], verity_b["Label"]), ("root-verity", "_empty"))
        self.assertEqual(_bytes(verity_b["SizeMinBytes"]), MODULE.SYSTEM_SLOT_VERITY_BYTES)
        self.assertEqual(_bytes(verity_b["SizeMaxBytes"]), MODULE.SYSTEM_SLOT_VERITY_BYTES)
        self.assertNotIn("Format", root_b)
        self.assertNotIn("CopyBlocks", root_b)

    def test_portable_gets_two_full_size_update_slots_and_the_var_floor(self):
        # The flashed A is minimized for life: B and C are the slots updates
        # alternate between (system_update.py _pick_target_pair).
        root_c = _partition(LIVE_REPART / "18-root-c.conf")
        verity_c = _partition(LIVE_REPART / "19-root-c-verity.conf")
        self.assertEqual((root_c["Type"], root_c["Label"]), ("root", "_empty"))
        self.assertEqual(_bytes(root_c["SizeMinBytes"]), MODULE.SYSTEM_SLOT_BYTES)
        self.assertEqual(_bytes(root_c["SizeMaxBytes"]), MODULE.SYSTEM_SLOT_BYTES)
        self.assertEqual((verity_c["Type"], verity_c["Label"]), ("root-verity", "_empty"))
        self.assertEqual(_bytes(verity_c["SizeMaxBytes"]), MODULE.SYSTEM_SLOT_VERITY_BYTES)
        var = _partition(LIVE_REPART / "20-var.conf")
        self.assertEqual(_bytes(var["SizeMinBytes"]), MODULE.COEXIST_MIN_VAR_BYTES)

    def test_root_a_is_matched_first_and_never_changed(self):
        # repart pairs existing partitions with same-type definitions in file
        # order: A and A-verity must meet a definition that changes nothing
        # (their PARTUUIDs are the roothash halves) before slot B's.
        names = sorted(p.name for p in LIVE_REPART.glob("*.conf"))
        self.assertLess(names.index("10-root.conf"), names.index("16-root-b.conf"))
        self.assertLess(names.index("15-root-verity.conf"), names.index("17-root-b-verity.conf"))
        self.assertLess(names.index("17-root-b-verity.conf"), names.index("18-root-c.conf"))
        for name, kind in (("10-root.conf", "root"), ("15-root-verity.conf", "root-verity")):
            self.assertEqual(_partition(LIVE_REPART / name), {"Type": kind})


class PortableSetupTest(unittest.TestCase):
    def test_creates_slot_b_only_when_the_medium_has_none(self):
        with mock.patch.object(MODULE, "live_disk_partitions", return_value={"rootB": None}):
            self.assertEqual(MODULE.portable_repart_partitions(), "root,root-verity,var")
        with mock.patch.object(MODULE, "live_disk_partitions", return_value={"rootB": {"path": "/dev/sda4"}}):
            self.assertEqual(MODULE.portable_repart_partitions(), "var")

    def test_a_drive_too_small_fails_plainly(self):
        failed = subprocess.CompletedProcess(args=[], returncode=1, stdout="",
                                             stderr="Can't fit requested partitions into available free space (2.6G), refusing.")
        with mock.patch.object(MODULE, "live_disk_partitions", return_value={"rootB": None}), \
                mock.patch.object(MODULE.subprocess, "run", return_value=failed) as run:
            with self.assertRaisesRegex(RuntimeError, "64 GB"):
                MODULE.prepare_portable_partitions()
        args = run.call_args.args[0]
        self.assertIn("--include-partitions=root,root-verity,var", args)
        self.assertIn("--definitions=/usr/lib/appmage/live-repart.d", args)


def _stick(size, *, slot_b=False):
    """A flashed 0.3 release stick of SIZE bytes, as lsblk --json --bytes reports it."""
    parts = [
        {"path": "/dev/sda1", "type": "part", "parttype": MODULE._ESP_PARTTYPE, "partlabel": "esp", "size": GIB},
        {"path": "/dev/sda2", "type": "part", "parttype": MODULE._ROOT_PARTTYPE, "partlabel": "AppMageOS_0.3.0", "size": 3277 * MIB},
        {"path": "/dev/sda3", "type": "part", "parttype": MODULE._ROOT_VERITY_PARTTYPE, "partlabel": "v", "size": 27 * MIB},
        {"path": "/dev/sda4", "type": "part", "parttype": MODULE._VAR_PARTTYPE, "partlabel": "var", "size": 100 * MIB},
    ]
    if slot_b:
        parts.append({"path": "/dev/sda5", "type": "part", "parttype": MODULE._ROOT_PARTTYPE, "partlabel": "_empty",
                      "size": MODULE.SYSTEM_SLOT_BYTES})
    return {"blockdevices": [{"path": "/dev/sda", "type": "disk", "size": size, "children": parts}]}


class PortableDriveSizeTest(unittest.TestCase):
    """2026-12-17 test VM e2e: a stick too small for portable setup was offered and planned, and
    only failed with PORTABLE_DRIVE_TOO_SMALL after the person confirmed. The size is now
    checked on step 1 (eligibility) and by CreatePortablePlan, before any confirmation."""

    def status(self, size, **kwargs):
        def command_json(args):
            if args[0] == "findmnt":
                return {"filesystems": [{"source": "/dev/sda4", "fstype": "btrfs"}]}
            return _stick(size, **kwargs)
        with mock.patch.object(MODULE, "is_live", return_value=True), \
                mock.patch.object(MODULE, "backing_disks", return_value={"/dev/sda"}), \
                mock.patch.object(MODULE, "command_json", side_effect=command_json), \
                mock.patch.object(MODULE.subprocess, "run",
                                  return_value=subprocess.CompletedProcess([], 0, "0\n", "")):
            return MODULE.portable_media_status()

    def test_the_need_follows_the_slot_constants(self):
        parts = _stick(0)["blockdevices"][0]["children"]
        need = MODULE.portable_required_bytes(parts)
        kept = GIB + 3277 * MIB + 27 * MIB
        self.assertEqual(need, kept + 2 * (MODULE.SYSTEM_SLOT_BYTES + MODULE.SYSTEM_SLOT_VERITY_BYTES)
                         + MODULE.COEXIST_MIN_VAR_BYTES + MODULE.COEXIST_FREE_SPACE_MARGIN_BYTES)
        # A medium that already has slot B (dev) only grows var.
        with_b = _stick(0, slot_b=True)["blockdevices"][0]["children"]
        self.assertEqual(MODULE.portable_required_bytes(with_b),
                         kept + MODULE.SYSTEM_SLOT_BYTES + MODULE.COEXIST_MIN_VAR_BYTES + MODULE.COEXIST_FREE_SPACE_MARGIN_BYTES)

    def test_a_too_small_stick_is_unavailable_on_step_one(self):
        for size in (32 * 1000**3, 40 * 1000**3):
            self.assertEqual(self.status(size), {"available": False, "reason": "drive-too-small", "device": "/dev/sda"})

    def test_sticks_sold_as_48_or_64_gb_are_offered(self):
        # A "64 GB" stick often holds a little less than 64e9 bytes; it must not be refused.
        for size in (48 * 1000**3, 61_872_793_600, 64 * 1000**3):
            self.assertTrue(self.status(size)["available"], size)

    def test_an_unknown_size_leaves_the_decision_to_repart(self):
        def command_json(args):
            if args[0] == "findmnt":
                return {"filesystems": [{"source": "/dev/sda4", "fstype": "btrfs"}]}
            raise RuntimeError("lsblk failed")
        with mock.patch.object(MODULE, "is_live", return_value=True), \
                mock.patch.object(MODULE, "backing_disks", return_value={"/dev/sda"}), \
                mock.patch.object(MODULE, "command_json", side_effect=command_json), \
                mock.patch.object(MODULE.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "0\n", "")):
            self.assertTrue(MODULE.portable_media_status()["available"])

    def test_the_plan_is_refused_before_any_confirmation(self):
        svc = MODULE.InstallerService.__new__(MODULE.InstallerService)
        svc.plans = {}
        with mock.patch.object(MODULE, "is_live", return_value=True), \
                mock.patch.object(MODULE, "portable_media_status",
                                  return_value={"available": False, "reason": "drive-too-small", "device": "/dev/sda"}), \
                mock.patch.object(MODULE, "validated_profile") as validated:
            with self.assertRaises(Exception) as refused:
                svc.CreatePortablePlan('{"username": "meera"}')
        self.assertTrue(str(refused.exception).startswith("PORTABLE_DRIVE_TOO_SMALL:"), str(refused.exception))
        self.assertIn("64 GB", str(refused.exception))
        validated.assert_not_called()
        self.assertEqual(svc.plans, {})


class EraseFromAMediumWithoutSlotBTest(unittest.TestCase):
    def test_erase_layout_still_creates_both_slots(self):
        live = {
            "disk": "/dev/sda",
            "esp": {"path": "/dev/sda1", "size": GIB, "partuuid": None, "partlabel": "esp", "fstype": "vfat"},
            "root": {"path": "/dev/sda2", "size": 3 * GIB, "partuuid": "a", "partlabel": "AppMageOS_0.3.0", "fstype": "erofs"},
            "rootVerity": {"path": "/dev/sda3", "size": 27 * MIB, "partuuid": "b", "partlabel": "v", "fstype": ""},
            "rootB": None, "rootBVerity": None,
            "var": {"path": "/dev/sda4", "size": 100 * MIB, "partuuid": "c", "partlabel": "var", "fstype": "btrfs"},
        }
        layout = MODULE.erase_layout(live)
        roles = {part["role"]: part for part in layout}
        self.assertEqual(roles["root-b"]["sizeBytes"], MODULE.SYSTEM_SLOT_BYTES)
        self.assertEqual(roles["root-b-verity"]["sizeBytes"], MODULE.SYSTEM_SLOT_VERITY_BYTES)
        self.assertIsNone(roles["root-b"]["partuuid"])
        self.assertNotIn("copyFrom", roles["root-b"])


if __name__ == "__main__":
    unittest.main()
