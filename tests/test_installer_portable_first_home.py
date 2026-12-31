""""Keep using this USB drive": the first person's home is made on the drive.

Live failure (a USB install test, 2026-12-16): systemd-repart grew the var partition to 20 GB but
its btrfs stayed at the flashed 117 MiB, and the home was created through the live session's
homed, sized against the live /home (a 2 GB RAM tmpfs): first_home_size -> None, userctl exit 6,
"appmage-userctl create failed (exit 6): ... no-space" as the failure detail.

The portable path now does what every disk install does (provision_first_person on the target
/var, the installer's own homed), on the drive's var file system right after it is grown, before
anything in the live session changes. The flush that follows keeps what was made there, and the
drive is marked installed only after a complete flush. Written before the fix; every test here
fails on the old apply_portable_profile.

disk-encryption-and-home-storage.md §5.5, D1: the home is a plain subvolume in the
drive's shared var space, with no size of its own, no room check and no recovery key; a portable
drive is never encrypted.
"""
import collections
import json
import pathlib
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

from tests.test_install_time_home import INSTALLER, PASSWORD, PROFILE, REAL_RUN, SUFFIX, USERCTL, FakeTarget, fake_crypt, _var_as_is


def setUpModule():
    # The home and the drive are under test here, not mounts (see _var_as_is).
    patcher = mock.patch.object(INSTALLER, "var_in_host_namespace", _var_as_is)
    patcher.start()
    unittest.addModuleCleanup(patcher.stop)

GIB = 1024 ** 3
MIB = 1024 ** 2
Usage = collections.namedtuple("Usage", "total used free")


class StopHere(Exception):
    """Raised by a fake command to end a run at a chosen point."""


class PortableDrive(FakeTarget):
    """FakeTarget (the installer homed, userctl) plus what portable setup runs around
    it. `fs_bytes` is the drive var file system's size until `btrfs filesystem resize max` grows
    it to `partition_bytes`. `stop_at` names a command that raises StopHere."""

    def __init__(self, var, *, fs_bytes=117 * MIB, partition_bytes=20 * GIB, stop_at=None, userctl_rc=None, **kwargs):
        super().__init__(var, **kwargs)
        self.fs_bytes, self.partition_bytes = fs_bytes, partition_bytes
        self.stop_at, self.userctl_rc = stop_at, userctl_rc
        self.order = []

    def usage(self, path):
        assert pathlib.Path(path) == self.var, f"sized against {path}, not the drive's var"
        return Usage(self.fs_bytes, 20 * MIB, self.fs_bytes - 20 * MIB)

    def __call__(self, args, **kwargs):
        args = [str(a) for a in args]
        self.order.append(args[0] if args[0] != "btrfs" else " ".join(args[:4]))
        if self.stop_at and args[0] == self.stop_at:
            raise StopHere(args[0])
        if args[:4] == ["btrfs", "filesystem", "resize", "max"]:
            assert args[4] == str(self.var)
            self.fs_bytes = self.partition_bytes
            return subprocess.CompletedProcess(args, 0, "", "")
        if args[:2] == ["sync", "-f"]:
            return subprocess.CompletedProcess(args, 0, "", "")
        if args[0] == INSTALLER.MARK_INSTALLED or (args[0] == "systemctl" and "disable" in args[1:3]):
            self.calls.append((args, kwargs.get("input"), kwargs.get("env")))
            return subprocess.CompletedProcess(args, 0, "", "")
        if args[0] == USERCTL and self.userctl_rc is not None:
            self.calls.append((args, kwargs.get("input"), kwargs.get("env")))
            return subprocess.CompletedProcess(args, self.userctl_rc, "", "appmage-userctl create failed: no-space\n")
        return super().__call__(args, **kwargs)


class PortableFirstHomeBase(unittest.TestCase):
    def setUp(self):
        self.var = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.var, ignore_errors=True)

    def portable(self, drive, plan=None, **patches):
        plan = plan or {"profile": {**PROFILE}, "_recoveryKey": None}

        def subvolumes(var):
            for relative in ("home", "lib/appmage", "cache"):
                (pathlib.Path(var) / relative).mkdir(parents=True, exist_ok=True)

        patchers = [
            mock.patch.object(INSTALLER, "LIVE_VAR_BACKING", self.var),
            mock.patch.object(INSTALLER, "is_live", return_value=True),
            mock.patch.object(INSTALLER, "prepare_portable_partitions"),
            mock.patch.object(INSTALLER, "write_execution_progress"),
            mock.patch.object(INSTALLER, "var_flush_bytes", return_value=0),
            mock.patch.object(INSTALLER, "mount_source", side_effect=str),
            mock.patch.object(INSTALLER, "ensure_var_subvolumes", side_effect=subvolumes),
            mock.patch.object(INSTALLER.os.path, "ismount", side_effect=lambda p: pathlib.Path(p) == self.var),
            mock.patch.object(INSTALLER.shutil, "disk_usage", side_effect=drive.usage),
            mock.patch.object(INSTALLER.subprocess, "run", side_effect=drive),
            mock.patch.object(INSTALLER, "_crypt_matches", side_effect=fake_crypt),
            mock.patch.object(INSTALLER.time, "sleep"),
            mock.patch.object(INSTALLER, "LOG"),
        ] + [mock.patch.object(INSTALLER, name, value) for name, value in patches.items()]
        for patcher in patchers:
            patcher.start()
        try:
            return INSTALLER.apply_portable_profile(plan, PASSWORD)
        finally:
            for patcher in reversed(patchers):
                patcher.stop()


