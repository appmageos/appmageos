"""Only owned synthetic child processes are signalled by these tests."""
import json
import os
import pathlib
import subprocess
import sys
import unittest
from unittest.mock import mock_open, patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_process_identity import signal_verified, ProcessIdentityError
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import dbus_isolation  # noqa: E402
from root1_call import refused_callers  # noqa: E402

PATCHES = []


def setUpModule():
    dbus_isolation.isolate(PATCHES)


def tearDownModule():
    dbus_isolation.restore(PATCHES)


# Units whose end costs a service that starts again, or work that can be repeated.
MAY_BE_ENDED = set("""
    appmage-accounts.service appmage-box-capacity.service appmage-cache-policy@.service appmage-cache-trim.service
    appmage-clamav-idle-reaper.service appmage-default-user.service appmage-download-worker@.service
    appmage-firewall.service appmage-home-data@.service appmage-homed-signing-key.service
    appmage-incus-permission-watch.service appmage-job@.service appmage-live-storage-prepare.service
    appmage-machine-agent.service appmage-meshd.service appmage-os-update-check.service
    appmage-os-update-went-back.service appmage-persistent-storage.service
    appmage-platform-capabilities-refresh.service appmage-platform-capabilities.service
    appmage-plymouth-handoff.service appmage-portable-write-policy.service appmage-print-to-pdf.service
    appmage-provisioning.service appmage-remote-input@.service appmage-remote-media@.service
    appmage-remote-session@.service appmage-removed-accounts.service appmage-security-signature-seed.service
    appmage-security-signatures-scheduled.service appmage-security-signatures.service appmage-shared-store-check.service appmage-storage-backup-browse@.service
    appmage-storage-drive@.service appmage-streamd-system.service incus.service serial-getty@ttyS0.service
    appmage-tpm-look-done.service appmage-trial-desktop@.service
    systemd-networkd-wait-online.service user-session-gateway.service user-session-runtime-key.service
    user-session-server@.service user-session-server@0.service
""".split())


class ProcessIdentityTests(unittest.TestCase):
    def test_privileged_signal_cannot_bypass_authorization(self):
        for name in ("KillProcess", "KillProcessVerified"):
            for why, root in refused_callers().items():
                with self.subTest(name, why=why), self.assertRaises(Exception) as refused:
                    root.call(name, self.fail, 123, 15)
                self.assertNotIsInstance(refused.exception, AssertionError)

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

class NeededProcessTests(unittest.TestCase):
    """The processes this computer can't run without are never ended, by either way to end one."""

    def setUp(self):
        from appmage_dbus_server import needed_processes, system_control
        self.needed, self.operations = needed_processes, system_control.SystemControlOperations(None)
        self.child = subprocess.Popen(["sleep", "60"])
        self.addCleanup(self.child.wait, 5)
        self.addCleanup(self.child.kill)
        stat = pathlib.Path(f"/proc/{self.child.pid}/stat").read_text()
        self.key = f"{self.child.pid}:{stat[stat.rfind(')') + 2:].split()[19]}"

    def ways(self, signal):
        pid = self.child.pid
        yield lambda: self.operations.kill_process(pid, signal, ":1.5")
        yield lambda: self.operations.kill_process_verified(pid, signal, self.key, ":1.5")

    def test_neither_way_ends_one(self):
        for unit in ("systemd-logind.service", "systemd-homed.service", "dbus-broker.service", "greetd.service",
                     "appmage-dbus-server.service", "appmage-installerd.service"):
            with patch.object(self.needed, "unit_of", return_value=unit):
                for signal in (1, 2, 9, 15, 19):
                    for way in self.ways(signal):
                        with self.subTest(unit, signal=signal), self.assertRaises(Exception) as refused:
                            way()
                        self.assertEqual(refused.exception.get_dbus_name(), self.needed.ERROR)
        self.assertIsNone(self.child.poll())
        with patch.object(self.needed, "unit_of", return_value="greetd.service"):
            for way in self.ways(18):
                self.assertTrue(json.loads(way())["success"], "a paused one may be woken")

    def test_everything_else_still_ends(self):
        with patch.object(self.needed, "unit_of", return_value="cups.service"):
            self.assertTrue(json.loads(self.operations.kill_process(self.child.pid, 15, ":1.5"))["success"])
        self.assertEqual(self.child.wait(5), -15)

    def test_the_service_is_the_systems_own_and_unknown_counts_as_needed(self):
        for path, needed in (
            ("/init.scope", True), ("/system.slice/greetd.service", True), ("/system.slice/systemd-homed.service/worker", True),
            ("/system.slice/system-appmage\\x2ddisk\\x2djob.slice/appmage-disk-job@0a.service", True),
            ("/system.slice/system-appmage\\x2dos\\x2dupdate\\x2dfinalize.slice/appmage-os-update-finalize@t1.service", True),
            ("/system.slice/appmage-installer-homed-0123456789ab.service", True),
            ("/system.slice/fwupd.service", True), ("/system.slice/appmage-account-recovery.service", True),
            ("/system.slice/appmage-account-identity-upgrade.service", True), ("/system.slice/appmage-disk-protection-firstboot.service", True),
            ("/system.slice/appmage-efi-boot-reconcile.service", True), ("/system.slice/appmage-os-update-postboot.service", True),
            ("/system.slice/cups.service", False), ("/", False),
            # A person can name a service of their own as they like.
            ("/user.slice/user-1000.slice/user@1000.service/app.slice/greetd.service", False),
            ("/user.slice/user-1000.slice/user@1000.service/init.scope", False),
            ("/user.slice/user-1000.slice/session-3.scope", False),
        ):
            with self.subTest(path), patch("builtins.open", mock_open(read_data=f"0::{path}\n")):
                self.assertIs(self.needed.is_needed(42), needed)
        with patch("builtins.open", side_effect=PermissionError()):
            self.assertTrue(self.needed.is_needed(42))
        with patch("builtins.open", mock_open(read_data="1:name=systemd:/x\n")):
            self.assertTrue(self.needed.is_needed(42))
        with patch("builtins.open", side_effect=FileNotFoundError()), self.assertRaises(ProcessLookupError):
            self.needed.is_needed(42)
        self.assertFalse(self.needed.is_needed(os.getpid()))

    def test_every_system_unit_of_ours_is_needed_or_may_be_ended(self):
        web = ROOT / "subsystems/web-runtime/apps/user-session-server/systemd"
        ours = {path.name for place in ("etc", "usr/lib") for path in (ROOT / "mkosi.extra" / place / "systemd/system").glob("*.service")}
        ours |= {path.name for path in web.glob("user-session-*.service")} | {"appmage-home-data@.service", "appmage-machine-agent.service"}
        needed = {name for name in ours if self.needed.UNITS.fullmatch(name.replace("@.", "@x."))}
        self.assertEqual(sorted(needed & MAY_BE_ENDED), [])
        self.assertEqual(sorted(ours - needed), sorted(MAY_BE_ENDED), "add a new unit to needed_processes.py or to MAY_BE_ENDED")


if __name__ == "__main__":
    unittest.main()
