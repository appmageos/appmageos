"""The installer daemon holds a logind block inhibitor from ExecutePlan until the run ends.

Closing the installer or using power actions during an install must never
leave the computer unusable. logind keeps shutdown, sleep, idle and the power/lid keys blocked
while the inhibitor's file descriptor is open; the run closes it however it ends.
"""
import os
import threading
import types
import unittest
from unittest import mock

from tests.installer_test_support import load_installer

MODULE = load_installer("appmage_installerd_inhibitor")


class DBusException(Exception):
    def __init__(self, message="", name=None):
        super().__init__(message)
        self.name = name


class FakeFd:
    def __init__(self, fd):
        self.fd = fd

    def take(self):
        return self.fd


class FakeManager:
    def __init__(self, fd, fail=False):
        self.calls = []
        self.fd = fd
        self.fail = fail

    def Inhibit(self, what, who, why, mode):
        self.calls.append((what, who, why, mode))
        if self.fail:
            raise DBusException("denied", "org.freedesktop.DBus.Error.AccessDenied")
        return FakeFd(self.fd)


class InhibitorTest(unittest.TestCase):
    def setUp(self):
        self.read_end, self.write_end = os.pipe()
        self.addCleanup(lambda: os.close(self.read_end))
        self.manager = FakeManager(self.write_end)
        self.objects = []
        fake_dbus = types.SimpleNamespace(
            exceptions=types.SimpleNamespace(DBusException=DBusException),
            Interface=lambda obj, interface: self.manager if interface == "org.freedesktop.login1.Manager" else None,
        )
        patch = mock.patch.object(MODULE, "dbus", fake_dbus)
        patch.start()
        self.addCleanup(patch.stop)
        self.bus = types.SimpleNamespace(get_object=lambda name, path: self.objects.append((name, path)) or object())
        self.service = MODULE.InstallerService.__new__(MODULE.InstallerService)
        self.service.bus = self.bus
        self.service.require_available = lambda: "live"
        self.service.authorize = mock.Mock()
        self.service.require_account_owner = mock.Mock()
        self.service.execution_state = {"running": False}
        clear = mock.patch.object(MODULE, "clear_execution_progress")
        clear.start()
        self.addCleanup(clear.stop)

    def fd_open(self):
        try:
            os.fstat(self.write_end)
            return True
        except OSError:
            return False

    def run_plan(self, operation, runner_name, outcome):
        self.service.plans = {"p": {"operation": operation, "expiresAt": 2**40, "_password": "x"}}
        started, finish = threading.Event(), threading.Event()
        seen = {}

        def runner(plan):
            seen["held"] = self.fd_open()
            started.set()
            finish.wait(5)
            if outcome == "fail":
                raise RuntimeError("DISK_BUSY: test")
            self.service.execution_state = {"running": False, "complete": True, "success": True}

        def wrapped(plan):
            try:
                runner(plan)
            except RuntimeError as error:
                self.service.execution_state = {"running": False, "complete": True, "success": False, "error": str(error)}

        threads = []
        real_thread = threading.Thread

        def capture(*args, **kwargs):
            thread = real_thread(*args, **kwargs)
            threads.append(thread)
            return thread

        with mock.patch.object(self.service, runner_name, wrapped, create=True), \
                mock.patch.object(MODULE.threading, "Thread", side_effect=capture):
            self.service.ExecutePlan("p", sender=":1.5")
            self.assertTrue(started.wait(5))
            self.assertTrue(seen["held"], "the inhibitor is open while the install runs")
            self.assertTrue(self.fd_open())
            finish.set()
            for thread in threads:
                thread.join(5)
        return threads

    def test_execute_plan_takes_a_block_inhibitor_and_releases_it_on_success(self):
        self.run_plan("coexist-install", "_run_coexist_execution", "ok")
        self.assertEqual([("org.freedesktop.login1", "/org/freedesktop/login1")], self.objects)
        self.assertEqual([(
            "shutdown:sleep:idle:handle-lid-switch:handle-power-key:handle-suspend-key",
            "AppMageOS installer", "Installing AppMageOS", "block")], self.manager.calls)
        self.assertFalse(self.fd_open(), "the inhibitor is released when the run ends")

    def test_failure_releases_the_inhibitor(self):
        self.run_plan("reinstall-install", "_run_reinstall_execution", "fail")
        self.assertFalse(self.fd_open())

    def test_portable_setup_holds_it_too(self):
        self.run_plan("persist-live-media", "_run_portable_execution", "ok")
        self.assertEqual(1, len(self.manager.calls))
        self.assertFalse(self.fd_open())

    def test_install_still_runs_when_logind_refuses(self):
        self.manager.fail = True
        os.close(self.write_end)
        self.service.plans = {"p": {"operation": "coexist-install", "expiresAt": 2**40, "_password": "x"}}
        with mock.patch.object(MODULE.threading, "Thread") as thread:
            self.assertIn("started", self.service.ExecutePlan("p", sender=":1.5"))
        thread.assert_called_once()

    def test_every_disk_install_path_goes_through_the_held_start(self):
        source = MODULE.__loader__.get_source(MODULE.__name__) if hasattr(MODULE, "__loader__") else ""
        execute = source[source.index("def ExecutePlan"):source.index("def GetExecutionProgress") if "def GetExecutionProgress" in source[source.index("def ExecutePlan"):] else None]
        self.assertNotIn("threading.Thread", execute)
        self.assertEqual(4, execute.count("self.start_execution("))


if __name__ == "__main__":
    unittest.main()
