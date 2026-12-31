"""Install-time system slot layout (image-size-and-partition-layout.md §5).

One installer constant sizes root A/B and their verity slots for every
install path. Erase install lays out its own GPT instead of cloning the
medium's partition table, so a minimized image root can land in a bigger
slot. Written before the change; each test failed against the old code.
"""
import json
import subprocess
import types
import unittest
from unittest import mock

from tests.installer_test_support import load_installer, other_systems_allow

MODULE = load_installer("appmage_installerd_slot_layout")
GIB = 1024**3
MIB = 1024**2
ROOT_UUID = "d37fe073-574a-c252-33e7-1bea625052ae"
HASH_UUID = "c9f48161-fce5-04fa-921e-a4987c152acf"
B_UUID = "11111111-2222-4333-8444-555555555555"
BV_UUID = "66666666-7777-4888-8999-aaaaaaaaaaaa"
VAR_UUID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff"


def setUpModule():
    other_systems_allow(MODULE)


class DBusException(Exception):
    def __init__(self, message, name=None):
        super().__init__(message)
        self.name = name


def _done(stdout=""):
    return subprocess.CompletedProcess(args=[], returncode=0, stdout=stdout, stderr="")


def _live_release():
    return {
        "disk": "/dev/vda",
        "esp": {"path": "/dev/vda1", "size": GIB, "partuuid": "esp-uuid", "partlabel": "esp", "fstype": "vfat"},
        "root": {"path": "/dev/vda2", "size": 3 * GIB, "partuuid": ROOT_UUID,
                 "partlabel": "AppMageOS_0.3.0-alpha.1", "fstype": "erofs"},
        "rootVerity": {"path": "/dev/vda3", "size": 30 * MIB, "partuuid": HASH_UUID,
                       "partlabel": "AppMageOS_0.3.0-alpha.1_verity", "fstype": ""},
        "rootB": {"path": "/dev/vda4", "size": 6 * GIB, "partuuid": B_UUID, "partlabel": "_empty", "fstype": ""},
        "rootBVerity": {"path": "/dev/vda5", "size": 64 * MIB, "partuuid": BV_UUID, "partlabel": "_empty", "fstype": ""},
        "var": {"path": "/dev/vda6", "size": 100 * MIB, "partuuid": VAR_UUID, "partlabel": "var", "fstype": "btrfs"},
    }


def _live_dev():
    live = _live_release()
    live["root"] = {"path": "/dev/vda2", "size": 6 * GIB, "partuuid": "deadbeef-a000-4000-a000-00000000000a",
                    "partlabel": "AppMageOS_0.3.0-alpha.1", "fstype": "ext4"}
    live["rootVerity"] = None
    live["rootBVerity"] = None
    live["rootB"] = {"path": "/dev/vda3", "size": 6 * GIB, "partuuid": "deadbeef-b000-4000-a000-00000000000b",
                     "partlabel": "_empty", "fstype": ""}
    live["var"] = {"path": "/dev/vda4", "size": 100 * MIB, "partuuid": VAR_UUID, "partlabel": "var", "fstype": "btrfs"}
    return live


class SlotConstantsTest(unittest.TestCase):
    def test_one_constant_for_the_system_slots(self):
        self.assertEqual(MODULE.SYSTEM_SLOT_BYTES, 10 * GIB)
        self.assertEqual(MODULE.SYSTEM_SLOT_VERITY_BYTES, 128 * MIB)

    def test_minimum_target_disk_is_40_gb(self):
        self.assertEqual(MODULE.MIN_TARGET_BYTES, 40 * 1000**3)

    def test_var_floor_leaves_room_for_the_homes(self):
        # System state (about 3 GiB) plus room for homes that share var's
        # space (disk-encryption-and-home-storage.md §5.5).
        self.assertEqual(MODULE.COEXIST_MIN_VAR_BYTES, 15 * GIB)

    def test_a_40_gb_erase_install_leaves_var_its_floor(self):
        # 12 GiB slots left a 40 GB disk only 11.75 GiB of var.
        layout = MODULE.erase_layout(_live_release())
        fixed = sum(part["sizeBytes"] for part in layout if part["sizeBytes"])
        var = MODULE.MIN_TARGET_BYTES - fixed - MODULE.COEXIST_FREE_SPACE_MARGIN_BYTES
        self.assertGreaterEqual(var, MODULE.COEXIST_MIN_VAR_BYTES)
        self.assertLessEqual(MODULE.erase_layout_required_bytes(layout), MODULE.MIN_TARGET_BYTES)

    def test_the_old_per_path_slot_constants_are_gone(self):
        self.assertFalse(hasattr(MODULE, "COEXIST_ROOT_B_BYTES"))
        self.assertFalse(hasattr(MODULE, "COEXIST_ROOT_B_VERITY_BYTES"))


