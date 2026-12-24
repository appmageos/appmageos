"""A shared-screen session shows the one named user's desktop, or the login screen when that was allowed;
never anyone else's. Who is at the screen is read when it is decided, and again while the login screen shows."""
import json
import logging
import os
import pathlib
import pwd
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
LIB = ROOT / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(LIB))
import dbus  # noqa: E402
from appmage_dbus_server import remote_sessions, remote_state  # noqa: E402

ME = pwd.getpwuid(os.getuid())


class Screen(unittest.TestCase):
    """This account plays the login screen and, by its real name, the named user; "ben" is someone else."""

    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp(prefix="ss-", dir="/tmp"))
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        self.sockets = []
        self.addCleanup(lambda: [s.close() for s in self.sockets])
        self.people = {}
        for name, value in {"OWNER": os.getuid(), "ROOT": self.root / "sessions", "RUN_USER": self.root / "run"}.items():
            patcher = mock.patch.object(remote_state, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def listen(self, path):
        path.parent.mkdir(parents=True, exist_ok=True)
        item = socket.socket(socket.AF_UNIX)
        item.bind(str(path))
        self.sockets.append(item)

    def desktop(self, uid, *names):
        for name in ("bus", *(names or ("wayland-1",))):
            self.listen(self.root / "run" / str(uid) / name)

    def at_screen(self, *people):
        patcher = mock.patch.object(remote_state, "people_at_screen", return_value=dict(people))
        patcher.start()
        self.addCleanup(patcher.stop)

    def login_is(self, *names):
        patcher = mock.patch.object(remote_state, "LOGIN_ACCOUNTS", names)
        patcher.start()
        self.addCleanup(patcher.stop)


class Decision(Screen):
    def test_the_named_user_at_the_screen_is_shown(self):
        self.desktop(ME.pw_uid)
        self.at_screen((ME.pw_name, ME.pw_uid))
        for allow in (True, False):
            target = remote_state.shared_screen(ME.pw_name, allow)
            self.assertEqual((target["username"], target["consoleState"], target["waylandDisplay"]), (ME.pw_name, "active_desktop", "wayland-1"))

    def test_nobody_at_the_screen_shows_the_login_screen_only_when_allowed(self):
        self.desktop(ME.pw_uid)
        self.login_is(ME.pw_name)
        self.at_screen()
        target = remote_state.shared_screen("ann", True)
        self.assertEqual((target["username"], target["uid"], target["consoleState"]), (None, ME.pw_uid, "login_screen"))
        for allow in (False, None, "true", 1):
            with self.assertRaisesRegex(remote_state.NotShared, "no active Wayland desktop"):
                remote_state.shared_screen("ann", allow)

    def test_someone_else_at_the_screen_is_refused(self):
        self.desktop(ME.pw_uid)
        self.login_is(ME.pw_name)
        self.at_screen(("ben", 1002))
        for allow in (True, False):
            with self.assertRaisesRegex(remote_state.SomeoneElse, "someone else is signed in"):
                remote_state.shared_screen("ann", allow)

    def test_without_a_name_nobody_is_picked(self):
        self.desktop(ME.pw_uid)
        self.at_screen((ME.pw_name, ME.pw_uid))
        for name in (None, ""):
            with self.assertRaises(remote_state.NotShared):
                remote_state.shared_screen(name, True)

    def test_a_private_desktop_is_not_at_the_screen(self):
        sessions = [
            {"session": "1", "uid": 959, "user": "greeter", "seat": "seat0", "class": "greeter"},
            {"session": "2", "uid": 1002, "user": "ben", "seat": None, "class": "user", "tty": "appmage-remote/x"},
            {"session": "3", "uid": 1001, "user": "ann", "seat": "seat0", "class": "user"},
            {"session": "4", "uid": 1003, "user": "cat", "seat": "seat0"},
        ]
        with mock.patch.object(remote_state.subprocess, "run", return_value=mock.Mock(stdout=json.dumps(sessions))):
            self.assertEqual(remote_state.people_at_screen(), {"ann": 1001, "cat": 1003})
        with mock.patch.object(remote_state.subprocess, "run", side_effect=subprocess.TimeoutExpired("loginctl", 5)):
            with self.assertRaises(subprocess.TimeoutExpired):
                remote_state.people_at_screen()

    def test_the_desktop_is_the_lowest_wayland_socket(self):
        self.desktop(ME.pw_uid, "wayland-10", "wayland-2", "wayland-1")
        (self.root / "run" / str(ME.pw_uid) / "wayland-0").write_text("not a socket")
        self.assertEqual(remote_state.wayland_display(ME.pw_uid), "wayland-1")
        self.assertIsNone(remote_state.wayland_display(4_000_000))


class Root1(Screen):
    def create(self, **request):
        operations = remote_sessions.RemoteSessionOperations(mock.Mock(log=logging.getLogger("test-shared-screen")))
        return operations.validate_descriptor(json.dumps({"sessionId": "s1", "mode": "shadow", **request}))

    def refused(self, text, code, **request):
        with self.assertRaisesRegex(dbus.exceptions.DBusException, text) as caught:
            self.create(**request)
        self.assertEqual(caught.exception.get_dbus_name(), f"org.appmage.Root1.Error.{code}")

    def test_a_request_without_a_name_is_refused_whoever_is_there(self):
        self.desktop(ME.pw_uid)
        self.at_screen((ME.pw_name, ME.pw_uid))
        self.refused("needs the name", "ScreenUserRequired")
        self.refused("needs the name", "ScreenUserRequired", allowLoginScreen=True)

    def test_the_caller_cannot_say_who_is_at_the_screen(self):
        self.desktop(ME.pw_uid)
        self.at_screen(("ben", 1002))
        self.refused("someone else is signed in", "SomeoneElseAtScreen", username=ME.pw_name, allowLoginScreen=True, consoleState="login_screen", uid=1, waylandDisplay="wayland-9")

    def test_nothing_to_share_says_which_kind(self):
        self.at_screen()
        self.login_is("root")
        self.refused("no active Wayland", "NotAtScreen", username=ME.pw_name)
        self.refused("no active physical", "NoScreen", username=ME.pw_name, allowLoginScreen=True)

    def test_what_was_allowed_stays_with_the_session(self):
        self.desktop(ME.pw_uid)
        self.at_screen((ME.pw_name, ME.pw_uid))
        descriptor = self.create(username=ME.pw_name, sharedUser="ben", allowLoginScreen="yes", uid=1)
        self.assertEqual((descriptor["sharedUser"], descriptor["allowLoginScreen"], descriptor["uid"]), (ME.pw_name, False, ME.pw_uid))

    def test_a_session_that_begins_at_the_login_screen_awaits_a_yes_until_the_agent_brings_it(self):
        self.desktop(ME.pw_uid)
        self.at_screen((ME.pw_name, ME.pw_uid))
        self.assertIs(self.create(username=ME.pw_name, awaitsYes=True)["awaitsYes"], False, "it can never show the login screen")
        descriptor = self.create(username=ME.pw_name, allowLoginScreen=True, awaitsYes=False)
        self.assertEqual((descriptor["username"], descriptor["awaitsYes"]), (ME.pw_name, True), "signed in since the agent looked")
        self.at_screen()
        with mock.patch.object(remote_state, "shared_screen", return_value={"username": None, "uid": ME.pw_uid, "gid": os.getgid(), "waylandDisplay": "wayland-1", "consoleState": "login_screen"}):
            descriptor = self.create(username=ME.pw_name, allowLoginScreen=True, awaitsYes=False)
        self.assertIs(descriptor["awaitsYes"], True)
        service = mock.Mock(log=logging.getLogger("test-shared-screen"))
        operations = remote_sessions.RemoteSessionOperations(service)
        directory = self.root / "sessions" / "s1"
        remote_state.prepare(directory, os.getgid())
        remote_state.write(directory, descriptor)
        with mock.patch.object(operations, "session_dir", return_value=directory), mock.patch.object(operations, "unit_active", return_value=True):
            for request, waits in ({"rejoin": True}, True), ({"rejoin": True, "desktopAllowed": "yes"}, True), ({"rejoin": True, "desktopAllowed": True}, False), ({"rejoin": True}, True):
                answer = json.loads(operations.reconnect(json.dumps({"sessionId": "s1", **request}), None))
                self.assertEqual((remote_state.read(directory)["awaitsYes"], answer["state"]), (waits, "media-restarting" if waits else "media-rejoined"))
                self.assertEqual(service.run_command.called, waits, "a viewer that waits gets a fresh worker")
                service.run_command.reset_mock()

    def test_an_input_only_session_follows_the_same_rule_without_the_login_screen(self):
        self.desktop(ME.pw_uid, "wayland-2", "wayland-1")
        self.at_screen((ME.pw_name, ME.pw_uid))
        descriptor = self.create(mode="input", username=ME.pw_name, allowLoginScreen=True)
        self.assertEqual((descriptor["mode"], descriptor["sharedUser"], descriptor["allowLoginScreen"], descriptor["waylandDisplay"]), ("input", ME.pw_name, False, "wayland-1"))
        self.refused("needs the name", "ScreenUserRequired", mode="input")
        self.at_screen(("ben", 1002))
        self.refused("someone else is signed in", "SomeoneElseAtScreen", mode="input", username=ME.pw_name)
        self.at_screen()
        self.login_is("root")
        self.refused("no active Wayland", "NotAtScreen", mode="input", username=ME.pw_name, allowLoginScreen=True)

    def test_a_private_desktop_begins_at_its_login_screen(self):
        self.refused("takes no user name", "InvalidArgument", mode="virtual", username=ME.pw_name)
        self.refused("takes no user name", "InvalidArgument", username=ME.pw_name, mode="virtual", loginState="authenticated")
        with mock.patch.object(remote_sessions.pwd, "getpwnam", return_value=ME):
            self.assertEqual(self.create(mode="virtual")["loginState"], "awaiting-credentials")

    def test_not_knowing_who_is_there_refuses(self):
        with mock.patch.object(remote_state, "people_at_screen", side_effect=OSError("no logind")):
            self.refused("could not be read", "ScreenUnknown", username=ME.pw_name, allowLoginScreen=True)


@unittest.skipUnless(shutil.which("jq") and shutil.which("setpriv"), "needs jq and setpriv")
class Worker(Screen):
    """The real appmage-remote-sessionctl, with stand-ins for systemd, the stream and who is at the screen."""

    def setUp(self):
        super().setUp()
        self.log = self.root / "log"
        self.log.write_text("")
        self.people_file = self.root / "people"
        self.say()
        tools = self.root / "bin"
        tools.mkdir()
        self.tool(tools / "systemctl", f'echo "systemctl $*" >> {self.log}')
        self.tool(tools / "setpriv", 'while [[ "$1" == --* ]]; do shift; done; exec "$@"')
        self.tool(self.root / "streamd", f'echo "stream as $(id -un) state=$(jq -r .consoleState {self.root}/sessions/s1/descriptor.json)" >> {self.log}; exec sleep 30')
        self.tool(self.root / "powersave", "exit 0")
        reader = self.root / "remote_state.py"
        reader.write_text(f'''import json, pathlib, sys
sys.path.insert(0, {str(LIB)!r})
from appmage_dbus_server import remote_state as r
r.OWNER, r.ROOT, r.RUN_USER = {os.getuid()}, pathlib.Path({str(self.root / "sessions")!r}), pathlib.Path({str(self.root / "run")!r})
r.LOGIN_ACCOUNTS = ({ME.pw_name!r},)
r.people_at_screen = lambda: json.loads(pathlib.Path({str(self.people_file)!r}).read_text())
r.main(sys.argv)
''')
        text = (LIB / "appmage-remote-sessionctl").read_text()
        for old, new in {
            "python3 -I /usr/lib/appmage/appmage_dbus_server/remote_state.py": f"{sys.executable} {reader}",
            "/run/appmage/remote-sessions": str(self.root / "sessions"),
            "/usr/bin/appmage-remote-sessiond": str(self.root / "streamd"),
            "/usr/lib/appmage/appmage-remote-wifi-powersave": str(self.root / "powersave"),
        }.items():
            self.assertIn(old, text)
            text = text.replace(old, new)
        self.script = self.root / "sessionctl"
        self.script.write_text(text)
        self.script.chmod(0o755)
        self.env = {**os.environ, "PATH": f"{tools}:{os.environ['PATH']}"}
        self.desktop(ME.pw_uid)
        self.directory = self.root / "sessions" / "s1"
        remote_state.prepare(self.directory, os.getgid())

    def tool(self, path, body):
        path.write_text(f"#!/usr/bin/env bash\n{body}\n")
        path.chmod(0o755)

    def say(self, **people):
        fresh = self.people_file.with_suffix(".new")
        fresh.write_text(json.dumps(people))
        fresh.replace(self.people_file)

    def start(self, **descriptor):
        remote_state.write(self.directory, {"sessionId": "s1", "mode": "shadow", **descriptor})
        process = subprocess.Popen(["bash", str(self.script), "media", "s1"], env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        self.addCleanup(self.stop, process)
        return process

    def stop(self, process):
        try:
            os.killpg(process.pid, 9)
        except ProcessLookupError:
            pass
        process.wait()

    def until(self, text, count=1):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if self.log.read_text().count(text) >= count:
                return
            time.sleep(0.05)
        self.fail(f"{text!r} not seen in: {self.log.read_text()}")

    def test_someone_else_signing_in_ends_a_shared_login_screen(self):
        process = self.start(sharedUser="ann", allowLoginScreen=True)
        self.until("state=login_screen")
        self.say(ben=1002)
        self.assertEqual(process.wait(timeout=15), 2, "the unit does not start it again on 2")
        self.assertFalse(self.directory.exists())
        self.assertEqual(self.log.read_text().count("stream as"), 1, "nothing of the other person was streamed")
        self.assertIn("systemctl stop --no-block appmage-remote-input@s1.service", self.log.read_text())

    def test_the_named_user_signing_in_goes_on_with_their_desktop(self):
        # One account plays both parts here, so only the recorded state tells them apart.
        process = self.start(sharedUser=ME.pw_name, allowLoginScreen=True)
        self.until("state=login_screen")
        self.say(**{ME.pw_name: ME.pw_uid})
        self.until("state=active_desktop")
        self.assertIsNone(process.poll())
        self.assertIn("systemctl restart appmage-remote-input@s1.service", self.log.read_text())
        self.assertEqual(remote_state.read(self.directory)["username"], ME.pw_name)

    def test_after_a_sign_in_nothing_is_shown_before_the_yes(self):
        process = self.start(sharedUser=ME.pw_name, allowLoginScreen=True, awaitsYes=True)
        self.until("state=login_screen")
        self.say(**{ME.pw_name: ME.pw_uid})
        time.sleep(2.5)
        self.assertIsNone(process.poll())
        self.assertEqual(self.log.read_text().count("stream as"), 1, "only the login screen was streamed")
        self.assertNotIn("systemctl restart", self.log.read_text())
        broker = subprocess.run(["bash", str(self.script), "input", "s1"], env=self.env, capture_output=True, text=True, timeout=15)
        self.assertEqual((broker.returncode, "waits for the yes" in broker.stdout), (0, True), broker.stderr)
        remote_state.write(self.directory, {**remote_state.read(self.directory), "awaitsYes": False})
        self.until("state=active_desktop")
        self.assertIn("systemctl restart appmage-remote-input@s1.service", self.log.read_text())

    def test_a_sign_in_before_the_session_was_there_waits_too(self):
        self.say(**{ME.pw_name: ME.pw_uid})
        self.start(sharedUser=ME.pw_name, username=ME.pw_name, uid=ME.pw_uid, consoleState="active_desktop", allowLoginScreen=True, awaitsYes=True)
        time.sleep(1.5)
        self.assertNotIn("stream as", self.log.read_text())
        remote_state.write(self.directory, {**remote_state.read(self.directory), "awaitsYes": False})
        self.until("state=active_desktop")

    def test_someone_else_signing_in_while_it_waits_ends_it(self):
        self.say(**{ME.pw_name: ME.pw_uid})
        process = self.start(sharedUser=ME.pw_name, allowLoginScreen=True, awaitsYes=True)
        time.sleep(1)
        self.say(ben=1002)
        self.assertEqual(process.wait(timeout=15), 2)
        self.assertNotIn("stream as", self.log.read_text())

    def test_a_worker_that_starts_again_decides_again(self):
        self.say(ben=1002)
        process = self.start(sharedUser="ann", allowLoginScreen=True, username=None, uid=ME.pw_uid, consoleState="login_screen")
        self.assertEqual(process.wait(timeout=15), 2)
        self.assertNotIn("stream as", self.log.read_text())

    def test_an_input_only_worker_that_starts_again_decides_again(self):
        self.say(**{ME.pw_name: ME.pw_uid})
        self.start(mode="input", sharedUser=ME.pw_name, username=ME.pw_name, uid=ME.pw_uid)
        self.until("state=active_desktop")
        for people in ({"ben": 1002}, {}):
            with self.subTest(people=people):
                remote_state.prepare(self.directory, os.getgid())
                self.say(**people)
                process = self.start(mode="input", sharedUser=ME.pw_name, username=ME.pw_name, uid=ME.pw_uid)
                self.assertEqual(process.wait(timeout=15), 2)
                self.assertFalse(self.directory.exists())
        self.assertEqual(self.log.read_text().count("stream as"), 1)

    def test_a_shared_screen_that_nobody_watched_for_ten_minutes_is_not_started_again(self):
        def after(minutes, seen=None, people=True, **descriptor):
            self.say(**({ME.pw_name: ME.pw_uid} if people else {}))
            (self.directory / "viewer-seen").unlink(missing_ok=True)
            remote_state.write(self.directory, {"sessionId": "s1", "mode": "shadow", "sharedUser": ME.pw_name, "username": ME.pw_name,
                                                "uid": ME.pw_uid, "gid": os.getgid(), "waylandDisplay": "wayland-1", "consoleState": "active_desktop", **descriptor})
            for name, age in (("descriptor.json", minutes), ("viewer-seen", seen)):
                if age is not None:
                    (self.directory / name).touch()
                    os.utime(self.directory / name, (time.time() - age * 60,) * 2)
            self.log.write_text("")
            process = subprocess.Popen(["bash", str(self.script), "media", "s1"], env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            self.addCleanup(self.stop, process)
            try:
                return process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                return "runs"

        self.assertEqual(after(9), "runs")
        self.assertEqual(after(11), 2)
        self.assertNotIn("stream as", self.log.read_text())
        self.assertEqual(after(600, seen=3), "runs", "somebody watched three minutes ago")
        self.assertEqual(after(600, seen=11), 2)
        self.assertEqual(after(9, people=False), 1, "nobody is signed in: tried again")
        self.assertEqual(after(11, people=False), 2, "but not for ever")
        self.assertEqual(after(600, mode="virtual", sharedUser=None), "runs", "a private desktop never ends for this")
        self.assertEqual(remote_state.read(self.directory)["mode"], "virtual", "Root1's close removes a session, not this")
        self.assertIn("Duration::from_secs(600)", (LIB.parents[3] / "subsystems/web-runtime/appmage-streamd/src/session/viewer.rs").read_text())

    def test_a_shared_login_screen_that_its_worker_ends_is_not_started_again(self):
        self.tool(self.root / "streamd", f'echo "stream as x" >> {self.log}; exit 2')
        process = self.start(sharedUser="ann", allowLoginScreen=True)
        self.assertEqual(process.wait(timeout=15), 2)
        self.assertEqual(self.log.read_text().count("stream as"), 1)

    def test_without_the_login_screen_right_nothing_is_shown_when_nobody_is_there(self):
        process = self.start(sharedUser="ann", username="ann", uid=ME.pw_uid)
        self.assertEqual(process.wait(timeout=15), 1)
        self.assertNotIn("stream as", self.log.read_text())
        self.assertTrue(self.directory.exists())


if __name__ == "__main__":
    unittest.main()
