"""What games need from the computer: the ntsync module, and game controllers the person at the screen may open.

project/docs/architecture/design/subsystems/gaming/steam-and-games.md, section 12."""
import fnmatch
import pathlib
import re
import shutil
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
RULES = "mkosi.extra/usr/lib/udev/rules.d/71-appmage-game-controllers.rules"
NTSYNC = "mkosi.extra/usr/lib/modules-load.d/appmage-ntsync.conf"
LINE = re.compile(r'KERNELS=="(000\[35\]:([0-9A-F]{4}:[0-9A-F]{4})\.\*)", TAG\+="uaccess"')
HEAD = [
    'ACTION=="remove", GOTO="appmage_game_controllers_end"',
    'SUBSYSTEM!="hidraw", GOTO="appmage_game_controllers_end"',
    'ENV{ID_SECURITY_TOKEN}=="1", GOTO="appmage_game_controllers_end"',
]
TAIL = ['LABEL="appmage_game_controllers_end"']
# Written a second time on purpose: a new number is a decision, looked up as a game controller, not a slip.
CONTROLLERS = set("""
    28DE:1102 28DE:1105 28DE:1106 28DE:1142 28DE:1205 28DE:1302 28DE:1303 28DE:1304 28DE:1305 054C:0268
    054C:05C4 054C:09CC 054C:0BA0 054C:05C5 054C:0CE6 054C:0DF2 057E:2006 057E:2007 057E:2009 057E:200E
    057E:2017 057E:2019 057E:201E 045E:0B22 2DC8:6000 2DC8:6100 2DC8:6001 2DC8:6101 2DC8:6003 2DC8:6006
    2DC8:6009 2DC8:6011 2DC8:6012 37D7:2401 37D7:2501 37D7:2502 0F0D:0055 0F0D:0066 0F0D:008A 0F0D:00C1
    0F0D:00EE 0F0D:011C 0F0D:011E 0F0D:0184 0F0D:012B 0F0D:012D 0F0D:0196 0F0D:01AB 1532:0401 1532:1000
    1532:1004 1532:1007 1532:1008 1532:1009 1532:100A 1532:100B 0E6F:0180 0E6F:0184 0E6F:0185 0E6F:0187
    0E6F:0188 0E6F:020C 20D6:A711 20D6:A712 20D6:A713 0738:8250 0738:8384 0955:7210 0955:7214 0C12:0C30
    0C12:0E10 0C12:0EF6 0C12:1CF6 146B:0D01 9886:0025 044F:B10A 044F:B679 044F:B687 044F:D00E
""".split())
# Things that must stay closed: HID name of the device as the kernel gives it.
CLOSED = {
    "Logitech keyboard": "0003:046D:C31C.0001",
    "Logitech receiver (keyboards and mice)": "0003:046D:C52B.0002",
    "Apple keyboard, Bluetooth": "0005:05AC:0255.0003",
    "8BitDo keyboard (same maker as listed controllers)": "0003:2DC8:5200.0004",
    "Razer keyboard (same maker)": "0003:1532:0203.0005",
    "Microsoft keyboard (same maker)": "0003:045E:0750.0006",
    "YubiKey": "0003:1050:0407.0007",
    "Google Titan key": "0003:18D1:5026.0008",
    "Generic Cypress device": "0003:04B4:0101.0009",
    "Generic Raspberry Pi board": "0003:2E8A:10C6.000A",
    "Laptop's own keyboard or touchpad, I2C": "0018:04F3:0001.000B",
    "A listed number on another bus": "0018:054C:0CE6.000C",
    "A device without numbers": "0005:0000:0000.000D",
}


def lines(path):
    """The rules without comments, a line continued with a backslash put together."""
    text = (ROOT / path).read_text().replace("\\\n", " ")
    return [line.strip() for line in text.splitlines() if line.strip() and not line.strip().startswith("#")]


class GameControllers(unittest.TestCase):
    def test_every_line_opens_one_exact_product(self):
        rules = lines(RULES)
        self.assertEqual(rules[:3], HEAD)
        self.assertEqual(rules[-1:], TAIL)
        for line in rules[3:-1]:
            self.assertRegex(line, re.compile(f"^{LINE.pattern}$"))

    def test_only_the_reviewed_controllers(self):
        found = [LINE.fullmatch(line)[2] for line in lines(RULES)[3:-1]]
        self.assertEqual(len(found), len(set(found)))
        self.assertEqual(set(found), CONTROLLERS)

    def test_keyboards_security_keys_and_generic_devices_stay_closed(self):
        patterns = [LINE.fullmatch(line)[1] for line in lines(RULES)[3:-1]]
        opens = lambda name: any(fnmatch.fnmatchcase(name, pattern) for pattern in patterns)
        self.assertTrue(opens("0003:054C:0CE6.0001") and opens("0005:054C:0CE6.0002"), "a DualSense by cable and Bluetooth")
        for what, name in CLOSED.items():
            self.assertFalse(opens(name), what)

    def test_it_runs_between_the_security_key_check_and_the_seat(self):
        name = pathlib.Path(RULES).name
        self.assertTrue("60-fido-id.rules" < name < "73-seat-late.rules")

    def test_nothing_of_ours_opens_uinput(self):
        for path in (ROOT / "mkosi.extra").glob("**/udev/rules.d/*.rules"):
            self.assertFalse([l for l in lines(path.relative_to(ROOT)) if "uinput" in l], path)

    def test_udev_accepts_the_file(self):
        if not shutil.which("udevadm"):
            self.skipTest("no udevadm here")
        done = subprocess.run(["udevadm", "verify", "--no-style", str(ROOT / RULES)], capture_output=True, text=True)
        if "Unknown command" in done.stderr or "unrecognized option" in done.stderr:
            self.skipTest("this udevadm can't check a file")
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)


class NtSync(unittest.TestCase):
    def test_the_module_is_loaded_at_boot(self):
        self.assertEqual(lines(NTSYNC), ["ntsync"])


class Deployment(unittest.TestCase):
    def test_a_sync_carries_both(self):
        sync = (ROOT / "scripts/sync-all.sh").read_text()
        for path in (RULES, NTSYNC):
            self.assertIn(f'"{path}:/{path.removeprefix("mkosi.extra/")}"', sync)


if __name__ == "__main__":
    unittest.main()
