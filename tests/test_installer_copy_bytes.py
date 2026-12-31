"""What an install reads and writes (image-size-and-partition-layout.md §5.1).

An install copies the payload, never a 12 GiB slot: root A and its verity
tree are copied whole and densely (no conv=sparse), because a skipped zero
block keeps an old install's bytes and fails dm-verity; the FAT ESP is
copied only up to its last used cluster; new partitions are discarded first
where the drive supports it, and a kept var never is. Written before the
change; each test failed against the old code (conv=sparse on every copy,
the whole 1 GiB ESP read, no discard).
"""
import contextlib
import os
import shutil
import struct
import subprocess
import tempfile
import unittest
from unittest import mock

from tests.installer_test_support import load_installer

MODULE = load_installer("appmage_installerd_copy_bytes")
GIB = 1024**3
MIB = 1024**2


def _patched(*patches):
    stack = contextlib.ExitStack()
    for patch in patches:
        stack.enter_context(patch)
    return stack


def _done(stdout=""):
    return subprocess.CompletedProcess(args=[], returncode=0, stdout=stdout, stderr="")


def _fat32_image(path, total_sectors, last_cluster):
    """A minimal FAT32 volume: 512-byte sectors, 8 sectors per cluster, 32
    reserved sectors, two FATs. Clusters 2..last_cluster are allocated."""
    bps, spc, reserved, fats = 512, 8, 32, 2
    clusters_guess = total_sectors // spc
    fat_sectors = (clusters_guess * 4 + bps - 1) // bps
    boot = bytearray(512)
    boot[0:3] = b"\xeb\x58\x90"
    struct.pack_into("<HBHBHHBHHHII", boot, 11, bps, spc, reserved, fats, 0, 0, 0xF8, 0, 63, 255, 0, total_sectors)
    struct.pack_into("<I", boot, 36, fat_sectors)
    struct.pack_into("<I", boot, 44, 2)
    boot[510:512] = b"\x55\xaa"
    fat = bytearray(fat_sectors * bps)
    struct.pack_into("<II", fat, 0, 0x0FFFFFF8, 0x0FFFFFFF)
    for cluster in range(2, last_cluster + 1):
        struct.pack_into("<I", fat, cluster * 4, cluster + 1 if cluster < last_cluster else 0x0FFFFFFF)
    with open(path, "wb") as handle:
        handle.truncate(total_sectors * bps)
        handle.write(boot)
        for index in range(fats):
            handle.seek((reserved + index * fat_sectors) * bps)
            handle.write(fat)
    first_data = reserved + fats * fat_sectors
    return (first_data + (last_cluster - 1) * spc) * bps


