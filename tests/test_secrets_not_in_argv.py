"""CRYPT-03 gap 5: a password never travels in argv (any local user can read
another process's argv through /proc). installerctl reads the installer
profile from stdin."""
import io
import json
import pathlib
import runpy
import subprocess
import sys
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
INSTALLERCTL = ROOT / "mkosi.extra/usr/lib/appmage/appmage-installerctl"
PROFILE = {"username": "meera", "password": "correct horse battery"}


class FakeInstaller:
    def __init__(self):
        self.calls = []

    def __getattr__(self, name):
        def method(*args, **_kwargs):
            self.calls.append((name, args))
            return json.dumps({"id": "plan"})
        return method


def run_installerctl(argv, stdin):
    api = FakeInstaller()
    fake_dbus = types.SimpleNamespace(
        Interface=lambda *_a, **_k: api,
        SystemBus=lambda: types.SimpleNamespace(get_object=lambda *_a: None),
        DBusException=type("DBusException", (Exception,), {}),
    )
    out = io.StringIO()
    with mock.patch.dict(sys.modules, {"dbus": fake_dbus}), \
         mock.patch.object(sys, "argv", [str(INSTALLERCTL), *argv]), \
         mock.patch.object(sys, "stdin", io.StringIO(stdin)), \
         mock.patch.object(sys, "stdout", out), mock.patch.object(sys, "stderr", io.StringIO()):
        try:
            runpy.run_path(str(INSTALLERCTL), run_name="__main__")
            code = 0
        except SystemExit as exit_:
            code = exit_.code
    return code, api.calls


class InstallerctlProfileOnStdin(unittest.TestCase):
    def test_every_plan_takes_the_profile_from_stdin(self):
        raw = json.dumps(PROFILE)
        cases = [
            (["plan-erase", "disk-1"], ("CreateErasePlan", ("disk-1", raw))),
            (["plan-portable"], ("CreatePortablePlan", (raw,))),
            (["plan-coexist", "disk-1", "{}"], ("CreateCoexistPlan", ("disk-1", "{}", raw))),
            (["plan-manual", "disk-1", "{}"], ("CreateManualPlan", ("disk-1", "{}", raw))),
            (["plan-reinstall", "disk-1", "retain"], ("CreateReinstallPlan", ("disk-1", "retain", raw))),
        ]
        for argv, expected in cases:
            code, calls = run_installerctl(argv, raw + "\n")
            self.assertEqual(code, 0, argv)
            self.assertEqual(calls, [expected], argv)

    def test_a_profile_in_argv_is_refused(self):
        # The old form: the profile (with the password) as the last argument.
        code, calls = run_installerctl(["plan-erase", "disk-1", json.dumps(PROFILE)], "")
        self.assertEqual(code, 1)
        self.assertEqual(calls, [])
        code, calls = run_installerctl(["plan-portable", json.dumps(PROFILE)], "")
        self.assertEqual(code, 1)
        self.assertEqual(calls, [])

    def test_no_profile_on_stdin_is_refused(self):
        code, calls = run_installerctl(["plan-erase", "disk-1"], "")
        self.assertEqual(code, 1)
        self.assertEqual(calls, [])


