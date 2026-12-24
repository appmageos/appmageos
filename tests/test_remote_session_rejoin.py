"""A reconnecting viewer rejoins a running media worker instead of restarting it (2026-12-04).

Restarting on every reconnect cost ~2 s of blank screen, a new PAM session, and a systemd start;
with viewer retries it hit the unit's start limit and ended the session. appmage-streamd now
builds a fresh webrtcbin for a new browser peer itself, so Root1 only restarts a worker that is
down, or a pre-login private worker (whose replacement is part of the login design).
"""
import importlib.util
import json
import logging
import os
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
PKG = ROOT / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(PKG))
SPEC = importlib.util.spec_from_file_location("appmage_dbus_server.remote_sessions", PKG / "appmage_dbus_server/remote_sessions.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class Service:
    def __init__(self):
        self.commands = []
        self.log = logging.getLogger("test-remote-session-rejoin")

    def authorize(self, sender, action):
        pass

    def run_command(self, argv, **kwargs):
        self.commands.append(argv)


class RejoinTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        patcher = mock.patch.object(MODULE, "REMOTE_ROOT", self.root)
        patcher.start()
        owner = mock.patch.object(MODULE.remote_state, "OWNER", os.getuid())
        owner.start()
        self.addCleanup(owner.stop)
        self.addCleanup(patcher.stop)
        self.addCleanup(self.tmp.cleanup)

    def session(self, sid, **descriptor):
        (self.root / sid).mkdir()
        (self.root / sid / "descriptor.json").write_text(json.dumps({"sessionId": sid, "mode": "shadow", **descriptor}))
        (self.root / sid / "descriptor.json").chmod(0o640)

    def reconnect(self, sid, active, **payload):
        service = Service()
        ops = MODULE.RemoteSessionOperations(service)
        state = "active\n" if active else "inactive\n"
        with mock.patch.object(MODULE.subprocess, "run", return_value=mock.Mock(stdout=state, returncode=0 if active else 3)):
            result = json.loads(ops.reconnect(json.dumps({"sessionId": sid, **payload}), ":1.1"))
        restarted = [c for c in service.commands if c[:2] == ["systemctl", "restart"]]
        return result, restarted

    def test_a_running_worker_is_rejoined(self):
        self.session("s1")
        result, restarted = self.reconnect("s1", active=True, rejoin=True)
        self.assertEqual(restarted, [])
        self.assertEqual(result["state"], "media-rejoined")

    def test_coming_back_starts_the_time_without_a_viewer_anew(self):
        self.session("s5")
        descriptor = self.root / "s5" / "descriptor.json"
        os.utime(descriptor, (1, 1))
        self.reconnect("s5", active=True, rejoin=True)
        self.assertGreater(descriptor.stat().st_mtime, 1000, "also when the request brings no new token")

    def test_a_stopped_worker_is_restarted(self):
        self.session("s2")
        result, restarted = self.reconnect("s2", active=False, rejoin=True)
        self.assertEqual(len(restarted), 1)
        self.assertEqual(result["state"], "media-restarting")

    def test_a_prelogin_private_worker_is_still_replaced(self):
        self.session("s3", mode="virtual", loginState="awaiting-credentials")
        _, restarted = self.reconnect("s3", active=True, rejoin=True)
        self.assertEqual(len(restarted), 1)

    def test_without_rejoin_the_worker_is_restarted(self):
        self.session("s4")
        _, restarted = self.reconnect("s4", active=True)
        self.assertEqual(len(restarted), 1)


if __name__ == "__main__":
    unittest.main()