class EraseLayoutTest(unittest.TestCase):
    def test_release_layout_uses_the_constants_and_keeps_partuuids(self):
        layout = MODULE.erase_layout(_live_release())
        self.assertEqual([p["role"] for p in layout],
                         ["esp", "root", "root-verity", "root-b", "root-b-verity", "var"])
        sizes = {p["role"]: p["sizeBytes"] for p in layout}
        self.assertEqual(sizes["esp"], GIB)
        self.assertEqual(sizes["root"], MODULE.SYSTEM_SLOT_BYTES)
        self.assertEqual(sizes["root-b"], MODULE.SYSTEM_SLOT_BYTES)
        self.assertEqual(sizes["root-verity"], MODULE.SYSTEM_SLOT_VERITY_BYTES)
        self.assertEqual(sizes["root-b-verity"], MODULE.SYSTEM_SLOT_VERITY_BYTES)
        self.assertIsNone(sizes["var"])  # rest of the disk
        by_role = {p["role"]: p for p in layout}
        self.assertEqual(by_role["root"]["partuuid"], ROOT_UUID)
        self.assertEqual(by_role["root-verity"]["partuuid"], HASH_UUID)
        self.assertIsNone(by_role["esp"]["partuuid"])  # fresh: a shared ESP PARTUUID let the stick boot again
        self.assertEqual(by_role["root-b"]["label"], "_empty")
        self.assertIsNone(by_role["root-b"].get("copyFrom"))
        self.assertEqual(by_role["root"]["copyFrom"], "/dev/vda2")

    def test_dev_layout_has_no_verity_slots(self):
        layout = MODULE.erase_layout(_live_dev())
        self.assertEqual([p["role"] for p in layout], ["esp", "root", "root-b", "var"])

    def test_refuses_a_payload_larger_than_the_slot(self):
        live = _live_release()
        live["root"]["size"] = MODULE.SYSTEM_SLOT_BYTES + 1
        with self.assertRaisesRegex(RuntimeError, "larger than"):
            MODULE.erase_layout(live)

    def test_refuses_a_verity_tree_larger_than_its_slot(self):
        live = _live_release()
        live["rootVerity"]["size"] = MODULE.SYSTEM_SLOT_VERITY_BYTES + 1
        with self.assertRaisesRegex(RuntimeError, "larger than"):
            MODULE.erase_layout(live)


