import importlib.util
import json
import pathlib
import pwd
import tempfile
import unittest
from unittest import mock


SCRIPT = pathlib.Path(__file__).parents[1] / "mkosi.extra/usr/lib/appmage/appmage-remote-login-session.py"
SPEC = importlib.util.spec_from_file_location("appmage_remote_login_session", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class RemoteLoginLifecycleTest(unittest.TestCase):
    def test_logout_returns_descriptor_and_files_to_prelogin_agent(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            session_dir = pathlib.Path(temporary_dir) / "session"
            session_dir.mkdir()
            descriptor_path = session_dir / "descriptor.json"
            worker_log = session_dir / "worker.log"
            descriptor = {
                "sessionId": "session-1",
                "mode": "virtual",
                "username": "appmage",
                "uid": 1000,
                "gid": 1000,
                "waylandDisplay": "wayland-2",
                "loginState": "authenticated",
                "authenticatedAt": "2026-08-09T00:00:00Z",
                "signalingToken": "preserved",
            }
            descriptor_path.write_text(json.dumps(descriptor))
            worker_log.write_text("log")
            agent = pwd.struct_passwd(("appmage-agent", "x", 961, 961, "", "/", "/bin/false"))

            with mock.patch.object(pwd, "getpwnam", return_value=agent), \
                    mock.patch.object(MODULE.os, "chown") as chown:
                MODULE.return_to_greeter(descriptor_path, descriptor)

            saved = json.loads(descriptor_path.read_text())
            self.assertEqual(saved["loginState"], "awaiting-credentials")
            self.assertIsNone(saved["username"])
            self.assertIsNone(saved["uid"])
            self.assertNotIn("waylandDisplay", saved)
            self.assertNotIn("authenticatedAt", saved)
            self.assertEqual(saved["signalingToken"], "preserved")
            self.assertTrue(any(call.args[1:] == (961, 961) for call in chown.call_args_list))


if __name__ == "__main__":
    unittest.main()
