"""What root reads to decide whose desktop is streamed is written by root alone."""
import json
import os
from pathlib import Path
import re
import signal
import stat
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

LIB = Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(LIB))
from appmage_dbus_server import machine_agent, remote_sessions, remote_state  # noqa: E402


class RemoteState(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.directory = self.root / "s1"
        self.joined = self.root / "machine-agent"
        self.joined.mkdir()
        (self.joined / "agent-config.json").write_text(json.dumps({"machineId": "m1", "agentManagerUrl": "https://agents.example.test"}))
        for module, name, value in ((remote_state, "OWNER", os.getuid()), (remote_state, "ROOT", self.root), (machine_agent, "STATE", self.joined)):
            patcher = mock.patch.object(module, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_a_session_id_is_a_plain_name(self):
        operations = remote_sessions.RemoteSessionOperations(mock.Mock())
        for bad in ("", ".", "..", ".hidden", "a/b", "a b", "-x", "a\n", "x" * 129):
            self.assertFalse(remote_state.valid_id(bad), bad)
            with self.assertRaises(ValueError):
                remote_state.session_dir(bad)
            with self.assertRaises(Exception):
                operations.validate_id(bad)
        for good in ("s1", "3f0c9b1e-8a52-4a7e-9d8b-1f2e3d4c5b6a", "vm_1.2"):
            self.assertEqual(operations.validate_id(good), good)

    def test_changes_at_the_same_time_lose_nothing(self):
        remote_state.prepare(self.directory, os.getgid())
        remote_state.write(self.directory, {"count": 0})
        read = remote_state.read

        def slowly(directory):
            value = read(directory)
            time.sleep(0.002)
            return value

        def add():
            for _ in range(20):
                with remote_state.changing(self.directory) as descriptor:
                    descriptor["count"] += 1
        with mock.patch.object(remote_state, "read", slowly):
            threads = [threading.Thread(target=add) for _ in range(4)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
        self.assertEqual(read(self.directory)["count"], 80)
        self.assertEqual(stat.S_IMODE((self.root / ".locks").stat().st_mode), 0o700, "the session's own account can't hold it")

    def test_every_unit_that_changes_a_session_may_write_the_locks(self):
        """`share` failed on a read-only folder once: no keyboard and mouse, and only a real unit showed it."""
        remote_state.prepare(self.directory, os.getgid())
        self.assertTrue((self.root / remote_state.LOCKS).is_dir(), "there before a unit starts: only then may it be written")
        locks, units = Path("/run/appmage/remote-sessions") / remote_state.LOCKS, []
        for unit in sorted((LIB.parent / "systemd/system").glob("*.service")):
            text = unit.read_text()
            if not re.search(r"^Exec\w+=\S*(appmage-remote-sessionctl|appmage-remote-session-cleanup over|appmage-trial-desktop|remote_state)", text, re.M):
                continue
            units.append(unit.name)
            if re.search(r"^ProtectSystem=strict", text, re.M):
                may = [Path(path.lstrip("-+")) for line in re.findall(r"^ReadWritePaths=(.*)", text, re.M) for path in line.split()]
                self.assertTrue(any(path == locks or path in locks.parents for path in may), f"{unit.name} can't write {locks}")
        self.assertIn("appmage-remote-input@.service", units)

    def test_a_program_that_was_killed_holds_no_lock(self):
        held, ready = os.pipe()
        child = os.fork()
        if child == 0:
            with remote_state.locked(self.directory):
                os.write(ready, b"1")
                time.sleep(30)
            os._exit(0)
        os.read(held, 1)
        with self.assertRaises(remote_state.Busy), remote_state.locked(self.directory, seconds=0.1):
            pass
        os.kill(child, signal.SIGKILL)
        os.waitpid(child, 0)
        with remote_state.locked(self.directory, seconds=1):
            pass

    def test_a_lock_that_stays_held_is_an_error_and_a_failed_change_writes_nothing(self):
        remote_state.prepare(self.directory, os.getgid())
        remote_state.write(self.directory, {"count": 0})
        with remote_state.locked(self.directory), self.assertRaises(remote_state.Busy), remote_state.locked(self.directory, seconds=0.1):
            pass
        with self.assertRaises(KeyError), remote_state.changing(self.directory) as descriptor:
            descriptor["count"] = descriptor["missing"]
        self.assertEqual(remote_state.read(self.directory), {"count": 0})

    def test_create_leaves_the_folder_and_descriptor_with_root(self):
        service = mock.Mock()
        operations = remote_sessions.RemoteSessionOperations(service)
        described = {"sessionId": "s1", "mode": "virtual", "loginUid": 12345, "loginGid": os.getgid(), "signalingToken": "t"}
        with mock.patch.object(remote_sessions, "REMOTE_ROOT", self.root), \
                mock.patch.object(operations, "validate_descriptor", return_value=described), \
                mock.patch.object(operations, "cleanup_stale"):
            operations.create("{}", ":1.5")
        self.assertEqual(stat.S_IMODE(self.directory.stat().st_mode), 0o1770)
        self.assertEqual(self.directory.stat().st_uid, os.getuid())
        descriptor = self.directory / "descriptor.json"
        self.assertEqual(stat.S_IMODE(descriptor.stat().st_mode), 0o640)
        self.assertEqual(remote_state.read(self.directory)["signalingToken"], "t")

    def test_a_session_uses_the_server_this_computer_enrolled_with(self):
        service = mock.Mock()
        operations = remote_sessions.RemoteSessionOperations(service)
        login = mock.Mock(pw_uid=12345, pw_gid=os.getgid())
        with mock.patch.object(remote_sessions, "REMOTE_ROOT", self.root), mock.patch.object(operations, "cleanup_stale"), \
                mock.patch.object(remote_sessions.pwd, "getpwnam", return_value=login):
            for number, asked in enumerate(({}, {"agentManagerUrl": "https://agents.example.test"}, {"agentManagerUrl": "https://elsewhere.example.test"})):
                operations.create(json.dumps({"sessionId": f"p{number}", "mode": "virtual", **asked}), ":1.5")
                self.assertEqual(remote_state.read(self.root / f"p{number}")["agentManagerUrl"], "https://agents.example.test")
            service.run_command.reset_mock()
            for content in ("", "{}", "[]", '{"agentManagerUrl": null}', '{"agentManagerUrl": "file:///x"}', None):
                file = self.joined / "agent-config.json"
                file.unlink() if content is None else file.write_text(content)
                with self.assertRaises(remote_sessions.dbus.exceptions.DBusException) as refused:
                    operations.create(json.dumps({"sessionId": "p9", "mode": "virtual", "agentManagerUrl": "https://elsewhere.example.test"}), ":1.5")
                self.assertEqual(refused.exception.get_dbus_name(), "org.appmage.Root1.Error.NotEnrolled", content)
            service.run_command.assert_not_called()
            self.assertFalse((self.root / "p9").exists())

    def test_accounts_reach_their_session_under_the_umask_of_the_service(self):
        unit = (LIB.parent / "systemd/system/appmage-dbus-server.service").read_text()
        umask = int(re.search(r"^UMask=(\d+)$", unit, re.M).group(1), 8)
        self.addCleanup(os.umask, os.umask(umask))
        parent = self.root / "remote-sessions"
        mode = lambda path: stat.S_IMODE(path.stat().st_mode)
        remote_state.prepare(parent / "s1", os.getgid())
        self.assertEqual(mode(parent), 0o711)
        self.assertEqual(mode(parent / "s1"), 0o1770, "closed to other accounts")
        for wrong in (0o700, 0o777):
            parent.chmod(wrong)
            remote_state.prepare(parent / "s2", os.getgid())
            self.assertEqual(mode(parent), 0o711, "a folder that is there already is put right")
        with mock.patch.object(remote_state, "OWNER", os.getuid() + 1), self.assertRaises(PermissionError):
            remote_state.prepare(parent / "s3", os.getgid())

    def test_a_descriptor_someone_else_could_have_written_is_refused(self):
        remote_state.prepare(self.directory, os.getgid())
        remote_state.write(self.directory, {"uid": 1000})
        descriptor = self.directory / "descriptor.json"
        descriptor.chmod(0o660)
        with self.assertRaises(PermissionError):
            remote_state.read(self.directory)
        descriptor.unlink()
        target = self.root / "elsewhere.json"
        target.write_text(json.dumps({"uid": 0}))
        descriptor.symlink_to(target)
        with self.assertRaises(OSError):
            remote_state.read(self.directory)
        remote_state.write(self.directory, {"uid": 1000})
        self.assertEqual(json.loads(target.read_text()), {"uid": 0}, "a link is replaced, never followed")
        self.assertFalse(descriptor.is_symlink())
        with mock.patch.object(remote_state, "OWNER", os.getuid() + 1), self.assertRaises(PermissionError):
            remote_state.read(self.directory)

    def test_the_time_without_a_viewer_goes_to_the_next_account(self):
        # Otherwise the desktop's worker could not note its viewer in the file of the login screen's worker.
        remote_state.prepare(self.directory, os.getgid())
        (self.directory / "viewer-seen").write_text("")
        with mock.patch.object(remote_state.os, "fchown", wraps=os.fchown) as given:
            remote_state.hand_over(self.directory, os.getuid(), os.getgid(), {"uid": os.getuid()})
        self.assertIn(mock.call(mock.ANY, os.getuid(), os.getgid()), given.call_args_list)

    def test_handing_over_never_follows_a_link(self):
        remote_state.prepare(self.directory, os.getgid())
        target = self.root / "other.txt"
        target.write_text("x")
        target.chmod(0o644)
        (self.directory / "worker.log").symlink_to(target)
        remote_state.hand_over(self.directory, os.getuid(), os.getgid(), {"uid": os.getuid()})
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o644)

    def test_no_root_program_gives_the_folder_away_or_reads_it_another_way(self):
        for name in ("appmage-remote-sessionctl", "appmage-remote-login-session.py", "appmage_dbus_server/remote_sessions.py"):
            source = (LIB / name).read_text()
            self.assertNotRegex(source, r"chown -R|os\.chown\((?!socket_path)|descriptor(_path)?\.(read|write)_text|path\.(read|write)_text", name)
            self.assertIsNone(re.search(r"""jq [^\n]*"\$descriptor""", source), name)


if __name__ == "__main__":
    unittest.main()