class ExecuteEraseLayoutTest(unittest.TestCase):
    def _run(self, live, disk_size=100 * GIB):
        disk = {"stableId": "TEST-DISK", "path": "/dev/vdb", "eligible": True, "size": disk_size}
        plan = {"target": {"stableId": "TEST-DISK", "path": "/dev/vdb"},
                "profile": {"username": "e2euser"}, "_password": "pw"}
        mark = []

        def side(args, **kwargs):
            if args[0] == "mktemp":
                return _done("/run/appmage/var-mount.abc\n")
            if args[0] == "e2fsck":
                return subprocess.CompletedProcess(args=args, returncode=1, stdout="", stderr="")
            if args[0] == "/usr/lib/appmage/appmage-mark-installed":
                mark.append(args)
            return _done()

        with mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                mock.patch.object(MODULE, "erase_install_source_status",
                                  return_value={"ready": True, "device": "/dev/vda", "sizeBytes": 9 * GIB}), \
                mock.patch.object(MODULE, "live_disk_partitions", return_value=live), \
                mock.patch.object(MODULE.os, "stat", return_value=mock.Mock(st_mode=0)), \
                mock.patch.object(MODULE.stat, "S_ISBLK", return_value=True), \
                mock.patch.object(MODULE, "dd_with_progress") as dd, \
                mock.patch.object(MODULE, "reread_partition_table"), \
                mock.patch.object(MODULE, "copy_wifi_credentials"), \
                mock.patch.object(MODULE, "provision_first_person"), mock.patch.object(MODULE, "record_disk_protection"), \
                mock.patch.object(MODULE, "register_installed_disk_boot_entry"), \
                mock.patch.object(MODULE, "prune_removable_media_boot_entries"), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE.pathlib.Path, "mkdir"), mock.patch.object(MODULE.pathlib.Path, "write_text"), \
                mock.patch.object(MODULE.pathlib.Path, "rmdir"), mock.patch.object(MODULE.os, "chmod"), \
                mock.patch.object(MODULE.os, "replace"), mock.patch.object(MODULE, "write_execution_progress"), \
                mock.patch.object(MODULE.subprocess, "run", side_effect=side) as run:
            result = MODULE.execute_erase_install(plan)
        return result, run, dd, mark

    def test_release_erase_writes_its_own_gpt_with_constant_slots(self):
        result, run, dd, mark = self._run(_live_release())
        calls = [c.args[0] for c in run.call_args_list]
        self.assertIn(["sgdisk", "--zap-all", "/dev/vdb"], calls)
        create = next(c for c in calls if c[0] == "sgdisk" and any(a.startswith("-n") for a in c))
        for arg in (
            "-n1:0:+1024M", f"-t1:{MODULE._ESP_PARTTYPE}",
            "-n2:0:+10240M", f"-t2:{MODULE._ROOT_PARTTYPE}", "-c2:AppMageOS_0.3.0-alpha.1", f"-u2:{ROOT_UUID}",
            "-n3:0:+128M", f"-t3:{MODULE._ROOT_VERITY_PARTTYPE}", f"-u3:{HASH_UUID}",
            "-n4:0:+10240M", f"-t4:{MODULE._ROOT_PARTTYPE}", "-c4:_empty", f"-u4:{B_UUID}",
            "-n5:0:+128M", f"-t5:{MODULE._ROOT_VERITY_PARTTYPE}", "-c5:_empty", f"-u5:{BV_UUID}",
            "-n6:0:0", f"-t6:{MODULE._VAR_PARTTYPE}", "-c6:var", f"-u6:{VAR_UUID}",
        ):
            self.assertIn(arg, create)
        self.assertFalse(any(a.startswith("-u1:") for a in create))
        self.assertEqual(create[-1], "/dev/vdb")
        # Only ESP, root A, A-verity and var carry data; slot B stays empty.
        copied = [(c.args[0], c.args[1], c.args[2]) for c in dd.call_args_list]
        self.assertEqual(copied, [
            ("/dev/vda1", "/dev/vdb1", GIB),
            ("/dev/vda2", "/dev/vdb2", 3 * GIB),
            ("/dev/vda3", "/dev/vdb3", 30 * MIB),
            ("/dev/vda6", "/dev/vdb6", 100 * MIB),
        ])
        # No whole-disk clone and no repart run any more.
        self.assertFalse(any(c.args[0] == "/dev/vda" for c in dd.call_args_list))
        self.assertFalse(any(c[0] == "systemd-repart" for c in calls))
        self.assertFalse(any(c[0] == "resize2fs" for c in calls))  # EROFS is never resized
        self.assertIn(["mount", "-t", "btrfs", "/dev/vdb6", "/run/appmage/var-mount.abc"], calls)
        self.assertEqual(len(mark), 1)
        self.assertTrue(result["success"])

    def test_dev_erase_grows_the_ext4_root_into_the_slot(self):
        _, run, dd, _ = self._run(_live_dev())
        calls = [c.args[0] for c in run.call_args_list]
        create = next(c for c in calls if c[0] == "sgdisk" and any(a.startswith("-n") for a in c))
        self.assertIn("-n2:0:+10240M", create)
        self.assertIn("-u2:deadbeef-a000-4000-a000-00000000000a", create)
        self.assertIn("-n3:0:+10240M", create)
        self.assertIn("-u3:deadbeef-b000-4000-a000-00000000000b", create)
        self.assertIn("-n4:0:0", create)
        self.assertFalse(any(a.startswith("-n5") for a in create))
        self.assertIn(["resize2fs", "/dev/vdb2"], calls)

    def test_refuses_a_disk_that_cannot_hold_the_slots(self):
        with self.assertRaisesRegex(RuntimeError, "too small"):
            self._run(_live_release(), disk_size=20 * GIB)


