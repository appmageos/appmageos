import json
from pathlib import Path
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
        with tempfile.TemporaryDirectory() as directory, patch.object(session, "session_dir", return_value=Path(directory)):
            path = Path(directory) / "descriptor.json"
            path.write_text(json.dumps({"turnServer": {"credential": "old"}}))
            service.run_command.side_effect = lambda *_args, **_kw: self.assertEqual(json.loads(path.read_text())["turnServer"], fresh)
            for fields in [{"turnServer": fresh}, {}]:
                result = session.reconnect(json.dumps({"sessionId": "s1", "signalingToken": "new", **fields}), ":1.5")
                self.assertNotIn("credential", result)
            self.assertEqual(service.run_command.call_count, 2)

    def test_local_spice_does_not_use_external_stun(self):
        source = (ROOT / "subsystems/web-runtime/machines-bridge/spice_webrtc_bridge.py").read_text()
        self.assertNotIn("stun:", source)
