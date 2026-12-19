"""The installer's recovery key can be saved to a USB drive.

Before, the live session's only file option saved the key into the in-memory
home, gone at restart. Now appmage-installerd, which holds the key with the
plan, writes it onto a removable drive other than the live medium and the
install target, reads it back and says which drive and file it went to. The
key never leaves the daemon except into that file, and is never logged.
"""
import json
import pathlib
import shutil
import subprocess
import tempfile
import time
import unittest
from unittest import mock

from tests.installer_test_support import load_installer

INSTALLER = load_installer("appmage_installerd_recovery_key_drive")
KEY = "cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv"


def disk(path, *, removable=True, transport="usb", children=(), reasons=()):
    return {"path": path, "size": 32 * 1024 ** 3, "model": "Stick", "removable": removable, "transport": transport,
            "ineligibleReasons": list(reasons), "children": list(children)}


def part(path, fstype="vfat", label="KEYS", mountpoints=(), ro=False):
    return {"type": "part", "path": path, "fstype": fstype, "label": label, "size": 1024 ** 3, "ro": ro, "mountpoints": list(mountpoints)}


class RecoveryKeyDrivesTest(unittest.TestCase):
    def test_only_writable_removable_drives_other_than_the_live_stick_and_the_target(self):
        disks = [
            disk("/dev/sda", children=[part("/dev/sda1", "vfat", "LIVE")]),           # the live medium
            disk("/dev/sdb", children=[part("/dev/sdb1"), part("/dev/sdb2", "swap")]),  # a key stick
            disk("/dev/sdc", children=[part("/dev/sdc1", "exfat", "", ro=True)]),       # read-only partition
            disk("/dev/nvme0n1", removable=False, transport="nvme", children=[part("/dev/nvme0n1p1", "ntfs")]),
            disk("/dev/sdd", children=[part("/dev/sdd1", "ext4", "BIG")]),              # the install target
            disk("/dev/sde", reasons=["read-only"], children=[part("/dev/sde1")]),
            disk("/dev/sdf", removable=False, transport="usb", children=[part("/dev/sdf1", "ntfs", "", ["/run/media/appmage/999/x"])]),
        ]
        found = INSTALLER.recovery_key_drives(disks, {"/dev/sda"}, "/dev/sdd")
        self.assertEqual([d["device"] for d in found], ["/dev/sdb1", "/dev/sdf1"])
        self.assertEqual(found[0]["name"], "KEYS")
        self.assertEqual(found[1]["name"], "Stick")
        self.assertEqual(found[1]["mountpoint"], "/run/media/appmage/999/x")


class RecoveryKitTest(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)

    def test_the_text_is_the_persons_lines_around_the_key(self):
        text = INSTALLER.recovery_kit_text(KEY, ["Recovery key", "Computer: meera-pc\x1b[2J"], ["Keep it safe"])
        self.assertEqual(text, f"Recovery key\nComputer: meera-pc[2J\n\n{KEY}\n\nKeep it safe\n")
        self.assertEqual(INSTALLER.recovery_kit_text(KEY, "not a list", None), f"\n{KEY}\n")

    def test_a_mounted_drive_gets_a_new_file_that_reads_back(self):
        drive = {"device": "/dev/sdb1", "mountpoint": str(self.dir)}
        (self.dir / "appmageos-recovery-key-pc.txt").write_text("an older key")
        name, released = INSTALLER.write_recovery_kit(drive, "appmageos-recovery-key-pc", f"{KEY}\n")
        self.assertEqual(name, "appmageos-recovery-key-pc-2.txt")
        self.assertTrue(released)
        self.assertEqual((self.dir / name).read_text(), f"{KEY}\n")
        self.assertEqual((self.dir / "appmageos-recovery-key-pc.txt").read_text(), "an older key", "never overwritten")

    def test_an_unmounted_drive_is_mounted_privately_and_released(self):
        mount_dir = self.dir / "mnt"
        calls, on_drive = [], {}

        def run(args, **kwargs):
            calls.append(list(args))
            if args[0] == "mktemp":
                mount_dir.mkdir()
                return subprocess.CompletedProcess(args, 0, f"{mount_dir}\n", "")
            if args[0] == "umount":  # the drive's files go with it
                for path in list(mount_dir.iterdir()):
                    on_drive[path.name] = path.read_text()
                    path.unlink()
            return subprocess.CompletedProcess(args, 0, b"", b"")

        with mock.patch.object(INSTALLER.subprocess, "run", side_effect=run):
            name, released = INSTALLER.write_recovery_kit({"device": "/dev/sdb1", "mountpoint": None}, "k", f"{KEY}\n")
        self.assertTrue(released)
        self.assertEqual(on_drive, {name: f"{KEY}\n"})
        self.assertEqual(calls[1], ["mount", "-o", "nodev,nosuid,noexec", "/dev/sdb1", str(mount_dir)])
        self.assertEqual(calls[-1], ["umount", str(mount_dir)])
        self.assertFalse(mount_dir.exists(), "the private mount point is removed")
        self.assertFalse(any(KEY in a for c in calls for a in c))

    def test_a_drive_that_cannot_be_mounted_or_kept_busy_says_so(self):
        mount_dir = self.dir / "mnt"

        def failing_mount(args, **kwargs):
            if args[0] == "mktemp":
                mount_dir.mkdir()
                return subprocess.CompletedProcess(args, 0, f"{mount_dir}\n", "")
            return subprocess.CompletedProcess(args, 32 if args[0] == "mount" else 0, b"", b"")

        with mock.patch.object(INSTALLER.subprocess, "run", side_effect=failing_mount), \
                self.assertRaises(INSTALLER.InstallerError) as raised:
            INSTALLER.write_recovery_kit({"device": "/dev/sdb1", "mountpoint": None}, "k", "x\n")
        self.assertEqual(raised.exception.code, "KEY_DRIVE_UNWRITABLE")
        self.assertFalse(mount_dir.exists())

        def busy(args, **kwargs):
            if args[0] == "mktemp":
                mount_dir.mkdir(exist_ok=True)
                return subprocess.CompletedProcess(args, 0, f"{mount_dir}\n", "")
            return subprocess.CompletedProcess(args, 1 if args[0] == "umount" else 0, b"", b"")

        with mock.patch.object(INSTALLER.subprocess, "run", side_effect=busy):
            _name, released = INSTALLER.write_recovery_kit({"device": "/dev/sdb1", "mountpoint": None}, "k", "x\n")
        self.assertFalse(released)

    def test_a_file_that_does_not_read_back_is_removed(self):
        drive = {"device": "/dev/sdb1", "mountpoint": str(self.dir)}
        with mock.patch.object(pathlib.Path, "read_bytes", return_value=b"garbled"), \
                self.assertRaises(INSTALLER.InstallerError) as raised:
            INSTALLER.write_recovery_kit(drive, "k", f"{KEY}\n")
        self.assertEqual(raised.exception.code, "KEY_DRIVE_VERIFY_FAILED")
        self.assertEqual(list(self.dir.iterdir()), [])


