#!/usr/bin/env python3
"""Tests of scripts/check-new-units-enabled.py and of the comparison an update test makes (scripts/lib/enabled-units.py)."""
import importlib.util
import os
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem.replace("-", "_"), path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


check = load(ROOT / "scripts/check-new-units-enabled.py")
units = load(ROOT / "scripts/lib/enabled-units.py")


class NewUnits(unittest.TestCase):
    def tree(self, preset, links=(), manager="system", at="mkosi.extra/usr/lib"):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(root))
        folder = root / at / f"systemd/{manager}-preset"
        folder.mkdir(parents=True)
        (folder / "50-new.preset").write_text(preset)
        for link in links:
            path = root / "mkosi.extra/usr/lib/systemd" / link
            path.parent.mkdir(parents=True, exist_ok=True)
            os.symlink(f"../{path.name}", path)
        return check.problems(root)

    def test_the_repository_passes(self):
        self.assertEqual(check.problems(), [])

    def test_a_new_unit_enabled_by_a_preset_only_is_refused(self):
        # the preset line 0.3.1 was published with
        found = self.tree("# why\nenable appmage-os-update-went-back.service\n")
        self.assertEqual(len(found), 1)
        self.assertIn("appmage-os-update-went-back.service", found[0])
        self.assertEqual(len(self.tree("enable appmage-new.socket\n", manager="user")), 1)
        self.assertEqual(len(self.tree("enable appmage-new.service\n", at="mkosi.extra/etc")), 1)
        self.assertEqual(len(self.tree("enable appmage-new.service\n", at="mkosi.profiles/release/mkosi.extra/usr/lib")), 1)

    def test_a_link_in_the_image_is_enough(self):
        self.assertEqual(self.tree("enable appmage-new.service\n", ["system/graphical.target.wants/appmage-new.service"]), [])
        self.assertEqual(len(self.tree("enable appmage-new.service\n", ["user/default.target.wants/appmage-new.service"])), 1, "the other manager's")

    def test_units_of_the_first_release_and_disabled_ones_pass(self):
        self.assertEqual(self.tree("enable greetd.service\ndisable appmage-new.service\n"), [])
        self.assertEqual(self.tree("enable appmage-new.service\n", at="mkosi.profiles/dev/mkosi.extra/usr/lib"), [])


class EnabledUnits(unittest.TestCase):
    FRESH = ("/etc/systemd/system/multi-user.target.wants/a.service\n/usr/lib/systemd/system/graphical.target.wants/b.service\n"
             "/etc/systemd/user/default.target.wants/c.service\nmasked /etc/systemd/system/d.service\n")

    def test_a_link_counts_wherever_it_lies(self):
        updated = self.FRESH.replace("/etc/systemd/system/multi-user", "/usr/lib/systemd/system/multi-user")
        self.assertEqual(units.differences(updated, self.FRESH), [])

    def test_what_only_one_of_them_has_is_named(self):
        self.assertEqual(units.differences(self.FRESH.replace("/usr/lib/systemd/system/graphical.target.wants/b.service\n", ""), self.FRESH),
                         ["only on the fresh computer: system graphical.target.wants/b.service"])
        self.assertEqual(units.differences(self.FRESH + "/etc/systemd/system/timers.target.wants/old.timer\n", self.FRESH),
                         ["only on the updated computer: system timers.target.wants/old.timer"])
        self.assertEqual(units.differences(self.FRESH.replace("masked", "") , self.FRESH), ["only on the fresh computer: system masked d.service"])

    def test_an_empty_answer_is_no_agreement(self):
        with self.assertRaises(SystemExit):
            units.differences("", "")


if __name__ == "__main__":
    unittest.main()
