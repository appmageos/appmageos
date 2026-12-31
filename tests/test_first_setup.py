"""Setup in place from a credential (installation-and-cloud-init.md §14): the same work as "Keep using this USB drive", before any desktop."""
import contextlib
import json
import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock

from tests.test_install_time_home import INSTALLER, PASSWORD, PROFILE

ROOT = pathlib.Path(__file__).resolve().parent.parent
UNIT = ROOT / "mkosi.extra/usr/lib/systemd/system/appmage-first-setup.service"
SCRIPT = ROOT / "mkosi.extra/usr/lib/appmage/appmage-first-setup"
READY = {"available": True, "reason": None, "device": "/dev/vda"}


class FirstSetup(unittest.TestCase):
    def run_with(self, content, status=READY, work=None):
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder)
            credential, self.progress = folder / "credential", folder / "progress.json"
            if content is not None:
                credential.write_text(content)
            with mock.patch.object(INSTALLER, "EXECUTION_PROGRESS_PATH", self.progress), \
                 mock.patch.object(INSTALLER, "portable_media_status", return_value=status), \
                 mock.patch.object(INSTALLER, "apply_portable_profile", side_effect=work) as applied, \
                 self.logged() as logs:
                code = INSTALLER.first_setup(str(credential))
            said = json.loads(self.progress.read_text()) if self.progress.exists() else None
            self.assertNotIn(PASSWORD, json.dumps(said))
            self.assertNotIn(PASSWORD, " ".join(logs.output))
            return code, applied, said

    @contextlib.contextmanager
    def logged(self):
        """What was logged; assertLogs alone fails when a good run logs nothing."""
        with self.assertLogs(level="INFO") as logs:
            INSTALLER.logging.getLogger("test").info("start")
            yield logs

    def values(self, **changes):
        return json.dumps({**PROFILE, "password": PASSWORD, **changes})

    def test_does_the_work_every_usb_drive_gets(self):
        code, applied, _ = self.run_with(self.values())
        self.assertEqual(code, 0)
        (plan, password), _ = applied.call_args
        self.assertEqual(plan["profile"]["username"], PROFILE["username"])
        self.assertEqual(password, PASSWORD)
        self.assertNotIn(PASSWORD, json.dumps(plan))

    def test_every_refusal_is_said_with_its_code_and_nothing_is_changed(self):
        cases = [
            (None, READY, "PROFILE_INCOMPLETE"), ("{}", READY, "PROFILE_INCOMPLETE"),
            (self.values(password="short"), READY, "PASSWORD_TOO_SHORT"), (self.values(username="appmage"), READY, "USERNAME_RESERVED"),
            (self.values(), {"available": False, "reason": "drive-too-small"}, "PORTABLE_DRIVE_TOO_SMALL"),
            (self.values(), {"available": False, "reason": "not-live-media"}, "PORTABLE_UNAVAILABLE"),
        ]
        for content, status, expected in cases:
            with self.subTest(expected=expected, given=content is not None):
                code, applied, said = self.run_with(content, status)
                self.assertEqual(code, 1)
                applied.assert_not_called()
                self.assertTrue(said["complete"])
                self.assertFalse(said["success"])
                self.assertIn(expected, json.dumps(said))

    def test_a_failure_in_the_work_ends_in_the_progress_file(self):
        code, _, said = self.run_with(self.values(), work=RuntimeError("btrfs said no"))
        self.assertEqual(code, 1)
        self.assertEqual((said["complete"], said["success"]), (True, False))


class TheUnit(unittest.TestCase):
    def setUp(self):
        self.lines = [line for line in UNIT.read_text().splitlines() if line and not line.startswith("#")]

    def value(self, key):
        return " ".join(line.split("=", 1)[1] for line in self.lines if line.startswith(key + "="))

    def test_runs_only_with_the_credential_and_only_before_the_drive_is_set_up(self):
        self.assertIn("ConditionCredential=appmage.first-setup", self.lines)
        self.assertIn("ConditionVirtualization=vm", self.lines)
        self.assertIn(f"ConditionPathExists=!{INSTALLER.INSTALLED_MARKER}", self.lines)

    def test_no_desktop_and_no_installer_before_it(self):
        self.assertLessEqual({"greetd.service", "display-manager.service", "appmage-installerd.service"}, set(self.value("Before").split()))

    def test_is_switched_on_in_the_image(self):
        self.assertEqual((UNIT.parent / "multi-user.target.wants/appmage-first-setup.service").readlink().as_posix(), "../appmage-first-setup.service")

    def test_has_the_same_reach_as_the_installer_service(self):
        installer = (UNIT.parent / "appmage-installerd.service").read_text().splitlines()
        for key in ("ProtectSystem", "ProtectHome", "ReadWritePaths", "RuntimeDirectory", "UMask", "PrivateTmp"):
            self.assertIn(f"{key}={self.value(key)}", installer)

    def test_restarts_only_after_success(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder)
            for name in ("systemctl", "sleep"):
                (folder / name).write_text(f'#!/bin/sh\necho "{name} $*" >> "{folder}/ran"\n')
                (folder / name).chmod(0o755)
            for status in (0, 1):
                (folder / "ran").write_text("")
                worker = folder / "worker"
                worker.write_text(f"#!/bin/sh\nexit {status}\n")
                worker.chmod(0o755)
                script = SCRIPT.read_text().replace("/usr/lib/appmage/appmage-installerd.py", str(worker))
                ran = subprocess.run(["sh", "-c", script], env={"PATH": f"{folder}:/usr/bin:/bin", "CREDENTIALS_DIRECTORY": str(folder)}, check=False, timeout=20)
                self.assertEqual(ran.returncode, status)
                self.assertEqual("systemctl --no-block reboot" in (folder / "ran").read_text(), status == 0)



class TheMarker(unittest.TestCase):
    def test_is_on_the_drive_before_it_gets_its_name(self):
        """Otherwise a power cut can leave an empty installed.json, and the setup never runs again."""
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder)
            (folder / "bin").mkdir()
            marker = folder / "var/lib/appmage/provisioning/installed.json"
            sync = folder / "bin/sync"
            sync.write_text(f'#!/bin/sh\n[ -e "{marker}" ] && named=yes || named=no\necho "$named $*" >> "{folder}/ran"\n')
            sync.chmod(0o755)
            subprocess.run(["bash", str(ROOT / "mkosi.extra/usr/lib/appmage/appmage-mark-installed"), str(folder / "var")],
                           env={"PATH": f"{folder}/bin:/usr/bin:/bin"}, check=True, timeout=20)
            self.assertEqual((folder / "ran").read_text().splitlines(), [f"no {marker}.tmp", f"yes -f {marker}"])
            self.assertEqual(json.loads(marker.read_text())["schemaVersion"], 1)


if __name__ == "__main__":
    unittest.main()
