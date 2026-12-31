"""A smart card reader or signing key is found, its service runs only when there is one, and only the person at the screen
reaches it (hardware-enablement-and-device-management.md, "Smart cards and signing keys")."""
import fnmatch
import pathlib
import re
import shutil
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
RULES = ROOT / "mkosi.extra/usr/lib/udev/rules.d/62-appmage-smart-cards.rules"


def values(key):
    text, found, inside = (ROOT / "mkosi.conf").read_text(), [], False
    for line in text.splitlines():
        if re.match(r"[A-Za-z\[]", line):
            inside = line.startswith(f"{key}=")
        elif inside and line.strip() and not line.strip().startswith("#"):
            found.append(line.strip())
    return found


class SmartCards(unittest.TestCase):
    def test_the_image_has_a_driver_and_keeps_it(self):
        self.assertLessEqual({"ccid", "opensc"}, set(values("Packages")))
        for kept in ("/usr/lib/pcsc", "/usr/lib/opensc-pkcs11.so", "/usr/bin/pkcs11-tool", "/usr/lib/udev/rules.d/92_pcscd_ccid.rules"):
            taken = [p for p in values("RemoveFiles") if fnmatch.fnmatch(kept, p) or kept.startswith(p.rstrip("/") + "/")]
            self.assertEqual([], taken, kept)

    def test_the_service_waits_for_a_reader(self):
        rule = re.sub(r"\\\n\s*", "", "\n".join(l for l in RULES.read_text().splitlines() if not l.startswith("#")))
        self.assertIn('ENV{ID_USB_INTERFACES}=="*:0b0000:*"', rule)
        self.assertIn('ENV{SYSTEMD_WANTS}+="pcscd.socket"', rule)
        for preset in (ROOT / "mkosi.extra/usr/lib/systemd/system-preset").glob("*.preset"):
            self.assertNotRegex(preset.read_text(), r"(?m)^enable pcscd")

    @unittest.skipUnless(shutil.which("udevadm"), "needs udevadm")
    def test_udev_accepts_the_rule(self):
        done = subprocess.run(["udevadm", "verify", str(RULES)], capture_output=True, text=True, check=False)
        self.assertEqual(0, done.returncode, done.stdout + done.stderr)

    def test_nobody_else_gets_the_card(self):
        # The package's own policy: the person at the screen, nobody over the network. Nothing of ours may widen it.
        ours = [p for folder in ("usr/share/polkit-1", "etc/polkit-1", "usr/lib/udev", "etc/udev")
                for p in (ROOT / "mkosi.extra" / folder).rglob("*") if p.is_file()]
        for path in ours:
            text = "\n".join(l for l in path.read_text().splitlines() if not l.lstrip().startswith(("#", "//")))
            self.assertNotIn("pcsc-lite", text, path)
            self.assertNotIn("ID_SMARTCARD_READER", text, path)
        self.assertNotRegex(RULES.read_text(), r"(?m)^[^#]*(MODE|OWNER|GROUP|uaccess)")

    def test_gnupg_shares_the_reader(self):
        self.assertIn("disable-ccid", (ROOT / "mkosi.extra/etc/gnupg/scdaemon.conf").read_text().splitlines())


if __name__ == "__main__":
    unittest.main()
