"""Home folder limits (disk-encryption-and-home-storage.md §5.7): admin-only, off by default, on
btrfs simple quotas only. Root1 never turns full qgroups on and refuses a limit when they are on."""
from __future__ import annotations

import json
import pathlib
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
        raise AssertionError(args)


class HomeQuotaTests(unittest.TestCase):
    def test_mode_reads_sysfs(self):
        btrfs = FakeBtrfs(self)
        self.assertEqual(home_quota.mode(run=btrfs, sysfs=str(btrfs.sysfs)), "off")
        for value in ("squota", "qgroup"):
            btrfs.set_mode(value)
            self.assertEqual(home_quota.mode(run=btrfs, sysfs=str(btrfs.sysfs)), value)
        self.assertEqual(home_quota.mode(run=FakeBtrfs(self, fstype="ext4"), sysfs=str(btrfs.sysfs)), "off")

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


class SetHomeLimitTests(unittest.TestCase):
    def _ops(self, record=None):
        service = mock.Mock()
        service.sender_uid.return_value = 1000
        ops = users.UserOperations(service=service)
        self.calls = []

        def run(args, *, input_text=None, timeout=120, check=True):
            self.calls.append((list(args), input_text))
            return types.SimpleNamespace(returncode=0, stdout="", stderr="")
        self.quota = mock.Mock()
        patches = [mock.patch.object(ops, "run", side_effect=run),
                   mock.patch.object(ops, "existing_record",
                                     return_value=record if record is not None else {"userName": "meera", "storage": "subvolume"})]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        return ops, service

    def limit(self, ops, value, user="meera"):
        return ops.set_home_limit(user, json.dumps({"bytes": value}), ":1.5", quota=self.quota)

    def homectl(self):
        return [args for args, _ in self.calls if args[0] == "homectl"]

    def test_admin_action_and_rounded_down_to_whole_gb(self):
        ops, service = self._ops()
        root = administrator()
        payload = json.dumps({"bytes": 20 * GIB + 12345})
        self.assertEqual(root.call("UsersSetHomeLimit", lambda *a: ops.set_home_limit(*a, quota=self.quota), "meera", payload),
                         {"diskSize": 20 * GIB})
        self.assertEqual(root.asked, [("org.appmage.users.home-limit", True)])
        self.quota.ensure_simple.assert_called_once_with("/var")
        self.assertEqual(self.homectl(), [["homectl", "update", "meera", "--no-ask-password", f"--disk-size={20 * GIB}"]])
        self.assertTrue(all(inp is None for _args, inp in self.calls), "no password, nothing on stdin")

    def test_null_clears_the_limit(self):
        ops, _ = self._ops()
        self.assertEqual(self.limit(ops, None), {"diskSize": None})
        self.assertEqual(self.homectl(), [["homectl", "update", "meera", "--no-ask-password", "--disk-size="]])
        self.quota.ensure_simple.assert_not_called()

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
        self.assertEqual(self.homectl(), [])

    def test_only_subvolume_homes(self):
        for storage in ("directory", "luks", None):
            with self.subTest(storage=storage):
                ops, _ = self._ops({"userName": "meera", "storage": storage})
                with self.assertRaises(FakeDBusException) as refused:
                    self.limit(ops, 20 * GIB)
                self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.HomeLimitsUnavailable")
                self.assertEqual(self.homectl(), [])

    def test_full_qgroups_refuse_before_homectl(self):
        ops, _ = self._ops()
        self.quota.ensure_simple.side_effect = home_quota.unavailable()
        with self.assertRaises(FakeDBusException) as refused:
            self.limit(ops, 20 * GIB)
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.HomeLimitsUnavailable")
        self.assertEqual(self.homectl(), [])

    def test_bad_username_is_refused(self):
        ops, _ = self._ops()
        with self.assertRaises(FakeDBusException):
            self.limit(ops, 20 * GIB, user="../root")


if __name__ == "__main__":
    unittest.main()
