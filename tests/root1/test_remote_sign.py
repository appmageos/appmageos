"""RemoteSessionsHere: what the sign on a desktop may know of the remote sessions that show it."""
import json
import os
import pathlib
import sys
import tempfile
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import remote_sessions, remote_state  # noqa: E402

STATUS = "link=connected viewer=no\n"


class Sign(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.said = STATUS
        for target, name, value in ((remote_state, "ROOT", pathlib.Path(folder.name)), (remote_state, "OWNER", os.getuid()),
                                    (remote_sessions, "REMOTE_ROOT", pathlib.Path(folder.name)),
                                    (remote_sessions.subprocess, "run", lambda *_, **__: types.SimpleNamespace(returncode=0, stdout=self.said))):
            patcher = mock.patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        for name, uid in (("mine", 1000), ("theirs", 1001), ("login", 953), ("waiting", None), ("odd", "1000")):
            remote_state.prepare(remote_state.session_dir(name), os.getgid())
            remote_state.write(remote_state.session_dir(name), {
                "sessionId": "something-else", "uid": uid, "mode": "shadow", "createdAt": "2026-12-23T00:00:00Z", "username": "ravi",
                "sharedUser": "dee", "signalingToken": "secret-key", "turnServer": {"credential": "secret-turn"}})

    def here(self, uid):
        service = types.SimpleNamespace(sender_uid=lambda _sender: uid)
        return remote_sessions.RemoteSessionOperations(service).here("sender")

    def test_only_the_callers_own_desktop_and_no_keys_or_names(self):
        answer = self.here(1000)
        self.assertEqual(json.loads(answer)["sessions"], [
            {"sessionId": "mine", "mode": "shadow", "createdAt": "2026-12-23T00:00:00Z", "link": "connected", "viewer": "no"}])
        for word in ("secret", "ravi", "dee", "theirs"):
            self.assertNotIn(word, answer)
        self.assertEqual([s["sessionId"] for s in json.loads(self.here(953))["sessions"]], ["login"])
        self.assertEqual(json.loads(self.here(1002))["sessions"], [])

    def test_anything_else_the_worker_says_is_not_known(self):
        for said in ("", "\n", "link=connected viewer=maybe\n", "link=connected viewer=no viewer=yes\n", "x link=connected viewer=no\n",
                     "link=connected viewer=no\n\n", "<b>link=connected</b> viewer=no\n"):
            with self.subTest(said):
                self.said = said
                session = json.loads(self.here(1000))["sessions"][0]
                self.assertEqual((session["link"], session["viewer"]), (None, None))

    def test_no_sessions_folder(self):
        with mock.patch.object(remote_sessions, "REMOTE_ROOT", pathlib.Path("/nonexistent/sessions")):
            self.assertEqual(json.loads(self.here(1000)), {"ok": True, "sessions": []})


if __name__ == "__main__":
    unittest.main()
