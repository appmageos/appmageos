"""Only owned synthetic child processes are signalled by these tests."""
import pathlib
import importlib.util
import subprocess
import sys
import unittest
import types
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_process_identity import signal_verified, ProcessIdentityError


class ProcessIdentityTests(unittest.TestCase):
    def test_privileged_signal_cannot_bypass_authorization(self):
        fake_dbus = types.SimpleNamespace(exceptions=types.SimpleNamespace(DBusException=RuntimeError))
        with patch.dict(sys.modules, {"dbus": fake_dbus}):
            spec = importlib.util.spec_from_file_location("process_control_under_test", ROOT / "mkosi.extra/usr/lib/appmage/appmage_dbus_server/system_control.py")
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
        def denied(sender, action, **options):
            self.assertEqual((sender, action, options), (":1.42", "org.appmage.system-monitor.control", {"session_agent": True}))
            raise PermissionError("authorization denied")
        service = types.SimpleNamespace(authorize=denied)
        with patch.object(module, "signal_verified") as helper:
            with self.assertRaises(PermissionError):
                module.SystemControlOperations(service).kill_process_verified(123, 15, "123:456", ":1.42")
            helper.assert_not_called()

    def test_stale_key_never_signals_owned_child(self):
        child = subprocess.Popen(["sleep", "60"])
        try:
            stat = pathlib.Path(f"/proc/{child.pid}/stat").read_text()
            start = stat[stat.rfind(")") + 2:].split()[19]
            with self.assertRaises(ProcessIdentityError) as rejected:
                signal_verified(child.pid, 15, f"{child.pid}:{int(start) + 1}")
            self.assertEqual(rejected.exception.code, "STALE_TARGET")
            self.assertIsNone(child.poll())
            result = signal_verified(child.pid, 15, f"{child.pid}:{start}")
            self.assertTrue(result["success"])
            child.wait(timeout=5)
        finally:
            if child.poll() is None:
                child.terminate()
            child.wait(timeout=5)

    def test_invalid_and_unsupported_actions_fail_without_pid_open(self):
        with patch("appmage_process_identity.os.pidfd_open") as opened:
            for pid, requested_signal, key in [(1, 15, "1:20"), (2, 3, "2:20"), (2, 15, "3:20"), (2, 15, "2:bad")]:
                with self.assertRaises(ProcessIdentityError):
                    signal_verified(pid, requested_signal, key)
            opened.assert_not_called()


if __name__ == "__main__":
    unittest.main()
