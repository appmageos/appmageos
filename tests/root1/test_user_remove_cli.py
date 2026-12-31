"""`os-cfg user delete` / `appmage-userctl remove` right after a sign-out.

Live on a test laptop (2026-12-16): deleting an account ~30 s after its person
signed out failed, because homed was still closing the home (not yet
"inactive"), and os-cfg printed an empty error. The CLI now waits (bounded,
about 60 s) while homed closes the home, refuses at once while the person is
still signed in, and always says why it failed: Root1's or homed's own text
and the home's state, never an empty line or a traceback."""
from __future__ import annotations

import importlib
import io
import pathlib
import sys
import tempfile
import types
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from dbus_isolation import FakeDBusException, fake_dbus_module, isolate, restore  # noqa: E402

sys.modules.setdefault("dbus", fake_dbus_module())
users = importlib.import_module("appmage_dbus_server.users")
_patches = []


def setUpModule():
    isolate(_patches)
    patch = mock.patch.object(users.pwd, "getpwnam", return_value=types.SimpleNamespace(pw_uid=60100))
    patch.start()
    _patches.append(patch)


def tearDownModule():
    restore(_patches)


NOT_INACTIVE = "Sign out the user and verify the account identity and private storage before removal."


class FakeOps:
    def __init__(self, states, *, logind=None, fail_while_closing=True):
        self.states = list(states)   # homed state seen after each failed attempt
        self.logind = logind
        self.calls = 0
        self.fail_while_closing = fail_while_closing

    def current(self):
        return self.states[min(self.calls - 1, len(self.states) - 1)] if self.calls else self.states[0]

    def remove(self, username, _payload):
        self.calls += 1
        if self.current() != "inactive":
            raise FakeDBusException(NOT_INACTIVE, name="org.appmage.Root1.Error.OperationFailed")
        return {}

    def home_state(self, _username):
        return self.current()

    def logind_user_state(self, _uid):
        return self.logind


class Clock:
    def __init__(self):
        self.now = 0.0
        self.sleeps = 0

    def sleep(self, seconds):
        self.sleeps += 1
        self.now += seconds

    def __call__(self):
        return self.now


class UserRemoveCliTests(unittest.TestCase):
    def remove(self, ops, clock=None):
        clock = clock or Clock()
        err = io.StringIO()
        with redirect_stderr(err), redirect_stdout(io.StringIO()):
            code = users.cli_remove("anna", ops=ops, sleep=clock.sleep, clock=clock)
        return code, err.getvalue(), clock

    def test_a_home_homed_is_still_closing_is_waited_for_then_removed(self):
        ops = FakeOps(["deactivating", "deactivating", "inactive"], logind="closing")
        code, err, clock = self.remove(ops)
        self.assertEqual(0, code)
        self.assertEqual("", err)
        self.assertEqual(3, ops.calls)
        self.assertEqual(2, clock.sleeps)

    def test_the_wait_is_bounded_and_the_error_says_why(self):
        ops = FakeOps(["active"], logind=None)
        code, err, clock = self.remove(ops)
        self.assertEqual(1, code)
        self.assertLessEqual(clock.now, 62)
        self.assertGreater(clock.sleeps, 10)
        line = err.strip()
        self.assertEqual(1, len(err.strip().splitlines()))
        self.assertIn("Sign out the user", line)
        self.assertIn("its home is active", line)

    def test_a_person_still_signed_in_is_refused_at_once(self):
        ops = FakeOps(["active"], logind="active")
        code, err, clock = self.remove(ops)
        self.assertEqual(1, code)
        self.assertEqual(0, clock.sleeps)
        self.assertIn("anna is still signed in", err)

    def test_an_error_on_an_inactive_home_is_reported_with_its_text(self):
        ops = FakeOps(["inactive"])
        ops.remove = mock.Mock(side_effect=FakeDBusException("Operation on home anna failed: Device or resource busy",
                                                            name="org.appmage.Root1.Error.OperationFailed"))
        code, err, clock = self.remove(ops)
        self.assertEqual(1, code)
        self.assertEqual(0, clock.sleeps)
        self.assertEqual("Operation on home anna failed: Device or resource busy", err.strip())

    def test_homectl_remove_failure_carries_homeds_own_words(self):
        ops = users.UserOperations(service=None)
        failed = types.SimpleNamespace(returncode=1, stdout="",
                                       stderr="\nOperation on home anna failed: Home is currently being used.\n")
        with tempfile.TemporaryDirectory() as var, \
             mock.patch.object(users.account_storage, "VAR", pathlib.Path(var)), \
             mock.patch.object(users.account_storage, "RUN", pathlib.Path(var) / "run"), \
             mock.patch.object(users.account_runtime, "stop"), mock.patch.object(users.account_runtime, "quiet"), \
             mock.patch.object(ops, "removal_identity", return_value=(60100, users.uuid.uuid4())), \
             mock.patch.object(ops, "existing_record", return_value={}), \
             mock.patch.object(users.owner_identity, "homed_record", return_value={}), \
             mock.patch.object(ops, "settle", return_value=True), \
             mock.patch.object(ops, "logind_user_state", return_value=None), \
             mock.patch.object(users.app_content, "begin_retirement", return_value=False), \
             mock.patch.object(ops, "run", return_value=failed):
            with self.assertRaises(FakeDBusException) as raised:
                ops.remove("anna", {})
        self.assertEqual("Operation on home anna failed: Home is currently being used.", str(raised.exception))

    def test_userctl_remove_goes_through_cli_remove(self):
        script = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-userctl").read_text()
        self.assertIn("sys.exit(cli_remove(sys.argv[1], sys.stdin.read()))", script)


if __name__ == "__main__":
    unittest.main()
