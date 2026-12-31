"""TASK-897: the keyboard chosen at install is the system's, the login screen's and a new person's."""
from __future__ import annotations
import json, os, pathlib, subprocess, sys, tempfile, unittest, unittest.mock
ROOT = pathlib.Path(__file__).resolve().parents[2]; APPMAGE = ROOT / "mkosi.extra/usr/lib/appmage"; sys.path.insert(0, str(APPMAGE))
import appmage_keyboard as keyboard

SKEL_INPUT = "[core]\nplugins = a\n\n[input]\ncursor_size = 24\ntap_to_click = true\n\n[output]\nscale = 1\n"


class Files(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name)
        self.vconsole, self.xorg = self.root / "vconsole.conf", self.root / "00-keyboard.conf"

    def layout(self): return keyboard.system_layout(self.vconsole, self.xorg)


class SystemLayout(Files):
    def test_vconsole_xkb_settings_first(self):
        self.vconsole.write_text("KEYMAP=de-latin1-nodeadkeys\nXKBLAYOUT=de\nXKBMODEL=pc105\nXKBVARIANT=nodeadkeys\n")
        self.xorg.write_text('Section "InputClass"\n        Option "XkbLayout" "fr"\nEndSection\n')
        self.assertEqual(self.layout(), ("de", "nodeadkeys"))

    def test_xorg_file_when_vconsole_has_no_layout(self):
        self.vconsole.write_text("KEYMAP=uk\n")
        self.xorg.write_text('Section "InputClass"\n        Identifier "system-keyboard"\n        Option "XkbLayout" "gb,us"\n        Option "XkbVariant" "extd,"\nEndSection\n')
        self.assertEqual(self.layout(), ("gb", "extd"), "the first of several layouts")

    def test_nothing_usable_is_unknown(self):
        self.assertEqual(self.layout(), ("", ""))
        self.vconsole.write_text("XKBLAYOUT=$(reboot)\nXKBVARIANT=x y\n")
        self.assertEqual(self.layout(), ("", ""))
        self.vconsole.write_bytes(b"\xff\xfe" * 10)
        self.assertEqual(self.layout(), ("", ""))


class SessionIni(Files):
    def ini(self, text=SKEL_INPUT):
        path = self.root / "wayfire.ini"; path.write_text(text); path.chmod(0o600); return path

    def test_a_person_without_a_layout_gets_the_systems(self):
        self.vconsole.write_text("XKBLAYOUT=in\nXKBVARIANT=tam\n")
        path = self.ini()
        self.assertTrue(keyboard.prepare_session_ini(path, self.vconsole, self.xorg))
        text = path.read_text()
        self.assertIn("[input]\nxkb_layout = in,us\nxkb_variant = tam,\nxkb_options = grp:win_space_toggle\ncursor_size = 24\n", text)
        self.assertIn("[output]\nscale = 1\n", text)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600, "the file keeps its mode")
        self.assertFalse(keyboard.prepare_session_ini(path, self.vconsole, self.xorg), "once")

    def test_a_layout_the_person_chose_stays(self):
        self.vconsole.write_text("XKBLAYOUT=de\n")
        path = self.ini(SKEL_INPUT.replace("cursor_size = 24", "cursor_size = 24\nxkb_layout = fr"))
        before = path.read_text()
        self.assertFalse(keyboard.prepare_session_ini(path, self.vconsole, self.xorg))
        self.assertEqual(path.read_text(), before)

    def test_a_list_without_a_to_z_gets_a_latin_layout_and_keeps_the_rest(self):
        path = self.ini(SKEL_INPUT.replace("cursor_size = 24", "cursor_size = 24\nxkb_layout = ru,ara\nxkb_options = compose:ralt"))
        self.assertTrue(keyboard.prepare_session_ini(path, self.vconsole, self.xorg))
        self.assertEqual(keyboard.ini_input(path.read_text()), {"layout": "ru,ara,us", "options": "compose:ralt,grp:win_space_toggle"})
        self.assertFalse(keyboard.prepare_session_ini(path, self.vconsole, self.xorg), "once")

    def test_two_layouts_of_their_own_stay_with_their_key(self):
        path = self.ini(SKEL_INPUT.replace("cursor_size = 24", "xkb_layout = us,ru\nxkb_variant = ,phonetic\nxkb_options = grp:shifts_toggle"))
        before = path.read_text()
        self.assertFalse(keyboard.prepare_session_ini(path, self.vconsole, self.xorg))
        self.assertEqual(path.read_text(), before)

    def test_without_the_library_a_person_s_file_is_left_alone(self):
        path = self.ini(SKEL_INPUT.replace("cursor_size = 24", "xkb_layout = ru"))
        before = path.read_text()
        with unittest.mock.patch.object(keyboard, "_xkbcommon", side_effect=OSError):
            self.assertFalse(keyboard.prepare_session_ini(path, self.vconsole, self.xorg))
        self.assertEqual(path.read_text(), before)

    def test_no_system_layout_or_no_file_changes_nothing(self):
        path = self.ini()
        self.assertFalse(keyboard.prepare_session_ini(path, self.vconsole, self.xorg))
        self.assertEqual(path.read_text(), SKEL_INPUT)
        self.vconsole.write_text("XKBLAYOUT=de\n")
        self.assertFalse(keyboard.prepare_session_ini(self.root / "none.ini", self.vconsole, self.xorg))

    def test_a_file_without_input_gets_one(self):
        self.assertEqual(keyboard.with_layout("[core]\nplugins = a\n", "fr"), "[core]\nplugins = a\n\n[input]\nxkb_layout = fr\n")

    def test_compositor_prepare_runs_it_before_wayfire(self):
        """The real appmage-compositor-prepare, with this machine's helper and home."""
        self.vconsole.write_text("XKBLAYOUT=es\n")
        home = self.root / "home"; (home / ".config").mkdir(parents=True)
        path = home / ".config/wayfire.ini"; path.write_text(SKEL_INPUT)
        helper = self.root / "keyboard.py"
        helper.write_text((APPMAGE / "appmage_keyboard.py").read_text().replace('"/etc/vconsole.conf"', f'"{self.vconsole}"').replace('"/etc/X11/xorg.conf.d/00-keyboard.conf"', f'"{self.xorg}"'))
        done = subprocess.run(["bash", str(APPMAGE / "appmage-compositor-prepare")], capture_output=True, text=True, timeout=30,
                              env={**os.environ, "HOME": str(home), "APPMAGE_KEYBOARD_HELPER": str(helper), "APPMAGE_DRM_ROOT": str(self.root / "drm"),
                                   "APPMAGE_WAYFIRE_SKEL": str(self.root / "no-skel.ini")})
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("xkb_layout = es", path.read_text())
        self.assertNotIn("xkb", done.stdout, "only the environment lines are printed")