class CreateErasePlanTest(unittest.TestCase):
    def test_plan_lists_the_installer_slots(self):
        svc = MODULE.InstallerService.__new__(MODULE.InstallerService)
        svc.plans = {}
        disk = {"stableId": "S", "path": "/dev/vdb", "eligible": True, "size": 100 * GIB, "model": "m", "serial": "s"}
        with mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                mock.patch.object(MODULE, "erase_install_source_status",
                                  return_value={"ready": True, "device": "/dev/vda", "sizeBytes": 9 * GIB}), \
                mock.patch.object(MODULE, "live_disk_partitions", return_value=_live_release()), \
                mock.patch.object(MODULE.InstallerService, "require_available", return_value="live"), \
                mock.patch.object(MODULE, "validated_profile", return_value=({"username": "alex"}, "pw")):
            plan = json.loads(svc.CreateErasePlan("S", "{}"))
        creates = {c["type"]: c["sizeBytes"] for c in plan["changes"] if c.get("action") == "create"}
        self.assertEqual(creates["root"], MODULE.SYSTEM_SLOT_BYTES)
        self.assertEqual(creates["root-b"], MODULE.SYSTEM_SLOT_BYTES)
        self.assertEqual(creates["root-verity"], MODULE.SYSTEM_SLOT_VERITY_BYTES)
        self.assertEqual(creates["root-b-verity"], MODULE.SYSTEM_SLOT_VERITY_BYTES)
        self.assertFalse(any(c.get("action") == "clone" for c in plan["changes"]))


VERITY_SOURCE = {
    "rootPartition": "/dev/vda2", "rootBytes": 3 * GIB, "espPartition": "/dev/vda1", "rootFstype": "erofs",
    "verity": {"verityBytes": 30 * MIB, "dataPartition": "/dev/vda2", "verityPartition": "/dev/vda3",
               "dataBytes": 3 * GIB, "dataUuid": ROOT_UUID, "hashUuid": HASH_UUID},
}


