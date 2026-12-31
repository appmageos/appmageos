"""Ending or locking the sessions of the people on this computer is reported as done only when it was."""
import ast
import json
import pathlib
import subprocess
import sys
import threading
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
import dbus  # noqa: E402
from appmage_dbus_server import remote_sessions  # noqa: E402

SERVER = ROOT / "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py"


def real_run_command():
    """Root1's own run_command: a stand-in that takes any argument hid that restarting never worked."""
    tree = ast.parse(SERVER.read_text())
    found = next(node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef) and node.name == "run_command")
    found.decorator_list = []
    names = {"subprocess": subprocess, "dbus": dbus}
    exec(compile(ast.Module([found], []), str(SERVER), "exec"), names)  # noqa: S102 - our own source
    return names["run_command"]


def lock(uid, who="AppMageOS", what="shutdown", mode="delay"):
    return [what, who, "Saving work before shutdown", mode, uid, 4711]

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
        self.locks = []  # what logind lists; None: it does not answer
        self.service.system_update = types.SimpleNamespace(state=lambda: self.update)
        self.update = "IDLE"
        self.ops = remote_sessions.RemoteSessionOperations(self.service)
        self.ran = []

    def answers(self, people=PEOPLE, **codes):
        def run(args, **options):
            self.ran.append(args)
            if args[0] == "busctl":
                return self.listed(args)
            code, error = codes.get(args[1].replace("-", "_"), codes.get(args[0], (0, "")))
            if code and options.get("check"):
                raise subprocess.CalledProcessError(code, args)
            return subprocess.CompletedProcess(args, code, "wayland\n" if args[1] == "show-session" else json.dumps(people), error)
        patcher = mock.patch.object(remote_sessions.subprocess, "run", side_effect=run)
        patcher.start()
        self.addCleanup(patcher.stop)

    def listed(self, args):
        if self.locks is None:
            raise subprocess.CalledProcessError(1, args)
        return subprocess.CompletedProcess(args, 0, json.dumps({"type": "a(ssssuu)", "data": [self.locks]}), "")

    def refusal(self, action):
        with self.assertRaises(dbus.exceptions.DBusException) as caught:
            action(None)
        self.assertFalse([args for args in self.ran if args[:1] != ["busctl"]], "nothing was ended")
        self.assertEqual(self.service.ran, [])
        return caught.exception.get_dbus_name().removeprefix("org.appmage.Root1.Error."), str(caught.exception)

    def every_action(self):
        return self.ops.switch_console_user, self.ops.logout_console_user, self.ops.reboot, self.ops.poweroff

    def test_nothing_ends_over_somebodys_unsaved_work(self):
        self.answers()
        for locks in ([lock(1000)], [lock(0, who="NetworkManager", what="sleep"), lock(60002, what="sleep:shutdown")], None, [["shutdown"]], [lock("x")]):
            self.locks = locks
            for action in self.every_action():
                with self.subTest(locks=locks, action=action.__name__):
                    name, words = self.refusal(action)
                    self.assertEqual(name, "UnsavedWork")
                    self.assertIn("Somebody at this computer has unsaved work.", words)

    def test_the_name_on_a_lock_alone_refuses_nothing_and_the_refusal_ends_with_its_holder(self):
        self.answers()
        for locks in ([lock(0)], [lock(953)], [lock(1000, who="Some program")], [lock(1000, what="sleep:idle", mode="block")], []):
            self.locks = locks
            for action in self.every_action():
                with self.subTest(locks=locks, action=action.__name__):
                    self.assertTrue(json.loads(action(None))["ok"])

    def test_a_restart_waits_for_an_update_and_for_a_program_that_holds_it(self):
        self.answers()
        for self.update in ("PREPARING", "TRANSFERRING_ROOT", "VERIFYING", "COMMITTING", "SOMETHING_NEW"):
            for action in (self.ops.reboot, self.ops.poweroff):
                self.assertEqual(self.refusal(action)[0], "UpdateRunning")
        self.update, self.locks = "READY_TO_RESTART", [lock(0, who="Installer", what="shutdown:sleep", mode="block")]
        self.assertEqual(self.refusal(self.ops.reboot)[0], "ShutdownHeld")

    def test_restart_and_shutdown_run_through_the_real_run_command_and_after_the_answer(self):
        self.service.run_command = real_run_command()
        for action, verb in ((self.ops.reboot, "reboot"), (self.ops.poweroff, "poweroff")):
            self.ran.clear()
            self.answers()
            self.assertTrue(json.loads(action(None))["ok"])
            self.assertEqual(self.ran[-1][0], "systemd-run")
            self.assertIn("--on-active=3s", self.ran[-1])
            self.assertEqual(self.ran[-1][-2:], ["systemctl", verb])

    def test_a_restart_systemd_did_not_take_is_a_failure(self):
        self.service.run_command = real_run_command()
        self.answers(**{"systemd-run": (1, "Failed to start transient timer unit")})
        self.assertRaises(dbus.exceptions.DBusException, self.ops.reboot, None)

    def test_every_call_of_run_command_fits_it(self):
        """No caller passes an argument the real one does not take."""
        import inspect
        takes = inspect.signature(real_run_command())
        for file in [SERVER, *(SERVER.parent / "appmage_dbus_server").glob("*.py")]:
            for node in ast.walk(ast.parse(file.read_text())):
                if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "run_command":
                    with self.subTest(f"{file.name}:{node.lineno}"):
                        takes.bind(*node.args, **{keyword.arg: None for keyword in node.keywords if keyword.arg})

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
