import importlib.util
import json
import os
import pathlib
import pwd
import subprocess
import tempfile
import unittest
from unittest import mock


SCRIPT = pathlib.Path(__file__).parents[1] / "mkosi.extra/usr/lib/appmage/appmage-remote-login-session.py"
SPEC = importlib.util.spec_from_file_location("appmage_remote_login_session", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class RemoteLoginLifecycleTest(unittest.TestCase):
    def test_the_session_token_is_in_no_command_line(self):
        calls = []

        def run(args, **options):
            calls.append((args, options.get("env") or {}))
            return mock.Mock(returncode=1 if "import-environment" in args else 0, stdout="", stderr="stop here")

        with mock.patch.object(MODULE.subprocess, "run", run):
            MODULE.start_desktop_services("x", 1000, 1000, "wayland-9", "canary-token")
        self.assertFalse([args for args, _env in calls if any("canary-token" in str(part) for part in args)])
        self.assertTrue(any(env.get("APPMAGE_OS_SESSION_TOKEN") == "canary-token" for _args, env in calls))

    def randr(self, hangs):
        """A stand-in for wlr-randr that takes too long the first `hangs` times."""
        asked = []

        def run(args, **options):
            asked.append(args)
            if len(asked) <= hangs:
                raise MODULE.subprocess.TimeoutExpired(args, options["timeout"])
            outputs = [{"name": "HEADLESS-1", "enabled": True, "modes": [{"width": 1280, "height": 720, "current": True}]}]
            return mock.Mock(returncode=0, stdout=json.dumps(outputs), stderr="")
        return asked, run

    def test_a_compositor_that_answers_late_once_is_asked_again(self):
        asked, run = self.randr(1)
        with mock.patch.object(MODULE.subprocess, "run", run), mock.patch.object(MODULE.time, "sleep"):
            self.assertIsNone(MODULE.configure_headless_output(os.getuid(), "wayland-9", "1280", "720"))
        self.assertGreater(len(asked), 1)

    def test_a_compositor_that_never_answers_ends_the_sign_in_with_a_message(self):
        """The person is told, in plain words, and the half-started desktop is gone."""
        with tempfile.TemporaryDirectory() as folder:
            session_dir = pathlib.Path(folder)
            (session_dir / "descriptor.json").write_text(json.dumps({"displayTarget": {}}))
            desktop = subprocess.Popen(["sleep", "60"], start_new_session=True)
            self.addCleanup(lambda: desktop.poll() is None and desktop.kill())
            helper = mock.Mock(pid=desktop.pid, poll=desktop.poll, wait=desktop.wait)
            helper.stdout.readline.side_effect = ["VERIFIED\n", f"OK {os.getuid()} {os.getgid()} {desktop.pid}\n"]
            clock = iter(range(0, 100000, 3))
            sent = []
            asked, run = self.randr(10**6)
            connection = mock.MagicMock()
            connection.makefile.return_value.readline.return_value = b'{"username": "ann", "password": "made-up"}\n'
            listener = mock.Mock()
            listener.accept.return_value = (connection, None)
            agent = pwd.struct_passwd(("appmage-agent", "x", os.getuid(), os.getgid(), "", "/", "/bin/false"))
            with mock.patch.object(MODULE.sys, "argv", ["x", "session-1"]), \
                    mock.patch.object(MODULE.remote_state, "session_dir", return_value=session_dir), \
                    mock.patch.object(MODULE.remote_state, "read", return_value={"displayTarget": {}}), \
                    mock.patch.object(MODULE.remote_state, "write") as written, \
                    mock.patch.object(MODULE.socket, "socket", return_value=listener), \
                    mock.patch.object(MODULE.os, "chown"), mock.patch.object(MODULE.os, "chmod"), \
                    mock.patch.object(pwd, "getpwnam", return_value=agent), \
                    mock.patch.object(MODULE, "has_active_graphical_session", return_value=False), \
                    mock.patch.object(MODULE, "wait_for_wayland", return_value=("wayland-9", None)), \
                    mock.patch.object(MODULE, "send", lambda _connection, payload: sent.append(payload)), \
                    mock.patch.object(MODULE.time, "monotonic", lambda: next(clock)), mock.patch.object(MODULE.time, "sleep"), \
                    mock.patch.object(MODULE.subprocess, "Popen", return_value=helper), \
                    mock.patch.object(MODULE.subprocess, "run", run):
                self.assertEqual(MODULE.main(), 1)
            self.assertEqual((sent[-1]["type"], sent[-1]["ok"]), ("auth-result", False))
            self.assertIn("took too long", sent[-1]["error"])
            self.assertNotIn("wlr-randr", sent[-1]["error"])
            self.assertIsNotNone(desktop.poll(), "the half-started desktop is ended")
            self.assertEqual(written.call_args.args[1]["loginState"], "startup-failed")

    def test_any_step_that_takes_too_long_is_a_plain_error(self):
        for step in ("issue_os_session_token", "create_private_audio_sink", "start_desktop_services"):
            late = MODULE.subprocess.TimeoutExpired(["tool", "--secret"], 5)
            steps = {"wait_for_wayland": ("wayland-9", None), "configure_headless_output": None,
                     "issue_os_session_token": ("token", None), "create_private_audio_sink": (None, None), "start_desktop_services": None}
            with self.subTest(step=step), mock.patch.multiple(
                    MODULE, **{name: mock.Mock(return_value=value) for name, value in steps.items() if name != step},
                    **{step: mock.Mock(side_effect=late)}):
                _display, _sink, error = MODULE.start_private_desktop(mock.Mock(), "ann", 1000, 1000, "s", "1280", "720", mock.Mock())
                self.assertIn("connect again", error)
                self.assertNotIn("--secret", error)

    def test_a_hanging_token_tool_is_a_plain_error(self):
        def run(args, **options):
            raise MODULE.subprocess.TimeoutExpired(args, options["timeout"])
        with mock.patch.multiple(MODULE, wait_for_wayland=mock.Mock(return_value=("wayland-9", None)),
                                 configure_headless_output=mock.Mock(return_value=None)), \
                mock.patch.object(MODULE.subprocess, "run", run):
            _display, _sink, error = MODULE.start_private_desktop(mock.Mock(), "ann", 1000, 1000, "s", "1280", "720", mock.Mock())
        self.assertIn("connect again", error)
        self.assertNotIn("runuser", error)

    def test_logins_that_can_not_be_listed_are_not_taken_for_none(self):
        """And the sign-in goes on listening: every try gets an answer."""
        sent = []
        connection = mock.MagicMock()
        connection.makefile.return_value.readline.return_value = b'{"username": "ann", "password": "made-up"}\n'
        listener = mock.Mock()
        listener.accept.return_value = (connection, None)

        def run(args, **options):
            raise MODULE.subprocess.TimeoutExpired(args, options["timeout"])
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(MODULE.sys, "argv", ["x", "session-1"]), \
                mock.patch.object(MODULE.remote_state, "session_dir", return_value=pathlib.Path(folder)), \
                mock.patch.object(MODULE.remote_state, "read", return_value={}), \
                mock.patch.object(MODULE.remote_state, "write"), \
                mock.patch.object(MODULE.socket, "socket", return_value=listener), \
                mock.patch.object(MODULE.os, "chown"), mock.patch.object(MODULE.os, "chmod"), \
                mock.patch.object(pwd, "getpwnam", return_value=mock.Mock(pw_gid=1)), \
                mock.patch.object(MODULE, "send", lambda _connection, payload: sent.append(payload)), \
                mock.patch.object(MODULE.subprocess, "Popen") as started, \
                mock.patch.object(MODULE.subprocess, "run", run):
            self.assertEqual(MODULE.main(), 1)
        started.assert_not_called()
        self.assertEqual(len(sent), MODULE.MAX_ATTEMPTS)
        self.assertTrue(all("busy" in answer["error"] for answer in sent))

    def test_logout_returns_descriptor_and_files_to_prelogin_agent(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            session_dir = pathlib.Path(temporary_dir) / "session"
            session_dir.mkdir()
            descriptor_path = session_dir / "descriptor.json"
            worker_log = session_dir / "worker.log"
            descriptor = {
                "sessionId": "session-1",
                "mode": "virtual",
                "username": "appmage",
                "uid": 1000,
                "gid": 1000,
                "waylandDisplay": "wayland-2",
                "loginState": "authenticated",
                "authenticatedAt": "2026-08-09T00:00:00Z",
                "signalingToken": "preserved",
            }
            descriptor_path.write_text(json.dumps(descriptor))
            worker_log.write_text("log")
            agent = pwd.struct_passwd(("appmage-agent", "x", 961, 961, "", "/", "/bin/false"))

            with mock.patch.object(pwd, "getpwnam", return_value=agent), \
                    mock.patch.object(MODULE.remote_state, "OWNER", os.getuid()), \
                    mock.patch.object(MODULE.os, "fchown") as chown:
                MODULE.return_to_greeter(session_dir, descriptor)

            saved = json.loads(descriptor_path.read_text())
            self.assertEqual(saved["loginState"], "awaiting-credentials")
            self.assertIsNone(saved["username"])
            self.assertIsNone(saved["uid"])
            self.assertNotIn("waylandDisplay", saved)
            self.assertNotIn("authenticatedAt", saved)
            self.assertEqual(saved["signalingToken"], "preserved")
            self.assertTrue(any(call.args[1:] == (961, 961) for call in chown.call_args_list), "the worker's log")
            self.assertTrue(any(call.args[1:] == (-1, 961) for call in chown.call_args_list), "the folder's group only")
            self.assertEqual(descriptor_path.stat().st_mode & 0o777, 0o640)


if __name__ == "__main__":
    unittest.main()