class TheHomeIsMadeOnTheGrownDrive(PortableFirstHomeBase):
    def test_the_var_file_system_is_grown_before_the_home_is_sized_and_made_on_it(self):
        drive = PortableDrive(self.var, stop_at="hostnamectl")
        with self.assertRaises(StopHere):
            self.portable(drive)
        self.assertLess(drive.order.index("btrfs filesystem resize max"), drive.order.index(USERCTL))
        (args, _stdin, env), = drive.creates()
        # Target mode on the drive's var, through the installer's own homed: never the live
        # session's homed, whose /home is RAM.
        self.assertEqual(env.get("APPMAGE_HOME_TARGET_VAR"), str(self.var))
        self.assertEqual(env.get("SYSTEMD_HOME_DEBUG_SUFFIX"), SUFFIX)
        self.assertTrue((self.var / "home/meera.homedir").is_dir())
        payload = json.loads(drive.creates()[0][1])
        self.assertEqual(payload["storage"], "subvolume")
        self.assertNotIn("recoveryKey", payload)
        self.assertNotIn("diskSize", payload)
        checkpoint = json.loads((self.var / "lib/appmage/provisioning/firstboot-provision.json").read_text())
        self.assertEqual(checkpoint["installHome"]["state"], "created")

    def test_a_small_drive_gets_its_home_with_no_room_check(self):
        # The home shares the drive's var space (§5.5): no first-home size, so no plan-time or
        # execute-time room check (the old one refused a 6 GiB var).
        drive = PortableDrive(self.var, partition_bytes=6 * GIB, stop_at="hostnamectl")
        with self.assertRaises(StopHere):
            self.portable(drive)
        self.assertEqual(len(drive.creates()), 1)
        for gone in ("require_portable_home_room", "live_var_used_bytes", "first_home_room_problem"):
            self.assertFalse(hasattr(INSTALLER, gone), gone)

    def test_a_failed_account_leaves_the_live_session_as_it_was(self):
        drive = PortableDrive(self.var, attempts=("fail", "fail"))
        with self.assertRaises(INSTALLER.InstallerError) as raised:
            self.portable(drive, persist_live_settings=mock.Mock(side_effect=AssertionError("live changed")))
        self.assertEqual(raised.exception.code, "ACCOUNT_CREATE_FAILED")
        for command in ("hostnamectl", "usermod", "rsync", INSTALLER.MARK_INSTALLED):
            self.assertNotIn(command, drive.order)
        self.assertFalse((self.var / "home/meera.homedir").exists(), "the failed attempt is cleaned up")

    def test_a_retry_from_the_same_drive_resumes_the_home_it_already_made(self):
        first = PortableDrive(self.var, stop_at="hostnamectl")
        with self.assertRaises(StopHere):
            self.portable(first)
        second = PortableDrive(self.var, fs_bytes=20 * GIB, stop_at="hostnamectl")
        with self.assertRaises(StopHere):
            self.portable(second)
        self.assertIn("btrfs filesystem resize max", second.order, "the resize is repeated, harmlessly")
        self.assertEqual(second.creates(), [], "the verified home is resumed, never created again")

    def test_the_carried_account_reaches_the_home_on_stdin_only(self):
        token = "SYNTHETIC-refresh-token-0123456789abcdef"
        account = INSTALLER.carried_account(json.dumps({"appmageAccount": {
            "email": "person@example.invalid", "name": "Test", "portalUrl": "https://portal.example.invalid",
            "refreshToken": token}}))
        drive = PortableDrive(self.var, stop_at="hostnamectl")
        with self.assertRaises(StopHere):
            self.portable(drive, plan={"profile": {**PROFILE}, "_recoveryKey": None, "_account": account})
        (_args, stdin, _env), = drive.creates()
        self.assertEqual(json.loads(stdin)["appmageAccount"]["refreshToken"], token)
        for args, _stdin, env in drive.calls:
            self.assertFalse(any(token in a for a in args))
            self.assertFalse(any(token in str(v) for v in (env or {}).values()))


