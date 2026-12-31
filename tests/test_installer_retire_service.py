"""After an install the installer service must keep answering progress for a while.

Stopping it at once raced the installer window's 0.8 s progress poll: the window never saw
"complete" and showed "Lost contact with the installer" for an install that had succeeded
(a manual USB-install test, 2026-12-17)."""

import pathlib
import unittest
from unittest import mock

from tests.installer_test_support import load_installer

MODULE = load_installer("appmage_installerd_retire")
SOURCE = pathlib.Path(__file__).resolve().parents[1] / "mkosi.extra/usr/lib/appmage/appmage-installerd.py"


class RetireInstallerServiceTest(unittest.TestCase):
    def test_no_install_path_stops_the_service_at_once(self):
        text = SOURCE.read_text()
        self.assertNotIn('"disable", "--now", "appmage-installerd.service"', text)
        self.assertGreaterEqual(text.count("retire_installer_service()"), 4)

    def test_retire_disables_now_and_stops_later(self):
        calls = []
        with mock.patch.object(MODULE.subprocess, "run", side_effect=lambda argv, **kw: calls.append(argv)):
            MODULE.retire_installer_service()
        self.assertEqual(calls[0], ["systemctl", "--no-reload", "disable", "appmage-installerd.service"])
        timer = calls[1]
        self.assertEqual(timer[0], "systemd-run")
        self.assertIn(f"--on-active={MODULE.INSTALLER_RETIRE_DELAY_SEC}", timer)
        self.assertEqual(timer[-3:], ["systemctl", "stop", "appmage-installerd.service"])
        self.assertGreaterEqual(MODULE.INSTALLER_RETIRE_DELAY_SEC, 30)

    def test_what_goes_wrong_afterwards_never_makes_a_finished_install_fail(self):
        for problem in (MODULE.subprocess.TimeoutExpired(["systemctl"], 60), FileNotFoundError("systemctl")):
            calls = []

            def run(argv, **_kw):
                calls.append(argv[0])
                raise problem

            with mock.patch.object(MODULE.subprocess, "run", side_effect=run), self.assertLogs("appmage-installerd", "ERROR"):
                MODULE.retire_installer_service()
            self.assertEqual(calls, ["systemctl", "systemd-run"])


class BootFilesOnTheDriveTest(unittest.TestCase):
    """A slow USB stick gets minutes to take the boot files; when they still aren't written, the install fails."""

    def register(self, sync):
        limits = []

        def run(argv, **kw):
            if argv[0] == "sync":
                limits.append(kw["timeout"])
                sync(argv)
            listing = '{"blockdevices": [{"path": "/dev/vdb1", "type": "part", "parttype": "%s"}]}' % MODULE._ESP_PARTTYPE
            return MODULE.subprocess.CompletedProcess(argv, 0, stdout=listing, stderr="")

        with mock.patch.object(MODULE.subprocess, "run", side_effect=run), \
                mock.patch.object(MODULE, "remove_appmageos_boot_entries"), mock.patch.object(MODULE, "register_efi_boot_entry") as entry:
            MODULE.register_installed_disk_boot_entry("/dev/vdb")
        return limits, entry

    def test_the_limit_is_minutes(self):
        limits, entry = self.register(lambda argv: None)
        self.assertEqual(limits, [300])
        entry.assert_called_once()
        self.assertEqual(SOURCE.read_text().count("write_out_boot_files("), 5)  # its definition and the four places

    def test_a_timeout_is_an_error_of_its_own(self):
        def too_slow(argv):
            raise MODULE.subprocess.TimeoutExpired(argv, 300)
        with self.assertRaises(MODULE.BootFilesNotWritten) as caught:
            self.register(too_slow)
        self.assertEqual(MODULE.error_code(caught.exception), "INSTALL_FAILED")

    def test_no_install_goes_on_after_it(self):
        text = SOURCE.read_text()
        self.assertEqual(text.count("except Exception as boot_error"), 2)
        self.assertEqual(text.count("except BootFilesNotWritten:\n"), 2)


if __name__ == "__main__":
    unittest.main()
