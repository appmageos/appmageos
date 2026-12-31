"""The desktop of a trial's container: who may ask for it, the one-time password, and one session for the guest's life."""
import http.server
import importlib.machinery
import importlib.util
import io
import json
import os
import pathlib
import pwd
import signal
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import remote_sessions, remote_state, trial_desktop, users  # noqa: E402

PROGRAM = ROOT / "mkosi.extra/usr/lib/appmage/appmage-trial-desktop"
UNITS = ROOT / "mkosi.extra/usr/lib/systemd/system"
TOKEN = "canary-token"
REAL_SLEEP = time.sleep


def program():
    loader = importlib.machinery.SourceFileLoader("appmage_trial_desktop", str(PROGRAM))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


class GuestApi(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True


def guest_api(path, answers):
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            status, text = answers.get(self.path, (404, "not found"))
            self.send_response(status)
            self.send_header("Content-Length", str(len(text)))
            self.end_headers()
            self.wfile.write(text.encode())

        def address_string(self):
            return "guest"

        def log_message(self, *_):
            pass
    server = GuestApi(str(path), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class Base(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = pathlib.Path(folder.name)
        self.calls, self.password, self.shadow = [], None, "!"
        self.mark, self.api = self.dir / "container", self.dir / "incus.sock"
        self.mark.write_text("lxc")
        self.answers = {"/1.0/config/user.appmage.trial-record": (200, "a" * 64)}
        server = guest_api(self.api, self.answers)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.sessions = self.dir / "sessions"
        me = pwd.struct_passwd(("appmage-agent", "x", os.getuid(), os.getgid(), "", "/", "/bin/false"))
        self.running, self.uid = set(), 0
        self.skipped, self.at, self.people = 0, {}, []   # seconds slept; what happens during a program; who is signed in
        clock = time.monotonic
        os.utime(self.mark, (1000, 1000))
        for target, name, value in (
                (trial_desktop, "CONTAINER_MARK", self.mark), (trial_desktop, "GUEST_API", str(self.api)), (trial_desktop, "SYSTEMD", self.mark),
                (trial_desktop, "STATE", self.dir), (trial_desktop, "SESSION_FILE", self.dir / "trial-desktop.json"),
                (trial_desktop, "FAILED_PLAN", self.dir / "failed"), (trial_desktop, "PLAN_IN_FORCE", self.dir / "in-force"), (trial_desktop, "SIGNING_IN", self.dir / "signing-in"),
                (trial_desktop, "PLAN_SECONDS", 0.2), (trial_desktop, "START_SECONDS", 0.2), (trial_desktop.time, "monotonic", lambda: clock() + self.skipped),
                (trial_desktop.os, "geteuid", lambda: self.uid), (trial_desktop.time, "sleep", self.sleep),
                (remote_state, "ROOT", self.sessions), (remote_state, "OWNER", os.getuid()), (remote_sessions, "REMOTE_ROOT", self.sessions),
                (pwd, "getpwnam", lambda _name: me), (subprocess, "run", self.run_program)):
            patcher = mock.patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.log = mock.Mock()
        self.remote = remote_sessions.RemoteSessionOperations(types.SimpleNamespace(run_command=lambda *_, **__: "", log=self.log))
        self.desktop = trial_desktop.TrialDesktop(self.remote)

    def sleep(self, seconds):
        self.skipped += seconds
        self.tick()

    def tick(self):
        pass

    def run_program(self, args, **options):
        self.calls.append(args)
        happens = self.at.get(" ".join(args[:2]))
        if happens:
            happens(args)
        done = types.SimpleNamespace(returncode=0, stdout="", stderr="")
        if args[0] == "chpasswd":
            self.password = options["input"].strip().split(":", 1)[1]
            self.shadow = "hash"
        elif args[0] == "usermod":
            self.shadow = args[2]
        elif args[:2] == ["systemctl", "start"]:
            self.running.add(args[-1])
        elif args[:2] == ["systemctl", "stop"]:
            self.running -= set(args[2:])
        elif args[:2] == ["systemctl", "is-active"]:
            done.stdout = "active" if args[2] in self.running else "inactive"
            done.returncode = int(args[2] not in self.running)
        elif args[:2] == ["systemctl", "show"]:
            done.stdout = "\n".join(f"ControlGroup=\nActiveState={'active' if unit in self.running else 'inactive'}\n" for unit in args if unit.endswith(".service"))
        elif args[:2] == ["loginctl", "list-sessions"]:
            done.stdout = json.dumps(self.people)
        return done

    def too_slow(self, what):
        """The next WHAT takes longer than its time limit, once."""
        def late(args):
            del self.at[what]
            raise subprocess.TimeoutExpired(args, 5)
        self.at[what] = late

    def asked(self, sid="s-1", **more):
        return {"sessionId": sid, "agentManagerUrl": "https://relay.invalid", "signalingToken": TOKEN, "displayTarget": {"width": 1280, "height": 720}, **more}

    def ask(self, command, asked):
        """The program as the host calls it: (exit status, its answer)."""
        out = io.StringIO()
        with mock.patch.object(sys, "stdin", types.SimpleNamespace(buffer=io.BytesIO(json.dumps(asked).encode()))), mock.patch.object(sys, "stdout", out), mock.patch.object(sys, "stderr", io.StringIO()) as said:
            status = program().main(["appmage-trial-desktop", command])
        self.assertNotIn(TOKEN, out.getvalue() + said.getvalue() + repr(self.calls))
        return status, json.loads(out.getvalue())

    def refused(self, code, call, *args):
        with self.assertRaises(trial_desktop.Refused) as caught:
            call(*args)
        self.assertEqual(caught.exception.code, code)

    def state(self, sid="s-1", **change):
        directory = self.sessions / sid
        descriptor = {**remote_state.read(directory), **change}
        if change:
            remote_state.write(directory, descriptor)
        return descriptor


class WhoMayAsk(Base):
    def test_a_trials_container(self):
        self.assertEqual(self.ask("open", self.asked()), (0, {"ok": True, "state": "starting"}))
        self.assertEqual(self.running, {"appmage-trial-desktop@s-1.service"})

    def nothing_happens(self):
        for command in ("open", "reconnect", "resize", "close"):
            self.assertEqual(self.ask(command, self.asked()), (1, {"ok": False, "code": "NOT_A_TRIAL"}))
        self.assertEqual((self.calls, self.sessions.exists()), ([], False))

    def test_not_an_installed_computer_a_live_system_or_a_virtual_machine(self):
        self.mark.unlink()   # systemd writes it in containers only
        with mock.patch.object(trial_desktop, "SYSTEMD", self.dir):
            self.nothing_happens()
            self.assertEqual(program().main(["x", "lock"]), 1)
        self.assertEqual(self.calls, [], "the live account keeps its password")

    def test_not_a_persons_own_container(self):
        for answer in ((404, "not found"), (200, ""), (200, "yes"), (200, "a" * 63), (200, "a" * 64 + "b"), (403, "a" * 64)):
            self.answers["/1.0/config/user.appmage.trial-record"] = answer
            self.nothing_happens()

    def test_not_a_container_of_another_program(self):
        with mock.patch.object(trial_desktop, "GUEST_API", str(self.dir / "none")):
            self.nothing_happens()

    def test_not_an_ordinary_person(self):
        self.uid = 1000
        self.nothing_happens()

    def test_what_makes_no_sense_is_refused(self):
        for asked in ({}, [], {"sessionId": "../x"}, self.asked(agentManagerUrl=None), self.asked(agentManagerUrl="file:///etc")):
            status, answer = self.ask("open", asked)
            self.assertEqual((status, answer["ok"]), (1, False))
        self.assertFalse(self.running)


class OneSession(Base):
    def test_another_one_is_refused_also_after_close(self):
        self.desktop.open(self.asked())
        self.refused("SESSION_TAKEN", self.desktop.open, self.asked("s-2"))
        self.desktop.close(self.asked())
        self.assertFalse((self.sessions / "s-1").exists())
        self.refused("SESSION_TAKEN", self.desktop.open, self.asked("s-2"))
        for call in (self.desktop.reconnect, self.desktop.resize, self.desktop.close):
            self.refused("NOT_FOUND", call, self.asked("s-2"))

    def test_after_a_restart_of_the_guest_only_the_same_one_opens(self):
        self.desktop.open(self.asked())
        subprocess.Popen(["rm", "-rf", str(self.sessions)]).wait()   # /run is empty after a restart
        self.refused("SESSION_TAKEN", self.desktop.open, self.asked("s-2"))
        self.assertEqual(self.desktop.open(self.asked()), {"state": "starting"})
        (self.dir / "trial-desktop.json").write_text("damaged")
        self.refused("SESSION_TAKEN", self.desktop.open, self.asked())

    def test_a_new_viewer_gets_the_stream_only_after_the_one_before_has_ended(self):
        self.desktop.open(self.asked())
        media = "appmage-remote-media@s-1.service"
        self.assertEqual(self.desktop.reconnect(self.asked(signalingToken="two")), {"state": "starting"})
        self.assertNotIn(media, self.running, "nothing is shown before the sign-in")
        self.state(loginState="authenticated")
        self.running.add(media)
        self.calls.clear()
        self.assertEqual(self.desktop.open(self.asked(signalingToken="three")), {"state": "media-restarting"})
        steps = [args[1] for args in self.calls if args[0] == "systemctl"]
        self.assertEqual(steps, ["stop", "show", "start", "start"])
        self.assertEqual(self.calls[-1], ["systemctl", "start", media])
        self.assertEqual(self.state()["signalingToken"], "three")

    def test_a_log_out_while_the_stream_ends_is_not_undone(self):
        self.desktop.open(self.asked())
        self.state(loginState="authenticated")
        media = "appmage-remote-media@s-1.service"
        self.at["systemctl stop"] = lambda _args: self.state(loginState="awaiting-credentials", username=None)
        self.assertEqual(self.desktop.reconnect(self.asked(signalingToken="two")), {"state": "starting"})
        self.assertEqual((self.state()["loginState"], self.state()["signalingToken"]), ("awaiting-credentials", "two"))
        self.assertNotIn(media, self.running, "the login screen is not shown")

    def test_of_two_new_viewers_the_later_one_stays(self):
        self.desktop.open(self.asked())
        self.state(loginState="authenticated")
        stopping, go_on, done = threading.Event(), threading.Event(), []

        def slow_stop(_args):
            stopping.set()
            go_on.wait(5)
        self.at["systemctl stop"] = slow_stop
        waits = mock.patch.object(trial_desktop.time, "sleep", REAL_SLEEP)
        waits.start()
        self.addCleanup(waits.stop)
        first = threading.Thread(target=lambda: done.append(self.desktop.reconnect(self.asked(signalingToken="one"))))
        first.start()
        stopping.wait(5)
        second = threading.Thread(target=lambda: done.append(self.desktop.reconnect(self.asked(signalingToken="two"))))
        second.start()
        second.join(0.2)
        self.assertTrue(second.is_alive(), "it waits for the first")
        go_on.set()
        for thread in (first, second):
            thread.join(10)
        self.assertEqual((len(done), self.state()["signalingToken"]), (2, "two"))

    def test_a_new_viewer_starts_a_killed_sign_in_unit_again(self):
        self.desktop.open(self.asked())
        self.state(loginState="awaiting-credentials")
        self.running.clear()
        self.assertEqual(self.desktop.reconnect(self.asked()), {"state": "starting"})
        self.assertEqual(self.running, {"appmage-trial-desktop@s-1.service"})

    def test_what_the_host_gave_up_does_not_go_on(self):
        def forever(_args):
            signal.raise_signal(signal.SIGALRM)
        self.at["systemctl start"] = forever
        self.assertEqual(self.ask("open", self.asked()), (1, {"ok": False, "code": "NOT_STARTED"}))
        self.assertLess(program().ANSWER_SECONDS, 20)

    def test_a_stream_that_does_not_end_keeps_its_token(self):
        self.desktop.open(self.asked())
        self.state(loginState="authenticated")
        with mock.patch.object(self.remote, "ended", return_value=False):
            self.refused("STREAM_NOT_ENDED", self.desktop.reconnect, self.asked(signalingToken="two"))
        self.assertEqual(self.state()["signalingToken"], TOKEN)


class SignIn(Base):
    def setUp(self):
        super().setUp()
        self.answer, self.given, self.while_open = {"type": "auth-result", "ok": True}, [], []
        self.first_answers = []
        ranges = mock.patch.object(users.UserOperations, "allocate_subids")
        self.ranges = ranges.start()
        self.addCleanup(ranges.stop)
        self.desktop.open(self.asked())
        self.door = self.sessions / "s-1" / "auth.sock"
        (self.dir / "in-force").write_text("")
        test = self

        class Handler(socketserver.StreamRequestHandler):
            def handle(self):
                test.given.append(json.loads(self.rfile.readline()))
                test.while_open.append((test.shadow, test.pam()))
                answer = test.first_answers.pop(0) if test.first_answers else test.answer
                if answer.get("ok"):
                    test.state(loginState="authenticated")
                self.wfile.write(b'{"type":"auth-progress","step":"verified"}\n' + (json.dumps(answer) + "\n").encode())
        self.handler, self.ticks = Handler, 0
        self.open_door()

    def pam(self):
        """What /etc/pam.d/appmage-remote is told when it asks."""
        return program().main(["appmage-trial-desktop", "signing-in"])

    def test_the_remote_sign_in_of_the_live_account_stays_refused_elsewhere(self):
        (self.dir / "signing-in").write_text("")
        self.assertEqual(self.pam(), 0)
        self.answers.clear()   # no trial's guest
        self.assertEqual(self.pam(), 1)
        self.answers["/1.0/config/user.appmage.trial-record"] = (200, "a" * 64)
        self.mark.unlink()     # an installed computer or a live system
        self.assertEqual(self.pam(), 1)
        rules = [line.split(None, 1) for line in (ROOT / "mkosi.extra/etc/pam.d/appmage-remote").read_text().splitlines() if line and line[0] != "#"]
        for kind in ("auth", "account"):
            lines = [rule for name, rule in rules if name == kind and "pam_nologin" not in rule]
            self.assertEqual(lines, ["[success=1 default=ignore] pam_succeed_if.so user != appmage quiet",
                                     "requisite    pam_exec.so quiet /usr/lib/appmage/appmage-trial-desktop signing-in", "include      system-local-login"])

    def test_the_sign_in_helper_admits_no_other_system_account_and_decides_before_it_says_yes(self):
        code = (ROOT / "subsystems/web-runtime/remote-sessiond/pam_session.c").read_text()
        rule = 'if (!user || (user->pw_uid < 1000 && (user->pw_uid == 0 || strcmp(username, "appmage") != 0 || strcmp(user->pw_name, "appmage") != 0)))'
        self.assertEqual(code.count("< 1000"), 1)
        order = [code.index(part) for part in ("pam_acct_mgmt(", rule, '"VERIFIED', "pam_open_session(")]
        self.assertEqual(order, sorted(order), "PAM decides, then this rule, and only then is it a yes")

    def open_door(self):
        server = GuestApi(str(self.door), self.handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def signs_in_after_all(self):
        """The rest of run: signed in once, then the session is closed."""
        def tick():
            if self.state()["loginState"] == "authenticated":
                subprocess.Popen(["rm", "-rf", str(self.sessions / "s-1")]).wait()
        self.tick = tick
        self.desktop.run("s-1")
        self.assertEqual((self.given[-1]["password"], self.shadow), (self.password, "!"))

    def test_the_session_before_that_logind_still_closes_is_waited_for(self):
        self.people = [{"session": "4", "user": "appmage", "uid": os.getuid(), "class": "user"}]
        tries = []

        def closed(_args):
            tries.append(self.password)
            if len(tries) == 3:
                self.people = []
        self.at["loginctl list-sessions"] = closed
        self.signs_in_after_all()
        self.assertEqual((tries, len(self.given)), ([None] * 3, 1), "no password is made while it is there")

    def test_a_program_that_ignores_the_log_out_does_not_end_the_trial(self):
        self.people = [{"session": "4", "user": "appmage", "uid": os.getuid(), "class": "user"},
                       {"session": "9", "user": "somebody", "uid": os.getuid() + 1, "class": "user"},
                       {"session": "5", "user": "appmage", "uid": os.getuid(), "class": "manager"}]
        ended = []

        def end(args):
            ended.append((args, self.skipped))
            self.people = self.people[1:]
        self.at["loginctl kill-session"] = end
        self.signs_in_after_all()
        self.assertEqual([args for args, _ in ended], [["loginctl", "kill-session", "--signal=KILL", "4"]], "only what the visitor left")
        self.assertGreaterEqual(ended[0][1], trial_desktop.LEFTOVER_SECONDS, "it gets time to end by itself")

    def test_a_no_that_passes_does_not_end_the_trial(self):
        no = {"type": "auth-result", "ok": False, "error": "This user already has an active desktop."}
        self.first_answers = [no, no]
        self.signs_in_after_all()
        self.assertEqual(len({one["password"] for one in self.given}), 3, "a new password for each try")

    def test_a_door_that_does_not_answer_yet(self):
        self.door.unlink()
        early = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.addCleanup(early.close)
        early.bind(str(self.door))   # bound, but nobody listens yet
        looks = []

        def tick():
            looks.append(1)
            if len(looks) == 2:
                self.door.unlink()
                self.open_door()
            if self.state()["loginState"] == "authenticated":
                subprocess.Popen(["rm", "-rf", str(self.sessions / "s-1")]).wait()
        self.tick = tick
        self.desktop.run("s-1")
        self.assertEqual((len(self.given), self.shadow), (1, "!"))

    def test_systemd_and_logind_that_take_too_long_are_asked_again(self):
        for what in ("systemctl show", "loginctl list-sessions", "systemctl start"):
            with self.subTest(what=what):
                self.too_slow(what)
        self.signs_in_after_all()
        self.assertEqual((self.at, len(self.given)), ({}, 1))

    def test_a_desktop_that_ended_ends_the_trial_and_stops_everything_first(self):
        full_disk = mock.patch.object(remote_state, "write", side_effect=OSError)
        self.addCleanup(mock.patch.stopall)

        def tick():
            if self.ticks == 0:
                full_disk.start()
                self.running.discard("appmage-remote-session@s-1.service")
            self.ticks += 1
        self.tick = tick
        self.running.add("appmage-remote-media@s-1.service")
        with self.assertRaises(OSError):
            self.desktop.run("s-1")
        self.assertFalse(self.running & {"appmage-remote-media@s-1.service", "appmage-remote-session@s-1.service"})

    def test_a_failed_plan_from_before_this_start_says_nothing(self):
        (self.dir / "failed").write_text("{}")
        os.utime(self.dir / "failed", (999, 999))
        self.signs_in_after_all()

    def tick(self):
        """Signed in: the session is closed at the third look."""
        self.ticks += 1
        if self.ticks == 3:
            subprocess.Popen(["rm", "-rf", str(self.sessions / "s-1")]).wait()

    def test_boxes_get_their_range_of_user_ids_before_the_desktop_starts(self):
        self.ranges.side_effect = lambda name: self.assertNotIn(self.remote.units("s-1")[2], self.running)
        self.desktop.run("s-1")
        self.ranges.assert_called_once_with("appmage")

    def test_without_that_range_the_trial_goes_on_and_the_log_says_so(self):
        self.ranges.side_effect = ValueError("Invalid subuid entry")
        with self.assertLogs("trial-desktop", "WARNING") as said:
            self.desktop.run("s-1")
        self.assertEqual(len(self.given), 1)
        self.assertIn("Boxes", said.output[0])

    def test_a_password_for_one_sign_in(self):
        self.desktop.run("s-1")
        self.assertEqual(self.given, [{"username": "appmage", "password": self.password}])
        self.assertGreaterEqual(len(self.password), 32)
        self.assertEqual((self.while_open, self.shadow), ([("hash", 0)], "!"))
        self.assertEqual(self.pam(), 1, "a remote desktop is refused for the account at any other time")
        self.assertNotIn(self.password, repr(self.calls) + repr(self.log.mock_calls))
        self.assertNotIn("appmage-remote-media@s-1.service", self.running, "the login session starts the stream, after the sign-in")

    def test_a_refused_sign_in_locks_too_and_says_nothing_of_it(self):
        self.answer = {"type": "auth-result", "ok": False, "error": "no"}
        self.tick = lambda: None
        with self.assertRaises(trial_desktop.Refused) as caught:
            self.desktop.run("s-1")
        self.assertEqual((caught.exception.code, self.shadow), ("SIGN_IN_FAILED", "!"))
        self.assertEqual(len(self.given), 4, "the private desktop closes its door at the fifth no")
        self.assertNotIn(self.password, str(caught.exception))

    def test_without_this_starts_plan_there_is_no_desktop(self):
        (self.dir / "in-force").unlink()
        (self.dir / "plan-applied.json").write_text("{}")   # from a start before this one
        with mock.patch.object(trial_desktop.time, "sleep"):
            self.refused("NO_PLAN", self.desktop.run, "s-1")
        (self.dir / "in-force").write_text("")
        (self.dir / "failed").write_text("{}")
        self.refused("NO_PLAN", self.desktop.run, "s-1")
        self.assertEqual((self.given, self.password), ([], None))

    def test_after_a_log_out_again_but_not_without_end(self):
        self.tick = lambda: self.state(loginState="awaiting-credentials")
        self.refused("TOO_MANY_SIGN_INS", self.desktop.run, "s-1")
        self.assertEqual(len(self.given), 5)
        self.assertEqual(len({one["password"] for one in self.given}), 5)
        self.assertFalse(self.running & {"appmage-remote-media@s-1.service", "appmage-remote-session@s-1.service"})
        for call in (self.desktop.reconnect, self.desktop.open):
            self.refused("DESKTOP_ENDED", call, self.asked())
        self.assertEqual(self.desktop.close(self.asked()), {"state": "closed"})

    def test_the_unit_locks_before_and_after_however_it_ended(self):
        unit = (UNITS / "appmage-trial-desktop@.service").read_text()
        self.assertIn("\nExecStartPre=/usr/lib/appmage/appmage-trial-desktop lock\n", unit)
        self.assertIn("\nExecStopPost=/usr/lib/appmage/appmage-trial-desktop lock\n", unit)
        self.answers.clear()   # also when Incus doesn't answer any more
        self.shadow = "hash"
        self.assertEqual(program().main(["x", "lock"]), 0)
        self.assertEqual(self.shadow, "!")


if __name__ == "__main__":
    unittest.main()