class GreeterConfig(Files):
    def test_the_shipped_us_layout_is_replaced_by_the_systems(self):
        base = ROOT / "mkosi.extra/etc/greetd/wayfire-login.ini"
        self.assertEqual(keyboard.ini_layout(base.read_text()), ("us", ""), "the shipped login screen config")
        self.assertEqual(base.read_text(), (ROOT / "mkosi.extra/usr/share/factory/etc/greetd/wayfire-login.ini").read_text())
        target = self.root / "run/greeter.ini"
        self.vconsole.write_text("XKBLAYOUT=ara\n")
        self.assertTrue(keyboard.write_greeter_config(base, target, self.vconsole, self.xorg))
        self.assertEqual(keyboard.ini_input(target.read_text()), {"layout": "us,ara", "options": "grp:win_space_toggle"}, "names and passwords: the Latin one first")
        self.assertEqual(target.read_text().count("xkb_layout"), 1)
        self.vconsole.write_text("XKBLAYOUT=us\n")
        self.assertFalse(keyboard.write_greeter_config(base, self.root / "other.ini", self.vconsole, self.xorg))


class Rules(unittest.TestCase):
    """What a list needs, asked of the real libxkbcommon and the real layouts."""
    def test_every_layout_of_the_system_ends_up_with_a_latin_one(self):
        for layout in ("ara", "ru", "gr", "il", "in", "th", "ge", "am", "ua", "ir", "bg", "np"):
            with self.subTest(layout=layout):
                self.assertEqual(keyboard.complete([(layout, "")]), [(layout, ""), ("us", "")])
        for layout in ("us", "gb", "de", "fr", "es", "tr", "pl", "br", "jp", "kr"):
            with self.subTest(layout=layout):
                self.assertEqual(keyboard.complete([(layout, "")]), [(layout, "")])

    def test_at_most_four_and_a_latin_one_among_them(self):
        full = [("ru", ""), ("ara", ""), ("gr", ""), ("il", "")]
        self.assertEqual(keyboard.complete(full), [("ru", ""), ("ara", ""), ("gr", ""), ("us", "")])
        self.assertEqual(keyboard.complete([("ru", ""), ("ru", ""), ("us", "")]), [("ru", ""), ("us", "")])

    def test_the_switch_key(self):
        two = [("us", ""), ("ru", "")]
        self.assertEqual(keyboard.switch_options("", [("us", "")]), "")
        self.assertEqual(keyboard.switch_options("caps:escape", two), "caps:escape,grp:win_space_toggle")
        self.assertEqual(keyboard.switch_options("grp:shifts_toggle", two), "grp:shifts_toggle", "their own key stays")
        self.assertEqual(keyboard.switch_options("grp:shifts_toggle,caps:escape", two, "caps-lock"), "caps:escape,grp:caps_toggle")
        self.assertEqual(keyboard.switch_options("", [("ir", ""), ("us", "")]), "grp:alt_shift_toggle", "Persian types joiners with the space bar")

    def test_what_the_settings_ask(self):
        done = subprocess.run([sys.executable, "-I", str(APPMAGE / "appmage_keyboard.py"), "--complete", "in,zz", "tam,", "alt-shift"], capture_output=True, text=True, timeout=30)
        answer = json.loads(done.stdout)
        self.assertEqual([(entry["layout"], entry["variant"], entry["known"], entry["latin"]) for entry in answer["layouts"]],
                         [("in", "tam", True, False), ("zz", "", False, False), ("us", "", True, True)])
        self.assertEqual(answer["options"], "grp:alt_shift_toggle")


if __name__ == "__main__":
    unittest.main()
