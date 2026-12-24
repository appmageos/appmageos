"""Ending or locking the sessions of the people on this computer is reported as done only when it was."""
import json
import pathlib
import subprocess
import sys
import threading
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
import dbus  # noqa: E402
from appmage_dbus_server import remote_sessions  # noqa: E402

PEOPLE = [{"session": "3", "uid": 1000, "user": "ann", "seat": "seat0"}, {"session": "c1", "uid": 953, "user": "greeter", "seat": "seat0"}]


class Service:
    """run_command with the real one's signature: an argument it does not take is an error."""

    def __init__(self):
        self.ran = []

    def run_command(self, args, timeout=300):
        self.ran.append(args)
        return ""


class ConsoleActions(unittest.TestCase):
    def setUp(self):
        self.service = Service()
        self.ops = remote_sessions.RemoteSessionOperations(self.service)
        self.ran = []

    def answers(self, people=PEOPLE, **codes):
        def run(args, **options):
            self.ran.append(args)
            code, error = codes.get(args[1].replace("-", "_"), codes.get(args[0], (0, "")))
            if code and options.get("check"):
                raise subprocess.CalledProcessError(code, args)
            return subprocess.CompletedProcess(args, code, "wayland\n" if args[1] == "show-session" else json.dumps(people), error)
        patcher = mock.patch.object(remote_sessions.subprocess, "run", side_effect=run)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_the_people_are_logged_out_and_the_login_screen_starts(self):
        self.answers(terminate_user=(1, "Failed to look up user ann: No such process"))
        for action in (self.ops.logout_console_user, self.ops.switch_console_user):
            self.service.ran.clear()
            self.assertTrue(json.loads(action(None))["ok"])
            self.assertEqual(self.service.ran, [["systemctl", "restart", "greetd.service"]])
        self.assertNotIn(["loginctl", "terminate-session", "c1"], self.ran)

    def test_a_session_that_stays_or_an_unreadable_list_is_a_failure(self):
        for codes in ({"terminate_session": (1, "Access denied")}, {"list_sessions": (1, "timed out")}):
            with self.subTest(codes=codes):
                self.answers(**codes)
                with self.assertRaises(dbus.exceptions.DBusException):
                    self.ops.logout_console_user(None)

    def test_a_screen_that_did_not_lock_is_a_failure(self):
        self.answers(systemctl=(1, ""))
        with self.assertRaises(dbus.exceptions.DBusException):
            self.ops.lock_console_user(None)

    def test_everybodys_screen_is_locked_at_once(self):
        """Two people: both locks are under way together, so one that hangs doesn't keep the other screen open."""
        together = threading.Barrier(2, timeout=5)
        people = [PEOPLE[0], {**PEOPLE[0], "session": "4", "uid": 1001, "user": "bo"}, PEOPLE[1]]

        def run(args, **options):
            if args[0] == "systemctl":
                together.wait()
            return subprocess.CompletedProcess(args, 0, "wayland\n" if args[1] == "show-session" else json.dumps(people), "")
        with mock.patch.object(remote_sessions.subprocess, "run", side_effect=run):
            self.assertTrue(json.loads(self.ops.lock_console_user(None))["ok"])

    def test_only_a_desktop_is_locked(self):
        """(type, seat) -> is the lock started, is it reported as locked when the start fails."""
        for kind, seat, starts, done in (
            ("tty", None, False, True),  # a remote shell: nothing to lock, and no lock that waits for a next sign-in
            ("unspecified", None, False, True),
            ("tty", "seat0", False, False),  # a text login at the computer can't be locked
            ("wayland", None, True, False),
            ("wayland", "seat0", True, False),
            (None, None, True, False),  # logind can't say
            ("", None, True, False),
        ):
            started = []

            def run(args, **options):
                if args[0] == "systemctl":
                    started.append(args)
                    return subprocess.CompletedProcess(args, 1, "", "")
                if args[1] == "show-session" and kind is None:
                    raise subprocess.CalledProcessError(1, args)
                return subprocess.CompletedProcess(args, 0, kind + "\n" if args[1] == "show-session" else json.dumps([{**PEOPLE[0], "seat": seat}]), "")
            with self.subTest(kind=kind, seat=seat), mock.patch.object(remote_sessions.subprocess, "run", side_effect=run):
                if done:
                    self.assertTrue(json.loads(self.ops.lock_console_user(None))["ok"])
                else:
                    self.assertRaises(dbus.exceptions.DBusException, self.ops.lock_console_user, None)
                self.assertEqual(bool(started), starts)

    def test_somebody_without_a_known_name_is_not_reported_as_locked(self):
        self.answers(people=[{**PEOPLE[0], "user": ""}], show_session=(1, ""))
        self.assertRaises(dbus.exceptions.DBusException, self.ops.lock_console_user, None)

    def test_a_lock_that_does_not_come_up_in_time_is_a_failure(self):
        def run(args, **options):
            if args[0] == "systemctl":
                raise subprocess.TimeoutExpired(args, options["timeout"])
            return subprocess.CompletedProcess(args, 0, "wayland\n" if args[1] == "show-session" else json.dumps(PEOPLE), "")
        with mock.patch.object(remote_sessions.subprocess, "run", side_effect=run):
            self.assertRaises(dbus.exceptions.DBusException, self.ops.lock_console_user, None)


if __name__ == "__main__":
    unittest.main()
