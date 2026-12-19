"""Regional formats: the installer's "Formats" choice reaches the installed
system as LC_TIME, LC_NUMERIC, LC_MONETARY, LC_MEASUREMENT and LC_PAPER next to LANG, through
appmage-installerd (validated profile, portable setup) and appmage-firstboot (disk installs).
An English speaker in India gets en_IN formats, not en_US."""
import importlib.machinery
import importlib.util
import json
import pathlib
import unittest
from unittest import mock

from tests.installer_test_support import load_installer

ROOT = pathlib.Path(__file__).resolve().parents[1]
INSTALLER = load_installer("appmage_installerd_regional_formats")
FORMATS = ["LC_TIME", "LC_NUMERIC", "LC_MONETARY", "LC_MEASUREMENT", "LC_PAPER"]
PROFILE = {"fullName": "Meera", "username": "meera", "computerName": "meera-pc",
           "language": "en_US.UTF-8", "keyboard": "us", "timezone": "UTC", "password": "x" * 12}


def load_firstboot():
    path = ROOT / "mkosi.extra/usr/lib/appmage/appmage-firstboot"
    loader = importlib.machinery.SourceFileLoader("appmage_firstboot_formats", str(path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


class ValidatedProfile(unittest.TestCase):
    def test_formats_are_kept_and_checked(self):
        public, _ = INSTALLER.validated_profile(json.dumps({**PROFILE, "formats": "en_IN.UTF-8"}))
        self.assertEqual(public["formats"], "en_IN.UTF-8")

    def test_no_formats_follow_the_language(self):
        public, _ = INSTALLER.validated_profile(json.dumps(PROFILE))
        self.assertEqual(public["formats"], "en_US.UTF-8")

    def test_a_formats_value_that_is_not_a_locale_is_refused(self):
        for bad in ("en_IN.UTF-8\nLANG=C", "en IN", "x" * 41, "$(id)"):
            with self.subTest(bad=bad), self.assertRaises(INSTALLER.ProfileError) as caught:
                INSTALLER.validated_profile(json.dumps({**PROFILE, "formats": bad}))
            self.assertEqual(caught.exception.code, "LOCALE_INVALID")


class LocaleAssignments(unittest.TestCase):
    def test_formats_go_to_the_five_categories_next_to_lang(self):
        for module in (INSTALLER, load_firstboot()):
            with self.subTest(module=module.__name__):
                self.assertEqual(module.locale_assignments({"language": "en_US.UTF-8", "formats": "en_IN.UTF-8"}),
                                 ["LANG=en_US.UTF-8"] + [f"{c}=en_IN.UTF-8" for c in FORMATS])
                self.assertEqual(module.locale_assignments({"language": "es_ES.UTF-8", "formats": "es_ES.UTF-8"}), ["LANG=es_ES.UTF-8"])
                self.assertEqual(module.locale_assignments({"language": "en_US.UTF-8"}), ["LANG=en_US.UTF-8"],
                                 "a provisioning file from before formats existed")

    def test_both_tools_name_the_same_categories(self):
        self.assertEqual(list(INSTALLER.FORMAT_CATEGORIES), FORMATS)
        self.assertEqual(list(load_firstboot().FORMAT_CATEGORIES), FORMATS)

    def test_first_boot_writes_the_formats(self):
        firstboot = load_firstboot()
        calls = []

        def run(step, args, **kwargs):
            calls.append(args)
            return mock.Mock(returncode=0)

        with mock.patch.object(firstboot, "run", run):
            firstboot.post_create({"computerName": "meera-pc", "language": "en_US.UTF-8", "formats": "en_GB.UTF-8",
                                   "keyboard": "gb", "timezone": "Europe/London"})
        locale = next(args for args in calls if args[:2] == ["localectl", "set-locale"])
        self.assertEqual(locale[2:], ["LANG=en_US.UTF-8"] + [f"{c}=en_GB.UTF-8" for c in FORMATS])

    def test_portable_setup_writes_the_formats(self):
        source = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-installerd.py").read_text()
        self.assertIn('["localectl", "set-locale", *locale_assignments(profile)]', source)
        self.assertNotIn('f"LANG={profile[\'language\']}"]', source)


if __name__ == "__main__":
    unittest.main()
