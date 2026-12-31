"""Home folder limits (disk-encryption-and-home-storage.md §5.7): admin-only, off by default, on
btrfs simple quotas only. Root1 never turns full qgroups on and refuses a limit when they are on."""
from __future__ import annotations

import contextlib
import json
import pathlib
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from dbus_isolation import FakeDBusException, fake_dbus_module, isolate, restore  # noqa: E402

sys.modules.setdefault("dbus", fake_dbus_module())
from appmage_dbus_server import home_quota, users  # noqa: E402
from root1_call import Root, administrator  # noqa: E402

_patches = []
GIB = 1024 ** 3
UUID = "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"


def setUpModule():
    isolate(_patches)


def tearDownModule():
    restore(_patches)


def error_name(error):
    return getattr(error, "name", None) or error.get_dbus_name()


class FakeBtrfs:
    """findmnt and btrfs quota enable against a sysfs tree in a temp dir."""

    def __init__(self, test, *, fstype="btrfs", mode=None, enable_ok=True):
        temp = tempfile.TemporaryDirectory()
        test.addCleanup(temp.cleanup)
        self.sysfs = pathlib.Path(temp.name)
        self.fstype, self.enable_ok, self.calls = fstype, enable_ok, []
        if mode is not None:
            self.set_mode(mode)

    def set_mode(self, mode):
        qgroups = self.sysfs / UUID / "qgroups"
        qgroups.mkdir(parents=True, exist_ok=True)
        (qgroups / "mode").write_text(mode + "\n")

    def __call__(self, args, timeout):
        self.calls.append(list(args))
        if args[0] == "findmnt":
            return types.SimpleNamespace(returncode=0, stdout=f"{self.fstype} {UUID}\n", stderr="")
        if args[:3] == ["btrfs", "quota", "enable"]:
            if self.enable_ok:
                self.set_mode("squota" if "--simple" in args else "qgroup")
            return types.SimpleNamespace(returncode=0 if self.enable_ok else 1, stdout="", stderr="")
        if args[:3] == ["btrfs", "qgroup", "limit"]:
            return types.SimpleNamespace(returncode=0 if self.enable_ok else 1, stdout="", stderr="")
        raise AssertionError(args)


class HomeQuotaTests(unittest.TestCase):
    def test_mode_reads_sysfs(self):
        btrfs = FakeBtrfs(self)
        self.assertEqual(home_quota.mode(run=btrfs, sysfs=str(btrfs.sysfs)), "off")
        for value in ("squota", "qgroup"):
            btrfs.set_mode(value)
            self.assertEqual(home_quota.mode(run=btrfs, sysfs=str(btrfs.sysfs)), value)
        self.assertEqual(home_quota.mode(run=FakeBtrfs(self, fstype="ext4"), sysfs=str(btrfs.sysfs)), "off")

    def test_a_mode_that_cannot_be_read_is_not_called_off(self):
        btrfs = FakeBtrfs(self, mode="squota")
        file = btrfs.sysfs / UUID / "qgroups/mode"
        file.unlink()
        file.mkdir()   # reading it is an error, for root too
        silent = lambda args, timeout: types.SimpleNamespace(returncode=1, stdout="", stderr="")  # noqa: E731

        def hangs(args, timeout):
            raise subprocess.TimeoutExpired(args, timeout)
        for run in (btrfs, silent, hangs):
            with self.assertLogs(home_quota.LOG, "WARNING"):
                self.assertEqual(home_quota.mode(run=run, sysfs=str(btrfs.sysfs)), "unknown")
            with self.assertLogs(home_quota.LOG, "WARNING"), self.assertRaises(FakeDBusException) as refused:
                home_quota.ensure_simple("/var", run=run, sysfs=str(btrfs.sysfs))
            self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.HomeLimitsUnavailable")
        self.assertFalse(any(c[0] == "btrfs" for c in btrfs.calls))

    def test_quotas_off_are_turned_on_as_simple_quotas(self):
        btrfs = FakeBtrfs(self)
        self.assertEqual(home_quota.ensure_simple("/var", run=btrfs, sysfs=str(btrfs.sysfs)), "squota")
        self.assertIn(["btrfs", "quota", "enable", "--simple", "/var"], btrfs.calls)

    def test_already_simple_runs_nothing(self):
        btrfs = FakeBtrfs(self, mode="squota")
        home_quota.ensure_simple("/var", run=btrfs, sysfs=str(btrfs.sysfs))
        self.assertFalse(any(c[0] == "btrfs" for c in btrfs.calls))

    def test_full_qgroups_and_other_file_systems_are_refused(self):
        for btrfs in (FakeBtrfs(self, mode="qgroup"), FakeBtrfs(self, fstype="ext4"), FakeBtrfs(self, enable_ok=False)):
            with self.subTest(fstype=btrfs.fstype), self.assertRaises(FakeDBusException) as refused:
                home_quota.ensure_simple("/var", run=btrfs, sysfs=str(btrfs.sysfs))
            self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.HomeLimitsUnavailable")
            self.assertFalse(any(c[:4] == ["btrfs", "quota", "enable"] and "--simple" not in c for c in btrfs.calls),
                             "full qgroups are never turned on")


    def test_a_limit_is_set_and_taken_away_on_the_subvolume(self):
        btrfs = FakeBtrfs(self)
        home_quota.limit("/home/meera.homedir", 5 * GIB, run=btrfs)
        home_quota.limit("/home/meera.homedir", None, run=btrfs)
        self.assertEqual(btrfs.calls, [["btrfs", "qgroup", "limit", str(5 * GIB), "/home/meera.homedir"],
                                       ["btrfs", "qgroup", "limit", "none", "/home/meera.homedir"]])
        with self.assertRaises(FakeDBusException):
            home_quota.limit("/home/meera.homedir", None, run=FakeBtrfs(self, enable_ok=False))

    def test_a_file_system_that_does_not_answer_is_told_soon(self):
        waits = []

        def hangs(args, timeout):
            waits.append(timeout)
            raise subprocess.TimeoutExpired(args, timeout)
        with self.assertRaises(FakeDBusException) as refused:
            home_quota.limit("/home/meera.homedir", 5 * GIB, run=hangs)
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.HomeLimitsUnavailable")
        self.assertLessEqual(max(waits), 20, "Settings waits for the answer")


