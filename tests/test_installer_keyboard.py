"""TASK-897: the installer's keyboard (an XKB layout and its variant) becomes the installed system's
keyboard through localed's X11 keymap, on a disk install (appmage-firstboot) and on the portable USB
setup (appmage-installerd). `localectl set-keymap gb` failed, because there is no console keymap
"gb", and left the login screen and new users on us."""
import json
import unittest
from unittest import mock

from tests.installer_test_support import load_installer
from tests.test_installer_regional_formats import PROFILE, load_firstboot

INSTALLER = load_installer("appmage_installerd_keyboard")


class Profile(unittest.TestCase):
    def test_the_variant_is_kept_and_checked(self):
        public, _ = INSTALLER.validated_profile(json.dumps({**PROFILE, "keyboard": "de", "keyboardVariant": "nodeadkeys"}))
        self.assertEqual((public["keyboard"], public["keyboardVariant"]), ("de", "nodeadkeys"))
        public, _ = INSTALLER.validated_profile(json.dumps(PROFILE))
        self.assertEqual(public["keyboardVariant"], "", "no variant: the layout's own")
        for bad in ("x y", "$(id)", "a" * 41, "nodead\nkeys"):
            with self.subTest(bad=bad), self.assertRaises(INSTALLER.ProfileError) as caught:
                INSTALLER.validated_profile(json.dumps({**PROFILE, "keyboardVariant": bad}))
            self.assertEqual(caught.exception.code, "LOCALE_INVALID")


class Keymap(unittest.TestCase):
    def test_both_tools_set_the_x11_layout_and_variant(self):
        for module in (INSTALLER, load_firstboot()):
            with self.subTest(module=module.__name__):
                self.assertEqual(module.keymap_command({"keyboard": "gb"}), ["localectl", "set-x11-keymap", "gb", "", ""])
                self.assertEqual(module.keymap_command({"keyboard": "de", "keyboardVariant": "neo"}), ["localectl", "set-x11-keymap", "de", "", "neo"])

    def test_a_keyboard_without_a_to_z_gets_a_latin_one_and_a_key_to_switch(self):
        # The user name takes a-z only, and the login screen asks for the password: with Arabic alone neither can be typed.
        for module in (INSTALLER, load_firstboot()):
            with self.subTest(module=module.__name__):
                self.assertEqual(module.keymap_command({"keyboard": "ara"}), ["localectl", "set-x11-keymap", "ara,us", "", "", "grp:win_space_toggle"])
                self.assertEqual(module.keymap_command({"keyboard": "in", "keyboardVariant": "tam"}), ["localectl", "set-x11-keymap", "in,us", "", "tam,", "grp:win_space_toggle"])

    def test_first_boot_writes_the_keyboard(self):
        firstboot = load_firstboot()
        calls = []
        with mock.patch.object(firstboot, "run", lambda step, args, **kwargs: (calls.append(args), mock.Mock(returncode=0))[1]):
            firstboot.post_create({"computerName": "meera-pc", "language": "en_US.UTF-8", "keyboard": "gb", "keyboardVariant": "extd", "timezone": "Europe/London"})
        self.assertIn(["localectl", "set-x11-keymap", "gb", "", "extd"], calls)
        self.assertFalse(any(args[:2] == ["localectl", "set-keymap"] for args in calls))

    def test_portable_setup_writes_the_keyboard(self):
        calls = []
        with mock.patch.object(INSTALLER.subprocess, "run", lambda args, **kwargs: (calls.append(args), mock.Mock(returncode=0))[1]), \
             mock.patch.object(INSTALLER.os, "chmod"), mock.patch.object(INSTALLER.pathlib.Path, "write_text"), \
             mock.patch.object(INSTALLER.pathlib.Path, "mkdir"), mock.patch.object(INSTALLER.pathlib.Path, "unlink"):
            try:
                INSTALLER.persist_live_settings({**PROFILE, "keyboard": "de", "keyboardVariant": "neo", "formats": "en_US.UTF-8"})
            except Exception:  # noqa: BLE001 - later steps touch the live system; the keymap call comes first
                pass
        self.assertIn(["localectl", "set-x11-keymap", "de", "", "neo"], calls)
        self.assertFalse(any(args[:2] == ["localectl", "set-keymap"] for args in calls))


if __name__ == "__main__":
    unittest.main()
