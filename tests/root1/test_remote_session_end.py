"""A remote session's folder goes only when its programs have really ended: nobody is watched unseen."""
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
import dbus  # noqa: E402
from appmage_dbus_server import remote_sessions, remote_state  # noqa: E402

UNIT = "appmage-remote-{}@{}.service"


class Systemd:
    """systemctl for the units of the test. `ignores`: "stop" ends only by force, "all" not even then."""

    def __init__(self, cgroups):
        self.cgroups, self.running, self.calls = cgroups, {}, []
        self.logins, self.logind = {}, "answers"

    def start(self, unit, ignores=None):
        self.running[unit] = ignores
        (self.cgroups / unit).mkdir(exist_ok=True)
        self.populated(unit, True)

    def populated(self, unit, yes):
        (self.cgroups / unit / "cgroup.events").write_text(f"populated {int(yes)}\nfrozen 0\n")

    def end(self, unit):
        # systemd gives up on "all": the unit is "failed", its process is still there.
        if self.running.pop(unit, None) != "all":
            self.populated(unit, False)

    def run(self, command, **options):
        answer = types.SimpleNamespace(returncode=0, stdout="", stderr="")
        self.calls.append(command)
        if command[0] == "loginctl":
            if self.logind == "hangs":
                raise subprocess.TimeoutExpired(command, options.get("timeout"))
            if self.logind != "answers":
                answer.returncode, answer.stdout = self.logind
            elif command[1] == "list-sessions":
                answer.stdout = json.dumps([{"session": item, "tty": tty} for item, tty in self.logins.items()])
            elif command[1] == "terminate-session":
                self.logins.pop(command[2], None)
            else:
                answer.returncode = int(command[2] not in self.logins)
        if command[0] != "systemctl":
            return answer
        units = [word for word in command[2:] if word.endswith(".service")]
        if command[1] == "show" and "StatusText" in command:
            answer.stdout = "link=connected viewer=yes\n"
        elif command[1] == "show":
            answer.stdout = "\n".join(f"ControlGroup=/{unit}\nActiveState={'active' if unit in self.running else 'failed'}\n" for unit in units)
        elif command[1] == "stop":
            for unit in units:
                if unit in self.running and not self.running[unit]:
                    self.end(unit)
            answer.returncode = int(any(unit in self.running for unit in units))
        elif command[1] == "kill":
            for unit in units:
                if unit in self.running:
                    self.end(unit)
        return answer


class EndTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.sessions, cgroups = pathlib.Path(folder.name, "sessions"), pathlib.Path(folder.name, "cgroups")
        cgroups.mkdir()
        self.systemd = Systemd(cgroups)
        self.log = mock.Mock()
        self.root = remote_sessions.RemoteSessionOperations(types.SimpleNamespace(
            sender_uid=lambda _sender: 1000, log=self.log, run_command=lambda *_, **__: ""))
        for target, name, value in ((remote_state, "ROOT", self.sessions), (remote_state, "OWNER", os.getuid()), (remote_sessions, "REMOTE_ROOT", self.sessions),
                                    (remote_sessions, "CGROUPS", cgroups), (remote_sessions, "KILLED_SECONDS", 0.2), (remote_sessions, "LOGIN_END_SECONDS", 0.3), (remote_sessions.subprocess, "run", self.systemd.run)):
            patcher = mock.patch.object(target, name, value, create=True)
            patcher.start()
            self.addCleanup(patcher.stop)

    def open(self, sid, ignores=None, mode="shadow"):
        remote_state.prepare(self.sessions / sid, os.getgid())
        remote_state.write(self.sessions / sid, {"sessionId": sid, "uid": 1000, "username": "ravi", "mode": mode, "createdAt": sid})
        for part in ("media", "input"):
            self.systemd.start(UNIT.format(part, sid), ignores if part == "media" else None)

    def open_sessions(self):
        return [path.name for path in self.sessions.iterdir() if path.name != ".locks"]

    def signs(self):
        return [session["sessionId"] for session in json.loads(self.root.here("sender"))["sessions"]]

    def test_a_session_that_ends_when_asked_goes_at_once(self):
        self.open("a")
        self.root.close("a", "sender")
        self.assertEqual((self.signs(), self.open_sessions(), self.systemd.running), ([], [], {}))
        self.assertFalse([call for call in self.systemd.calls if call[1] == "kill"], "no force without need")

    def test_a_worker_that_ignores_the_request_is_ended_by_force(self):
        self.open("a", ignores="stop")
        self.root.close("a", "sender")
        self.assertEqual((self.signs(), self.open_sessions(), self.systemd.running), ([], [], {}))

    def test_a_worker_that_cannot_be_ended_keeps_its_folder_and_its_sign(self):
        self.open("a", ignores="all")
        with self.assertRaises(dbus.exceptions.DBusException):
            self.root.close("a", "sender")
        self.assertEqual(self.signs(), ["a"])
        self.assertIn("could not be ended", self.log.error.call_args.args[0])
        self.systemd.populated(UNIT.format("media", "a"), False)  # it is gone at last
        self.assertEqual(self.signs(), [])
        self.root.close("a", "sender")
        self.assertFalse((self.sessions / "a").exists())

    def test_a_new_session_replaces_the_old_one_only_when_that_has_ended(self):
        self.open("stuck", ignores="all")
        self.open("slow", ignores="stop")
        self.root.cleanup_stale("new", "ravi", "shadow")
        self.assertEqual(self.signs(), ["stuck"])
        self.assertFalse((self.sessions / "slow").exists())

    def test_a_folder_whose_worker_is_gone_keeps_no_sign_and_a_reconnect_brings_it_back(self):
        self.open("a")
        for unit in list(self.systemd.running):
            self.systemd.end(unit)
        self.assertEqual(self.signs(), [])
        self.assertTrue((self.sessions / "a").exists(), "looking removes nothing")
        self.systemd.start(UNIT.format("media", "a"))
        self.assertEqual(self.signs(), ["a"])

    def test_without_a_clear_answer_from_logind_the_session_stays_listed(self):
        for number, logind in enumerate(("hangs", (1, ""), (0, ""), (0, "no json"), (0, "{}x"), (0, "null"), (0, "[1]"))):
            sid = f"s{number}"
            self.open(sid)
            self.systemd.logins["7"], self.systemd.logind = f"appmage-remote/{sid}", logind
            with self.subTest(logind=logind):
                with self.assertRaises(Exception):
                    self.root.close(sid, "sender")
                self.assertTrue((self.sessions / sid).exists())
                self.assertIn("could not be ended", self.log.error.call_args.args[0])
                self.root.cleanup_stale("new", "ravi", "shadow")
                self.assertTrue((self.sessions / sid).exists())
            self.systemd.logind = "answers"
            self.root.close(sid, "sender")
            self.assertEqual((self.systemd.logins, (self.sessions / sid).exists()), ({}, False))

    def test_a_login_that_logind_does_not_know_any_more_has_ended(self):
        self.open("a")
        self.systemd.logins["3"] = "appmage-remote/other"
        self.root.close("a", "sender")
        self.assertFalse((self.sessions / "a").exists())
        self.assertEqual(self.systemd.logins, {"3": "appmage-remote/other"}, "nobody else's login is touched")

    def test_not_known_is_not_ended(self):
        self.open("a")
        for answer in (types.SimpleNamespace(returncode=1, stdout=""), types.SimpleNamespace(returncode=0, stdout="ActiveState=inactive\n")):
            with mock.patch.object(remote_sessions.subprocess, "run", lambda *_, answer=answer, **__: answer):
                self.assertFalse(self.root.ended(self.root.units("a")))
        with mock.patch.object(remote_sessions.subprocess, "run", side_effect=subprocess.TimeoutExpired("systemctl", 5)):
            self.assertFalse(self.root.ended(self.root.units("a")))


if __name__ == "__main__":
    unittest.main()
