"""A coexist target whose backup GPT header is not at the end of the disk (a disk
image or clone moved onto a larger disk -- Windows cloned onto a bigger SSD). The
plan counts free space to the end of the disk, so execute must move the backup
header there (sgdisk -e) before it creates anything; before this, sgdisk refused
"Could not create partition 6 ..." on the test VM e2e fixture (2026-12-17).
image-size-and-partition-layout.md §5.4."""
import json
import struct
import subprocess
import types
import unittest
from unittest import mock

from tests.installer_test_support import load_installer, other_systems_allow

MODULE = load_installer("appmage_installerd_gpt_backup")
GIB = 1024**3


def setUpModule():
    other_systems_allow(MODULE)


class DBusException(Exception):
    def __init__(self, message, name=None):
        super().__init__(message)
        self.name = name


def gpt_header(alternate_lba):
    header = bytearray(92)
    header[:8] = b"EFI PART"
    struct.pack_into("<Q", header, 24, 1)
    struct.pack_into("<Q", header, 32, alternate_lba)
    return bytes(header)


class GptBackupStateTest(unittest.TestCase):
    DISK = 64 * GIB  # 134217728 sectors of 512 bytes

    def test_backup_at_the_last_sector_is_ok(self):
        self.assertEqual(MODULE.gpt_backup_state_from_header(gpt_header(134217727), 512, self.DISK), "ok")

    def test_backup_of_a_40_gib_image_on_a_64_gib_disk_is_misplaced(self):
        # The test VM fixture: last usable sector 83886046, backup header at 83886079.
        self.assertEqual(MODULE.gpt_backup_state_from_header(gpt_header(83886079), 512, self.DISK), "misplaced")

    def test_table_of_a_larger_disk_is_beyond_the_end(self):
        self.assertEqual(MODULE.gpt_backup_state_from_header(gpt_header(200000000), 512, self.DISK), "beyond-end")

    def test_no_gpt_is_none(self):
        self.assertIsNone(MODULE.gpt_backup_state_from_header(b"\0" * 92, 512, self.DISK))
        self.assertIsNone(MODULE.gpt_backup_state("/nonexistent/disk"))


def coexist_disk(gpt_backup):
    return {"stableId": "S", "path": "/dev/vdb", "size": 64 * GIB, "model": "m", "serial": "s",
            "estimatedFreeBytes": 51 * GIB, "detectedOperatingSystems": [], "gptBackup": gpt_backup,
            "children": [{"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE}]}


SOURCE = {"rootPartition": "/dev/vda2", "rootBytes": 3 * GIB, "espPartition": "/dev/vda1"}


class CoexistPlanRelocatesBackupTest(unittest.TestCase):
    def plan(self, gpt_backup):
        svc = MODULE.InstallerService.__new__(MODULE.InstallerService)
        svc.plans = {}
        with mock.patch.object(MODULE, "inventory", return_value=[coexist_disk(gpt_backup)]), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "live_coexist_source", return_value=SOURCE), \
                mock.patch.object(MODULE.InstallerService, "require_available", return_value="live"), \
                mock.patch.object(MODULE, "validated_profile", return_value=({"username": "alex"}, "pw")):
            return json.loads(svc.CreateCoexistPlan("S", json.dumps({"useFreeSpaceBytes": 42 * GIB, "shrink": None}), "{}"))

    def test_misplaced_backup_is_the_first_change(self):
        self.assertEqual(self.plan("misplaced")["changes"][0], {"action": "relocate-backup-gpt"})

    def test_healthy_table_has_no_relocation(self):
        for state in ("ok", None):
            self.assertFalse(any(c["action"] == "relocate-backup-gpt" for c in self.plan(state)["changes"]))

    def test_table_of_a_larger_disk_is_refused(self):
        stub = types.SimpleNamespace(exceptions=types.SimpleNamespace(DBusException=DBusException))
        with mock.patch.object(MODULE, "dbus", stub), self.assertRaises(DBusException) as caught:
            self.plan("beyond-end")
        self.assertIn("PARTITION_TABLE_DAMAGED", str(caught.exception))


class CoexistExecuteRelocatesBackupTest(unittest.TestCase):
    CHANGES = [{"action": "create", "type": "root", "sizeBytes": 100},
               {"action": "create", "type": "root-b", "sizeBytes": GIB},
               {"action": "create", "type": "var", "sizeBytes": 20 * GIB},
               {"action": "create", "type": "xbootldr", "sizeBytes": GIB}]

    def run_plan(self, states, changes):
        """STATES: gptBackup of each successive inventory() call."""
        disks = iter([[coexist_disk(state)] for state in states])
        calls = []
        mktemp = subprocess.CompletedProcess(args=[], returncode=0, stdout="/run/appmage/x.abc\n", stderr="")

        def run(args, **kwargs):
            calls.append(list(args))
            return mktemp if args[0] == "mktemp" else subprocess.CompletedProcess(args, 0, b"", b"")
        plan = {"target": {"stableId": "S", "path": "/dev/vdb"}, "esp": {"partition": "/dev/vdb1"},
                "profile": {"username": "alex"}, "changes": changes}
        with mock.patch.object(MODULE, "inventory", side_effect=lambda: next(disks)), \
                mock.patch.object(MODULE, "gpt_backup_state", return_value="ok"), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "live_coexist_source", return_value={**SOURCE, "rootBytes": 50}), \
                mock.patch.object(MODULE, "copy_wifi_credentials"), \
                mock.patch.object(MODULE, "provision_first_person"), mock.patch.object(MODULE, "record_disk_protection"), \
                mock.patch.object(MODULE, "merge_appmageos_into_esp"), mock.patch.object(MODULE, "dd_with_progress"), \
                mock.patch.object(MODULE, "current_appmageos_root_label", return_value="AppMageOS_0.3.0"), \
                mock.patch.object(MODULE, "write_execution_progress"), mock.patch.object(MODULE, "clear_execution_progress"), \
                mock.patch.object(MODULE.subprocess, "run", side_effect=run), \
                mock.patch("pathlib.Path.mkdir"), mock.patch.object(MODULE.appmage_modes, "folder"), mock.patch("pathlib.Path.write_text"), \
                mock.patch("pathlib.Path.rmdir"), mock.patch.object(MODULE.os, "chmod"), mock.patch.object(MODULE.os, "replace"):
            MODULE.execute_coexist_install(plan, "pw")
        return calls

    def test_relocates_before_creating_any_partition(self):
        calls = self.run_plan(["misplaced", "ok"], [{"action": "relocate-backup-gpt"}] + self.CHANGES)
        sgdisk = [c for c in calls if c[0] == "sgdisk"]
        self.assertEqual(sgdisk[0], ["sgdisk", "-e", "/dev/vdb"])
        self.assertTrue(any(a.startswith("-n") for a in sgdisk[1]))
        # Only GPT headers move: the relocation call names no partition.
        self.assertFalse(any(a[:2] in ("-n", "-d", "-t", "-c", "-u") for a in sgdisk[0][1:]))

    def test_misplaced_backup_without_the_planned_relocation_is_refused(self):
        with self.assertRaisesRegex(MODULE.InstallerError, "partition table changed"):
            self.run_plan(["misplaced"], self.CHANGES)

    def test_healthy_table_is_not_rewritten(self):
        calls = self.run_plan(["ok"], [{"action": "relocate-backup-gpt"}] + self.CHANGES)
        self.assertNotIn(["sgdisk", "-e", "/dev/vdb"], calls)


if __name__ == "__main__":
    unittest.main()
