"""Installer failures carry stable codes end to end.

The installer window shows a translated sentence for a code; the daemon's own
text (command output, device paths) only reaches the journal. The password
minimum is the client's (10), enforced by the daemon too.
"""
import io
import json
import pathlib
import runpy
import sys
import types
import unittest
from unittest import mock

from tests.installer_test_support import load_installer

MODULE = load_installer("appmage_installerd_error_codes")
INSTALLERCTL = pathlib.Path(__file__).resolve().parents[1] / "mkosi.extra/usr/lib/appmage/appmage-installerctl"
PROFILE = {"fullName": "Meera Rao", "username": "meera", "computerName": "meera-pc",
           "language": "en_US.UTF-8", "keyboard": "us", "timezone": "UTC"}


class DBusException(Exception):
    def __init__(self, message="", name=None):
        super().__init__(message)
        self.name = name


def patched_dbus(test):
    patch = mock.patch.object(MODULE, "dbus", types.SimpleNamespace(exceptions=types.SimpleNamespace(DBusException=DBusException)))
    patch.start()
    test.addCleanup(patch.stop)


class PasswordMinimumTest(unittest.TestCase):
    def test_daemon_refuses_a_password_shorter_than_the_client_minimum(self):
        with self.assertRaises(MODULE.ProfileError) as raised:
            MODULE.validated_profile(json.dumps({**PROFILE, "password": "x" * 9}), require_password=True)
        self.assertEqual(raised.exception.code, "PASSWORD_TOO_SHORT")
        _profile, password = MODULE.validated_profile(json.dumps({**PROFILE, "password": "x" * 10}), require_password=True)
        self.assertEqual(password, "x" * 10)

    def test_client_and_rpc_schemas_use_the_same_minimum(self):
        root = pathlib.Path(__file__).resolve().parents[1] / "subsystems/web-runtime/apps/installer/src"
        rpc = (root / "server/rpc/InstallerRpc.js").read_text()
        client = (root / "client/components/OsInstallerApp.js").read_text()
        self.assertEqual(MODULE.MIN_PASSWORD_LENGTH, 10)
        self.assertNotIn("password: z.string().min(4)", rpc)
        # New passwords (erase, portable, coexist, manual): 10. Reinstall may only verify an existing one.
        self.assertEqual(rpc.count("password: z.string().min(10)"), 4)
        reinstall = rpc[rpc.index("Create a plan to overwrite an AppMageOS install"):rpc.index("async createReinstallPlan")]
        self.assertIn("password: z.string().min(1).max(1024)", reinstall)
        self.assertIn("const MIN_PASSWORD_LENGTH = 10;", client)

    def test_reinstall_planning_accepts_a_short_existing_password(self):
        _profile, password = MODULE.validated_profile(json.dumps({**PROFILE, "password": "pw12"}), require_password=True, min_password=1)
        self.assertEqual(password, "pw12")
        import inspect
        reinstall = inspect.getsource(MODULE.InstallerService.CreateReinstallPlan)
        # Only keeping an encrypted drive with its recovery key needs no password.
        self.assertIn("require_password=not (keeps_encrypted and typed_key),\n                                                  min_password=1)", reinstall)
        for name in ("CreateErasePlan", "CreateCoexistPlan", "CreateManualPlan", "CreatePortablePlan"):
            self.assertNotIn("min_password", inspect.getsource(getattr(MODULE.InstallerService, name)))
        with self.assertRaises(MODULE.ProfileError):
            MODULE.validated_profile(json.dumps({**PROFILE, "password": ""}), require_password=True, min_password=1)


class PlanningRefusalTest(unittest.TestCase):
    def setUp(self):
        patched_dbus(self)
        self.service = MODULE.InstallerService.__new__(MODULE.InstallerService)
        self.service.require_available = lambda: "live"

    def test_a_refusal_carries_its_code_before_the_detail(self):
        with self.assertRaises(DBusException) as raised:
            self.service.CreateErasePlan("disk-1", json.dumps({**PROFILE, "password": "short"}))
        self.assertEqual(raised.exception.name, "org.appmage.Installer1.Error.InvalidProfile")
        self.assertTrue(str(raised.exception).startswith("PASSWORD_TOO_SHORT: "), str(raised.exception))

    def test_a_missing_plan_is_a_coded_refusal(self):
        self.service.plans = {}
        self.service.execution_state = {"running": False}
        with self.assertRaises(DBusException) as raised:
            self.service.ExecutePlan("missing", sender=":1.2")
        self.assertTrue(str(raised.exception).startswith("PLAN_EXPIRED: "))


