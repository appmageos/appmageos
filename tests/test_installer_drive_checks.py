"""Checks of a drive run beside the installer service: one that hangs holds up nobody, and none runs under an installation."""
import ast
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

from tests.installer_test_support import load_installer

MODULE = load_installer("appmage_installerd_drive_checks")
CHECKS = MODULE.drive_checks


class Refused(Exception):
    def __init__(self, message="", name=""):
        super().__init__(message)


class Answers:
    def __init__(self):
        self.got, self.came = [], threading.Condition()

    def __call__(self, value):
        with self.came:
            self.got.append(value["refused"] if isinstance(value, dict) else value)
            self.came.notify_all()

    def wait(self, count=1, seconds=10):
        with self.came:
            self.came.wait_for(lambda: len(self.got) >= count, seconds)
            return list(self.got)


def program(started):
    """A check that writes down that it started; the drive "hangs" never answers."""
    def command(drive):
        started.append(drive)
        return ["sleep", "600"] if drive.startswith("hangs") else ["echo", json.dumps({"refused": None if drive == "ok" else "WINDOWS_HIBERNATED"})]
    return command


class DriveChecksTest(unittest.TestCase):
    def checks(self, deadline=100):
        self.started = []
        checks = CHECKS.DriveChecks(program(self.started), deadline)
        self.addCleanup(checks.stop)
        return checks

    def test_the_answer_of_the_program_is_the_answer(self):
        checks = self.checks()
        for drive, refused in (("ok", None), ("windows", "WINDOWS_HIBERNATED")):
            answers = Answers()
            checks.ask(drive, answers)
            self.assertEqual(answers.wait(), [refused])

    def test_a_check_that_fails_is_never_a_yes(self):
        for command in (["false"], ["echo", "nothing"], ["echo", "{}"], ["/nonexistent"]):
            answers = Answers()
            CHECKS.DriveChecks(lambda _drive: command).ask("d", answers)
            self.assertEqual(answers.wait(), ["OTHER_SYSTEM_NOT_CHECKED"], command)

    def test_the_sizes_to_offer_come_with_the_answer(self):
        for said in ({"refused": None, "space": {"choices": []}}, {"refused": "WINDOWS_HIBERNATED"}):
            got, came = [], threading.Event()
            CHECKS.DriveChecks(lambda _drive, said=said: ["echo", json.dumps(said)]).ask("d", lambda answer: (got.append(answer), came.set()))
            self.assertTrue(came.wait(10))
            self.assertEqual(got, [said])

    def test_two_drives_that_hang_each_end_at_their_own_deadline(self):
        checks, answers, begin = self.checks(deadline=1), Answers(), time.monotonic()
        checks.ask("hangs-1", answers)
        checks.ask("hangs-2", answers)
        self.assertLess(time.monotonic() - begin, 0.5, "asking never waits")
        self.assertEqual(answers.wait(2), ["DRIVE_CHECK_TOO_SLOW"] * 2)
        self.assertLess(time.monotonic() - begin, 8)
        checks.ask("ok", answers)
        self.assertEqual(answers.wait(3)[2], None, "the next drive is checked as usual")

    def test_one_drive_is_checked_once_for_all_who_ask(self):
        checks, answers = self.checks(deadline=1), Answers()
        for _ in range(3):
            checks.ask("hangs", answers)
        self.assertEqual(len(answers.wait(3)), 3)
        self.assertEqual(self.started, ["hangs"])

    def test_a_check_that_can_not_be_ended_is_not_started_again(self):
        checks, answers = self.checks(deadline=1), Answers()
        with mock.patch.object(CHECKS, "end", return_value=False):
            checks.ask("hangs", answers)
            answers.wait()
            checks.ask("hangs", answers)
            self.assertEqual(answers.wait(2), ["DRIVE_CHECK_TOO_SLOW"] * 2)
            self.assertFalse(checks.stop())
        self.assertEqual(self.started, ["hangs"])

    def test_stop_ends_the_running_and_the_waiting_checks(self):
        checks, answers = self.checks(), Answers()
        checks.ask("hangs-1", answers)
        while not checks.current:
            time.sleep(0.01)
        checks.ask("hangs-2", answers)
        process = checks.current
        self.assertTrue(checks.stop())
        self.assertIsNotNone(process.poll())
        self.assertEqual(answers.wait(2), ["CHECK_STOPPED"] * 2)
        self.assertEqual(self.started, ["hangs-1"])

    def test_ending_a_check_ends_everything_it_started_and_its_mounts_are_its_own(self):
        namespace = [*CHECKS.UNSHARE[:1], "--user", "--map-root-user", *CHECKS.UNSHARE[1:]]
        if subprocess.run([*namespace, "true"], capture_output=True, check=False).returncode:
            self.skipTest("no namespaces for this account")
        name = f"appmage-check-{os.getpid()}"
        # A program that leaves its parent, as the NTFS driver does, and a mount.
        script = f"mount -t tmpfs {name} /mnt; setsid sleep 987 & echo up >&2; sleep 987"
        process = subprocess.Popen([*namespace, "sh", "-c", script], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(process.stderr.close)
        self.addCleanup(process.stdout.close)
        self.assertEqual(process.stderr.readline(), "up\n")
        inside = pathlib.Path(f"/proc/{process.pid}/mountinfo").read_text()
        self.assertIn(name, inside)
        self.assertNotIn(name, pathlib.Path("/proc/self/mountinfo").read_text())
        checks = self.checks()
        checks.hanging["d"] = process
        self.assertTrue(CHECKS.end(process, 5))
        self.assertIsNotNone(process.poll())


class ServiceTest(unittest.TestCase):
    DISK = {"stableId": "ok", "path": "/dev/vdz", "children": [], "size": 1}

    def setUp(self):
        self.started = []
        self.service = MODULE.InstallerService.__new__(MODULE.InstallerService)
        self.service.plans = {}
        self.service.execution_state = {"running": False}
        self.service._drive_checks = CHECKS.DriveChecks(program(self.started))
        self.addCleanup(self.service._drive_checks.stop)
        self.inventory = mock.Mock(return_value=[self.DISK])
        for target, name, value in ((MODULE, "is_installed", lambda: False), (MODULE, "is_development", lambda: False), (MODULE, "inventory", self.inventory),
                                    (MODULE, "validated_profile", lambda *_a, **_k: ({"username": "alex"}, "pw")), (MODULE, "hibernation_note", lambda: None),
                                    (MODULE, "clear_execution_progress", lambda: None), (MODULE, "write_execution_progress", lambda *_a, **_k: None),
                                    (MODULE, "take_install_inhibitor", lambda _bus: None), (MODULE, "release_install_inhibitor", lambda _held: None)):
            patch = mock.patch.object(target, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        for patch in (mock.patch.object(MODULE.dbus.exceptions, "DBusException", Refused, create=True),
                      mock.patch.object(MODULE, "GLib", types.SimpleNamespace(idle_add=lambda run: run()))):
            patch.start()
            self.addCleanup(patch.stop)

    def test_the_service_answers_while_a_check_hangs(self):
        answers, begin = Answers(), time.monotonic()
        self.service.CheckAlongside("hangs", answers, self.fail)
        self.assertTrue(json.loads(self.service.GetStatus())["available"])
        self.assertEqual(answers.got, [])
        self.assertEqual(json.loads(self.service.ListDisks()), [self.DISK])
        self.assertLess(time.monotonic() - begin, 5)
        self.assertEqual(json.loads(answers.wait()[0]), {"refused": "CHECK_STOPPED"})

    def test_nothing_is_looked_at_while_an_installation_runs(self):
        self.service.execution_state = {"running": True}
        strategy = json.dumps({"useFreeSpaceBytes": 1, "shrink": None})
        with mock.patch.object(MODULE.subprocess, "run", side_effect=AssertionError("probed")), \
                mock.patch.object(MODULE.subprocess, "Popen", side_effect=AssertionError("probed")):
            errors = Answers()
            self.service.CheckAlongside("ok", self.fail, errors)
            self.assertTrue(str(errors.wait()[0]).startswith("INSTALL_RUNNING: "))
            for ask in (self.service.ListDisks, lambda: self.service.CheckPartitionChoices("ok", "{}"), lambda: self.service.CreateErasePlan("ok", "{}"),
                        lambda: self.service.CreateCoexistPlan("ok", strategy, "{}"), lambda: self.service.CreateReinstallPlan("ok", "reset", "{}")):
                with self.assertRaises(Refused) as caught:
                    ask()
                self.assertTrue(str(caught.exception).startswith("INSTALL_RUNNING: "), caught.exception)
        self.assertEqual((self.started, self.inventory.call_count), ([], 0))

    def start(self, target=None):
        ran, done = [], threading.Event()

        def run(_plan):
            ran.append(self.service._drive_checks.current)
            self.service.execution_state = {"running": False, "complete": True, "success": True}
        with mock.patch.object(MODULE, "release_install_inhibitor", lambda _held: done.set()):
            self.service.start_execution(run, {"id": "p", "target": target or {"path": "/dev/vdz"}})
            self.assertTrue(done.wait(10))
        return ran

    def test_an_installation_ends_a_running_check_before_it_begins(self):
        answers = Answers()
        self.service.CheckAlongside("hangs", answers, self.fail)
        while not self.service._drive_checks.current:
            time.sleep(0.01)
        process = self.service._drive_checks.current
        self.assertEqual(len(self.start()), 1)
        self.assertIsNotNone(process.poll())
        self.assertEqual(json.loads(answers.wait()[0]), {"refused": "CHECK_STOPPED"})

    def hanging(self, asked_for, *command):
        """A check for ASKED_FOR whose program COMMAND can't be ended, as one in a read that never comes back."""
        checks, answers = self.service._drive_checks, Answers()
        checks.command = lambda _drive: ["sh", "-c", '"$@" & wait', "sh", *command]
        self.service.CheckAlongside(asked_for, answers, self.fail)
        until = time.monotonic() + 10
        while time.monotonic() < until and not (checks.current and CHECKS._children(checks.current.pid)):
            time.sleep(0.01)
        process, real = checks.current, CHECKS.end
        self.addCleanup(real, process, 5)
        for child in CHECKS._children(process.pid):
            self.addCleanup(subprocess.run, ["kill", "-KILL", str(child)], check=False, stderr=subprocess.DEVNULL)
        patch = mock.patch.object(CHECKS, "end", return_value=False)
        patch.start()
        self.addCleanup(patch.stop)

    def assert_starts(self, starts, target):
        ran = self.start({"stableId": "target", "path": target})
        self.assertEqual(len(ran), 1 if starts else 0)
        self.assertEqual(self.service.execution_state.get("error"), None if starts else "DISK_BUSY")

    def drive(self):
        """Files that stand for a drive and its first partition."""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        drive = pathlib.Path(folder.name).resolve() / "vdz"
        for path in (drive, pathlib.Path(f"{drive}1"), pathlib.Path(f"{drive}y")):
            path.touch()
        return str(drive)

    def test_a_check_that_hangs_with_the_drive_open_and_nothing_mounted_stops_the_installation(self):
        drive = self.drive()
        part = mock.patch.dict(os.environ, {"PART": f"{drive}1"})
        part.start()
        self.addCleanup(part.stop)
        self.hanging("another", sys.executable, "-c", "import os, sys, time; os.open(os.environ['PART'], os.O_RDONLY); time.sleep(600)")
        # The path is only in what the program has open, not in its command line.
        child = CHECKS._children(self.service._drive_checks.current.pid)[0]
        until = time.monotonic() + 10
        while time.monotonic() < until and f"{drive}1" not in CHECKS._names(pathlib.Path(f"/proc/{child}")):
            time.sleep(0.02)
        self.assertNotIn(drive.encode(), pathlib.Path(f"/proc/{child}/cmdline").read_bytes())
        self.assert_starts(False, drive)

    def test_a_check_that_hangs_before_its_mount_is_finished_stops_the_installation(self):
        drive = self.drive()
        self.hanging("another", sys.executable, "-c", "import time; time.sleep(600)", "mount", "-o", "ro", f"{drive}1", "/mnt")
        self.assert_starts(False, drive)

    def test_a_check_that_hangs_on_another_drive_does_not_stop_the_installation(self):
        drive = self.drive()
        self.hanging("another", sys.executable, "-c", "import time; time.sleep(600)", "mount", "-o", "ro", f"{drive}y", "/mnt")
        self.assert_starts(True, drive)

    def test_a_hanging_check_that_was_asked_for_the_drive_stops_the_installation(self):
        self.hanging("target", "sleep", "600")
        self.assert_starts(False, "/dev/vdz")

    def test_what_can_not_be_read_counts_as_in_use(self):
        self.hanging("another", "sleep", "600")
        with mock.patch.object(CHECKS, "_names", side_effect=PermissionError):
            self.assert_starts(False, "/dev/vdz")

    def test_partitions_belong_to_their_own_drive(self):
        for disk, name, same in (("/dev/sda", "/dev/sda3", True), ("/dev/sda", "/dev/sdab", False), ("/dev/sda", "/dev/sdb1", False),
                                 ("/dev/nvme0n1", "/dev/nvme0n1p2", True), ("/dev/nvme0n1", "/dev/nvme0n12", False)):
            with mock.patch.object(CHECKS, "_family", return_value=[os.getpid()]), mock.patch.object(CHECKS, "_names", return_value=["mount", name]):
                self.assertEqual(CHECKS._uses(1, disk), same, (disk, name))

    def test_whoever_looks_at_the_drives_ends_the_checks_first(self):
        tree = ast.parse(pathlib.Path(MODULE.__file__).read_text())
        service = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == "InstallerService")
        looked = []
        for method in (node for node in service.body if isinstance(node, ast.FunctionDef)):
            calls = [(node.lineno, getattr(node.func, "id", None) or getattr(node.func, "attr", None)) for node in ast.walk(method) if isinstance(node, ast.Call)]
            looks = [line for line, name in calls if name == "inventory"]
            # _manual_plan() goes through _manual_drive(), which is one of the methods looked at here.
            ends = [line for line, name in calls if name in ("require_drives_free", "_manual_plan")]
            if looks:
                looked.append(method.name)
                self.assertLess(min(ends, default=float("inf")), min(looks), method.name)
        self.assertGreaterEqual(len(looked), 5, looked)

    def test_the_program_the_service_starts_is_this_one(self):
        command = MODULE.InstallerService.drive_checks(MODULE.InstallerService.__new__(MODULE.InstallerService)).command("ok")
        self.assertEqual(command[:len(CHECKS.UNSHARE)], list(CHECKS.UNSHARE))
        self.assertEqual(command[-2:], ["--check-alongside", "ok"])
        self.assertTrue(pathlib.Path(command[-3]).samefile(MODULE.__file__))
        with mock.patch.object(sys, "argv", command[-3:]), mock.patch("builtins.print") as said:
            MODULE.main()
        self.assertEqual(json.loads(said.call_args.args[0]), {"refused": "NO_EFI_PARTITION"})


if __name__ == "__main__":
    unittest.main()
