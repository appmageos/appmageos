"""The sizes offered for an installation next to Windows: each one can be planned and made, on drive images with the
layouts a fresh Windows 11 leaves. Nothing here touches a device."""
import json
import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock

from tests.installer_test_support import load_installer
from tests.test_installer_other_systems import needs, run

MODULE = load_installer("appmage_installerd_alongside_space")
MIB, GIB = 1024 ** 2, 1024 ** 3
SOURCE = {"rootBytes": 9 * GIB, "rootPartition": "/dev/vda2", "espPartition": "/dev/vda1", "verity": {"verityBytes": 100 * MIB}}
WINDOWS_TYPE, RECOVERY_TYPE = "0700", "2700"
# name: (drive, Windows, unallocated right behind Windows); the rest of the drive is unallocated behind the recovery partition.
LAYOUTS = {
    "all at the end": (256 * GIB, 215 * GIB, 0),
    "more at the end": (512 * GIB, 400 * GIB, 0),
    "nothing free": (256 * GIB, None, 0),
    "nothing free, small drive": (128 * GIB, None, 0),
    "too little at the end": (256 * GIB, 235 * GIB, 0),
    "behind Windows": (256 * GIB, 200 * GIB, 55 * GIB),
    "two pieces": (256 * GIB, 180 * GIB, 30 * GIB),
    "two pieces, each large enough": (500 * GIB, 300 * GIB, 60 * GIB),
}


