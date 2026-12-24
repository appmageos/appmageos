#!/usr/bin/env python3
"""The check that an image is made of the pinned snapshot (scripts/check-image-packages.py)."""
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import tarfile
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("image_packages", ROOT / "scripts/check-image-packages.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

PIN = "https://archive.archlinux.org/repos/2026/12/20"
GOOD = {"Mirror": PIN, "LocalMirror": None, "Snapshot": None, "RepositoryKeyCheck": True, "SandboxTrees": []}


def summary(**changes):
    return {"Images": [{"Image": "default-initrd", **GOOD}, {"Image": "main", **GOOD, **changes}]}


class Configuration(unittest.TestCase):
    def test_the_pinned_configuration_passes(self):
        self.assertEqual(check.config_problems(summary(), PIN), [])

    def test_what_mkosi_made_of_the_0_3_0_configuration_is_refused(self):
        # The date stood in mkosi.pacman/, which mkosi doesn't read; it said "Mirror: default".
        self.assertEqual(len(check.config_problems(summary(Mirror=None), PIN)), 1)

    def test_every_other_way_around_the_pin_is_refused(self):
        for change in ({"Mirror": PIN.replace("20", "21")}, {"RepositoryKeyCheck": False}, {"SandboxTrees": ["x"]},
                       {"LocalMirror": "http://localhost"}, {"Snapshot": "2026/12/19"}):
            with self.subTest(change):
                self.assertTrue(check.config_problems(summary(**change), PIN))
        self.assertTrue(check.config_problems({"Images": []}, PIN))
        self.assertTrue(check.config_problems({"Images": [{"Image": "main"}]}, PIN))

    def test_the_repository_has_one_dated_mirror(self):
        self.assertRegex(check.snapshot(), r"/repos/\d{4}/\d{2}/\d{2}$")
        self.assertFalse((ROOT / "mkosi.pacman").exists(), "mkosi doesn't read this folder")


class PackageList(unittest.TestCase):
    KNOWN = {"bash": ("5.3-1", "bash", "GPL-3.0-or-later"), "less": ("1:710-1", "less", "GPL"), "soup": ("2-1", "soup", "LGPL")}
    OURS = {"soup": ("1-1.1", "soup", "LGPL")}

    def test_where_from_and_by_whom(self):
        lines, wrong = check.rows({"bash": "5.3-1", "soup": "1-1.1"}, {"bash": "5.3-1", "less": "1:710-1"}, self.KNOWN, self.OURS)
        self.assertEqual(wrong, [])
        self.assertEqual([line.split("\t") for line in lines], [
            ["bash", "5.3-1", "bash", "both", "GPL-3.0-or-later", "Arch Linux"],
            ["less", "1:710-1", "less", "boot", "GPL", "Arch Linux"],
            ["soup", "1-1.1", "soup", "system", "LGPL", "AppMageOS"]])

    def test_a_package_from_elsewhere_is_named(self):
        for system, boot in (({"bash": "5.3-2"}, {}), ({"stranger": "1-1"}, {}), ({"bash": "5.3-1"}, {"bash": "5.2-1"})):
            with self.subTest(system=system, boot=boot):
                self.assertEqual(len(check.rows(system, boot, self.KNOWN, self.OURS)[1]), 1)

    def test_the_boot_image_note_and_the_snapshot_list_are_read(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder)
            for name in ("less-1:710-1", "gcc-libs-16.1.1+r12-1"):
                (folder / "root/var/lib/pacman/local" / name).mkdir(parents=True)
            (folder / "root/var/lib/pacman/local/ALPM_DB_VERSION").write_text("9\n")
            subprocess.run([ROOT / "scripts/record-boot-packages.sh", "final"], check=True,
                           env={**os.environ, "BUILDROOT": str(folder / "root"), "OUTPUTDIR": str(folder)})
            self.assertEqual(check.boot_packages(folder / "initrd.packages"), {"less": "1:710-1", "gcc-libs": "16.1.1+r12-1"})
            for repository, version in (("core", "1-1"), ("extra", "2-1")):
                with tarfile.open(folder / f"{repository}.db", "w:gz") as archive:
                    data = f"%NAME%\nx\n\n%BASE%\ny\n\n%VERSION%\n{version}\n\n%LICENSE%\nMIT\nZlib\n\n".encode()
                    member = tarfile.TarInfo(f"x-{version}/desc")
                    member.size = len(data)
                    archive.addfile(member, io.BytesIO(data))
            self.assertEqual(check.read_snapshot(folder), {"x": ("1-1", "y", "MIT; Zlib")})

    def test_an_image_that_does_not_match_stays_but_is_not_releasable(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder)
            image = folder / "image_1.0.raw"
            image.touch()
            (folder / "image_1.0.manifest").write_text(json.dumps({"packages": [{"name": "bash", "version": "5.3-2"}]}))
            (folder / "initrd.packages").write_text("bash-5.3-2/\n")
            known = {"bash": ("5.3-1", "bash", "GPL")}
            with mock.patch.multiple(check, fetch=lambda mirror: folder, read_snapshot=lambda _: known, own_builds=dict):
                with self.assertRaises(SystemExit):
                    check.write_list(folder, PIN)
                self.assertTrue(image.exists())
                self.assertIn("bash 5.3-2", (folder / "image_1.0.not-releasable.txt").read_text())
                with self.assertRaises(SystemExit):
                    check.releasable(image)
                known["bash"] = ("5.3-2", "bash", "GPL")
                self.assertIn("bash\t5.3-2\tbash\tboth", check.write_list(folder, PIN).read_text())
                check.releasable(image)
            check.forget_notes(folder)
            self.assertEqual([path.name for path in folder.iterdir()], [image.name])
            with self.assertRaises(SystemExit):
                check.releasable(image)

    def test_no_note_no_list(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder)
            (folder / "image_1.manifest").write_text(json.dumps({"packages": [{"name": "bash", "version": "5.3-1"}]}))
            with self.assertRaises(SystemExit):
                check.write_list(folder, PIN)

    def test_the_build_makes_the_image_folder_as_the_person(self):
        """On a fresh checkout mkosi, as root, made it, and the list could not be written at the end of the build."""
        source = (pathlib.Path(__file__).resolve().parents[2] / "scripts/build-os.sh").read_text()
        steps, _, rest = source.partition('scripts/check-image-packages.py prepare "dist/$PROFILE"')
        self.assertIn('sudo "$MKOSI_BIN"', rest)
        own = "\n".join(line for line in steps.splitlines()[-3:] if not line.startswith("#"))
        with tempfile.TemporaryDirectory() as folder:
            subprocess.run(["bash", "-euc", own], cwd=folder, env={"PATH": "/usr/bin:/bin", "PROFILE": "dev"}, check=True)
            self.assertEqual((pathlib.Path(folder) / "dist/dev").stat().st_uid, os.getuid())


if __name__ == "__main__":
    unittest.main()
