"""Log out ends the desktop that runs: uwsm's at the screen, the noted compositor in a private remote desktop."""
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
HELPER = ROOT / "mkosi.extra/usr/lib/appmage/appmage-log-out"
START = ROOT / "mkosi.extra/usr/local/bin/appmage-start-session"


class LogOutTest(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        (self.dir / "bin").mkdir()
        self.program(self.dir / "bin/uwsm", f'echo "$*" > {self.dir}/uwsm-called')
        shutil.copy(shutil.which("sleep"), self.dir / "wayfire")
        self.env = {"PATH": f"{self.dir}/bin:{os.environ['PATH']}", "XDG_RUNTIME_DIR": str(self.dir)}
        self.note = self.dir / "appmage-private-compositor"

    def program(self, path, text):
        path.write_text(f"#!/bin/bash\n{text}\n")
        path.chmod(0o755)

    def log_out(self):
        subprocess.run([HELPER], env=self.env, check=True, timeout=10)
        return (self.dir / "uwsm-called").exists()

    def started(self, program):
        process = subprocess.Popen([program, "60"])
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        return process

    def test_a_private_desktop_ends_its_own_compositor(self):
        process = self.started(self.dir / "wayfire")
        self.note.write_text(f"{process.pid}\n")
        self.assertFalse(self.log_out(), "uwsm did not start this desktop")
        self.assertEqual(process.wait(5), -15)

    def test_the_desktop_at_the_screen_is_uwsms(self):
        self.assertTrue(self.log_out())
        self.assertEqual((self.dir / "uwsm-called").read_text(), "stop\n")

    def test_an_old_note_never_ends_another_program(self):
        process = self.started("sleep")
        for text in (f"{process.pid}\n", "-1\n", "0\n", "\n", "99999999\n"):
            self.note.write_text(text)
            self.assertTrue(self.log_out(), text)
        self.assertIsNone(process.poll())

    def test_the_start_of_a_private_desktop_leaves_the_note(self):
        text = START.read_text()
        part = text[text.index('if [ -n "${APPMAGE_REMOTE_SESSION_ID:-}" ]'):]
        part = part[:part.index("\nfi\n") + 4]
        self.program(self.dir / "bin/wayfire", f"cp {self.note} {self.dir}/seen; echo $$ > {self.dir}/own; exit 3")
        done = subprocess.run(["bash", "-c", f'session_log={self.dir}\n{part}exit $status'], env={**self.env, "APPMAGE_REMOTE_SESSION_ID": "s-1"})
        self.assertEqual(done.returncode, 3)
        self.assertEqual((self.dir / "seen").read_text(), (self.dir / "own").read_text())
        self.assertFalse(self.note.exists())

    def test_the_system_logs_out_through_it(self):
        service = ROOT / "subsystems/web-runtime/apps/system-ui-server/src/server/services/DesktopSessionService.js"
        self.assertIn('command = ["/usr/lib/appmage/appmage-log-out"]', service.read_text())


if __name__ == "__main__":
    unittest.main()