class SaveRecoveryKeyMethodTest(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        self.svc = INSTALLER.InstallerService.__new__(INSTALLER.InstallerService)
        self.svc.authorize = mock.Mock()
        self.svc.plans = {"p": {"expiresAt": int(time.time()) + 600, "_recoveryKey": KEY, "_password": "secret",
                                "profile": {"computerName": "meera-pc"}, "target": {"path": "/dev/sdd"}}}
        self.disks = [disk("/dev/sda", children=[part("/dev/sda1")]),
                      disk("/dev/sdb", children=[part("/dev/sdb1", mountpoints=[str(self.dir)])]),
                      disk("/dev/sdd", children=[part("/dev/sdd1")])]

    def call(self, method, *args):
        with mock.patch.object(INSTALLER, "inventory", return_value=self.disks), \
                mock.patch.object(INSTALLER, "source_disks", return_value={"/dev/sda"}), \
                mock.patch.object(INSTALLER.InstallerService, "require_available", return_value="live"):
            return json.loads(getattr(self.svc, method)(*args))

    def test_the_list_leaves_out_the_live_stick_and_the_target(self):
        self.assertEqual(self.call("ListRecoveryKeyDrives", "p"), [{"device": "/dev/sdb1", "name": "KEYS", "sizeBytes": 1024 ** 3}])

    def test_saving_writes_the_plans_own_key_and_says_where(self):
        lines = json.dumps({"before": ["AppMageOS recovery key", "Computer: meera-pc", "Saved on 2026-12-16"], "after": ["Keep it safe"]})
        with self.assertLogs("appmage-installerd", level="DEBUG") as logs:
            result = self.call("SaveRecoveryKey", "p", "/dev/sdb1", lines, ":1.5")
        self.assertEqual(result, {"saved": True, "drive": "KEYS", "fileName": "appmageos-recovery-key-meera-pc.txt", "released": True})
        self.svc.authorize.assert_called_once_with(":1.5")
        text = (self.dir / result["fileName"]).read_text()
        self.assertIn(f"\n\n{KEY}\n\n", text)
        self.assertIn("Computer: meera-pc", text)
        self.assertNotIn("secret", text)
        self.assertFalse(any(KEY in line for line in logs.output))

    def test_the_live_stick_the_target_or_an_unplugged_drive_is_refused(self):
        for device in ("/dev/sda1", "/dev/sdd1", "/dev/sdz1"):
            with self.subTest(device=device), self.assertRaises(Exception) as refused:
                self.call("SaveRecoveryKey", "p", device, "{}", ":1.5")
            self.assertTrue(str(refused.exception).startswith("KEY_DRIVE_GONE:"))
        self.assertEqual(list(self.dir.iterdir()), [])

    def test_an_expired_or_keyless_plan_has_nothing_to_save(self):
        self.svc.plans["old"] = {**self.svc.plans["p"], "expiresAt": 1}
        self.svc.plans["kept"] = {**self.svc.plans["p"], "_recoveryKey": None}
        for plan, code in (("old", "PLAN_EXPIRED"), ("kept", "NO_RECOVERY_KEY"), ("missing", "PLAN_EXPIRED")):
            with self.subTest(plan=plan), self.assertRaises(Exception) as refused:
                self.call("SaveRecoveryKey", plan, "/dev/sdb1", "{}", ":1.5")
            self.assertTrue(str(refused.exception).startswith(f"{code}:"))


class InstallerctlTest(unittest.TestCase):
    def test_the_lines_go_on_stdin_and_the_key_never_through_the_client(self):
        root = pathlib.Path(__file__).resolve().parents[1]
        ctl = (root / "mkosi.extra/usr/lib/appmage/appmage-installerctl").read_text()
        self.assertIn('api.SaveRecoveryKey(args[1], args[2], profile_from_stdin(), timeout=120)', ctl)
        self.assertIn('api.ListRecoveryKeyDrives(args[1], timeout=30)', ctl)


if __name__ == "__main__":
    unittest.main()
