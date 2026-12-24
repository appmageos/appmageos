"""The Android Box's debug bridge stays secured, in a new Box and in one an earlier version made."""
import configparser
import pathlib
import subprocess
import sys
import tempfile
import unittest

LIB = pathlib.Path(__file__).resolve().parents[1] / "mkosi.extra/usr/lib/appmage"


class AndroidBoxConfig(unittest.TestCase):
    def test_debugging_is_secured_once(self):
        with tempfile.TemporaryDirectory() as folder:
            cfg = pathlib.Path(folder) / "waydroid.cfg"
            cfg.write_text("[waydroid]\nauto_adb = True\narch = x86_64\n\n[properties]\nro.adb.secure = 0\nmine = Kept\n")
            source = (LIB / "configure_waydroid_cfg.py").read_text().replace("/var/lib/waydroid/waydroid.cfg", str(cfg))
            run = lambda: subprocess.run([sys.executable, "-c", source], capture_output=True, text=True, check=True).stdout.strip()
            self.assertEqual([run(), run()], ["changed", ""], "Waydroid is asked to write its properties once")
            config = configparser.ConfigParser()
            config.optionxform = str
            config.read(cfg)
            self.assertEqual((config["properties"]["ro.adb.secure"], config["properties"]["ro.debuggable"]), ("1", "0"))
            self.assertEqual((config["waydroid"]["auto_adb"], config["waydroid"]["arch"], config["properties"]["mine"]), ("False", "x86_64", "Kept"))

    def test_an_existing_box_takes_the_settings(self):
        script = (LIB / "appmage-android-box").read_text()
        self.assertRegex(script, r'elif \[\[ "\$\(python3 /usr/lib/appmage/configure_waydroid_cfg\.py\)" == changed \]\]; then\n.*\n    waydroid upgrade -o')


if __name__ == "__main__":
    unittest.main()
