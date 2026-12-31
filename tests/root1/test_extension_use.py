"""A system extension stays while a program uses it. Real processes, a real folder as the extension, the real helper script."""
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
LIB = ROOT / "mkosi.extra/usr/lib/appmage"
sys.path[:0] = [str(LIB), str(pathlib.Path(__file__).resolve().parent)]
from appmage_dbus_server import extension_use  # noqa: E402


class ExtensionUse(unittest.TestCase):
    def setUp(self):
        self.root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        (self.root / "releases").mkdir()
        (self.root / "releases/extension-release.appmage-demo").touch()
        self.tool = self.root / "demo-tool"
        shutil.copy2(shutil.which("sleep"), self.tool)
        self.script = self.root / "demo-script"
        self.script.write_text("#!/bin/sh\necho ready\nread line\n")
        self.script.chmod(0o755)
        self.listed = [self.tool, self.script]
        # Only the programs of this test: an ordinary account may not look at the others.
        self.pids = [os.getpid()]
        proc = mock.Mock(glob=lambda _pattern: [pathlib.Path("/proc") / str(pid) for pid in self.pids])
        for name, value in (("RELEASES", self.root / "releases"), ("files", self.files), ("PROC", proc)):
            self.enterContext(mock.patch.object(extension_use, name, value))

    def files(self, _name):
        return frozenset(map(str, self.listed))

    def run_tool(self, *command, **options):
        child = subprocess.Popen(command, **options)
        self.addCleanup(child.wait, 5)
        self.addCleanup(child.kill)
        self.pids.append(child.pid)
        return child

    def test_a_program_that_may_not_be_looked_at_is_not_a_no(self):
        with mock.patch.object(extension_use, "_paths", side_effect=PermissionError()), mock.patch.object(sys, "stderr"):
            self.assertEqual(extension_use.main("demo"), extension_use.USE_UNKNOWN)
        with mock.patch.object(extension_use, "_paths", side_effect=ProcessLookupError()):
            self.assertEqual(extension_use.main("demo"), 0, "it ended")

    def test_a_running_program_a_script_and_an_open_file_are_found_and_named(self):
        self.assertEqual(extension_use.users("demo"), [])
        self.run_tool(str(self.tool), "60")
        self.assertEqual(extension_use.users("demo"), ["demo-tool"])
        script = self.run_tool(str(self.script), stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.addCleanup(script.stdin.close)
        self.addCleanup(script.stdout.close)
        script.stdout.readline()
        self.assertEqual(extension_use.users("demo"), ["demo-script", "demo-tool"])
        with self.tool.open("rb"):
            self.assertEqual(len(extension_use.users("demo")), 3, "this test has it open")

    def test_the_extensions_own_services_do_not_count(self):
        self.run_tool(str(self.tool), "60")
        with mock.patch.object(extension_use, "_own", return_value=True):
            self.assertEqual(extension_use.users("demo"), [])
        folder = self.root / "1"
        folder.mkdir()
        for path, own in (("0::/system.slice/appmage-demo-bootstrap.service", True), ("0::/system.slice/appmage-demonstration.service", False),
                          ("0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-x.scope", False)):
            (folder / "cgroup").write_text(path + "\n")
            self.assertIs(extension_use._own(folder, "demo"), own, path)

    def test_the_answer_names_them_and_changes_nothing(self):
        with mock.patch.object(extension_use, "users", return_value=["a", "b"]), mock.patch.object(sys, "stderr") as said:
            self.assertEqual(extension_use.main("demo"), extension_use.IN_USE)
        self.assertIn("still used by: a, b. Close", said.write.call_args[0][0])


class Files(unittest.TestCase):
    def test_the_list_of_an_extension(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(extension_use, "RELEASES", pathlib.Path(folder)):
            with mock.patch.object(extension_use.subprocess, "run") as run:
                self.assertEqual(extension_use.files("demo"), frozenset(), "not part of the running system: nothing to ask")
                run.assert_not_called()
                (pathlib.Path(folder) / "extension-release.appmage-demo").touch()
                run.return_value.stdout = "usr/\nusr/bin/\nusr/bin/demo tool\n"
                self.assertEqual(extension_use.files("demo"), {"/usr/bin/demo tool"})
                run.return_value.stdout = ""
                with self.assertRaises(extension_use.Unknown):
                    extension_use.files("demo")
            with mock.patch.object(extension_use.subprocess, "run", side_effect=OSError()), mock.patch.object(sys, "stderr"):
                self.assertEqual(extension_use.main("demo"), extension_use.USE_UNKNOWN, "unknown is not a yes")


class Helper(unittest.TestCase):
    """appmage-subsystemctl itself, with stand-ins for what it calls. It works on no path of this computer that exists."""

    def test_nothing_is_stopped_or_deleted_while_it_is_used(self):
        with tempfile.TemporaryDirectory() as folder:
            log = pathlib.Path(folder) / "log"
            for name in ("systemctl", "systemd-sysext", "rm", "mv", "mkdir", "python3"):
                tool = pathlib.Path(folder) / name
                tool.write_text(f"#!/bin/sh\necho {name} >> {log}\n" + ("exit 75\n" if name == "python3" else ""))
                tool.chmod(0o755)
            for command in ("uninstall", "disable"):
                log.write_text("")
                done = subprocess.run(["bash", str(LIB / "appmage-subsystemctl"), command, "test-extension-that-is-not-there"],
                                      env={"PATH": f"{folder}:{os.environ['PATH']}"}, capture_output=True, text=True, timeout=30, check=False)
                self.assertEqual((done.returncode, log.read_text().split()), (75, ["python3"]), command)


if __name__ == "__main__":
    unittest.main()
