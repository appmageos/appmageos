"""Session logs go to memory first: no program may wait for the disk to log (2026-12-17)."""
import importlib.machinery
import importlib.util
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
KEEPER = ROOT / "mkosi.extra/usr/lib/appmage/appmage-log-keeper"
sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader("log_keeper", str(KEEPER))
keeper = importlib.util.module_from_spec(importlib.util.spec_from_loader("log_keeper", loader))
loader.exec_module(keeper)

SYSTEMD = ROOT / "subsystems/web-runtime/apps/user-session-server/systemd"
WRITERS = [
    SYSTEMD / "appmage-desktop-shell.service",
    SYSTEMD / "appmage-browser.service",
    ROOT / "mkosi.extra/usr/lib/systemd/user/wayland-wm@.service.d/log-redirect.conf",
]


def held(path):
    return path.stat().st_blocks * 512


class LogKeeperTest(unittest.TestCase):
    def setUp(self):
        memory = tempfile.TemporaryDirectory(dir="/dev/shm")  # holes need the file system the OS uses
        disk = tempfile.TemporaryDirectory()
        self.addCleanup(memory.cleanup)
        self.addCleanup(disk.cleanup)
        self.memory, self.disk = Path(memory.name), Path(disk.name)
        self.source, self.target = self.memory / "shell-desktop.log", self.disk / "shell-desktop.log"

    def write(self, data):
        with open(self.source, "ab") as file:
            file.write(data)

    def log(self, **more):
        return keeper.Log(str(self.source), str(self.target), **more)

    def start(self):
        run = subprocess.Popen([sys.executable, "-I", str(KEEPER), "--from", str(self.memory), "--to", str(self.disk)])

        def end():
            if run.poll() is None:
                run.kill()
            run.wait()
        self.addCleanup(end)
        return run

    def wait_for(self, data):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if self.target.exists() and data in self.target.read_bytes():
                return
            time.sleep(0.02)
        self.fail(f"{data!r} did not reach the disk")

    def test_every_line_arrives_once_while_the_memory_is_given_back(self):
        """Lines written during the release of older ones are neither lost nor doubled."""
        self.write(b"")
        log = self.log()
        count, pad = 20000, b"x" * 90

        def writer():
            with open(self.source, "ab", buffering=0) as out:
                for number in range(count):
                    out.write(b"%06d " % number + pad + b"\n")
        thread = threading.Thread(target=writer)
        thread.start()
        while thread.is_alive():
            log.copy()
            log.trim()
        log.copy()
        lines = self.target.read_bytes().splitlines()
        self.assertEqual([int(line[:6]) for line in lines], list(range(count)))
        self.assertTrue(all(line[7:] == pad for line in lines))
        self.assertLessEqual(held(self.source), 8192)

    def test_an_emptied_file_is_followed_from_its_start(self):
        self.write(b"before\n")
        log = self.log()
        log.copy()
        os.truncate(self.source, 0)
        log.trim()
        self.write(b"after\n")
        log.copy()
        self.assertEqual(self.target.read_bytes(), b"before\nafter\n")

    def test_a_new_keeper_continues_where_the_last_one_stopped(self):
        self.write(b"first\n")
        self.log().copy()
        self.write(b"second\n")
        self.log().copy()
        self.log().copy()
        self.assertEqual(self.target.read_bytes(), b"first\nsecond\n")

    def test_a_disk_that_hangs_costs_old_lines_not_memory(self):
        os.mkfifo(self.target)  # opening it waits, as a write to a full queue does
        self.write(b"old " * 1000)
        log = self.log(limit=64 * 1024)
        waiting = threading.Thread(target=log.copy, daemon=True)
        waiting.start()
        for _ in range(20):
            started = time.monotonic()
            self.write(b"n" * 32 * 1024)
            log.trim()
            self.assertLess(time.monotonic() - started, 0.5)
            self.assertLessEqual(held(self.source), 64 * 1024 + 8192)
        self.assertTrue(waiting.is_alive())
        self.target.unlink()  # the waiting thread keeps its own; the next copy gets a plain file
        self.write(b"the last line\n")
        log.copy()
        got = self.target.read_bytes()
        self.assertIn(b"bytes of older lines are missing here", got)
        self.assertTrue(got.endswith(b"the last line\n"))

    def test_the_last_lines_before_a_crash_and_before_the_end_arrive(self):
        run = self.start()
        with open(self.source, "ab") as out:
            crashed = subprocess.run([sys.executable, "-c", "import os;os.write(2,b'last words\\n');os.abort()"], stderr=out)
        self.assertLess(crashed.returncode, 0)
        self.wait_for(b"last words")
        self.write(b"bye\n")
        run.send_signal(signal.SIGTERM)
        self.assertEqual(run.wait(5), 0)
        self.assertEqual(self.target.read_bytes(), b"last words\nbye\n")

    def test_lines_written_while_the_keeper_was_killed_arrive(self):
        run = self.start()
        self.write(b"one\n")
        self.wait_for(b"one\n")
        run.kill()
        run.wait()
        self.write(b"two\n")
        self.start()
        self.wait_for(b"two\n")
        self.assertEqual(self.target.read_bytes(), b"one\ntwo\n")

    def test_the_copy_is_for_this_account_only(self):
        self.target.write_bytes(b"")
        self.target.chmod(0o644)
        self.write(b"x\n")
        self.log().copy()
        self.assertEqual(self.target.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.source.stat().st_mode & 0o777, 0o600)

    def test_only_plain_files_with_plain_names(self):
        self.write(b"x\n")
        (self.memory / "link.log").symlink_to(self.source)
        (self.memory / "..log").write_bytes(b"x")
        (self.memory / "other").write_bytes(b"x")
        one = keeper.Keeper(str(self.memory), str(self.disk))
        one.say = lambda *_: None
        one.find()
        self.assertEqual(list(one.logs), ["shell-desktop.log"])

    def test_no_session_program_logs_to_the_disk(self):
        for path in WRITERS:
            text = path.read_text()
            outputs = re.findall(r"^Standard(?:Output|Error)=(.*)$", text, re.M)
            self.assertEqual(len(outputs), 2, path)
            for value in outputs:
                self.assertRegex(value, r"^append:%t/appmage-log/[a-z-]+\.log$", path)
            self.assertIn("Wants=appmage-log-keeper.service", text)
            self.assertIn("After=appmage-log-keeper.service", text)
        for name in ("usr/local/bin/appmage-start-session", "usr/local/bin/appmage-live-session"):
            text = (ROOT / "mkosi.extra" / name).read_text()
            self.assertNotRegex(text, r">>\s*\"?\$HOME", name)
            self.assertRegex(text, r"uwsm start wayfire >> \"\$session_log/", name)
        login = (ROOT / "mkosi.extra/usr/lib/appmage/start-login-shell").read_text()
        self.assertIn('exec >>"$log_dir/login-shell.log"', login)

    def test_the_logs_have_a_limit_that_needs_no_keeper(self):
        script = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-log-memory").read_text()
        size = int(re.search(r"size=(\d+)M", script)[1]) * 1024 * 1024
        self.assertGreaterEqual(size, 4 * keeper.LIMIT)
        self.assertLessEqual(size, 64 * 1024 * 1024)
        self.assertIn("mode=0700", script)
        drop_in = (ROOT / "mkosi.extra/usr/lib/systemd/system/user-runtime-dir@.service.d/20-appmage-log.conf").read_text()
        self.assertIn("ExecStartPost=-/usr/lib/appmage/appmage-log-memory %i", drop_in)

    def test_everything_is_synced_and_can_run(self):
        sync = (ROOT / "scripts/sync-all.sh").read_text()
        for path in ("usr/lib/appmage/appmage-log-keeper", "usr/lib/appmage/appmage-log-memory",
                     "usr/lib/systemd/user/appmage-log-keeper.service",
                     "usr/lib/systemd/user/wayland-wm@.service.d/log-redirect.conf",
                     "usr/lib/systemd/system/user-runtime-dir@.service.d/20-appmage-log.conf"):
            self.assertIn(f"mkosi.extra/{path}:/{path}", sync)
            if path.startswith("usr/lib/appmage/"):
                self.assertTrue(os.access(ROOT / "mkosi.extra" / path, os.X_OK))


if __name__ == "__main__":
    unittest.main()
