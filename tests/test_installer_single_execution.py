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

    def test_no_password_stays_after_the_run_and_only_a_failed_one_leaves_its_own_key(self):
        def fails(plan):
            seen.append(plan["_password"])
            raise RuntimeError("the drive was unplugged")

        def succeeds(plan):
            seen.append(plan["_password"])
            self.service.execution_state["success"] = True

        # The key the person has already seen or saved is reused when they try again; it can't be run or saved from.
        key = {"p1": {"expiresAt": 0, "_recoveryKey": "key", "_keyLineage": ["disk", "ana"], "_keyOwner": 1000}}
        for run, left in ((succeeds, {}), (fails, key)):
            seen = []
            self.service.plans = {"old": {"expiresAt": 2**40, "_password": "earlier", "_recoveryKey": "another"}}
            plan = {"id": "p1", "operation": "coexist-install", "expiresAt": 2**40, "_password": "secret", "_account": {},
                    "_recoveryKey": "key", "_keyLineage": ["disk", "ana"], "_keyOwner": 1000}
            with mock.patch.object(MODULE, "clear_execution_progress"), mock.patch.object(MODULE, "take_install_inhibitor"), \
                    mock.patch.object(MODULE, "release_install_inhibitor") as released, \
                    mock.patch.object(MODULE.threading, "Thread") as thread:
                self.service.start_execution(run, plan)
                self.assertEqual(key, self.service.plans)
                try:
                    thread.call_args.kwargs["target"]()
                except RuntimeError:
                    pass
            self.assertEqual((["secret"], {}, left), (seen, plan, self.service.plans))
            released.assert_called_once()

    def test_a_plan_past_its_time_keeps_only_what_a_new_plan_reuses(self):
        self.service.plans = {"old": {"expiresAt": 1, "target": {}, "_password": "secret", "_account": {}, "_keptKey": "typed",
                                      "_recoveryKey": "key", "_keyLineage": ["disk", "ana"], "_keyOwner": 1000}}
        self.service.keep_plan("new", {"expiresAt": 2**40, "_password": "secret"})
        self.assertEqual({"expiresAt", "_recoveryKey", "_keyLineage", "_keyOwner"}, set(self.service.plans["old"]))
        self.assertEqual("secret", self.service.plans["new"]["_password"])


if __name__ == "__main__":
    unittest.main()
