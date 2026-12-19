from __future__ import annotations
import json, pathlib, subprocess, sys, unittest
from unittest import mock
ROOT = pathlib.Path(__file__).resolve().parents[2]; sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
import dbus
from appmage_dbus_server import remote_login


def completed(stdout="", returncode=0, stderr=""):
    return subprocess.CompletedProcess([], returncode, stdout=stdout, stderr=stderr)


class FakeService:
    def __init__(self, deny=False):
        self.deny, self.calls = deny, []
        self.log = mock.Mock()
    def authorize(self, sender, action, session_agent=False):
        self.calls.append((sender, action, session_agent))
        if self.deny:
            raise dbus.exceptions.DBusException("no", name="org.appmage.Root1.Error.NotAuthorized")
    def sender_uid(self, _sender): return 1000


class RemoteLoginTests(unittest.TestCase):
    def test_state_reports_disabled_release_default(self):
        with mock.patch.object(remote_login.subprocess, "run", side_effect=[completed("disabled\n", 1), completed("inactive\n", 3)]):
            state = json.loads(remote_login.RemoteLoginOperations(FakeService()).get(":1.5"))
        self.assertEqual({"ok": True, "available": True, "enabled": False, "active": False}, state)

    def test_missing_openssh_is_unavailable(self):
        with mock.patch.object(remote_login.subprocess, "run", side_effect=[completed("not-found\n", 4), completed("inactive\n", 3)]):
            self.assertFalse(remote_login.read_state()["available"])

    def test_enable_is_admin_gated_and_only_touches_sshd(self):
        service = FakeService()
        with mock.patch.object(remote_login.subprocess, "run", side_effect=[completed(), completed("enabled\n"), completed("active\n")]) as run:
            state = json.loads(remote_login.RemoteLoginOperations(service).set(True, ":1.5"))
        self.assertEqual([(":1.5", "org.appmage.remote-login.manage", True)], service.calls)
        self.assertEqual(["/usr/bin/systemctl", "enable", "--now", "sshd.service"], run.call_args_list[0].args[0])
        self.assertTrue(state["enabled"] and state["active"])

    def test_denied_authorization_runs_nothing(self):
        with mock.patch.object(remote_login.subprocess, "run") as run:
            with self.assertRaises(dbus.exceptions.DBusException):
                remote_login.RemoteLoginOperations(FakeService(deny=True)).set(True, ":1.5")
        run.assert_not_called()

    def test_systemctl_failure_is_reported(self):
        with mock.patch.object(remote_login.subprocess, "run", return_value=completed("", 1, "Unit sshd.service not found.")):
            with self.assertRaisesRegex(dbus.exceptions.DBusException, "not found"):
                remote_login.RemoteLoginOperations(FakeService()).set(False, ":1.5")


if __name__ == "__main__":
    unittest.main()