@needs("sgdisk")
class AlongsideSpaceTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.image = pathlib.Path(folder.name) / "disk.img"
        self.files = 30 * GIB
        for target, name, value in ((MODULE, "logical_sector", lambda _path: 512), (MODULE, "source_disks", lambda: set()),
                                    (MODULE, "inventory", lambda: [self.disk]), (MODULE, "live_coexist_source", lambda: SOURCE),
                                    (MODULE, "refuse_unsafe_drive", lambda *_a, **_k: False),
                                    (MODULE.other_systems, "used_bytes", lambda _path, _fstype: self.files),
                                    (MODULE.InstallerService, "require_available", lambda _self: "live"),
                                    (MODULE.InstallerService, "require_drives_free", lambda _self: None),
                                    (MODULE.InstallerService, "carry_fields", lambda *_a: ({}, {})),
                                    (MODULE.InstallerService, "plan_key", lambda *_a, **_k: (None, {}, {})),
                                    (MODULE, "validated_profile", lambda *_a, **_k: ({"username": "alex"}, "pw"))):
            patch = mock.patch.object(target, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def windows(self, drive, size, behind):
        """EFI 100 MB, MSR 16 MB, C:, recovery 700 MB, as Windows Setup makes them."""
        size = size or drive - 818 * MIB
        with open(self.image, "wb") as disk:
            disk.truncate(drive)
        start = 117 + size // MIB + behind // MIB
        run("sgdisk", "-n1:1M:+100M", "-t1:ef00", "-n2:0:+16M", "-t2:0c01", f"-n3:117M:+{size // MIB}M", f"-t3:{WINDOWS_TYPE}",
            f"-n4:{start}M:+700M", f"-t4:{RECOVERY_TYPE}", self.image)
        table = MODULE.manual_partitions.read_table(str(self.image), 512)
        kinds = {1: ("vfat", MODULE._ESP_PARTTYPE), 2: (None, "e3c9e316-0b5c-4db8-817d-f92df00215ae"), 3: ("ntfs", "ebd0a0a2-b9e5-4433-87c0-68b6b72699c7"),
                 4: ("ntfs", "de94bba4-06d1-4d40-a16a-bfd50179d6ac")}
        children = [{"type": "part", "path": f"{self.image}{entry.number}", "size": (entry.last - entry.first + 1) * 512, "partuuid": str(entry.number),
                     "fstype": kinds[entry.number][0], "parttype": kinds[entry.number][1]} for entry in table.entries]
        self.disk = {"stableId": "S", "path": str(self.image), "size": drive, "model": "m", "serial": "s", "gptBackup": "ok", "children": children,
                     "detectedOperatingSystems": [{"name": "Windows 11", "partition": f"{self.image}3"}],
                     "estimatedFreeBytes": MODULE.estimate_free_bytes({"size": drive}, children)}

    def offer(self):
        answer = MODULE.alongside_answer("S")
        self.assertIsNone(answer["refused"])
        return json.loads(json.dumps(answer))["space"]

    def plan(self, choice, encrypted):
        service = MODULE.InstallerService.__new__(MODULE.InstallerService)
        service.plans = {}
        shrink = {"partition": f"{self.image}3", "toBytes": choice["toBytes"]} if choice["toBytes"] else None
        with mock.patch.object(service, "encryption_for", lambda *_a: {"enabled": encrypted}, create=True):
            service.CreateCoexistPlan("S", json.dumps({"useFreeSpaceBytes": choice["bytes"], "shrink": shrink}), "{}")
        return next(iter(service.plans.values()))["changes"]

    def make(self, changes, encrypted):
        """The partitions of the plan by sgdisk itself, which only pretends. A protected var is made last, by systemd-repart."""
        sizes = {change["type"]: change["sizeBytes"] // MIB for change in changes if change["action"] == "create"}
        shrink = next((change for change in changes if change["action"] == "shrink"), None)
        smaller = ["-a1", "-d3", f"-n3:{117 * 2048}:+{shrink['toBytes'] // 1024}K", "-a2048"] if shrink else []
        order = ["root", "root-verity", "root-b", "root-b-verity", *(["xbootldr", "var"] if encrypted else ["var", "xbootldr"])]
        run("sgdisk", "--pretend", *smaller, *(f"-n{number}:0:+{sizes[role]}M" for number, role in enumerate(order, 5)), self.image)

    def test_every_offered_size_can_be_planned_and_made(self):
        for name, layout in LAYOUTS.items():
            self.windows(*layout)
            space = self.offer()
            choices = space["choices"]
            self.assertGreater(len(choices), 1, name)
            self.assertEqual([one["bytes"] for one in choices], sorted(one["bytes"] for one in choices))
            self.assertLessEqual(choices[-1]["bytes"], space["roomBytes"])
            for encrypted in (False, True):
                for choice in choices:
                    with self.subTest(name, encrypted=encrypted, **choice):
                        changes = self.plan(choice, encrypted)
                        self.assertEqual(sum(c["sizeBytes"] for c in changes if c["action"] == "create"), choice["bytes"])
                        self.make(changes, encrypted)

    def test_windows_is_left_alone_as_long_as_one_piece_is_enough(self):
        self.windows(*LAYOUTS["all at the end"])
        choices = self.offer()["choices"]
        at_rest = [one["bytes"] for one in choices if one["toBytes"] is None]
        self.assertEqual(at_rest, [one["bytes"] for one in choices][:len(at_rest)])
        self.assertGreater(at_rest[-1], 40 * GIB)
        self.assertGreater(choices[-1]["bytes"], 100 * GIB)

    def test_a_size_in_two_pieces_that_the_sum_would_allow_is_not_offered_without_a_shrink(self):
        self.windows(*LAYOUTS["two pieces"])   # 30 GiB behind Windows, 45 GiB at the end
        choices = self.offer()["choices"]
        at_rest = [one["bytes"] for one in choices if one["toBytes"] is None]
        self.assertLess(at_rest[-1], self.disk["estimatedFreeBytes"] - 10 * GIB)

    def test_windows_keeps_its_files_and_some_room(self):
        self.files = 60 * GIB
        self.windows(*LAYOUTS["nothing free, small drive"])
        for one in self.offer()["choices"]:
            self.assertGreaterEqual(one["toBytes"], 65 * GIB)

    def test_no_size_at_all(self):
        self.files = 110 * GIB   # too little room: the card says how much
        self.windows(*LAYOUTS["nothing free, small drive"])
        space = self.offer()
        self.assertEqual((space["choices"], space["partition"]), ([], None))
        self.assertLess(space["roomBytes"], 37 * GIB)
        self.files = 235 * GIB   # enough, but nowhere in one piece
        self.windows(256 * GIB, 213 * GIB, 21 * GIB)
        self.assertEqual(MODULE.alongside_answer("S"), {"refused": "SPACE_IN_PIECES"})

    def test_a_gap_that_just_holds_the_smallest_size_is_offered(self):
        self.windows((818 + 35 * 1024 + 128 + 37890) * MIB, 35 * GIB, 128 * MIB)
        choices = self.offer()["choices"]
        self.assertEqual(choices, [{"bytes": 37 * GIB, "toBytes": None}])
        for encrypted in (False, True):
            self.make(self.plan(choices[0], encrypted), encrypted)

    def test_a_locked_windows_is_never_made_smaller(self):
        self.windows(*LAYOUTS["all at the end"])
        self.disk["children"][2]["fstype"] = "BitLocker"
        space = self.offer()
        self.assertIsNone(space["partition"])
        self.assertEqual({one["toBytes"] for one in space["choices"]}, {None})

    def test_a_large_drive_gives_a_list_that_stays_short(self):
        self.windows(8192 * GIB, None, 0)
        space = self.offer()
        self.assertLess(len(space["choices"]), 260)
        self.assertEqual(space["stepBytes"] % GIB, 0)
        self.assertGreater(space["choices"][-1]["bytes"], 8000 * GIB)

    def test_no_answer_when_the_installer_medium_can_not_be_read(self):
        self.windows(*LAYOUTS["all at the end"])
        with mock.patch.object(MODULE, "live_coexist_source", side_effect=RuntimeError("no EFI partition")):
            self.assertEqual(MODULE.alongside_answer("S"), {"refused": "SOURCE_NOT_READY"})


class UsedBytesTest(unittest.TestCase):
    @needs("mkfs.ntfs", "ntfsinfo", "mkfs.ext4", "dumpe2fs")
    def test_the_file_system_says_how_full_it_is(self):
        with tempfile.TemporaryDirectory() as folder:
            image = pathlib.Path(folder) / "volume"
            for fstype, command in (("ntfs", ["mkfs.ntfs", "-F", "-Q"]), ("ext4", ["mkfs.ext4", "-q", "-F"])):
                with open(image, "wb") as volume:
                    volume.truncate(200 * MIB)
                run(*command, image)
                self.assertTrue(0 < MODULE.other_systems.used_bytes(image, fstype) < 60 * MIB, fstype)

    def test_no_number_is_no_number(self):
        with mock.patch.object(MODULE.other_systems.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")):
            self.assertEqual([MODULE.other_systems.used_bytes("/dev/vdb3", kind) for kind in ("ntfs", "ext4", "btrfs")], [0, 0, 0])


if __name__ == "__main__":
    unittest.main()
