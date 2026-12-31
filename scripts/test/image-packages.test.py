#!/usr/bin/env python3
"""The check that an image is made of the pinned snapshot (scripts/check-image-packages.py)."""
import importlib.util
import io
import json
import os
import pathlib
import re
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

    def test_an_image_is_not_releasable_from_the_start_of_its_build(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder) / "release"
            folder.mkdir()
            for name in ("appmageos-release_0.3.1.packages.tsv", "appmageos-release_0.4.0.packages.tsv", "appmageos-release_0.4.0.manifest", "initrd.packages"):
                (folder / name).touch()
            check.begin(folder, "0.4.0")
            self.assertEqual(sorted(path.name for path in folder.iterdir()),
                             ["appmageos-release_0.3.1.packages.tsv", "appmageos-release_0.4.0.not-releasable.txt"])
            with self.assertRaises(SystemExit):
                check.releasable(folder / "appmageos-release_0.4.0.raw")

    def test_no_package_is_older_than_in_the_last_release(self):
        released = {"openssl": "4.1.1-1", "linux": "7.3.9.arch1-1", "cups": "2:2.4.21-1", "libsoup3": "3.8.1-1.1", "gone": "1-1"}
        known = {"openssl": ("4.1.0-1", "", ""), "linux": ("7.3.10.arch1-1", "", ""), "cups": ("2:2.4.21-1", "", ""), "libsoup3": ("3.8.0-1", "", "")}
        ours = {"libsoup3": ("3.8.1-1.1", "", "")}
        self.assertEqual(check.gone_back(released, known, ours), ["openssl 4.1.0-1: the last release has 4.1.1-1"])
        engine = {"webkitgtk-6.0": "2.54.5-1.4"}
        stock = lambda version: check.gone_back(engine, {"webkitgtk-6.0": (version, "", "")}, {}, {"webkitgtk-6.0"})
        self.assertEqual(stock("2.54.5-1"), [], "a clone without our build takes Arch's of the same version")
        self.assertEqual(len(stock("2.54.4-3")), 1)
        self.assertEqual(len(check.gone_back(engine, {"webkitgtk-6.0": ("2.54.5-1", "", "")}, {})), 1, "a release needs our build")
        self.assertEqual(len(check.gone_back({"libsoup3": "3.8.1-3"}, {"libsoup3": ("3.8.1-2", "", "")}, {}, {"libsoup3"})), 1, "it was Arch's own")
        self.assertEqual(len(check.gone_back(engine, {}, {"webkitgtk-6.0": ("2.54.5-1.3", "", "")}, set(engine))), 1, "our own older build")
        with mock.patch.object(check, "last_release", return_value=released), \
                mock.patch.object(check, "fetch"), mock.patch.object(check, "read_snapshot", return_value=known), \
                mock.patch.object(check, "own_builds", return_value=ours):
            with self.assertRaises(SystemExit) as stopped:
                check.main(["not-older", "dev"])
            self.assertIn("openssl 4.1.0-1", str(stopped.exception))

    def test_a_release_needs_our_own_builds_even_when_archs_is_newer(self):
        known = {"webkitgtk-6.0": ("2.54.6-1", "", "")}
        with mock.patch.object(check, "last_release", return_value={"webkitgtk-6.0": "2.54.5-1.4"}), mock.patch.object(check, "fetch"), \
                mock.patch.object(check, "read_snapshot", return_value=known), mock.patch.object(check, "own_builds", return_value={}):
            check.main(["not-older", "dev"])
            with self.assertRaises(SystemExit) as stopped:
                check.main(["not-older", "release"])
        self.assertIn("just build-webkit --admit", str(stopped.exception))

    def test_a_release_needs_a_package_of_ours_that_arch_does_not_have(self):
        with mock.patch.object(check, "last_release", return_value={"appmage-librice": "0.4.3-3"}), mock.patch.object(check, "fetch"), \
                mock.patch.object(check, "read_snapshot", return_value={}), mock.patch.object(check, "own_builds", return_value={}):
            with self.assertRaises(SystemExit) as stopped:
                check.main(["not-older", "release"])
        self.assertIn("appmage-librice", str(stopped.exception))

    def test_versions_are_ordered_as_pacman_orders_them(self):
        """Expected values from pacman 7.1's vercmp, which Debian and Ubuntu don't install with pacman."""
        for one, other, order in (("7.3.6.arch1-1", "7.3.10.arch1-1", -1), ("2:2.4.20-2", "9.9-1", 1), ("1.0rc1-1", "1.0-1", -1),
                                  ("1.0.a-1", "1.0-1", 1), ("2.44+r95+ga19-1", "2.44+r78+gfcf-1", 1), ("1.5-1", "1.5", 0),
                                  ("1.4rc5-19", "1.4rc5-2", 1), ("001-1", "1-1", 0), ("1.0a-1", "1.0.1-1", -1)):
            self.assertEqual((check.compare(one, other), check.compare(other, one)), (order, -order), (one, other))

    def test_the_versions_of_a_release_are_remembered(self):
        with tempfile.TemporaryDirectory() as folder:
            listed, kept = pathlib.Path(folder) / "x.packages.tsv", pathlib.Path(folder) / "kept"
            row = "pam\t1.7.3-1\tpam\tboth\tGPL\tArch Linux\n"
            listed.write_text("# X 0.3.1: every package in the image (1 packages)\n# head\n" + row)
            check.remember_release(listed, kept)
            root = pathlib.Path(folder)
            (root / "mkosi.version").write_text("0.4.0\n")
            (root / "CHANGELOG.md").write_text("## [Unreleased]\n\n## [0.3.1] - 2026-12-24\n\n## [0.3.0] - 2026-12-19\n")
            self.assertEqual(check.last_release(kept, root), {"pam": "1.7.3-1"})
            (root / "CHANGELOG.md").write_text("## [0.4.0] - 2027-01-01\n\n## [0.3.1] - 2026-12-24\n")
            self.assertEqual(check.last_release(kept, root), {"pam": "1.7.3-1"}, "0.4.0 itself is being built")
            (root / "mkosi.version").write_text("0.4.1\n")
            with self.assertRaises(SystemExit, msg="the list of 0.4.0 was forgotten"):
                check.last_release(kept, root)
            listed.write_text("# X 0.3.1: every package in the image (2 packages)\n" + row)
            with self.assertRaises(SystemExit):
                check.remember_release(listed, kept)

    def test_no_note_no_list(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder)
            (folder / "image_1.manifest").write_text(json.dumps({"packages": [{"name": "bash", "version": "5.3-1"}]}))
            with self.assertRaises(SystemExit):
                check.write_list(folder, PIN)

    def test_the_build_runs_mkosi_as_root(self):
        """Ubuntu's AppArmor setting refuses mkosi's sandbox to a normal user, and only a second build got that far."""
        source = (pathlib.Path(__file__).resolve().parents[2] / "scripts/build-os.sh").read_text()
        runs = re.findall(r'(\S+) "\$MKOSI_BIN" ', source)
        self.assertEqual([word for word in runs if word != "-x"], ["sudo"] * 2)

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
