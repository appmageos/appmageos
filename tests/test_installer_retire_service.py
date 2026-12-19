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
        self.assertEqual(calls[0], ["systemctl", "disable", "appmage-installerd.service"])
        timer = calls[1]
        self.assertEqual(timer[0], "systemd-run")
        self.assertIn(f"--on-active={MODULE.INSTALLER_RETIRE_DELAY_SEC}", timer)
        self.assertEqual(timer[-3:], ["systemctl", "stop", "appmage-installerd.service"])
        self.assertGreaterEqual(MODULE.INSTALLER_RETIRE_DELAY_SEC, 30)


if __name__ == "__main__":
    unittest.main()
