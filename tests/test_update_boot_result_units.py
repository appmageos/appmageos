"""The result of an update is recorded at every start: with a boot counter by the service behind boot-complete.target,
without one (the version a broken update goes back to) by its counterpart. systemd-bless-boot-generator pulls
boot-complete.target in only for an entry that counts its tries."""
import configparser
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
UNITS = ROOT / "mkosi.extra/usr/lib/systemd/system"
PRESETS = ROOT / "mkosi.extra/usr/lib/systemd/system-preset"
COUNTER = "/sys/firmware/efi/efivars/LoaderBootCountPath-4a67b082-0a4c-41cf-b6c7-440b29bb8c4f"


class Values(dict):
    def __setitem__(self, key, value):
        if isinstance(value, list) and isinstance(self.get(key), list):
            value = self[key] + value
        super().__setitem__(key, value)


def unit(name):
    parser = configparser.RawConfigParser(dict_type=Values, strict=False)
    parser.optionxform = str
    parser.read_string((UNITS / name).read_text())
    return {section: {key: value.split("\n") for key, value in parser[section].items()} for section in parser.sections()}


class UpdateBootResult(unittest.TestCase):
    def test_every_start_has_a_service_that_records(self):
        recording = {path.name: unit(path.name) for path in UNITS.glob("*.service")
                     if "system-update-mark-boot-result" in path.read_text()}
        counted = [n for n, u in recording.items() if u.get("Install", {}).get("WantedBy") == ["boot-complete.target"]]
        plain = [n for n, u in recording.items() if (UNITS / "graphical.target.wants" / n).is_symlink()
                 and "!" + COUNTER in u["Unit"]["ConditionPathExists"]]
        self.assertEqual((len(counted), len(plain)), (1, 1), recording.keys())
        # A counted start is only good behind boot-complete.target: nothing else may record it before.
        self.assertEqual(len(recording), 2)
        # After= alone lets it run when the target failed; Requires= alone lets it run before the target is reached.
        for dependency in ("Requires", "After"):
            self.assertIn("boot-complete.target", " ".join(recording[counted[0]]["Unit"][dependency]).split())
        presets = "\n".join(path.read_text() for path in PRESETS.glob("*.preset")).splitlines()
        self.assertIn(f"enable {counted[0]}", presets)


if __name__ == "__main__":
    unittest.main()