class SetHomeLimitTests(unittest.TestCase):
    def _ops(self, record=None):
        service = mock.Mock()
        service.sender_uid.return_value = 1000
        ops = users.UserOperations(service=service)
        ops.account_change = contextlib.nullcontext  # the lock: test_last_administrator.py
        self.calls = []

        def run(args, *, input_text=None, timeout=120, check=True):
            self.calls.append((list(args), input_text))
            return types.SimpleNamespace(returncode=0, stdout="", stderr="")
        self.quota, self.records = mock.Mock(), []
        patches = [mock.patch.object(ops, "update_record", side_effect=lambda name, new: self.records.append((name, new))),
                   mock.patch.object(ops, "run", side_effect=run),
                   mock.patch.object(ops, "existing_record",
                                     return_value=record if record is not None else {"userName": "meera", "storage": "subvolume"})]
        patches.append(mock.patch.object(ops, "inspect_record", side_effect=lambda name: dict(ops.existing_record(name))))
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        return ops, service

    def limit(self, ops, value, user="meera"):
        return ops.set_home_limit(user, json.dumps({"bytes": value}), ":1.5", quota=self.quota)

    def sizes(self):
        """The limits that btrfs got, and those that were written into the record."""
        return ([call.args for call in self.quota.limit.call_args_list], [new.get("diskSize") for _name, new in self.records])

    def test_admin_action_and_rounded_down_to_whole_gb(self):
        ops, service = self._ops()
        root = administrator()
        payload = json.dumps({"bytes": 20 * GIB + 12345})
        self.assertEqual(root.call("UsersSetHomeLimit", lambda *a: ops.set_home_limit(*a, quota=self.quota), "meera", payload),
                         {"diskSize": 20 * GIB})
        self.assertEqual(root.asked, [("org.appmage.users.home-limit", True)])
        self.quota.ensure_simple.assert_called_once_with("/var")
        home = pathlib.Path("/home/meera.homedir")
        self.assertEqual(self.sizes(), ([(home, 20 * GIB)], [20 * GIB]))
        self.assertEqual(self.calls, [], "homectl update wants the person's password: homed is not asked for a new size")

    def test_null_clears_the_limit(self):
        ops, _ = self._ops({"userName": "meera", "storage": "subvolume", "diskSize": 20 * GIB})
        self.assertEqual(self.limit(ops, None), {"diskSize": None})
        self.assertEqual(self.sizes(), ([(pathlib.Path("/home/meera.homedir"), None)], [None]))
        self.quota.ensure_simple.assert_not_called()

    def test_a_record_that_was_not_written_leaves_the_old_limit(self):
        ops, _ = self._ops({"userName": "meera", "storage": "subvolume", "diskSize": 20 * GIB})
        with mock.patch.object(ops, "update_record", side_effect=OSError("disk")), self.assertRaises(OSError):
            self.limit(ops, 30 * GIB)
        self.assertEqual([size for _home, size in self.sizes()[0]], [30 * GIB, 20 * GIB])

    def test_a_limit_that_may_have_been_set_after_all_is_taken_back(self):
        ops, _ = self._ops({"userName": "meera", "storage": "subvolume", "diskSize": 20 * GIB})
        self.quota.limit.side_effect = [home_quota.unavailable(), None]
        with self.assertRaises(FakeDBusException) as refused:
            self.limit(ops, 30 * GIB)
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.HomeLimitsUnavailable")
        self.assertEqual(([size for _home, size in self.sizes()[0]], self.sizes()[1]), ([30 * GIB, 20 * GIB], []))

    def test_without_quotas_a_limit_is_taken_out_of_the_record(self):
        ops, _ = self._ops({"userName": "meera", "storage": "subvolume", "diskSize": 20 * GIB})
        self.quota.OFF = self.quota.mode.return_value = home_quota.OFF
        self.quota.limit.side_effect = home_quota.unavailable()   # btrfs refuses it when quotas are off
        self.assertEqual(self.limit(ops, None), {"diskSize": None})
        self.assertEqual(self.sizes(), ([], [None]))

    def test_a_limit_that_may_still_count_is_not_only_taken_out_of_the_record(self):
        ops, _ = self._ops({"userName": "meera", "storage": "subvolume", "diskSize": 20 * GIB})
        self.quota.OFF, self.quota.mode.return_value = home_quota.OFF, home_quota.UNKNOWN
        self.quota.limit.side_effect = home_quota.unavailable()
        with self.assertRaises(FakeDBusException):
            self.limit(ops, None)
        self.assertEqual(self.sizes()[1], [], "the record still says what counts")

    def test_refused_without_authorization(self):
        ops, _ = self._ops()
        with self.assertRaises(FakeDBusException):
            Root(admin=False, window=True).call("UsersSetHomeLimit", ops.set_home_limit, "meera", json.dumps({"bytes": 20 * GIB}))
        with self.assertRaises(FakeDBusException):
            Root().call("UsersSetHomeLimit", ops.set_home_limit, "meera", json.dumps({"bytes": 20 * GIB}))
        self.assertEqual(self.calls, [])

    def test_bounds(self):
        ops, _ = self._ops()
        for bad in (0, GIB - 1, 64 * 1024 * GIB + 1, True, 2.5, "20G", -GIB):
            with self.subTest(bad=bad), self.assertRaises(FakeDBusException) as refused:
                self.limit(ops, bad)
            self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.InvalidArgument")
        self.assertEqual(self.sizes(), ([], []))

    def test_a_limit_below_what_the_person_already_uses_is_refused(self):
        record = {"userName": "meera", "storage": "subvolume", "status": {"machine": {"diskUsage": 30 * GIB}}}
        ops, _ = self._ops(record)
        with mock.patch.object(ops, "machine_id", return_value="machine"):
            with self.assertRaises(FakeDBusException) as refused:
                self.limit(ops, 29 * GIB)
            self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.HomeLimitBelowUse")
            record["status"]["machine"]["diskUsage"] = 30 * GIB + GIB // 2
            with self.assertRaises(FakeDBusException):  # it would become 30 GiB
                self.limit(ops, 30 * GIB + GIB * 9 // 10)
            record["status"]["machine"]["diskUsage"] = 30 * GIB
            self.assertEqual(self.sizes(), ([], []))
            self.assertEqual(self.limit(ops, 30 * GIB), {"diskSize": 30 * GIB})
            self.assertEqual(self.limit(ops, None), {"diskSize": None})

    def test_only_subvolume_homes(self):
        for storage in ("directory", "luks", None):
            with self.subTest(storage=storage):
                ops, _ = self._ops({"userName": "meera", "storage": storage})
                with self.assertRaises(FakeDBusException) as refused:
                    self.limit(ops, 20 * GIB)
                self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.HomeLimitsUnavailable")
                self.assertEqual(self.sizes(), ([], []))

    def test_full_qgroups_refuse_before_anything_changes(self):
        ops, _ = self._ops()
        self.quota.ensure_simple.side_effect = home_quota.unavailable()
        with self.assertRaises(FakeDBusException) as refused:
            self.limit(ops, 20 * GIB)
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.HomeLimitsUnavailable")
        self.assertEqual(self.sizes(), ([], []))

    def test_bad_username_is_refused(self):
        ops, _ = self._ops()
        with self.assertRaises(FakeDBusException):
            self.limit(ops, 20 * GIB, user="../root")


if __name__ == "__main__":
    unittest.main()
