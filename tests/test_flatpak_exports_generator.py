"""2026-12-17: Flatpak's 60-flatpak user-environment generator ignored FLATPAK_USER_DIR, so the user manager's
XDG_DATA_DIRS named ~/.local/share/flatpak/exports/share while the account's Flatpaks live in
/var/lib/appmage/users/<uid>/data/flatpak: user-installed Flatpaks had no launcher entries. The
61-appmage-flatpak-exports generator re-runs Flatpak with the real location. Fails on the old tree (no generator)."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[1]
GENERATOR = REPO / "subsystems/web-runtime/apps/user-session-server/systemd/61-appmage-flatpak-exports.user-env-generator"
FAKE_FLATPAK = """#!/bin/sh
[ "$1" = --print-updated-env ] || exit 2
echo "XDG_DATA_DIRS=${FLATPAK_USER_DIR:-$HOME/.local/share/flatpak}/exports/share:/var/lib/flatpak/exports/share:/usr/share/"
echo "OTHER=ignored"
"""


class FlatpakExportsGenerator(unittest.TestCase):
    def run_generator(self, env_text):
        with tempfile.TemporaryDirectory() as tmp:
            bindir = Path(tmp) / "bin"
            bindir.mkdir()
            (bindir / "flatpak").write_text(FAKE_FLATPAK)
            os.chmod(bindir / "flatpak", 0o755)
            env_file = Path(tmp) / "uid.env"
            if env_text is not None:
                env_file.write_text(env_text)
            env = {"PATH": f"{bindir}:/usr/bin:/bin", "HOME": "/home/person", "APPMAGE_USER_DIRS_ENV": str(env_file)}
            return subprocess.run(["sh", str(GENERATOR)], env=env, capture_output=True, text=True, check=True).stdout

    def test_real_user_installation_exports_lead_xdg_data_dirs(self):
        out = self.run_generator("FLATPAK_USER_DIR=/var/lib/appmage/users/1000/data/flatpak\nXDG_DATA_HOME=/home/person/.local/share\n")
        self.assertEqual(out.strip().splitlines(),
                         ["XDG_DATA_DIRS=/var/lib/appmage/users/1000/data/flatpak/exports/share:/var/lib/flatpak/exports/share:/usr/share/"])

    def test_no_resolver_file_or_no_flatpak_dir_changes_nothing(self):
        self.assertEqual(self.run_generator(None), "")
        self.assertEqual(self.run_generator("XDG_DATA_HOME=/x\n"), "")

    def test_ordered_after_flatpaks_own_generator_and_installed(self):
        self.assertGreater("61-appmage-flatpak-exports", "60-flatpak")
        self.assertIn("61-appmage-flatpak-exports", (REPO / "scripts/install-user-session-server.sh").read_text())
        self.assertIn("61-appmage-flatpak-exports", (REPO / "scripts/sync-all.sh").read_text())


if __name__ == "__main__":
    unittest.main()