class VfatUsedBytesTest(unittest.TestCase):
    def test_counts_only_up_to_the_last_used_cluster(self):
        with tempfile.TemporaryDirectory() as tmp:
            image = os.path.join(tmp, "esp.img")
            size = 1024 * MIB
            expected = _fat32_image(image, size // 512, last_cluster=40000)
            used = MODULE.vfat_used_bytes(image, size)
        self.assertEqual(used, expected)
        self.assertLess(used, 200 * MIB)

    def test_unreadable_or_foreign_superblock_copies_the_whole_partition(self):
        with tempfile.TemporaryDirectory() as tmp:
            image = os.path.join(tmp, "zero.img")
            with open(image, "wb") as handle:
                handle.truncate(64 * MIB)
            self.assertEqual(MODULE.vfat_used_bytes(image, 64 * MIB), 64 * MIB)
        self.assertEqual(MODULE.vfat_used_bytes("/nonexistent/esp", 5), 5)


class PartitionCopyTest(unittest.TestCase):
    def test_verity_sealed_root_and_hash_and_ext4_are_copied_densely(self):
        self.assertEqual(MODULE.partition_copy("/dev/x", 3 * GIB, "erofs"), (3 * GIB, False))
        self.assertEqual(MODULE.partition_copy("/dev/x", 30 * MIB, ""), (30 * MIB, False))
        self.assertEqual(MODULE.partition_copy("/dev/x", 6 * GIB, "ext4"), (6 * GIB, False))

    def test_btrfs_and_vfat_may_skip_zero_blocks(self):
        self.assertEqual(MODULE.partition_copy("/dev/x", 100 * MIB, "btrfs"), (100 * MIB, True))
        with mock.patch.object(MODULE, "vfat_used_bytes", return_value=160 * MIB):
            self.assertEqual(MODULE.partition_copy("/dev/x", GIB, "vfat"), (160 * MIB, True))


class DdArgumentsTest(unittest.TestCase):
    def _args(self, **kwargs):
        process = mock.Mock(stderr=iter([]))
        process.wait.return_value = 0
        with mock.patch.object(MODULE.subprocess, "Popen", return_value=process) as popen:
            MODULE.dd_with_progress("/dev/src", "/dev/dst", 100, mock.Mock(), "copy-root", **kwargs)
        return popen.call_args.args[0]

    def test_dense_by_default(self):
        args = self._args()
        self.assertIn("conv=fsync", args)
        self.assertFalse(any("sparse" in arg for arg in args))
        self.assertIn("count=100", args)

    def test_sparse_only_when_asked(self):
        self.assertIn("conv=fsync,sparse", self._args(sparse=True))


@unittest.skipUnless(shutil.which("dd"), "needs dd")
class RealDdOntoStaleTargetTest(unittest.TestCase):
    """The real dd, on files: an 8 MiB zero run inside the payload over a
    target that still holds an old system's bytes."""

    def test_payload_zero_blocks_overwrite_stale_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, target = os.path.join(tmp, "src"), os.path.join(tmp, "dst")
            payload = os.urandom(8 * MIB) + bytes(8 * MIB) + os.urandom(8 * MIB)
            with open(source, "wb") as handle:
                handle.write(payload)
            with open(target, "wb") as handle:
                handle.write(b"\xaa" * (40 * MIB))
            # notrunc keeps the file's tail like a partition; dd on a block
            # device never truncates.
            real_popen = subprocess.Popen

            def popen(args, **kwargs):
                args = [a.replace("conv=fsync", "conv=fsync,notrunc", 1) if a.startswith("conv=") else a for a in args]
                return real_popen(args, **kwargs)

            with mock.patch.object(MODULE.subprocess, "Popen", side_effect=popen):
                MODULE.dd_with_progress(source, target, len(payload), mock.Mock(), "copy-root")
            with open(target, "rb") as handle:
                written = handle.read()
        self.assertEqual(written[:len(payload)], payload, "a zero block of the payload kept stale bytes")
        self.assertEqual(written[len(payload):], b"\xaa" * (16 * MIB), "dd wrote past the payload")


class DiscardTest(unittest.TestCase):
    def test_discards_only_devices_that_support_it_and_never_fails(self):
        calls = []

        def run(args, **kwargs):
            calls.append(args)
            if args[0] == "lsblk":
                return _done("0\n" if args[-1] == "/dev/usb1" else str(2 * GIB) + "\n")
            return subprocess.CompletedProcess(args=args, returncode=1, stdout="", stderr="not supported")

        with mock.patch.object(MODULE.subprocess, "run", side_effect=run):
            MODULE.discard_new_partitions(["/dev/nvme0n1p2", None, "/dev/usb1"])
        discards = [c for c in calls if c[0] == "blkdiscard"]
        self.assertEqual(discards, [["blkdiscard", "-f", "/dev/nvme0n1p2"]])


def _live_release():
    return {
        "disk": "/dev/vda",
        "esp": {"path": "/dev/vda1", "size": GIB, "partuuid": None, "partlabel": "esp", "fstype": "vfat"},
        "root": {"path": "/dev/vda2", "size": 3 * GIB, "partuuid": None, "partlabel": "AppMageOS_0.3.0", "fstype": "erofs"},
        "rootVerity": {"path": "/dev/vda3", "size": 30 * MIB, "partuuid": None, "partlabel": "v", "fstype": ""},
        "rootB": {"path": "/dev/vda4", "size": 6 * GIB, "partuuid": None, "partlabel": "_empty", "fstype": ""},
        "rootBVerity": {"path": "/dev/vda5", "size": 64 * MIB, "partuuid": None, "partlabel": "_empty", "fstype": ""},
        "var": {"path": "/dev/vda6", "size": 100 * MIB, "partuuid": None, "partlabel": "var", "fstype": "btrfs"},
    }


class EraseCopyTest(unittest.TestCase):
    def test_erase_discards_new_partitions_then_copies_payload_densely(self):
        disk = {"stableId": "D", "path": "/dev/vdb", "eligible": True, "size": 100 * GIB}
        plan = {"target": {"stableId": "D", "path": "/dev/vdb"}, "profile": {"username": "u"}, "_password": "pw"}
        order = []

        def run(args, **kwargs):
            if args[0] == "mktemp":
                return _done("/run/appmage/var-mount.abc\n")
            return _done()

        with _patched(mock.patch.object(MODULE, "inventory", return_value=[disk]),
                mock.patch.object(MODULE, "erase_install_source_status", return_value={"ready": True}),
                mock.patch.object(MODULE, "live_disk_partitions", return_value=_live_release()),
                mock.patch.object(MODULE.os, "stat", return_value=mock.Mock(st_mode=0)),
                mock.patch.object(MODULE.stat, "S_ISBLK", return_value=True),
                mock.patch.object(MODULE, "vfat_used_bytes", return_value=170 * MIB),
                mock.patch.object(MODULE, "discard_new_partitions",
                                  side_effect=lambda devices: order.append(("discard", list(devices)))),
                mock.patch.object(MODULE, "dd_with_progress",
                                  side_effect=lambda *a, **k: order.append(("dd", a[0], a[2], k.get("sparse")))),
                mock.patch.object(MODULE, "reread_partition_table"), mock.patch.object(MODULE, "copy_wifi_credentials"),
                mock.patch.object(MODULE, "provision_first_person"), mock.patch.object(MODULE, "record_disk_protection"),
                mock.patch.object(MODULE, "register_installed_disk_boot_entry"),
                mock.patch.object(MODULE, "prune_removable_media_boot_entries"),
                mock.patch.object(MODULE, "source_disks", return_value=set()),
                mock.patch.object(MODULE.pathlib.Path, "mkdir"), mock.patch.object(MODULE.appmage_modes, "folder"), mock.patch.object(MODULE.pathlib.Path, "write_text"),
                mock.patch.object(MODULE.pathlib.Path, "rmdir"), mock.patch.object(MODULE.os, "chmod"),
                mock.patch.object(MODULE.os, "replace"), mock.patch.object(MODULE, "write_execution_progress"),
                mock.patch.object(MODULE.subprocess, "run", side_effect=run)):
            MODULE.execute_erase_install(plan)
        self.assertEqual(order[0], ("discard", [f"/dev/vdb{n}" for n in range(1, 7)]))
        self.assertEqual(order[1:], [
            ("dd", "/dev/vda1", 170 * MIB, True),   # ESP: used clusters only
            ("dd", "/dev/vda2", 3 * GIB, False),    # EROFS root: payload, dense
            ("dd", "/dev/vda3", 30 * MIB, False),   # verity tree: dense
            ("dd", "/dev/vda6", 100 * MIB, True),   # var btrfs
        ])
        total = sum(entry[2] for entry in order[1:])
        self.assertLess(total, 4 * GIB, "an erase install must not read or write a 12 GiB slot")


class ReinstallDiscardTest(unittest.TestCase):
    def test_retain_never_discards_the_kept_var(self):
        children = [
            {"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE, "partlabel": "EFI"},
            {"type": "part", "path": "/dev/vdb2", "parttype": MODULE._ROOT_PARTTYPE, "partlabel": "AppMageOS_0.2.0", "size": 100},
            {"type": "part", "path": "/dev/vdb3", "parttype": MODULE._VAR_PARTTYPE, "partlabel": "var", "size": 50},
            {"type": "part", "path": "/dev/vdb4", "parttype": MODULE._XBOOTLDR_PARTTYPE, "partlabel": "xbootldr", "size": GIB},
            {"type": "part", "path": "/dev/vdb5", "parttype": MODULE._ROOT_PARTTYPE, "partlabel": "_empty", "size": GIB},
        ]
        disk = {"stableId": "S", "path": "/dev/vdb", "children": children}
        existing = MODULE.find_existing_appmageos_partitions(children)
        plan = {
            "target": {"stableId": "S", "path": "/dev/vdb"}, "esp": {"partition": "/dev/vdb1"},
            "existingAppMageOsPartitions": existing, "reinstallMode": "retain", "profile": {"username": "u"},
            "changes": [{"action": "delete", "partitions": [existing["root-x86-64"], existing["xbootldr"], existing["root-b"]]},
                        {"action": "create", "type": "root", "sizeBytes": 100},
                        {"action": "create", "type": "root-b", "sizeBytes": GIB},
                        {"action": "create", "type": "xbootldr", "sizeBytes": GIB},
                        {"action": "retain", "type": "var", "partition": existing["var"]}],
        }
        discarded, copies = [], []

        def run(args, **kwargs):
            if args[0] == "mktemp":
                return _done("/run/appmage/reinstall-var-mount.abc\n")
            return _done()

        with _patched(mock.patch.object(MODULE, "inventory", return_value=[disk]),
                mock.patch.object(MODULE, "source_disks", return_value=set()),
                mock.patch.object(MODULE, "live_coexist_source",
                                  return_value={"rootPartition": "/dev/vda2", "rootBytes": 50, "espPartition": "/dev/vda1"}),
                mock.patch.object(MODULE, "discard_new_partitions", side_effect=lambda d: discarded.extend(x for x in d if x)),
                mock.patch.object(MODULE, "copy_wifi_credentials"), mock.patch.object(MODULE, "provision_first_person"), mock.patch.object(MODULE, "record_disk_protection"),
                mock.patch.object(MODULE, "merge_appmageos_into_esp"), mock.patch.object(MODULE, "dd_with_progress", side_effect=lambda *a, **k: copies.append(k)),
                mock.patch.object(MODULE, "current_appmageos_root_label", return_value="AppMageOS_0.3.0"),
                mock.patch.object(MODULE, "write_execution_progress"), mock.patch.object(MODULE, "reread_partition_table"),
                mock.patch.object(MODULE.subprocess, "run", side_effect=run),
                mock.patch("pathlib.Path.mkdir"), mock.patch.object(MODULE.appmage_modes, "folder"), mock.patch("pathlib.Path.write_text"),
                mock.patch("pathlib.Path.rmdir"), mock.patch.object(MODULE.os, "chmod"), mock.patch.object(MODULE.os, "replace")):
            MODULE.execute_reinstall_install(plan, "pw")
        self.assertNotIn("/dev/vdb3", discarded)
        self.assertEqual(sorted(discarded), ["/dev/vdb4", "/dev/vdb5", "/dev/vdb6"])
        # The root copy over the old install's blocks is dense.
        self.assertTrue(copies)
        self.assertFalse(any(k.get("sparse") for k in copies))


if __name__ == "__main__":
    unittest.main()
