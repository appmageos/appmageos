"""Saved Wi-Fi from the live session reaches the installed system (first-run spec §2,
"Wi-Fi link"). iwd keeps one file per network in /var/lib/iwd: plain names for letters,
digits, space, '-' and '_', otherwise '=' + the hex of the SSID (iwd src/storage.c
storage_get_network_file_path). The installed var gets the same files, mode 0600, in a
0700 directory as iwd.service's StateDirectoryMode=0700 asks."""
import os
import pathlib
import stat
import tempfile
import unittest
from unittest import mock

from tests.installer_test_support import load_installer

MODULE = load_installer("appmage_installerd_wifi_credentials")


class CopyWifiCredentialsTest(unittest.TestCase):
    def test_profiles_keep_names_and_get_iwd_modes(self):
        with tempfile.TemporaryDirectory() as live, tempfile.TemporaryDirectory() as var:
            live = pathlib.Path(live)
            names = {
                "Home Wifi.psk": "[Security]\nPassphrase=x\n",
                "=436166c3a9.psk": "[Security]\nPassphrase=y\n",  # "Café"
                "Hidden_Net.psk": "[Settings]\nHidden=true\n",
                "Work.8021x": "[Security]\nEAP-Method=PEAP\n",
                "Guest.open": "",
            }
            for name, text in names.items():
                (live / name).write_text(text)
                os.chmod(live / name, 0o644)
            (live / "ap").mkdir()
            (live / "notes.txt").write_text("not a profile")
            with mock.patch.object(MODULE, "IWD_CREDENTIALS_DIR", live):
                MODULE.copy_wifi_credentials(var)
            target = pathlib.Path(var) / "lib/iwd"
            self.assertEqual(sorted(p.name for p in target.iterdir()), sorted(names))
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o700)
            for name, text in names.items():
                self.assertEqual((target / name).read_text(), text)
                self.assertEqual(stat.S_IMODE((target / name).stat().st_mode), 0o600)

    def test_no_saved_networks_is_not_an_error(self):
        with tempfile.TemporaryDirectory() as var:
            with mock.patch.object(MODULE, "IWD_CREDENTIALS_DIR", pathlib.Path(var) / "missing"):
                MODULE.copy_wifi_credentials(var)
            self.assertFalse((pathlib.Path(var) / "lib/iwd").exists())


if __name__ == "__main__":
    unittest.main()
