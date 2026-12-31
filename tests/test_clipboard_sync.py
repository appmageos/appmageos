import importlib.machinery
import importlib.util
import base64
import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock


SCRIPT = pathlib.Path(__file__).parents[1] / "mkosi.extra/usr/bin/appmage-clipboard-sync"


def load_module():
    loader = importlib.machinery.SourceFileLoader("appmage_clipboard_sync", str(SCRIPT))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


class ClipboardSyncTests(unittest.TestCase):
    def setUp(self):
        self.sync = load_module()
        # As with Xwayland running, whatever machine the test runs on.
        x11 = mock.patch.object(self.sync, "x11_env", return_value={})
        x11.start()
        self.addCleanup(x11.stop)

    def test_only_the_accounts_own_display_is_used(self):
        owners = {"/tmp/.X11-unix/X0": 31337, "/tmp/.X11-unix/X1": self.sync.os.getuid()}
        with mock.patch.dict(self.sync.os.environ, clear=False) as env, \
                mock.patch.object(self.sync.glob, "glob", return_value=list(owners)), \
                mock.patch.object(self.sync.os, "lstat", side_effect=lambda path: mock.Mock(st_uid=owners[path])):
            env.pop("DISPLAY", None)
            self.assertEqual(self.sync.detect_x11_display(), ":1")
            owners["/tmp/.X11-unix/X1"] = 31337
            self.assertIsNone(self.sync.detect_x11_display())

    def test_missing_helper_disables_only_that_direction(self):
        with mock.patch.object(self.sync.shutil, "which", side_effect=lambda name: None if name == "clipnotify" else f"/usr/bin/{name}"):
            self.assertFalse(self.sync.commands_available(("clipnotify", "xclip", "wl-copy"), "test"))
            self.assertTrue(self.sync.commands_available(("wl-paste", "xclip"), "test"))

    def test_failed_clipnotify_is_rate_limited(self):
        failed = subprocess.CompletedProcess(["clipnotify"], 1)
        with mock.patch.object(self.sync.subprocess, "run", return_value=failed) as run:
            with mock.patch.object(self.sync, "retry_delay", side_effect=RuntimeError("stop")) as delay:
                with self.assertRaisesRegex(RuntimeError, "stop"):
                    self.sync.x11_to_wayland()
        run.assert_called_once()
        delay.assert_called_once()

    def test_clipnotify_spawn_error_is_rate_limited(self):
        with mock.patch.object(self.sync.subprocess, "run", side_effect=FileNotFoundError):
            with mock.patch.object(self.sync, "retry_delay", side_effect=RuntimeError("stop")) as delay:
                with self.assertRaisesRegex(RuntimeError, "stop"):
                    self.sync.x11_to_wayland()
        delay.assert_called_once()

    def test_wayland_watcher_exit_is_rate_limited(self):
        with mock.patch.object(self.sync, "watch_wayland_once", return_value=1) as watch:
            with mock.patch.object(self.sync, "retry_delay", side_effect=RuntimeError("stop")) as delay:
                with self.assertRaisesRegex(RuntimeError, "stop"):
                    self.sync.wayland_to_x11()
        watch.assert_called_once()
        delay.assert_called_once()

    def test_a_picture_or_files_copied_in_an_x11_program_are_not_turned_into_text(self):
        for offered in ("text/uri-list\nUTF8_STRING", "image/jpeg", "image/png\nUTF8_STRING", "application/octet-stream"):
            with self.subTest(offered=offered), mock.patch.object(self.sync.subprocess, "run", side_effect=[
                subprocess.CompletedProcess(["clipnotify"], 0, ""),
                subprocess.CompletedProcess(["xclip"], 0, f"TARGETS\n{offered}\n"),
                RuntimeError("the next change"),
            ]) as run:
                with self.assertRaisesRegex(RuntimeError, "the next change"):
                    self.sync.x11_to_wayland()
                self.assertEqual([call.args[0][0] for call in run.call_args_list], ["clipnotify", "xclip", "clipnotify"], "nothing is read or copied")

    def test_only_text_on_the_wayland_clipboard_is_passed_on(self):
        text = base64.b64encode(b"hello") + b"\n"
        with tempfile.TemporaryDirectory() as folder:
            tool = pathlib.Path(folder, "wl-paste")
            tool.write_text('#!/bin/sh\nprintf "%s\\n" $TYPES\n')
            tool.chmod(0o755)
            nothing = b"\n"
            for types, expected in (("text/plain", text), ("text/plain;charset=utf-8 text/html", text), ("UTF8_STRING", text), ("text/plain text/uri-list-x", text),
                                    ("text/uri-list text/plain", nothing), ("image/jpeg", nothing), ("image/png text/plain", nothing), ("application/octet-stream", nothing), ("", nothing)):
                line = subprocess.run(["bash", "-c", self.sync.WATCH_TEXT], input=b"hello", capture_output=True, check=True,
                                      env={"PATH": f"{folder}:{self.sync.os.environ['PATH']}", "TYPES": types}).stdout
                self.assertEqual(line, expected, types)

    def test_the_same_text_is_handed_over_again_after_a_picture_in_an_x11_program(self):
        copied, handed_over = iter(("A", None, "A")), []

        def run(command, **options):
            if command[0] == "clipnotify":
                run.now = next(copied, "end")
                if run.now == "end":
                    raise RuntimeError("the end")
                return subprocess.CompletedProcess(command, 0, "")
            if command[0] == "wl-copy":
                handed_over.append(options["input"])
                return subprocess.CompletedProcess(command, 0, "")
            if "TARGETS" in command:
                return subprocess.CompletedProcess(command, 0, "UTF8_STRING\n" if run.now else "image/png\n")
            return subprocess.CompletedProcess(command, 0, run.now)

        with mock.patch.object(self.sync.subprocess, "run", side_effect=run):
            with self.assertRaisesRegex(RuntimeError, "the end"):
                self.sync.x11_to_wayland()
        self.assertEqual(handed_over, ["A", "A"])

    def test_the_same_text_is_handed_over_again_after_a_picture_on_the_wayland_clipboard(self):
        with tempfile.TemporaryDirectory() as folder:
            tool = pathlib.Path(folder, "wl-paste")
            tool.write_text('#!/bin/sh\nprintf "%s\\n" $TYPES\n')
            tool.chmod(0o755)
            lines = [subprocess.run(["bash", "-c", self.sync.WATCH_TEXT], input=data, capture_output=True, check=True,
                                    env={"PATH": f"{folder}:{self.sync.os.environ['PATH']}", "TYPES": types}).stdout
                     for types, data in (("text/plain", b"A"), ("image/png", b"picture"), ("text/plain", b"A"))]
        watcher, handed_over = mock.Mock(stdout=[line for line in lines if line]), []

        def start(command, **_options):
            if command[0] == "wl-paste":
                return watcher
            return mock.Mock(communicate=lambda input, timeout: handed_over.append(input))

        with mock.patch.object(self.sync.subprocess, "Popen", side_effect=start):
            self.sync.watch_wayland_once()
        self.assertEqual(handed_over, [b"A", b"A"])

    def test_wayland_watch_line_keeps_multiline_clipboard_content(self):
        value = "first line\nsecond line\n"
        encoded_line = base64.b64encode(value.encode()) + b"\n"
        self.assertEqual(self.sync.decode_wayland_value(encoded_line), value)

    def test_detect_display_prefers_explicit_env(self):
        with mock.patch.dict(self.sync.os.environ, {"DISPLAY": ":7"}, clear=False):
            self.assertEqual(self.sync.detect_x11_display(), ":7")

    def test_detect_display_falls_back_to_bound_x_socket(self):
        environ = {k: v for k, v in self.sync.os.environ.items() if k != "DISPLAY"}
        with mock.patch.dict(self.sync.os.environ, environ, clear=True):
            with mock.patch.object(self.sync.glob, "glob", return_value=["/tmp/.X11-unix/X1"]), \
                    mock.patch.object(self.sync.os, "lstat", return_value=mock.Mock(st_uid=self.sync.os.getuid())):
                self.assertEqual(self.sync.detect_x11_display(), ":1")

    def test_detect_display_none_when_xwayland_absent(self):
        environ = {k: v for k, v in self.sync.os.environ.items() if k != "DISPLAY"}
        with mock.patch.dict(self.sync.os.environ, environ, clear=True):
            with mock.patch.object(self.sync.glob, "glob", return_value=[]):
                self.assertIsNone(self.sync.detect_x11_display())


if __name__ == "__main__":
    unittest.main()