class RunningFromTargetTest(unittest.TestCase):
    """image-size-and-partition-layout.md §5.5: when the live system's root is on the
    chosen disk (a stick that started an installed root with the same PARTUUID), every
    planning path refuses with its own code, not the generic TARGET_NOT_ELIGIBLE."""

    DISK = {"path": "/dev/vda", "stableId": "APPMAGE-INSTALLER-TA", "size": 64 * 1024**3,
            "model": "disk", "serial": "APPMAGE-INSTALLER-TA", "eligible": False,
            "ineligibleReasons": ["running-system-source", "contains-mounted-filesystem"],
            "children": [], "appmageVarEncrypted": False}

    def setUp(self):
        patched_dbus(self)
        self.service = MODULE.InstallerService.__new__(MODULE.InstallerService)
        self.service.require_available = lambda: "live"
        for name, value in (("inventory", lambda: [dict(self.DISK)]), ("source_disks", lambda: {"/dev/vda"})):
            patch = mock.patch.object(MODULE, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def refusal(self, call):
        with self.assertRaises(DBusException) as raised:
            call()
        return str(raised.exception).split(":", 1)[0]

    def test_every_planning_path_says_the_system_runs_from_this_disk(self):
        profile = json.dumps({**PROFILE, "password": "x" * 10})
        strategy = json.dumps({"useFreeSpaceBytes": 20 * 1024**3, "shrink": None})
        self.assertEqual(self.refusal(lambda: self.service.CreateErasePlan(self.DISK["stableId"], profile)),
                         "INSTALLER_RUNNING_FROM_TARGET")
        self.assertEqual(self.refusal(lambda: self.service.CreateCoexistPlan(self.DISK["stableId"], strategy, profile)),
                         "INSTALLER_RUNNING_FROM_TARGET")
        self.assertEqual(self.refusal(lambda: self.service.CreateReinstallPlan(self.DISK["stableId"], "reset", profile)),
                         "INSTALLER_RUNNING_FROM_TARGET")

    def test_another_reason_stays_the_generic_refusal(self):
        self.DISK = {**self.DISK, "ineligibleReasons": ["too-small"]}
        with mock.patch.object(MODULE, "source_disks", lambda: set()):
            profile = json.dumps({**PROFILE, "password": "x" * 10})
            self.assertEqual(self.refusal(lambda: self.service.CreateErasePlan(self.DISK["stableId"], profile)),
                             "TARGET_NOT_ELIGIBLE")


class ExecutionFailureTest(unittest.TestCase):
    def setUp(self):
        self.service = MODULE.InstallerService.__new__(MODULE.InstallerService)
        self.written = []
        patch = mock.patch.object(MODULE, "write_execution_progress", side_effect=lambda *a, **k: self.written.append(k))
        patch.start()
        self.addCleanup(patch.stop)

    def run_failing(self, error):
        with mock.patch.object(MODULE, "execute_erase_install", side_effect=error), \
                self.assertLogs("appmage-installerd", level="ERROR") as logs:
            self.service._run_erase_execution({})
        return logs.output

    def test_raw_command_output_stays_in_the_log(self):
        logs = self.run_failing(RuntimeError("sgdisk: exit 4 on /dev/sda: Caution: invalid backup GPT header"))
        self.assertEqual(self.service.execution_state["error"], "INSTALL_FAILED")
        self.assertEqual(self.written[-1]["error"], "INSTALL_FAILED")
        self.assertFalse(self.written[-1]["success"])
        self.assertTrue(any("/dev/sda" in line for line in logs))

    def test_a_coded_failure_keeps_its_code(self):
        self.run_failing(MODULE.InstallerError("ACCOUNT_EXISTS", "An account named meera already exists on this disk."))
        self.assertEqual(self.service.execution_state["error"], "ACCOUNT_EXISTS")
        self.assertEqual(self.written[-1]["error"], "ACCOUNT_EXISTS")


def run_installerctl(argv, raises):
    class FakeDBusException(Exception):
        def __init__(self, message, name):
            super().__init__(message)
            self._message, self._name = message, name

        def get_dbus_name(self):
            return self._name

        def get_dbus_message(self):
            return self._message

    class Api:
        def __getattr__(self, _name):
            def method(*_args, **_kwargs):
                raise FakeDBusException(*raises)
            return method

    fake_dbus = types.SimpleNamespace(Interface=lambda *_a, **_k: Api(),
                                      SystemBus=lambda: types.SimpleNamespace(get_object=lambda *_a: None),
                                      DBusException=FakeDBusException)
    err = io.StringIO()
    with mock.patch.dict(sys.modules, {"dbus": fake_dbus}), \
            mock.patch.object(sys, "argv", [str(INSTALLERCTL), *argv]), \
            mock.patch.object(sys, "stdout", io.StringIO()), mock.patch.object(sys, "stderr", err):
        with _expect_exit() as exit_code:
            runpy.run_path(str(INSTALLERCTL), run_name="__main__")
    return exit_code.code, err.getvalue()


class _expect_exit:
    code = None

    def __enter__(self):
        return self

    def __exit__(self, kind, value, _tb):
        if kind is SystemExit:
            self.code = value.code
            return True
        return False


class InstallerctlCodeTest(unittest.TestCase):
    def test_the_code_reaches_stderr_as_json(self):
        code, err = run_installerctl(["disks"], ("TARGET_TOO_SMALL: /dev/sda is too small", "org.appmage.Installer1.Error.TargetTooSmall"))
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(err), {"code": "TARGET_TOO_SMALL", "detail": "/dev/sda is too small"})

    def test_an_unreachable_service_has_its_own_code(self):
        _code, err = run_installerctl(["disks"], ("The name is not activatable", "org.freedesktop.DBus.Error.ServiceUnknown"))
        self.assertEqual(json.loads(err)["code"], "INSTALLER_UNREACHABLE")

    def test_eject_is_gone(self):
        _code, err = run_installerctl(["eject"], ("unused", "unused"))
        self.assertEqual(json.loads(err)["code"], "INSTALLER_BAD_REQUEST")


if __name__ == "__main__":
    unittest.main()