class CoexistSlotLayoutTest(unittest.TestCase):
    def _plan(self, use_bytes, source=VERITY_SOURCE):
        svc = MODULE.InstallerService.__new__(MODULE.InstallerService)
        svc.plans = {}
        disk = {"stableId": "S", "path": "/dev/vdb", "size": 200 * GIB, "model": "m", "serial": "s",
                "estimatedFreeBytes": 150 * GIB, "detectedOperatingSystems": [],
                "children": [{"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE}]}
        with mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "find_existing_esp", return_value="/dev/vdb1"), \
                mock.patch.object(MODULE, "live_coexist_source", return_value=source), \
                mock.patch.object(MODULE.InstallerService, "require_available", return_value="live"), \
                mock.patch.object(MODULE, "validated_profile", return_value=({"username": "alex"}, "pw")):
            return json.loads(svc.CreateCoexistPlan("S", json.dumps({"useFreeSpaceBytes": use_bytes, "shrink": None}), "{}"))

    def test_plan_uses_the_constants(self):
        plan = self._plan(60 * GIB)
        creates = {c["type"]: c["sizeBytes"] for c in plan["changes"] if c.get("action") == "create"}
        self.assertEqual(creates["root"], MODULE.SYSTEM_SLOT_BYTES)
        self.assertEqual(creates["root-verity"], MODULE.SYSTEM_SLOT_VERITY_BYTES)
        self.assertEqual(creates["root-b"], MODULE.SYSTEM_SLOT_BYTES)
        self.assertEqual(creates["root-b-verity"], MODULE.SYSTEM_SLOT_VERITY_BYTES)
        fixed = 2 * MODULE.SYSTEM_SLOT_BYTES + 2 * MODULE.SYSTEM_SLOT_VERITY_BYTES + MODULE.COEXIST_XBOOTLDR_BYTES
        self.assertEqual(creates["var"], 60 * GIB - fixed)

    def test_plan_refuses_space_that_cannot_hold_both_slots(self):
        stub = types.SimpleNamespace(exceptions=types.SimpleNamespace(DBusException=DBusException))
        with mock.patch.object(MODULE, "dbus", stub), self.assertRaises(DBusException) as caught:
            self._plan(20 * GIB)
        self.assertIn("Not enough space", str(caught.exception))

    def test_plan_refuses_space_without_the_var_floor(self):
        # 36 GiB holds both 10 GiB slots, verity and XBOOTLDR, but leaves var
        # under 15 GiB; the old 4 GiB floor accepted it.
        stub = types.SimpleNamespace(exceptions=types.SimpleNamespace(DBusException=DBusException))
        with mock.patch.object(MODULE, "dbus", stub), self.assertRaises(DBusException):
            self._plan(36 * GIB)
        plan = self._plan(37 * GIB)
        creates = {c["type"]: c["sizeBytes"] for c in plan["changes"] if c.get("action") == "create"}
        self.assertGreaterEqual(creates["var"], MODULE.COEXIST_MIN_VAR_BYTES)

    def test_execute_sizes_the_verity_slot_from_the_plan(self):
        disk = {"stableId": "S", "path": "/dev/vdb", "estimatedFreeBytes": 150 * GIB,
                "children": [{"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE}]}
        plan = {"target": {"stableId": "S", "path": "/dev/vdb"}, "esp": {"partition": "/dev/vdb1"},
                "profile": {"username": "alex"}, "changes": [
                    {"action": "create", "type": "root-verity", "sizeBytes": MODULE.SYSTEM_SLOT_VERITY_BYTES},
                    {"action": "create", "type": "root", "sizeBytes": MODULE.SYSTEM_SLOT_BYTES},
                    {"action": "create", "type": "root-b", "sizeBytes": MODULE.SYSTEM_SLOT_BYTES},
                    {"action": "create", "type": "root-b-verity", "sizeBytes": MODULE.SYSTEM_SLOT_VERITY_BYTES},
                    {"action": "create", "type": "var", "sizeBytes": 10 * GIB},
                    {"action": "create", "type": "xbootldr", "sizeBytes": GIB}]}
        with mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "live_coexist_source", return_value=VERITY_SOURCE), \
                mock.patch.object(MODULE, "copy_wifi_credentials"), mock.patch.object(MODULE, "provision_first_person"), mock.patch.object(MODULE, "record_disk_protection"), \
                mock.patch.object(MODULE, "merge_appmageos_into_esp", return_value={"systemdBootLoaderPath": None, "ukiNames": []}), \
                mock.patch.object(MODULE, "dd_with_progress"), \
                mock.patch.object(MODULE, "current_appmageos_root_label", return_value="AppMageOS_0.3.0-alpha.1"), \
                mock.patch.object(MODULE, "write_execution_progress"), mock.patch.object(MODULE, "reread_partition_table"), \
                mock.patch.object(MODULE.subprocess, "run",
                                  side_effect=lambda a, **k: _done("/run/appmage/x.abc\n") if a[0] == "mktemp" else _done()) as run, \
                mock.patch.object(MODULE, "ensure_var_subvolumes"), mock.patch.object(MODULE.pathlib.Path, "rmdir"):
            MODULE.execute_coexist_install(plan, "pw")
        create = next(c.args[0] for c in run.call_args_list if c.args[0][0] == "sgdisk" and any(a.startswith("-n") for a in c.args[0]))
        self.assertIn("-n2:0:+10240M", create)
        self.assertIn("-n3:0:+128M", create)
        self.assertIn("-n4:0:+10240M", create)
        self.assertIn("-n5:0:+128M", create)

    def test_dev_coexist_grows_the_ext4_root(self):
        source = {"rootPartition": "/dev/vda2", "rootBytes": 6 * GIB, "espPartition": "/dev/vda1", "rootFstype": "ext4"}
        disk = {"stableId": "S", "path": "/dev/vdb", "estimatedFreeBytes": 150 * GIB,
                "children": [{"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE}]}
        plan = {"target": {"stableId": "S", "path": "/dev/vdb"}, "esp": {"partition": "/dev/vdb1"},
                "profile": {"username": "alex"}, "changes": [
                    {"action": "create", "type": "root", "sizeBytes": MODULE.SYSTEM_SLOT_BYTES},
                    {"action": "create", "type": "root-b", "sizeBytes": MODULE.SYSTEM_SLOT_BYTES},
                    {"action": "create", "type": "var", "sizeBytes": 10 * GIB},
                    {"action": "create", "type": "xbootldr", "sizeBytes": GIB}]}

        def side(a, **k):
            if a[0] == "mktemp":
                return _done("/run/appmage/x.abc\n")
            return _done()

        with mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "live_coexist_source", return_value=source), \
                mock.patch.object(MODULE, "expected_root_partuuid", return_value=None), \
                mock.patch.object(MODULE, "copy_wifi_credentials"), mock.patch.object(MODULE, "provision_first_person"), mock.patch.object(MODULE, "record_disk_protection"), \
                mock.patch.object(MODULE, "merge_appmageos_into_esp", return_value={"systemdBootLoaderPath": None, "ukiNames": []}), \
                mock.patch.object(MODULE, "dd_with_progress"), \
                mock.patch.object(MODULE, "write_execution_progress"), mock.patch.object(MODULE, "reread_partition_table"), \
                mock.patch.object(MODULE.subprocess, "run", side_effect=side) as run, \
                mock.patch.object(MODULE, "ensure_var_subvolumes"), mock.patch.object(MODULE.pathlib.Path, "rmdir"):
            MODULE.execute_coexist_install(plan, "pw")
        self.assertIn(["resize2fs", "/dev/vdb2"], [c.args[0] for c in run.call_args_list])


class ReinstallSlotLayoutTest(unittest.TestCase):
    """A 0.2-sized coexist install: A 5.3 GiB, A-verity 44 MiB, B 6 GiB,
    B-verity 64 MiB, var 80 GiB, xbootldr 1 GiB."""

    def _disk(self):
        children = [
            {"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE, "partlabel": "EFI", "size": GIB},
            {"type": "part", "path": "/dev/vdb2", "parttype": MODULE._ROOT_PARTTYPE, "partlabel": "AppMageOS_0.2.0", "size": 5_661_839_360},
            {"type": "part", "path": "/dev/vdb3", "parttype": MODULE._ROOT_VERITY_PARTTYPE, "partlabel": "root-x86-64-verity", "size": 44 * MIB},
            {"type": "part", "path": "/dev/vdb4", "parttype": MODULE._ROOT_PARTTYPE, "partlabel": "_empty", "size": 6 * GIB},
            {"type": "part", "path": "/dev/vdb5", "parttype": MODULE._ROOT_VERITY_PARTTYPE, "partlabel": "_empty", "size": 64 * MIB},
            {"type": "part", "path": "/dev/vdb6", "parttype": MODULE._VAR_PARTTYPE, "partlabel": "var", "size": 80 * GIB},
            {"type": "part", "path": "/dev/vdb7", "parttype": MODULE._XBOOTLDR_PARTTYPE, "partlabel": "xbootldr", "size": GIB},
        ]
        return {"stableId": "S", "path": "/dev/vdb", "size": 200 * GIB, "model": "m", "serial": "s",
                "estimatedFreeBytes": 0, "children": children}

    def _plan(self, mode, disk=None):
        svc = MODULE.InstallerService.__new__(MODULE.InstallerService)
        svc.plans = {}
        with mock.patch.object(MODULE, "inventory", return_value=[disk or self._disk()]), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "find_existing_esp", return_value="/dev/vdb1"), \
                mock.patch.object(MODULE, "live_coexist_source", return_value=VERITY_SOURCE), \
                mock.patch.object(MODULE.InstallerService, "require_available", return_value="live"), \
                mock.patch.object(MODULE, "check_kept_account", return_value=({"userName": "alex"}, False) if mode == "retain" else (None, False)), \
                mock.patch.object(MODULE, "validated_profile", return_value=({"username": "alex"}, "a new password")):
            return json.loads(svc.CreateReinstallPlan("S", mode, "{}"))

    def test_reset_moves_an_old_install_to_the_constants(self):
        plan = self._plan("reset")
        creates = {c["type"]: c["sizeBytes"] for c in plan["changes"] if c.get("action") == "create"}
        self.assertEqual(creates["root"], MODULE.SYSTEM_SLOT_BYTES)
        self.assertEqual(creates["root-verity"], MODULE.SYSTEM_SLOT_VERITY_BYTES)
        self.assertEqual(creates["root-b"], MODULE.SYSTEM_SLOT_BYTES)
        self.assertEqual(creates["root-b-verity"], MODULE.SYSTEM_SLOT_VERITY_BYTES)
        deleted = 5_661_839_360 + 44 * MIB + 6 * GIB + 64 * MIB + 80 * GIB + GIB
        fixed = 2 * MODULE.SYSTEM_SLOT_BYTES + 2 * MODULE.SYSTEM_SLOT_VERITY_BYTES + GIB
        self.assertEqual(creates["var"], deleted - MODULE.COEXIST_FREE_SPACE_MARGIN_BYTES - fixed)
        self.assertEqual(plan["slotLayout"], "installer-constant")

    def test_retain_keeps_the_existing_slot_sizes(self):
        plan = self._plan("retain")
        creates = {c["type"]: c["sizeBytes"] for c in plan["changes"] if c.get("action") == "create"}
        self.assertEqual(creates["root"], 5_661_839_360)
        self.assertEqual(creates["root-b"], 6 * GIB)
        self.assertEqual(creates["root-b-verity"], 64 * MIB)
        self.assertEqual(plan["slotLayout"], "kept")

    def test_retain_keeps_a_pre_release_12_gib_layout(self):
        # 0.3 pre-release installs got 12 GiB / 256 MiB slots; a retain
        # reinstall keeps them (the update engine only needs payload <= slot).
        disk = self._disk()
        disk["children"][1]["size"] = 12 * GIB
        disk["children"][2]["size"] = 256 * MIB
        disk["children"][3]["size"] = 12 * GIB
        disk["children"][4]["size"] = 256 * MIB
        plan = self._plan("retain", disk)
        creates = {c["type"]: c["sizeBytes"] for c in plan["changes"] if c.get("action") == "create"}
        self.assertEqual(creates["root"], 12 * GIB)
        self.assertEqual(creates["root-b"], 12 * GIB)
        self.assertEqual(creates["root-b-verity"], 256 * MIB)
        self.assertEqual(plan["slotLayout"], "kept")

    def test_reset_that_cannot_fit_the_constants_keeps_the_sizes(self):
        disk = self._disk()
        # A var below the 15 GiB var minimum (so the constants cannot fit), but
        # big enough for the first encrypted home (home_sizing: 10 GiB with
        # 1.5 GiB of copied data).
        disk["children"][5]["size"] = 10 * GIB
        plan = self._plan("reset", disk)
        creates = {c["type"]: c["sizeBytes"] for c in plan["changes"] if c.get("action") == "create"}
        self.assertEqual(creates["root"], 5_661_839_360)
        self.assertEqual(plan["slotLayout"], "kept")

    def test_a_small_reset_var_is_planned_with_no_home_room_check(self):
        # §5.5: homes share var's space with no fixed size, so there
        # is no first-home room check at plan time any more (it refused a
        # plan when the copied live /var left no room for a LUKS home image).
        disk = self._disk()
        disk["children"][5]["size"] = 4 * GIB
        plan = self._plan("reset", disk)
        self.assertEqual(next(c for c in plan["changes"] if c.get("type") == "var")["sizeBytes"], 15 * GIB)
        self.assertFalse(hasattr(MODULE, "require_first_home_room"))
        self.assertFalse(hasattr(MODULE, "home_sizing"))


if __name__ == "__main__":
    unittest.main()