class TheDriveIsMarkedInstalledLast(PortableFirstHomeBase):
    def finish(self, flush):
        drive = PortableDrive(self.var)
        self.portable(drive, persist_live_settings=mock.Mock(), commit_var_to_disk=flush)
        return drive

    def test_the_drive_is_marked_installed_only_after_a_complete_flush(self):
        def flush(prepare=None, keep=()):
            self.assertIn("home/meera.homedir", keep)
            self.assertIn("lib/systemd/home", keep)
            self.assertIn("lib/appmage/provisioning/firstboot-provision.json", keep)
            return self.var
        drive = self.finish(flush)
        marks = [args for args, *_ in drive.calls if args[0] == INSTALLER.MARK_INSTALLED]
        self.assertEqual(marks[0], [INSTALLER.MARK_INSTALLED, str(self.var)])

    def test_a_failed_flush_leaves_a_drive_that_still_starts_live(self):
        flush = mock.Mock(side_effect=INSTALLER.InstallerError("PORTABLE_STORAGE_FAILED", "rsync exit 23"))
        drive = PortableDrive(self.var)
        with self.assertRaises(INSTALLER.InstallerError) as raised:
            self.portable(drive, persist_live_settings=mock.Mock(), commit_var_to_disk=flush)
        self.assertEqual(raised.exception.code, "PORTABLE_STORAGE_FAILED")
        self.assertNotIn(INSTALLER.MARK_INSTALLED, drive.order)


class TheFlushKeepsTheHome(unittest.TestCase):
    """commit_var_to_disk with a real rsync from a stand-in live /var to a stand-in drive var."""

    def setUp(self):
        if shutil.which("rsync") is None:
            self.skipTest("rsync is not installed")
        self.live = pathlib.Path(tempfile.mkdtemp())
        self.drive = pathlib.Path(tempfile.mkdtemp())
        for path in (self.live, self.drive):
            self.addCleanup(shutil.rmtree, path, ignore_errors=True)

    def flush(self, rc=None):
        def run(args, **kwargs):
            args = [str(a) for a in args]
            if args[0] == "rsync":
                if rc is not None:
                    return subprocess.CompletedProcess(args, rc, "", "rsync: some files could not be transferred")
                return REAL_RUN([*args[:-2], f"{self.live}/", f"{self.drive}/"], **kwargs)
            return subprocess.CompletedProcess(args, 0, "", "")

        with mock.patch.object(INSTALLER, "LIVE_VAR_BACKING", self.drive), \
                mock.patch.object(INSTALLER.os.path, "ismount", return_value=True), \
                mock.patch.object(INSTALLER.subprocess, "run", side_effect=run):
            return INSTALLER.commit_var_to_disk(keep=INSTALLER.portable_flush_keep("meera"))

    def test_what_only_the_drive_holds_survives_the_flush_with_delete(self):
        for relative, data in (("home/meera.homedir/notes.txt", b"mine"), ("lib/systemd/home/meera.identity", b"{}"),
                               ("lib/systemd/home/local.private", b"drive key"),
                               ("lib/appmage/provisioning/firstboot-provision.json", b"{}"),
                               ("lib/old-state", b"gone")):
            (self.drive / relative).parent.mkdir(parents=True, exist_ok=True)
            (self.drive / relative).write_bytes(data)
        for relative, data in (("home/appmage/notes.txt", b"live"), ("lib/systemd/home/local.private", b"live key"),
                               ("lib/appmage/provisioning/portable-usb-mode", b"")):
            (self.live / relative).parent.mkdir(parents=True, exist_ok=True)
            (self.live / relative).write_bytes(data)
        self.flush()
        self.assertEqual((self.drive / "home/meera.homedir/notes.txt").read_bytes(), b"mine")
        self.assertEqual((self.drive / "lib/systemd/home/local.private").read_bytes(), b"drive key")
        self.assertTrue((self.drive / "lib/systemd/home/meera.identity").exists())
        self.assertTrue((self.drive / "lib/appmage/provisioning/firstboot-provision.json").exists())
        self.assertTrue((self.drive / "lib/appmage/provisioning/portable-usb-mode").exists())
        self.assertEqual((self.drive / "home/appmage/notes.txt").read_bytes(), b"live")
        self.assertFalse((self.drive / "lib/old-state").exists(), "everything else still mirrors the live /var")

    def test_an_incomplete_flush_fails_instead_of_being_ignored(self):
        with self.assertRaises(INSTALLER.InstallerError) as raised:
            self.flush(rc=23)
        self.assertEqual(raised.exception.code, "PORTABLE_STORAGE_FAILED")
        self.assertEqual(self.flush(rc=24), self.drive, "vanished source files are not a failure")


if __name__ == "__main__":
    unittest.main()
