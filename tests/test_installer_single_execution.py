"""ExecutePlan must refuse to start while an installation is already running.

The installer window can be closed mid-install and reopened; the daemon keeps
writing to disk on its background thread, so a second plan must be refused.
"""
import types
import unittest
from unittest import mock

from tests.installer_test_support import load_installer

MODULE = load_installer("appmage_installerd_single_execution")


class DBusException(Exception):
    def __init__(self, message="", name=None):
        super().__init__(message)
        self.name = name


class SingleExecutionTest(unittest.TestCase):
    def setUp(self):
        self.patch = mock.patch.object(MODULE, "dbus", types.SimpleNamespace(exceptions=types.SimpleNamespace(DBusException=DBusException)))
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.service = MODULE.InstallerService.__new__(MODULE.InstallerService)
        self.service.require_available = lambda: "live"
        self.service.authorize = mock.Mock()
        self.service.plans = {"p2": {"operation": "coexist-install", "expiresAt": 2**40}}

    def test_second_plan_is_refused_while_one_runs(self):
        self.service.execution_state = {"running": True, "complete": False}
        with mock.patch.object(MODULE.threading, "Thread") as thread:
            with self.assertRaises(DBusException) as raised:
                self.service.ExecutePlan("p2", sender=":1.9")
        self.assertEqual("org.appmage.Installer1.Error.Busy", raised.exception.name)
        thread.assert_not_called()
        self.service.authorize.assert_not_called()
        self.assertIn("p2", self.service.plans)

    def test_plan_starts_when_nothing_runs(self):
        self.service.execution_state = {"running": False, "complete": True}
        with mock.patch.object(MODULE, "clear_execution_progress"), mock.patch.object(MODULE.threading, "Thread") as thread:
            self.service.ExecutePlan("p2", sender=":1.9")
        thread.assert_called_once()


if __name__ == "__main__":
    unittest.main()
