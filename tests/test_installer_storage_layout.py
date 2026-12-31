"""Keep installer, first boot and the device content service in agreement."""
import os
from pathlib import Path
import runpy
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tests.installer_test_support import load_installer

LIB = Path(__file__).resolve().parents[1] / "mkosi.extra/usr/lib"
INSTALLER = load_installer("appmage_installerd_storage_layout")
CONTENT = runpy.run_path(str(LIB / "appmage/appmage_storage_server/app_content.py"))["ROOT"]
RULES = [line.split() for conf in (LIB / "tmpfiles.d").glob("*.conf")
         for line in conf.read_text().splitlines() if line.strip() and not line.lstrip().startswith("#")]


class StorageLayout(unittest.TestCase):
    def test_first_boot_matches_installer(self):
        paths = INSTALLER.VAR_SUBVOLUME_PATHS
        base = {"lib/appmage", "home", "log", "cache", "lib/extensions"}
        volumes = [row[1].removeprefix("/var/") for row in RULES if row[0] == "v"]
        self.assertCountEqual(paths, [*base, *volumes])
        self.assertEqual(len(paths), len(set(paths)))
        for i, path in enumerate(paths):
            self.assertFalse(any(path.startswith(parent + "/") for parent in paths[i + 1:]), path)
        self.assertFalse(set(volumes) & {row[1].removeprefix("/var/") for row in RULES if row[0] == "d"})

    def test_content_is_private_and_copy_on_write(self):
        self.assertEqual(str(CONTENT), "/var/lib/appmage/app-content")
        self.assertEqual([row for row in RULES if row[1] == str(CONTENT)],
                         [["v", str(CONTENT), "0700", "root", "root", "-"]])
        for row in RULES:
            self.assertFalse(Path(row[1]).is_relative_to("/var/lib/appmage/apps"))
            if "+C" in row:
                self.assertFalse(CONTENT.is_relative_to(row[1]))
                self.assertFalse(Path(row[1]).is_relative_to(CONTENT))

    def test_repeat_install_preserves_existing_tree(self):
        created, nocow = [], []

        def btrfs(argv, **kwargs):
            if argv[0] == "chattr":
                self.assertEqual(argv[1], "+C")
                nocow.append(Path(argv[2]))
                return subprocess.CompletedProcess(argv, 0)
            self.assertEqual(argv[:2], ["btrfs", "subvolume"])
            target = Path(argv[3])
            if argv[2] == "create":
                target.mkdir()
                created.append(target)
            else:
                self.assertEqual(argv[2], "show")
                self.assertIn(target, created)
            return subprocess.CompletedProcess(argv, 0)

        with tempfile.TemporaryDirectory() as tmp, patch.object(INSTALLER.subprocess, "run", btrfs):
            root = Path(tmp)
            INSTALLER.ensure_var_subvolumes(root)
            marker = root / CONTENT.relative_to("/var") / "marker"
            marker.write_bytes(b"keep")
            INSTALLER.ensure_var_subvolumes(root)
            self.assertEqual(marker.read_bytes(), b"keep")
            self.assertEqual(created, [root / path for path in INSTALLER.VAR_SUBVOLUME_PATHS])
            # The persistent cache subvolume is No_COW from creation, set once.
            self.assertEqual(nocow, [root / "cache"])
            # The /var/tmp mount point exists (test VM coexist e2e, 2026-12-17: without it
            # appmage-portable-write-policy failed on the installed system's first boot).
            self.assertTrue((root / "tmp").is_dir())
            self.assertEqual((root / "tmp").stat().st_mode & 0o7777, 0o1777)

    def under_the_services_umask(self, action):
        """What ACTION leaves behind when it runs as appmage-installerd does (UMask=0077), on a stand-in for btrfs."""
        volumes = set()

        def run(argv, **kwargs):
            if argv[:3] == ["btrfs", "subvolume", "create"]:
                os.mkdir(argv[3])
                volumes.add(argv[3])
            elif argv[0] == "cp":
                return real_run(argv[:2] + argv[3:], **kwargs)
            return subprocess.CompletedProcess(argv, int(argv[:3] == ["btrfs", "subvolume", "show"] and argv[3] not in volumes))

        real_run = subprocess.run
        before = os.umask(0o077)
        self.addCleanup(os.umask, before)
        with patch.object(INSTALLER.subprocess, "run", run):
            action()
        os.umask(before)

    def test_every_folder_has_its_mode_under_the_services_umask(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.under_the_services_umask(lambda: INSTALLER.ensure_var_subvolumes(root))
            made = {str(path.relative_to(root)): stat.S_IMODE(path.stat().st_mode) for path in root.rglob("*")}
        self.assertEqual(0o711, made["lib/incus"], "nobody reaches the socket that starts Incus")
        self.assertEqual({**INSTALLER.VAR_FOLDER_MODES, "tmp": 0o1777}, made)

    def test_a_folder_that_was_there_keeps_its_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "cache").mkdir()
            (root / "home/person").mkdir(parents=True)
            for path, mode in ((root / "cache", 0o755), (root / "home", 0o751), (root / "home/person", 0o700)):
                os.chmod(path, mode)
            self.under_the_services_umask(lambda: INSTALLER.ensure_var_subvolumes(root))
            self.assertEqual([0o755, 0o751, 0o700],
                             [stat.S_IMODE((root / name).stat().st_mode) for name in ("cache", "home", "home/person")])

    def test_first_boot_repairs_every_folder_the_installer_makes(self):
        # systemd's own rules (var.conf, home.conf) have these.
        systemd = {"lib", "log", "cache", "home"}
        rules = {row[1].removeprefix("/var/"): int(row[2], 8) for row in RULES if row[0] in "dv" and row[2] != "-"}
        for name, mode in INSTALLER.VAR_FOLDER_MODES.items():
            if name not in systemd:
                self.assertEqual(mode, rules.get(name), f"/var/{name} in tmpfiles.d")

    def test_sessions_can_read_that_the_computer_is_installed(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "provisioning"
            self.under_the_services_umask(
                lambda: INSTALLER.write_firstboot_provision(folder, {}, {"state": "creating", "staged": {}}))
            self.assertEqual(0o755, stat.S_IMODE(folder.stat().st_mode))
            self.assertEqual(0o600, stat.S_IMODE((folder / "firstboot-provision.json").stat().st_mode))
        self.assertIn(["d", "/var/lib/appmage/provisioning", "0755", "root", "root", "-"], RULES)

    def test_a_promoted_cache_gets_no_cow_on_every_directory(self):
        # 2026-12-17 portable install: cache/appmage existed before the cache became a +C
        # subvolume, so every account's cache below it (WebKit's HTTP cache too) stayed CoW.
        nocow = []

        def run(argv, **kwargs):
            if argv[0] == "chattr":
                nocow.append(Path(argv[2]))
                return subprocess.CompletedProcess(argv, 0)
            return subprocess.CompletedProcess(argv, 1 if argv[2] == "show" else 0)

        with tempfile.TemporaryDirectory() as tmp, patch.object(INSTALLER.subprocess, "run", run), \
                patch.object(INSTALLER, "_promote_to_subvolume", lambda target: None):
            root = Path(tmp)
            for path in INSTALLER.VAR_SUBVOLUME_PATHS:
                (root / path).mkdir(parents=True, exist_ok=True)
            webkit = root / "cache/appmage/users/1000/appmage/browser/WebKitCache"
            webkit.mkdir(parents=True)
            INSTALLER.ensure_var_subvolumes(root)
            for path in (root / "cache", root / "cache/appmage", root / "cache/appmage/users/1000", webkit):
                self.assertIn(path, nocow, path)
            self.assertFalse(any(p.is_relative_to(root / "lib") for p in nocow))
