"""/var/lib/appmage/config under Root1's own umask. The sign-in screen (an account of its own) reads the display scale
there and every session the policy of this computer. On the old code whichever setting came first closed the folder."""
import json, os, pathlib, re, stat, sys, tempfile, types, unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "mkosi.extra/usr/lib/appmage"), str(ROOT / "tests/root1")]
from dbus_isolation import fake_dbus_module
sys.modules.setdefault("dbus", fake_dbus_module())
import appmage_sign_in_scale as scale
from appmage_dbus_server import system_config

UNIT = ROOT / "mkosi.extra/usr/lib/systemd/system/appmage-dbus-server.service"
TMPFILES = ROOT / "subsystems/web-runtime/apps/user-session-server/systemd/user-session-runtime.tmpfiles.conf"


def mode(path):
    return stat.S_IMODE(path.stat().st_mode)


class ConfigFolderTests(unittest.TestCase):
    def setUp(self):
        umask = int(re.search(r"(?m)^UMask=(\d+)$", UNIT.read_text())[1], 8)
        self.assertEqual(0o077, umask)
        self.addCleanup(os.umask, os.umask(umask))
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.config = pathlib.Path(folder.name) / "config"

    def autologin(self):
        with mock.patch.object(system_config, "AUTOLOGIN_STATE", self.config / "autologin.json"):
            system_config._write_autologin({"enabled": False})
        return self.config / "autologin.json"

    def portal(self):
        operations = types.SimpleNamespace()
        with mock.patch.object(system_config, "PORTAL_URL_OVERRIDE", self.config / "portal.json"):
            owner = next(kind for kind in vars(system_config).values() if hasattr(kind, "set_portal_url"))
            owner.set_portal_url(operations, "https://portal.example.test", ":1.2")
        return self.config / "portal.json"

    def scale(self):
        with mock.patch.object(scale, "connected", return_value=["eDP-1"]), mock.patch.object(scale, "screen_id", return_value="edid:1"):
            self.assertEqual(["eDP-1"], scale.remember({"eDP-1": 1.5}, self.config / "scale.json", self.config))
        return self.config / "scale.json"

    def test_every_setting_leaves_the_folder_open_and_its_file_as_private_as_it_says(self):
        for write, expected in ((self.autologin, 0o600), (self.portal, 0o600), (self.scale, 0o644)):
            for before in (None, 0o700):  # a new folder, and one an earlier version closed
                with self.subTest(setting=write.__name__, before=before):
                    if self.config.exists():
                        for item in self.config.iterdir():
                            item.unlink()
                        self.config.rmdir()
                    if before is not None:
                        self.config.mkdir(mode=before)
                    file = write()
                    self.assertEqual((0o755, expected), (mode(self.config), mode(file)))
                    json.loads(file.read_text())

    def test_every_boot_opens_a_folder_an_earlier_version_closed(self):
        self.assertRegex(TMPFILES.read_text(), r"(?m)^d /var/lib/appmage/config 0755 root root -$")


if __name__ == "__main__":
    unittest.main()