class DiskKeyNeverInArgv(unittest.TestCase):
    """disk-encryption-and-home-storage.md §5.9: this computer's recovery key reaches systemd-repart and
    systemd-cryptenroll as a 0600 file under /run/appmage, and cryptsetup on
    stdin; never argv, the environment or a log."""

    def setUp(self):
        import shutil
        import tempfile
        from tests.installer_test_support import load_installer
        self.installer = load_installer("appmage_installerd_secrets_argv")
        self.disk = self.installer.disk_protection
        self.scratch = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.scratch, ignore_errors=True)
        self.key = self.installer.recovery_key.make()
        self.pub = self.scratch / "unlock.pem"
        self.pub.write_text("pub")
        self.calls = []
        self.seen_key_files = []
        # The encrypted drive's header: the recovery key's slot 0, and slot 1 sealed by another medium's key.
        self.slots = {"0": None, "1": self.sealed("1")}

    @staticmethod
    def sealed(slot):
        return {"type": "systemd-tpm2", "keyslots": [slot], "tpm2-blob": "AAFhAAFi"}  # two parts of one byte

    def run_fake(self, args, **kwargs):
        args = [str(a) for a in args]
        self.calls.append((args, kwargs.get("input"), kwargs.get("env")))
        for arg in args:
            if arg.startswith(("--key-file=/", "--unlock-key-file=/")):
                path = pathlib.Path(arg.split("=", 1)[1])
                self.seen_key_files.append((path, path.read_bytes(), oct(path.stat().st_mode & 0o777)))
        if args[:2] == ["cryptsetup", "luksDump"]:
            metadata = {"keyslots": {slot: {} for slot in self.slots}, "tokens": {slot: token for slot, token in self.slots.items() if token}}
            return subprocess.CompletedProcess(args, 0, json.dumps(metadata), "")
        if args[0] == "systemd-cryptenroll":
            wiped = [arg.split("=", 1)[1].split(",") for arg in args if arg.startswith("--wipe-slot=")]
            for slot in sum(wiped, []):
                del self.slots[slot]
            if not wiped:
                self.slots["2"] = self.sealed("2")
        return subprocess.CompletedProcess(args, 0, "", "")

    def popen_fake(self, args, **kwargs):
        self.run_fake(args)
        return mock.Mock(poll=mock.Mock(return_value=0), returncode=0)

    def test_repart_open_and_reenroll(self):
        partitions = iter([[], ["/dev/vdb5"]])

        @__import__("contextlib").contextmanager
        def source(device):
            yield self.scratch

        with mock.patch.object(self.disk, "SCRATCH_ROOT", self.scratch), \
                mock.patch.object(self.disk, "PCR_PUBLIC_KEY_PATHS", (self.pub,)), \
                mock.patch.object(self.installer.subprocess, "run", side_effect=self.run_fake), \
                mock.patch.object(self.disk.subprocess, "run", side_effect=self.run_fake), \
                mock.patch.object(self.installer.subprocess, "Popen", side_effect=self.popen_fake), \
                mock.patch.object(self.installer, "var_partitions_on", side_effect=lambda d: next(partitions)), \
                mock.patch.object(self.installer, "read_only_source_var", side_effect=source), \
                mock.patch.object(self.installer, "reread_partition_table"), \
                mock.patch.object(self.installer, "write_execution_progress"), \
                mock.patch.object(self.installer, "kept_tpm_key_current", return_value=False), \
                mock.patch.object(self.installer.time, "sleep"), \
                self.assertLogs(level="DEBUG") as logs:
            logging = __import__("logging")
            logging.getLogger("appmage-installerd").debug("start")
            self.assertEqual(self.installer.create_protected_var(
                "/dev/vdb", self.key, source_device="/dev/sda5", partuuid=None, size_bytes=None,
                language="es_ES.UTF-8", progress=mock.Mock()), "/dev/vdb5")
            with self.installer.protected_var_mounted("/dev/vdb5", self.key, "t."):
                pass
            self.installer.refresh_kept_tpm_slot("/dev/vdb5", self.key)
        programs = [args[0] for args, _stdin, _env in self.calls]
        self.assertIn("systemd-repart", programs)
        self.assertIn("systemd-cryptenroll", programs)
        self.assertIn("tpm2_load", programs, "the new slot was checked")
        self.assertEqual(sorted(self.slots), ["0", "2"], "the old medium's slot is gone, the recovery key's stays")
        for args, stdin, env in self.calls:
            self.assertFalse(any(self.key in a for a in args), f"key in argv of {args[0]}")
            self.assertFalse(env and any(self.key in str(v) for v in env.values()), f"key in env of {args[0]}")
        opened = [(args, stdin) for args, stdin, _env in self.calls if args[:2] == ["cryptsetup", "open"]]
        self.assertEqual(opened[0][1], self.key.encode(), "the key reaches cryptsetup on stdin, exact bytes")
        # repart's --key-file, then the enroll's --unlock-key-file; wiping the old slot needs no key.
        self.assertEqual(len(self.seen_key_files), 2)
        for path, data, mode in self.seen_key_files:
            self.assertEqual((data, mode), (self.key.encode(), "0o600"))
            self.assertTrue(str(path).startswith(str(self.scratch)), "under /run/appmage")
            self.assertFalse(path.exists(), "removed afterwards")
        self.assertFalse(any(self.key in line for line in logs.output))

if __name__ == "__main__":
    unittest.main()
