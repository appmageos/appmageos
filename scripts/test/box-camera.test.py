"""Box camera: per-Box portal permission, remote opened under the Box's own app ID."""

import os
from pathlib import Path
import re
import socket
import sys
import types
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
import box_camera  # noqa: E402
from box_camera import BoxCamera, app_id, scope_unit  # noqa: E402
from box_audio import media_policy  # noqa: E402

BOX = "0123abcd-0000-4000-8000-0123456789ab"
# xdg-desktop-portal shared/xdp-app-info-host.c, regex1 (scopes).
XDP_SCOPE = re.compile(r"^app-(?:[A-Za-z0-9]+\-)?(.+?)(?:\-[A-Za-z0-9]*)(?:\.scope|\.slice)$")


class FakeStore:
    def __init__(self):
        self.calls = []


class CameraTests(unittest.TestCase):
    def test_the_portal_reads_the_boxs_own_app_id_from_the_scope(self):
        unit = scope_unit(BOX)
        self.assertEqual(XDP_SCOPE.match(unit).group(1), app_id(BOX))
        self.assertEqual(app_id(BOX), "org.appmage.Box.b0123abcd0000400080000123456789ab")
        self.assertNotEqual(scope_unit(BOX), unit, "each remote gets its own scope")

    def test_camera_is_off_unless_machines_turns_it_on(self):
        import tempfile, json
        with tempfile.TemporaryDirectory() as d:
            policy = Path(d) / "policy.json"
            policy.write_text(json.dumps({"media": {"sound": False}}))
            self.assertFalse(media_policy(policy)["camera"])
            policy.write_text(json.dumps({"media": {"sound": False, "camera": True}}))
            self.assertTrue(media_policy(policy)["camera"], "camera does not depend on sound")

    def test_setting_writes_the_permission_store_for_this_box_only(self):
        written = []

        class Store:
            def SetPermission(self, table, create, item, app, value, timeout=None):
                written.append((table, item, app, list(value)))

        fake_dbus = types.SimpleNamespace(Interface=lambda obj, name: Store(), Array=lambda v, signature=None: v)
        host = types.SimpleNamespace(get_object=lambda *a, **k: object())
        sys.modules["dbus"] = fake_dbus
        try:
            camera = BoxCamera(BOX, host)
            camera.apply(True)
            camera.apply(True)
            camera.apply(False)
        finally:
            del sys.modules["dbus"]
        self.assertEqual(written, [("devices", "camera", app_id(BOX), ["yes"]),
                                   ("devices", "camera", app_id(BOX), ["no"])])

    def test_no_remote_while_the_camera_is_off(self):
        camera = BoxCamera(BOX, None, run=lambda *a, **k: self.fail("must not open a remote"))
        camera.allowed = False
        with self.assertRaises(PermissionError):
            camera.open_remote()

    def test_remote_is_opened_in_the_box_scope_and_handed_back(self):
        seen = {}

        def run(args, pass_fds, **kwargs):
            seen["unit"] = next(a for a in args if a.startswith("--unit="))[7:]
            child = socket.socket(fileno=os.dup(int(args[-1])))
            r, w = os.pipe()
            socket.send_fds(child, [b"c"], [r])
            os.close(r)
            os.close(w)
            child.close()
            return types.SimpleNamespace(returncode=0)
        camera = BoxCamera(BOX, None, run=run)
        camera.allowed = True
        fd = camera.open_remote()
        try:
            self.assertGreaterEqual(fd, 0)
        finally:
            os.close(fd)
        self.assertEqual(XDP_SCOPE.match(seen["unit"]).group(1), app_id(BOX))


if __name__ == "__main__":
    unittest.main()
