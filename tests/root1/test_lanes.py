"""Root1 never waits on its main loop: a slow method, or a person at a password question, holds up nobody
else (lanes.py; privilege-elevation-and-root-execution.md, "Root1's main loop never waits")."""
from __future__ import annotations

import importlib.util
import json
import pathlib
import queue
import shutil
import subprocess
import sys
import threading
import types
import unittest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import lanes  # noqa: E402

HAVE_BUS = shutil.which("dbus-run-session") and all(importlib.util.find_spec(name) for name in ("gi", "_dbus_bindings"))


class LaneTests(unittest.TestCase):
    def setUp(self):
        self.main = queue.Queue()  # the main loop: what is posted runs when the test turns it
        self.lanes = lanes.Lanes(post=self.main.put)
        self.answers = []

    def turn(self, times=1):
        for _ in range(times):
            self.main.get(timeout=5)()

    def run_in(self, lane, work, **more):
        self.lanes.run(lane, work, lambda value: self.answers.append(("reply", value)),
                       lambda error: self.answers.append(("error", str(error))), **more)

    def test_the_methods_of_one_lane_run_one_after_another_and_lanes_do_not_wait_for_each_other(self):
        go, order = threading.Event(), []

        def first():
            go.wait(5)
            order.append("first")
        self.run_in("updates", first)
        self.run_in("updates", lambda: order.append("second"))
        self.run_in("storage", lambda: "storage")
        self.turn()
        self.assertEqual([("reply", "storage")], self.answers)
        self.assertTrue(self.lanes.busy("updates"))
        self.assertFalse(self.lanes.busy("storage"))
        go.set()
        self.turn(2)
        self.assertEqual(["first", "second"], order)
        self.assertFalse(self.lanes.busy("updates"))

    def test_a_failure_goes_back_to_the_caller_and_the_lane_goes_on(self):
        def fail():
            raise ValueError("no")
        self.run_in("updates", fail)
        self.run_in("updates", lambda: 2)
        self.turn(2)
        self.assertEqual([("error", "no"), ("reply", 2)], self.answers)

    def test_shared_work_runs_once_for_everyone_who_asked_meanwhile_and_again_later(self):
        go, ran = threading.Event(), []

        def check():
            go.wait(5)
            ran.append(1)
            return len(ran)
        for _ in range(3):
            self.run_in("updates", check, shared="CheckForUpdate")
        go.set()
        self.turn(3)
        self.assertEqual([("reply", 1)] * 3, self.answers)
        self.run_in("updates", check, shared="CheckForUpdate")
        self.turn()
        self.assertEqual(("reply", 2), self.answers[-1])

    def test_a_lane_asks_the_main_loop_and_gets_its_answer_or_its_error(self):
        seen = []

        def refuse():
            raise PermissionError("not this one")

        def work():
            seen.append(lanes.on_main(lambda: threading.current_thread() is threading.main_thread()))
            lanes.tell_main(lambda: seen.append("signal"))
            return lanes.on_main(refuse)
        self.run_in("storage", work)
        self.turn(4)
        self.assertEqual([True, "signal"], seen)
        self.assertEqual([("error", "not this one")], self.answers)
        self.assertEqual("here", lanes.on_main(lambda: "here"), "on the main loop it just runs")

    def test_a_running_update_moves_on_in_its_lane_one_step_at_a_time(self):
        source = (HERE.parents[1] / "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py").read_text()
        start = source.index("    def pump_update(self):")
        space = {}
        exec(compile("class P:\n" + source[start:source.index("    @staticmethod", start)], "pump", "exec"), space)  # noqa: S102
        root = space["P"]()
        go = threading.Event()
        root.lanes, root._background_failed = self.lanes, self.fail
        root.system_update = types.SimpleNamespace(pump=lambda: go.wait(5))
        self.assertTrue(root.pump_update() and root.pump_update() and root.pump_update(), "the timer goes on")
        go.set()
        self.turn()
        self.assertFalse(self.lanes.busy("updates"))


@unittest.skipUnless(HAVE_BUS, "python-dbus, PyGObject and dbus-run-session are required")
class BusTests(unittest.TestCase):
    """The real dispatch on a private bus (root1_bus.py)."""

    @classmethod
    def setUpClass(cls):
        done = subprocess.run(["dbus-run-session", "--", sys.executable, str(HERE / "root1_bus.py")],
                              text=True, capture_output=True, timeout=90, check=False)
        if done.returncode != 0:
            raise AssertionError(done.stderr[-3000:])
        cls.answers = json.loads(done.stdout.strip().splitlines()[-1])

    def quick(self, key, value):
        self.assertEqual(value, self.answers[key][0], self.answers)
        self.assertLess(self.answers[key][1], 2, self.answers)

    def test_a_slow_method_holds_up_nobody_else(self):
        self.quick("state beside a slow one", "here")
        self.assertEqual(f"local-ai for {self.answers['uid']}", self.answers["slow"][0])

    def test_a_download_that_starts_slowly_holds_up_nobody_else(self):
        self.quick("state beside a download", "here")
        self.quick("cancel beside a download", "one")
        self.assertEqual("started", self.answers["download"][0])

    def test_the_sign_of_a_remote_session_waits_for_no_other_session_work(self):
        self.quick("sign beside both", "mine")
        self.assertEqual(["all", "closed"], [self.answers[key][0] for key in ("all remote sessions", "a remote session closes")])

    def test_a_password_question_nobody_answers_holds_up_nobody_else(self):
        self.quick("state beside a question", "here")

    def test_everyone_who_asks_for_updates_at_once_gets_one_check(self):
        self.assertEqual({"check 1"}, {self.answers[f"check {n}"][0] for n in range(3)})

    def test_the_answer_of_polkit_ends_every_request(self):
        self.quick("allowed", "{}")
        self.quick("not allowed", "org.appmage.Root1.Error.NotAuthorized")
        self.quick("polkit fails", "org.appmage.Root1.Error.NotAuthorized")

    def test_a_polkit_that_restarts_is_asked_again(self):
        self.quick("polkit dies at the question", "org.appmage.Root1.Error.NotAuthorized")
        self.quick("polkit is gone", "org.appmage.Root1.Error.NotAuthorized")
        self.quick("polkit is back", "{}")
        self.quick("polkit is back and says no", "org.appmage.Root1.Error.NotAuthorized")

    def test_an_answer_that_can_not_be_sent_is_a_failure(self):
        self.quick("answer of another type", "org.appmage.Root1.Error.OperationFailed")

    def test_every_kind_of_answer_arrives(self):
        self.assertIsNone(self.answers["nothing"][0])
        self.assertEqual(["two", 2], self.answers["two values"][0])
        self.assertEqual("org.appmage.Root1.Error.NotFound", self.answers["refused"][0])
        self.assertEqual("org.freedesktop.DBus.Error.UnknownMethod", self.answers["unknown"][0])


if __name__ == "__main__":
    unittest.main()
