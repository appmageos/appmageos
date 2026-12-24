from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import remote_sessions


class RemoteTurnTests(unittest.TestCase):
    def test_reconnect_refreshes_worker_before_restart(self):
        service = Mock()
        session = remote_sessions.RemoteSessionOperations(service)
        fresh = {"urls": ["turn:edge.test"], "username": "fixture", "credential": "new"}
        with tempfile.TemporaryDirectory() as directory, patch.object(session, "session_dir", return_value=Path(directory)), \
                patch.object(remote_sessions.remote_state, "OWNER", os.getuid()):
            path = Path(directory) / "descriptor.json"
            path.write_text(json.dumps({"turnServer": {"credential": "old"}}))
            path.chmod(0o640)
            service.run_command.side_effect = lambda *_args, **_kw: self.assertEqual(json.loads(path.read_text())["turnServer"], fresh)
            for fields in [{"turnServer": fresh}, {}]:
                result = session.reconnect(json.dumps({"sessionId": "s1", "signalingToken": "new", **fields}), ":1.5")
                self.assertNotIn("credential", result)
            self.assertEqual(service.run_command.call_count, 2)

    def test_local_spice_does_not_use_external_stun(self):
        source = (ROOT / "subsystems/web-runtime/machines-bridge/spice_webrtc_bridge.py").read_text()
        self.assertNotIn("stun:", source)

    def test_console_signaling_is_a_private_socket(self):
        folder = ROOT / "subsystems/web-runtime/machines-bridge"
        self.assertNotIn("HTTPServer((", (folder / "spice_webrtc_bridge.py").read_text())
        sys.path.insert(0, str(folder))
        from signaling_socket import SignalingServer
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "console" / "vm.sock"
            for _again in range(2):  # a socket left by an earlier run is replaced
                server = SignalingServer(str(path), BaseHTTPRequestHandler)
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
                self.assertEqual(stat.S_IMODE(path.parent.stat().st_mode), 0o700)
                server.server_close()
            path.parent.chmod(0o777)
            with self.assertRaises(PermissionError):
                SignalingServer(str(path), BaseHTTPRequestHandler)
