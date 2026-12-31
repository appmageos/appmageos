"""Setting the clock by hand (Settings > Date & Time): Root1 SetClock."""
from __future__ import annotations

import pathlib
import subprocess
import sys
import types
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import dbus_isolation  # noqa: E402

PATCHES = []
MOMENT = 1_798_034_700_000


def setUpModule():
    dbus_isolation.isolate(PATCHES, dbus_isolation.fake_dbus_module())
    global authorization, clock, root1_call
    from appmage_dbus_server import authorization, clock
    import root1_call


def tearDownModule(): dbus_isolation.restore(PATCHES)


class Clock(unittest.TestCase):
    def operations(self, root, ntp="false", code=0):
        self.asked, self.events = [], []
        root.log = types.SimpleNamespace(event=lambda level, name, *_text, **_more: self.events.append(name))

        def busctl(verb, *arguments):
            self.asked.append((verb, *arguments))
            if verb == "call" and code is None:
                raise subprocess.TimeoutExpired("busctl", 20)
            out = f"b {ntp}\n" if verb == "get-property" else ""
            return subprocess.CompletedProcess([], 0 if verb == "get-property" else code, out, "raw")
        return clock.ClockOperations(root, busctl)

    def test_only_an_administrator_with_an_open_approval(self):
        for who, root in root1_call.refused_callers().items():
            with self.subTest(who):
                operations = self.operations(root)
                with self.assertRaises(root1_call.denied()):
                    root.call("SetClock", operations.set, MOMENT)
                self.assertEqual([], self.asked)

    def test_it_sets_the_clock_and_ends_every_approval(self):
        root = root1_call.administrator()
        root._session_elevation[1001] = dict(root._session_elevation[1000])
        root._one_time_grants[(1000, "disk.recovery-key")] = (MOMENT * 2, "account", 2**60)
        self.assertEqual('{"ok":true}', root.call("SetClock", self.operations(root).set, MOMENT))
        self.assertEqual(("call", "SetTime", "xbb", "1798034700000000", "false", "false"), self.asked[-1])
        self.assertEqual(({}, {}, {}), (root._session_elevation, root._root_jobs, root._one_time_grants),
                         "a clock set back would keep them open")

    def test_a_failed_or_unanswered_call_ends_the_approvals_too(self):
        for name, code in (("refused", 1), ("timed out", None)):
            with self.subTest(name):
                root = root1_call.administrator()
                root._one_time_grants[(1000, "disk.recovery-key")] = (MOMENT * 2, "account", 2**60)
                with self.assertRaises(clock.dbus.exceptions.DBusException) as caught:
                    root.call("SetClock", self.operations(root, "false", code).set, MOMENT)
                self.assertIn("OperationFailed", caught.exception.get_dbus_name())
                self.assertNotIn("raw", str(caught.exception))
                self.assertEqual(({}, {}), (root._session_elevation, root._one_time_grants), "the clock may have changed")
                self.assertIn("clock.set.failed", self.events)

    def test_automatic_time_and_a_wrong_date_change_nothing(self):
        for name, ntp, code, moment in (("AutomaticTime", "true", 0, MOMENT), ("InvalidArgument", "false", 0, 5),
                                        ("InvalidArgument", "false", 0, 4_102_444_800_000)):
            with self.subTest(name):
                root = root1_call.administrator()
                with self.assertRaises(clock.dbus.exceptions.DBusException) as caught:
                    root.call("SetClock", self.operations(root, ntp, code).set, moment)
                self.assertIn(name, caught.exception.get_dbus_name())
                self.assertTrue(root._session_elevation[1000], "nothing changed, so the approval stays")

    def test_it_never_waits_on_the_main_loop(self):
        self.assertEqual("settings", authorization.LANES["SetClock"])

    def test_automatic_time_is_an_administrators_too(self):
        for who, root in root1_call.refused_callers().items():
            with self.subTest(who):
                operations = self.operations(root)
                with self.assertRaises(root1_call.denied()):
                    root.call("SetAutomaticTime", operations.set_automatic, False)
                self.assertEqual([], self.asked)
        root = root1_call.administrator()
        open_before = dict(root._session_elevation[1000])
        for wanted, word in ((False, "false"), (True, "true")):
            self.assertEqual('{"ok":true}', root.call("SetAutomaticTime", self.operations(root).set_automatic, wanted))
            self.assertEqual([("call", "SetNTP", "bb", word, "false")], self.asked)
        self.assertEqual(open_before, root._session_elevation[1000], "it sets no time, so the approval stays")

    def test_automatic_time_that_did_not_change_is_a_failure(self):
        for code in (1, None):
            root = root1_call.administrator()
            with self.assertRaises(clock.dbus.exceptions.DBusException) as caught:
                root.call("SetAutomaticTime", self.operations(root, code=code).set_automatic, True)
            self.assertIn("OperationFailed", caught.exception.get_dbus_name())
            self.assertNotIn("raw", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
