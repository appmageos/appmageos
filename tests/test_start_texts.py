"""scripts/check-start-texts.py: a text that can't be seen at the start fails the build."""
import importlib.util
import json
import os
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("start_texts", ROOT / "scripts/check-start-texts.py")
check = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(check)
EM = json.loads(check.WIDTHS.read_text())["em"]


class StartTexts(unittest.TestCase):
    def found(self, text):
        return list(check.problems([("xx", "help", text)], EM, 16))

    def test_the_texts_of_this_tree_can_be_seen(self):
        result = subprocess.run([ROOT / "scripts/check-start-texts.py"], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_the_width_is_the_one_on_a_real_screen(self):
        # 335 px on a screenshot of the prompt at 1280 x 800
        width = sum(EM[c] for c in "That key didn't work. Check it and try again.") * 16
        self.assertAlmostEqual(width, 335, delta=3)

    def test_too_many_bytes(self):
        self.assertEqual(self.found("க" * 40 + "\n" + "க" * 40), [])
        self.assertIn("258 bytes", self.found("\n".join(["க" * 28] * 3) + "\nabc")[0])

    def test_a_line_wider_than_the_narrow_screen(self):
        self.assertEqual(self.found("n" * 80), [])
        self.assertIn("1024 px", self.found("n" * 120)[0])

    def test_a_letter_without_a_font(self):
        self.assertIn("U+4E2D", self.found("中")[0])

    def test_a_program_with_a_text_of_its_own(self):
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            (root / "mkosi.extra/usr/lib").mkdir(parents=True)
            (root / "mkosi.initrd.include").mkdir()
            unit = root / "mkosi.extra/usr/lib/a.service"
            unit.write_text("# plymouth display-message --text=x\nAfter=systemd-ask-password-plymouth.path\nExecStop=/usr/bin/plymouth quit\n")
            self.assertEqual(list(check.other_senders(root)), [])
            unit.write_text("ExecStart=/usr/bin/plymouth display-message --text='Please wait'\n")
            self.assertEqual(len(list(check.other_senders(root))), 1)

    def test_the_boot_image_keeps_only_the_fonts_it_needs(self):
        with tempfile.TemporaryDirectory() as folder:
            fonts = pathlib.Path(folder) / "usr/share/fonts/noto"
            fonts.mkdir(parents=True)
            for name in (*check.boot_fonts()[1:], "NotoSansThai-Regular.ttf"):
                (fonts / name).write_text("font")
            run = lambda: subprocess.run([check.KEEP_FONTS], env={**os.environ, "BUILDROOT": folder}, capture_output=True, text=True)
            self.assertEqual(run().returncode, 0)
            self.assertEqual({path.name for path in fonts.iterdir()}, set(check.boot_fonts()[1:]))
            (fonts / "NotoSansTamil-Regular.ttf").unlink()
            self.assertIn("NotoSansTamil-Regular.ttf is missing", run().stderr)


if __name__ == "__main__":
    unittest.main()
