"""Pure validation tests for privileged Root1 domain modules."""

from __future__ import annotations

import importlib
import json
import os
import pathlib
import sys
import types
import tempfile
import unittest
from unittest import mock


ROOT = pathlib.Path(__file__).resolve().parents[2]
MODULES = ROOT / "mkosi.extra/usr/lib/appmage"


sys.path.insert(0, str(MODULES))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from dbus_isolation import FakeDBusException, fake_dbus_module, isolate, restore  # noqa: E402

sys.modules.setdefault("dbus", fake_dbus_module())

network = importlib.import_module("appmage_dbus_server.network")
system_config = importlib.import_module("appmage_dbus_server.system_config")
users = importlib.import_module("appmage_dbus_server.users")
DBusException = FakeDBusException

_module_patches = []


def setUpModule():
    # Own dbus fake for these tests, whatever another module imported first.
    isolate(_module_patches)


def tearDownModule():
    restore(_module_patches)


class SubordinateIdentityTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.enterContext(mock.patch.object(users.account_storage, "RUN", pathlib.Path(temp.name) / "run"))
        self.etc = pathlib.Path(temp.name)
        self.uid = self.etc / "subuid"
        self.gid = self.etc / "subgid"
        self.proc = self.etc / "run"   # not a file beside subuid and subgid: a test lists that folder
        self.proc.mkdir(mode=0o755)
        self.exists("0 0 4294967295")
        lookup = mock.patch.object(users.pwd, "getpwnam", side_effect=lambda name:
                                   types.SimpleNamespace(pw_uid=1000 if name == "alice" else 1001))
        lookup.start()
        self.addCleanup(lookup.stop)

    def allocate(self, name):
        users.UserOperations.allocate_subids(name, etc=self.etc, proc=self.proc)

    def exists(self, uids, gids=None):
        """What /proc says about the IDs that exist here."""
        (self.proc / "uid_map").write_text(uids + "\n")
        (self.proc / "gid_map").write_text((gids or uids) + "\n")

    def ship(self):
        """The two files as the image has them."""
        for path in (self.uid, self.gid):
            path.write_text((ROOT / "mkosi.extra/etc" / path.name).read_text())
            path.chmod(0o644)

    def test_in_a_container_the_range_is_one_that_exists_there(self):
        self.ship()
        self.exists("         0    1065536    1000000")
        self.allocate("alice")
        self.allocate("bob")
        for path in (self.uid, self.gid):
            self.assertEqual(path.read_text().splitlines()[1:], ["alice:131072:65536", "bob:196608:65536"])

    def test_on_a_computer_the_shipped_files_give_the_same_range_as_ever(self):
        self.ship()
        self.allocate("alice")
        self.assertEqual(self.uid.read_text().splitlines()[1:], ["alice:1001062400:65536"])
        self.assertEqual(self.uid.read_text(), self.gid.read_text())

    def test_without_room_it_says_so_and_changes_nothing(self):
        self.ship()
        before = self.uid.read_text()
        for ids in ("0 1000 1\n1 100000 65536", "0 1065536 196607"):
            for uids, gids in ((ids, ids), (ids, "0 0 4294967295"), ("0 0 4294967295", ids)):
                self.exists(uids, gids)
                with self.subTest(uids=uids, gids=gids), self.assertRaises(OverflowError):
                    self.allocate("alice")
                self.assertEqual((self.uid.read_text(), self.gid.read_text()), (before, before))

    def test_a_range_never_crosses_two_pieces_of_a_map(self):
        # The kernel refuses such a range, also when the pieces adjoin.
        self.exists("0 1000 1\n1 100000 150000\n150001 400000 100000")
        with self.assertRaises(OverflowError):
            self.allocate("alice")
        self.exists("0 1000 1\n1 100000 130000\n130001 400000 100000")
        self.allocate("alice")
        self.assertEqual(self.uid.read_text(), "alice:131072:65536\n")

    def test_second_account_does_not_renumber_first_on_retry(self):
        self.allocate("alice")
        self.allocate("bob")
        before = [(p.stat().st_ino, p.read_bytes()) for p in (self.uid, self.gid)]
        self.allocate("alice")
        self.assertEqual(before, [(p.stat().st_ino, p.read_bytes()) for p in (self.uid, self.gid)])
        self.assertEqual(self.uid.read_text(), "alice:131072:65536\nbob:196608:65536\n")
        self.assertEqual(self.uid.read_text(), self.gid.read_text())

    def test_preserves_numeric_custom_mapping_and_repairs_missing_file(self):
        original = "# managed\n1000:100000:32768\n1000:200000:32768"
        self.uid.write_text(original)
        self.uid.chmod(0o644)
        self.allocate("alice")
        self.assertEqual(self.uid.read_text(), original)
        self.assertEqual(self.gid.read_text(), "alice:262144:65536\n")

    def test_failed_second_replace_recovers_without_changing_first(self):
        replace = users.os.replace
        def interrupt(source, target):
            if target == self.gid:
                raise OSError("simulated interruption")
            replace(source, target)
        with mock.patch.object(users.os, "replace", side_effect=interrupt), self.assertRaises(OSError):
            self.allocate("alice")
        mapping = self.uid.read_text()
        self.assertEqual([path for path in self.etc.iterdir() if path.name != "run"], [self.uid])
        self.allocate("alice")
        self.assertEqual(self.uid.read_text(), mapping)
        self.assertEqual(len(self.gid.read_text().splitlines()), 1)

    def test_parallel_allocations_remain_disjoint(self):
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(self.allocate, ["alice", "bob", "alice", "bob"]))
        self.assertEqual(self.uid.read_text(), self.gid.read_text())
        ranges = [line.split(":") for line in self.uid.read_text().splitlines()]
        self.assertEqual(sorted(name for name, _, _ in ranges), ["alice", "bob"])
        self.assertLessEqual(int(ranges[0][1]) + int(ranges[0][2]), int(ranges[1][1]))

    def test_unsafe_ranges_and_links_are_refused_before_either_file_changes(self):
        for source in ("alice:100000:1", "bob:200000:65536\nalice:180000:65536",
                       "alice:65536:-1", "broken", "bob:4294900000:65536"):
            self.gid.write_text(source)
            self.gid.chmod(0o644)
            with self.assertRaises((ValueError, OverflowError)):
                self.allocate("alice")
            self.assertEqual(self.gid.read_text(), source)
            self.assertFalse(self.uid.exists())
        self.uid.symlink_to(self.gid)
        with self.assertRaises(OSError):
            self.allocate("alice")


class PrivateAccountStorageTests(unittest.TestCase):
    """Real directory transactions, simulated homed/NSS and no real accounts."""

    def setUp(self):
        self.ops = users.UserOperations(service=None)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.var = pathlib.Path(temp.name)
        self.run = self.var / "run"
        self.uid = users.os.geteuid() or 1000
        self.identity = users.uuid.uuid4()
        self.record = {"userName": "alice", "uid": self.uid, "uuid": str(self.identity),
                       "status": {"machine": {"state": "inactive"}}}
        self.trees = [self.var / name for name in (f"lib/appmage/users/{self.uid}",
                      f"cache/appmage/users/{self.uid}", "lib/appmage/containers/alice")]
        for tree in self.trees:
            tree.mkdir(parents=True, mode=0o700)
            for parent in tree.parents:
                if parent == self.var:
                    break
                parent.chmod(0o755)
            if users.os.geteuid() == 0:
                users.os.chown(tree, self.uid, self.uid)
            (tree / "private").write_text("fixture")
        self.other = self.trees[0].parent / "other"
        self.other.mkdir()
        user = types.SimpleNamespace(pw_uid=self.uid, pw_name="alice")
        self.content = self.var / "app-content"
        self.content.mkdir(mode=0o700)
        for patch in [mock.patch.object(users.app_content, "ROOT", self.content),
                      mock.patch.object(users.app_content, "ROOT_UID", users.os.geteuid()),
                      mock.patch.object(users.account_storage, "VAR", self.var),
                      mock.patch.object(users.account_storage, "RUN", self.run),
                      mock.patch.object(users.account_runtime, "RUN", self.run),
                      # Units and processes: test_account_removal.py. Never the test runner's own UID.
                      mock.patch.object(users.account_runtime, "stop"),
                      mock.patch.object(users.account_runtime, "quiet"),
                      mock.patch.object(users, "ERASE_WAIT", 0),
                      # Every fixture file belongs to the test's own UID, so that is the one a new account gets.
                      mock.patch.object(users, "HOMED_UIDS", [self.uid]),
                      mock.patch.object(users.grp, "getgrgid", side_effect=KeyError),
                      mock.patch.object(users.owner_identity, "homed_record_of",
                                        side_effect=lambda uid: self.record if self.record and self.record["uid"] == uid else None),
                      mock.patch.object(users.owner_identity, "homed_record", side_effect=lambda _: self.record),
                      mock.patch.object(self.ops, "machine_id", return_value="machine"),
                      mock.patch.object(self.ops, "logind_user_state", return_value=None),
                      mock.patch.object(self.ops, "existing_record", side_effect=lambda _: self.record),
                      mock.patch.object(users.pwd, "getpwnam", return_value=user),
                      mock.patch.object(users.pwd, "getpwuid", side_effect=self.by_uid)]:
            patch.start()
            self.addCleanup(patch.stop)
        self.user = user
        self.ops.run = mock.Mock(side_effect=self.homectl)

    def by_uid(self, _uid):
        if self.record is None:
            raise KeyError
        return self.user

    def homectl(self, args, **_kwargs):
        if args[:2] == ["homectl", "remove"]:
            self.record = None
        return types.SimpleNamespace(returncode=0, stdout="", stderr="")

    def asked_homed(self):
        return [call.args[0] for call in self.ops.run.call_args_list if call.args[0][0] == "homectl"]

    def kept(self, parent):
        return [path for path in (parent / ".retired").iterdir()]

    def test_recovery_acl_root_moves_with_account_and_excludes_publication(self):
        released = self.var/"lib/appmage/storage/box-recovery"/str(self.uid)
        released.mkdir(parents=True, mode=0o711)
        released.parent.chmod(0o711)
        released.parent.parent.chmod(0o755)
        (released/"archive").write_bytes(b"private")
        with users.account_storage.account_use(self.uid), self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        self.assertTrue(released.exists())
        self.assertEqual(self.asked_homed(), [])
        with users.account_storage.account_use(self.uid + 1):
            self.ops.remove("alice", {})
        self.assertFalse(released.exists())
        vault = released.parent/".retired"
        self.assertEqual(vault.stat().st_mode & 0o777, 0o700)
        retained, = vault.iterdir()
        self.assertEqual((retained/"archive").read_bytes(), b"private")

    def test_removed_identity_does_not_leak_when_uid_and_name_are_reused(self):
        def remove(*args, **kwargs):
            for tree in self.trees:
                self.assertFalse(tree.exists())
            return self.homectl(*args, **kwargs)
        self.ops.run.side_effect = remove
        self.ops.remove("alice", {"uid": 2000, "uuid": str(users.uuid.uuid4())})
        self.assertTrue((self.content / ("account-" + self.identity.hex) / "removed").is_file())
        self.assertEqual(self.asked_homed(), [["homectl", "remove", "alice", "--no-ask-password"]])
        for tree in self.trees:
            tree.mkdir()
            self.assertEqual(list(tree.iterdir()), [])
            vault = tree.parent / ".retired"
            self.assertEqual(vault.stat().st_mode & 0o777, 0o700)
            retained, = vault.iterdir()
            self.assertTrue(retained.name.startswith(self.identity.hex + "-"))
            self.assertEqual((retained / "private").read_text(), "fixture")
        self.assertTrue(self.other.exists())

    def _records(self):
        """Root-owned per-user records of this UID and of another account."""
        written = {}
        for relative in ("storage/jobs", "storage/interactions", "storage/accounts", "security/events"):
            directory = self.var / "lib/appmage" / relative
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
            mine, theirs = directory / f"{users.uuid.uuid4()}.json", directory / f"{users.uuid.uuid4()}.json"
            mine.write_text(json.dumps({"ownerUid": self.uid, "title": "private history"}))
            theirs.write_text(json.dumps({"ownerUid": self.uid + 1, "title": "other account"}))
            written[relative] = (mine, theirs)
            directory.parent.chmod(0o755)  # Root1 refuses group-writable parents.
        return written

    def test_removal_retires_uid_keyed_records_so_a_reused_uid_starts_empty(self):
        written = self._records()
        self.ops.remove("alice", {})
        vault = self.var / "lib/appmage/storage/.retired"
        self.assertEqual(vault.stat().st_mode & 0o777, 0o700)
        retained, = vault.iterdir()
        self.assertTrue(retained.name.startswith(self.identity.hex + "-"))
        for relative, (mine, theirs) in written.items():
            self.assertFalse(mine.exists(), relative)
            self.assertTrue(theirs.exists(), relative)
            self.assertIn("private history", (retained / relative / mine.name).read_text())

    def _home_data(self):
        state = self.var / "lib/appmage"
        status = state / "home-data" / f"{self.uid}.json"
        status.parent.mkdir(parents=True, mode=0o700)
        status.write_text('{"state":"migrated"}')
        held = state / "home-data-migrated" / f"{self.uid}-20261216"
        held.mkdir(parents=True, mode=0o700)
        (held / "mail.db").write_text("private mail")
        other = state / "home-data-migrated" / f"{self.uid}0-20261216"
        other.mkdir(mode=0o700)
        for directory in (status.parent, held.parent):
            directory.chmod(0o755)
        state.chmod(0o755)
        return status, held, other

    def test_removal_isolates_home_data_status_and_held_folders(self):
        status, held, other = self._home_data()
        marker = self.var / "lib/appmage/storage/identity-upgrade" / f"{self.uid}.json"
        marker.parent.mkdir(parents=True, mode=0o700)
        marker.parent.parent.chmod(0o755)
        marker.write_text('{"uuid":"old"}')
        self.ops.remove("alice", {})
        self.assertFalse(marker.exists(), "a later same-name account must not reuse the old UUID")
        retained, = (self.var / "lib/appmage/storage/.retired").iterdir()
        self.assertFalse(status.exists())
        self.assertFalse(held.exists())
        self.assertTrue(other.exists(), "another UID's folder is untouched")
        self.assertEqual((retained / "home-data-migrated" / held.name / "mail.db").read_text(), "private mail")
        self.assertTrue((retained / "home-data" / status.name).is_file())

    def test_failed_removal_returns_home_data(self):
        status, held, _ = self._home_data()
        self.ops.run.side_effect = DBusException("remove failed", name="org.appmage.Root1.Error.OperationFailed")
        with self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        self.assertTrue(status.exists())
        self.assertEqual((held / "mail.db").read_text(), "private mail")

    def test_linked_home_data_aborts_removal_without_moving_anything(self):
        status, held, _ = self._home_data()
        link = held.parent / f"{self.uid}-link"
        link.symlink_to(self.other)
        records = self._records()
        with self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        self.assertEqual(self.asked_homed(), [])
        self.assertTrue(status.exists())
        self.assertTrue(held.exists())
        for mine, _ in records.values():
            self.assertTrue(mine.exists())

    def test_failed_removal_returns_the_records(self):
        written = self._records()
        self.ops.run.side_effect = DBusException("remove failed", name="org.appmage.Root1.Error.OperationFailed")
        with self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        for mine, theirs in written.values():
            self.assertTrue(mine.exists())
            self.assertTrue(theirs.exists())

    def test_removal_without_private_trees_still_retires_records(self):
        for tree in self.trees:
            for child in tree.iterdir():
                child.unlink()
            tree.rmdir()
        written = self._records()
        self.ops.remove("alice", {})
        for mine, theirs in written.values():
            self.assertFalse(mine.exists())
            self.assertTrue(theirs.exists())

    @unittest.skipUnless(users.os.geteuid() == 0, "requires isolated root fixture")
    def test_reassigned_numeric_owner_cannot_read_retained_files_even_with_the_full_path(self):
        import subprocess
        self.var.chmod(0o711)
        def read_as_owner(folder):
            return subprocess.run(["cat", str(folder / "private")], user=self.uid, group=self.uid,
                                  extra_groups=[], capture_output=True, timeout=5)
        for tree in self.trees:
            users.os.chown(tree / "private", self.uid, self.uid)
            (tree / "private").chmod(0o600)
            self.assertEqual(read_as_owner(tree).stdout, b"fixture")
        self.ops.remove("alice", {})
        for tree in self.trees:
            retained, = (tree.parent / ".retired").iterdir()
            self.assertEqual((retained / "private").stat().st_uid, self.uid)
            denied = read_as_owner(retained)
            self.assertNotEqual(denied.returncode, 0)
            self.assertEqual(denied.stdout, b"")
            self.assertIn(b"Permission denied", denied.stderr)

    def test_device_cleanup_error_after_confirmed_removal_never_restores_data(self):
        with mock.patch.object(users.app_content, "retire_account", side_effect=OSError()) as cleanup:
            with self.assertLogs(users.LOG, level="ERROR"):
                self.assertEqual(self.ops.remove("alice", {}), {"data": "kept"})
        cleanup.assert_called_once_with(self.identity)
        self.assertTrue(all(not tree.exists() for tree in self.trees))

    def test_failed_removal_restores_only_the_original_identity(self):
        self.ops.run.side_effect = DBusException("remove failed", name="org.appmage.Root1.Error.OperationFailed")
        with self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        self.assertFalse(list(self.content.rglob("retiring")))
        self.assertFalse(list(self.content.rglob("removed")))
        for tree in self.trees:
            self.assertEqual((tree / "private").read_text(), "fixture")
        def changed(*args, **kwargs):
            self.record["uuid"] = str(users.uuid.uuid4())
            raise DBusException("account changed", name="org.appmage.Root1.Error.OperationFailed")
        self.ops.run.side_effect = changed
        with self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        self.assertTrue(all(not tree.exists() for tree in self.trees))

    def test_timeout_keeps_data_private_even_if_homed_still_reports_the_old_account(self):
        self.ops.run.side_effect = DBusException("timeout", name="org.appmage.Root1.Error.Timeout")
        with self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        self.assertTrue((self.content / ("account-" + self.identity.hex) / "retiring").is_file())
        self.assertEqual(users.app_content.recover_accounts(), 1)
        self.assertTrue(all(not tree.exists() for tree in self.trees))
        for tree in self.trees:
            retained, = (tree.parent / ".retired").iterdir()
            self.assertEqual((retained / "private").read_text(), "fixture")

    def test_activation_during_marker_write_stops_before_homed_remove(self):
        begin = users.app_content.begin_retirement
        def activate(identity):
            started = begin(identity)
            self.record["status"]["machine"]["state"] = "active"
            return started
        with mock.patch.object(users.app_content, "begin_retirement", activate), self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        self.assertEqual(self.asked_homed(), [])
        self.assertEqual(users.app_content.recover_accounts(), 1)
        self.assertTrue(all(not tree.exists() for tree in self.trees))

    def test_exit_after_homed_before_confirmation_leaves_a_retryable_fence(self):
        pending = self.content / ("account-" + self.identity.hex) / "retiring"
        def interrupt(*args, **kwargs):
            self.assertTrue(pending.is_file())
            raise SystemExit
        self.ops.run.side_effect = interrupt
        with self.assertRaises(SystemExit):
            self.ops.remove("alice", {})
        self.assertEqual(users.app_content.recover_accounts(), 1)
        self.ops.run.side_effect = DBusException("refused", name="org.appmage.Root1.Error.OperationFailed")
        with self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        self.assertFalse(pending.exists(), "homed refused and still has the account: it is usable again")
        self.assertTrue(all((tree / "private").is_file() for tree in self.trees))
        self.ops.run.side_effect = self.homectl
        self.ops.remove("alice", {})
        self.assertFalse(pending.exists())
        self.assertTrue(pending.with_name("removed").is_file())
        self.assertEqual(users.app_content.recover_accounts(), 0)

    def test_rollback_cannot_overwrite_a_recreated_directory(self):
        def failure(*args, **kwargs):
            self.trees[0].mkdir()
            raise DBusException("remove failed", name="org.appmage.Root1.Error.OperationFailed")
        self.ops.run.side_effect = failure
        with self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        self.assertEqual(list(self.trees[0].iterdir()), [])
        for tree in self.trees[1:]:
            self.assertEqual((tree / "private").read_text(), "fixture")

    def test_refuses_active_or_unidentified_account_and_runtime_residue(self):
        for change in ({"uuid": None}, {"uid": self.uid+1}, {"userName": "bob"},
                       {"status": {"machine": {"state": "active"}}}):
            with mock.patch.dict(self.record, change), self.assertRaises(DBusException):
                self.ops.remove("alice", {})
        (self.run / "user" / str(self.uid)).mkdir(parents=True)
        with self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        self.assertEqual(self.asked_homed(), [])
        self.assertTrue(all(tree.exists() for tree in self.trees))

    def test_refuses_redirected_storage_before_moving_any_data(self):
        graph = self.trees[-1]
        graph.rename(graph.with_name("original"))
        graph.symlink_to(self.other)
        with self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        self.assertEqual(self.asked_homed(), [])
        self.assertTrue(graph.is_symlink())
        self.assertTrue(all(tree.exists() for tree in self.trees))

    def test_never_follows_a_redirected_retirement_directory(self):
        (self.trees[1].parent / ".retired").symlink_to(self.other)
        with self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        self.assertEqual(self.asked_homed(), [])
        self.assertEqual(list(self.other.iterdir()), [])
        self.assertTrue(all(tree.exists() for tree in self.trees))

    def _every_place(self, text="private"):
        """The account's entry in every place PLACES names, as the real system lays them out."""
        made = {}
        for relative, name, whose in users.account_storage.PLACES:
            parent = self.var / relative
            parent.mkdir(parents=True, exist_ok=True)
            entry = parent / name.format(uid=self.uid, username="alice")
            if name.endswith(".json") or whose == "file":
                entry.write_text(text)
            else:
                entry.mkdir(exist_ok=True, mode=0o700)
                (entry / "private").write_text(text)
            for folder in [parent, *parent.parents]:
                if folder == self.var:
                    break
                folder.chmod(0o755)
            if whose == "shared":
                parent.chmod(0o1777)
            made[f"{relative}/{name}" if name.startswith("{username}") else relative] = entry
        (self.var / "lib/appmage/machines").chmod(0o1777)
        linger = self.var / "lib/systemd/linger/alice"
        linger.parent.mkdir(parents=True, exist_ok=True)
        linger.touch()
        made["linger"] = linger
        return made

    def _autologin(self, username="alice", enabled=True):
        state = self.var / "lib/appmage/config/autologin.json"
        state.parent.mkdir(parents=True, exist_ok=True)
        state.write_text(json.dumps({"schemaVersion": 1, "enabled": enabled, "username": username}))
        self.enterContext(mock.patch.object(system_config, "AUTOLOGIN_STATE", state))
        return state

    def test_account_recreated_with_the_same_uid_and_name_sees_nothing(self):
        made, records, state = self._every_place(), self._records(), self._autologin()
        status, held, _ = self._home_data()
        self.ops.remove("alice", {})
        # The same name and, as homed derives it from the name, the same UID. Only the UUID is new.
        created = []
        def create(args, **kwargs):
            if args[:2] == ["homectl", "create"]:
                created.append(json.loads(kwargs["input_text"]))
            return types.SimpleNamespace(returncode=0, stdout="hash", stderr="")
        self.ops.run.side_effect = create
        with mock.patch.object(self.ops, "provision_user_storage"):
            self.ops.create("alice", {"password": "fixture", "fullName": "Alice"})
        self.assertNotEqual(created[0]["uuid"], str(self.identity))
        for place, entry in made.items():
            self.assertFalse(os.path.lexists(entry), f"{place} reaches the new account")
        for mine, theirs in records.values():
            self.assertFalse(mine.exists())
            self.assertTrue(theirs.exists())
        self.assertFalse(status.exists() or held.exists())
        self.assertEqual(json.loads(state.read_text()), {"schemaVersion": 1, "enabled": False})
        # Kept, all of it under folders only root can open.
        vaults = [path for path in self.var.rglob(".retired")]
        self.assertTrue(all(path.stat().st_mode & 0o777 == 0o700 for path in vaults))
        kept = [path for vault in vaults for path in vault.iterdir()]
        targets = {path.name.split(".")[0] for path in kept}
        self.assertEqual(len(targets), 1, "one transaction name")
        self.assertEqual(set(kept), set(users.account_storage.retained(targets.pop())),
                         "erasing retained() must reach everything that was kept")

    def test_every_shared_folder_the_system_creates_is_retired(self):
        # A world-writable folder under /var/lib/appmage is where sessions make per-account entries.
        import re
        shared = set()
        for conf in (MODULES.parent / "tmpfiles.d").glob("*.conf"):
            shared |= set(re.findall(r"^[a-zA-Z]+!?\s+/var/(lib/appmage/\S+)\s+1777\s", conf.read_text(), re.M))
        # The parent of machines/users. Sessions make no entry of their own in it.
        shared.discard("lib/appmage/machines")
        self.assertEqual(shared, {relative for relative, _, whose in users.account_storage.PLACES if whose == "shared"})

    def test_leftovers_of_an_account_removed_earlier_never_reach_a_new_one(self):
        # Computers that removed accounts before this rule still have the folders.
        made, state = self._every_place("old"), self._autologin()
        self.record = None
        with mock.patch.object(self.ops, "provision_user_storage"):
            self.ops.create("alice", {"password": "fixture", "fullName": "Alice"})
        for place, entry in made.items():
            self.assertFalse(os.path.lexists(entry), f"{place} reaches the new account")
        self.assertFalse(json.loads(state.read_text())["enabled"])
        self.assertTrue(self.other.exists())

    def test_no_account_is_made_when_leftovers_cannot_be_moved(self):
        self._every_place("old")
        self.record = None
        with mock.patch.object(users.UserOperations, "clear_uid", side_effect=OSError()), \
                mock.patch.object(self.ops, "provision_user_storage") as provision, \
                self.assertLogs(users.LOG, level="ERROR"), self.assertRaises(DBusException) as refused:
            self.ops.create("alice", {"password": "fixture", "fullName": "Alice"})
        provision.assert_not_called()
        self.assertIn("was not created", str(refused.exception))
        self.assertEqual(self.asked_homed(), [], "homed was never asked to make it")
        self.assertEqual(users.account_journal.pending(self.var), [])

    def test_failed_removal_returns_every_place_and_automatic_login(self):
        made, state = self._every_place(), self._autologin()
        before = json.loads(state.read_text())
        def run(args, **kwargs):
            if args[0] == "homectl":
                self.assertFalse(json.loads(state.read_text())["enabled"], "off before the account goes")
                raise DBusException("remove failed", name="org.appmage.Root1.Error.OperationFailed")
            return types.SimpleNamespace(returncode=0, stdout="", stderr="")
        self.ops.run.side_effect = run
        with self.assertRaises(DBusException):
            self.ops.remove("alice", {})
        for place, entry in made.items():
            self.assertTrue(entry.exists(), place)
        self.assertEqual(json.loads(state.read_text()), before)

    def test_automatic_login_of_another_account_is_untouched(self):
        state = self._autologin("bob")
        before = state.read_text()
        self.ops.remove("alice", {})
        self.assertEqual(state.read_text(), before)

    def test_another_account_cannot_block_removal_from_a_shared_folder(self):
        made = self._every_place()
        link = made["lib/appmage/linked-logins"]
        link.unlink()
        link.symlink_to(self.other)
        mesa = made["lib/appmage/cache/mesa"].parent
        (mesa / ".retired").mkdir()
        (mesa / ".retired").chmod(0o777)
        machines = made["lib/appmage/machines/users"].parent
        (machines / ".retired").symlink_to(self.other)
        self.ops.remove("alice", {})
        for place, entry in made.items():
            self.assertFalse(os.path.lexists(entry), place)
        self.assertEqual(list(self.other.iterdir()), [], "never follows the link")
        for parent in (mesa, machines):
            self.assertFalse((parent / ".retired").is_symlink())
            self.assertEqual((parent / ".retired").stat().st_mode & 0o777, 0o700)
            self.assertEqual(len(list(parent.glob(".untrusted-*"))), 1)

    def test_rejects_reserved_volume_names_before_creation(self):
        for name in ("volumes", "volumes-nocow"):
            with self.assertRaises(DBusException):
                self.ops.create(name, {"password": "fixture"})
        self.assertEqual(self.asked_homed(), [])

    def test_cli_uses_the_same_account_removal(self):
        script = (MODULES / "appmage-userctl").read_text()
        self.assertIn("from appmage_dbus_server.users import cli_remove", script)
        self.assertIn("ops.remove(username, payload)", (MODULES / "appmage_dbus_server/users.py").read_text())
        self.assertNotIn('homectl remove "$username"', script)


class DomainValidationTests(unittest.TestCase):
    def test_user_and_group_names_are_narrow(self):
        for valid in ("alice", "remote_user", "build-user1"):
            self.assertEqual(users.UserOperations.validate_username(valid), valid)
            self.assertEqual(users.UserOperations.validate_group(valid), valid)
        for invalid in ("", "Root", "../root", "user name", "a" * 32):
            with self.assertRaises(DBusException):
                users.UserOperations.validate_username(invalid)

    def test_user_payload_requires_a_json_object(self):
        self.assertEqual(
            users.UserOperations.parse_payload('{"isAdmin":true}'),
            {"isAdmin": True},
        )
        for invalid in ("[]", "null", "not-json"):
            with self.assertRaises(DBusException):
                users.UserOperations.parse_payload(invalid)

    def test_network_interface_rejects_paths_before_writing(self):
        service = types.SimpleNamespace()
        operations = network.NetworkOperations(service)
        for invalid in ("../eth0", "eth0/../../etc", "lo", ""):
            with self.assertRaises(DBusException):
                operations.configure(invalid, '{"dhcp":true}', ":1.1")

    def test_a_static_address_that_cuts_the_computer_off_is_refused(self):
        def set_up(address, gateway=""):
            with tempfile.TemporaryDirectory() as folder, \
                 mock.patch.object(network.pathlib.Path, "exists", return_value=True), \
                 mock.patch.object(network, "NETWORK_DIR", pathlib.Path(folder)):
                service = types.SimpleNamespace(run_command=mock.Mock())
                try:
                    network.NetworkOperations(service).configure("eth0", json.dumps({"address": address, "gateway": gateway}), ":1.1")
                except DBusException:
                    self.assertEqual(list(pathlib.Path(folder).iterdir()), [])
                    service.run_command.assert_not_called()
                    return False
                return True
        for good in (("192.168.1.9/24", "192.168.1.1"), ("192.168.1.9/24",), ("10.0.0.0/31", "10.0.0.1"),
                     ("fd00::2/64", "fd00::1"), ("2001:db8::2/64", "fe80::1")):
            with self.subTest(good):
                self.assertTrue(set_up(*good))
        for bad in (("192.168.1.9",), ("192.168.1.9", "192.168.1.1"), ("192.168.1.9/24", "192.168.2.1"), ("192.168.1.9/24", "192.168.1.9"),
                    ("192.168.1.0/24",), ("192.168.1.255/24",), ("127.0.0.1/8",), ("224.0.0.1/24",), ("0.0.0.0/0",),
                    ("192.168.1.9/0",), ("192.168.1.9/0", "192.168.1.1"), ("fd00::2/0", "fd00::1"), ("192.168.1.9/24", "192.168.1.0"),
                    ("192.168.1.9/24", "192.168.1.255"), ("192.168.1.9/24", "fd00::1"), ("fd00::2/64", "fd01::1")):
            with self.subTest(bad):
                self.assertFalse(set_up(*bad))

    def test_an_address_with_a_zone_is_refused(self):
        operations = network.NetworkOperations(types.SimpleNamespace(run_command=mock.Mock()))
        plain = {"address": "fd00::2/64", "gateway": "fd00::1", "dns": "fd00::1"}
        for key, value in (("address", "fe80::1%x\nDHCP=yes/64"), ("gateway", "fe80::1%eth0"), ("dns", "fe80::1%eth0")):
            with self.subTest(key=key), tempfile.TemporaryDirectory() as folder, \
                 mock.patch.object(network.pathlib.Path, "exists", return_value=True), \
                 mock.patch.object(network, "NETWORK_DIR", pathlib.Path(folder)):
                with self.assertRaises(DBusException):
                    operations.configure("eth0", json.dumps({**plain, key: value}), ":1.1")
                self.assertEqual(list(pathlib.Path(folder).iterdir()), [])

    def test_static_network_values_are_parsed_with_ipaddress(self):
        source = (MODULES / "appmage_dbus_server/network.py").read_text()
        self.assertIn("ipaddress.ip_interface", source)
        self.assertIn("ipaddress.ip_address", source)
        self.assertNotIn("shell=True", source)

    def test_machine_configuration_payloads_require_objects(self):
        service = types.SimpleNamespace()
        for invalid in ("[]", "null", '"value"'):
            with self.assertRaises(DBusException):
                system_config.SystemConfigurationOperations(service).configure_autologin(
                    invalid, ":1.1"
                )
        source = (MODULES / "appmage_dbus_server/network.py").read_text()
        self.assertIn("isinstance(config, dict)", source)

    def _enable(self, name, *, homed=None, shadow="fixture:$y$h:1::::::", shell="/bin/bash", uid=42):
        """What happened to the saved choice when automatic login is turned on for NAME: its text or the refusal."""
        with tempfile.TemporaryDirectory() as directory:
            target, lines = pathlib.Path(directory) / "autologin.json", pathlib.Path(directory) / "shadow"
            lines.write_text(shadow + "\n")
            service = types.SimpleNamespace(run_command=mock.Mock())
            person = types.SimpleNamespace(pw_name="fixture", pw_shell=shell, pw_uid=uid)
            answer = {"side_effect": homed} if isinstance(homed, Exception) else {"return_value": homed}
            administrators, identity = sys.modules["appmage_dbus_server.administrators"], sys.modules["appmage_dbus_server.owner_identity"]
            with mock.patch.object(system_config, "AUTOLOGIN_STATE", target), \
                    mock.patch.object(administrators, "SHADOW", lines), \
                    mock.patch.object(administrators.pwd, "getpwall", return_value=[person]), \
                    mock.patch.object(administrators.pwd, "getpwnam", return_value=person), \
                    mock.patch.object(identity, "homed_record", **answer):
                try:
                    system_config.SystemConfigurationOperations(service).configure_autologin(
                        json.dumps({"enabled": True, "username": name}), ":1.1")
                except DBusException as error:
                    self.assertFalse(target.exists())
                    service.run_command.assert_not_called()
                    return error.get_dbus_name().rsplit(".", 1)[-1]
                service.run_command.assert_called_once()
                return json.loads(target.read_text())["username"]

    def test_autologin_only_for_an_account_that_can_be_signed_in_at_startup(self):
        self.assertEqual(self._enable("fixture"), "fixture", "a low UID is no reason to refuse")
        self.assertEqual(self._enable("fixture", shadow=f"fixture:$y$h:1:::::{2**31}:"), "fixture")
        for why, case in {
            "service shell": {"shell": "/usr/bin/nologin", "uid": 1000}, "false": {"shell": "/bin/false"},
            "locked": {"shadow": "fixture:!$y$h:1::::::"}, "without a password": {"shadow": "fixture::1::::::"},
            "expired": {"shadow": "fixture:$y$h:1:::::1:"}, "no shadow entry": {"shadow": "other:$y$h:1::::::"}, "root": {"uid": 0},
        }.items():
            with self.subTest(why):
                self.assertEqual(self._enable("fixture", **case), "AutologinNotAllowed")
        self.assertEqual(self._enable("nobody-here"), "AutologinNotAllowed")
        self.assertEqual(self._enable(""), "AutologinNotAllowed")

    def test_autologin_never_for_a_home_that_opens_only_with_the_password(self):
        for storage in ("subvolume", "directory", "luks", "fscrypt"):
            with self.subTest(storage):
                self.assertEqual(self._enable("fixture", homed={"userName": "fixture", "storage": storage}), "AutologinNeedsPassword")
        unavailable = sys.modules["appmage_dbus_server.owner_identity"].IdentityUnavailable("no answer")
        self.assertEqual(self._enable("fixture", homed=unavailable), "OperationFailed", "no answer is not a yes")


class SubvolumeHomeTests(unittest.TestCase):
    """Every new home is a homed subvolume home sharing the drive, with no size
    (disk-encryption-and-home-storage.md §4, §5.5). Encryption is the computer's."""

    def _create(self, payload, **kwargs):
        ops = users.UserOperations(service=None)
        calls = []

        def fake_run(args, *, input_text=None, timeout=120, check=True):
            calls.append((args, input_text))
            out = "$6$hash\n" if args[0] == "openssl" else ""
            return types.SimpleNamespace(returncode=1 if args[:2] == ["homectl", "inspect"] else 0, stdout=out, stderr="")

        with mock.patch.object(ops, "run", side_effect=fake_run), \
             mock.patch.object(ops, "provision_user_storage"), \
             mock.patch.object(ops, "create_empty", side_effect=lambda _name, _record, make: make()), \
             mock.patch.object(users.shutil, "rmtree"), \
             mock.patch.object(users.pathlib.Path, "exists", return_value=False), \
             mock.patch.object(users.pathlib.Path, "unlink"):
            ops.create("meera", {"password": "s3cret-pass", "realName": "Meera", **payload}, **kwargs)
        self.calls = calls
        created = [inp for args, inp in calls if args[:2] == ["homectl", "create"]]
        return json.loads(created[0])

    def test_recreated_account_has_a_new_server_assigned_uuid(self):
        import uuid
        supplied = str(uuid.uuid4())
        first = self._create({"uid": 1000, "uuid": supplied})
        second = self._create({"uid": 1000, "uuid": first["uuid"]})
        self.assertNotEqual(first["uuid"], supplied)
        self.assertNotEqual(first["uuid"], second["uuid"])
        self.assertEqual(uuid.UUID(second["uuid"]).version, 4)

    def test_default_home_is_a_subvolume_with_no_size(self):
        record = self._create({})
        self.assertEqual(record["storage"], "subvolume")
        self.assertEqual(record["imagePath"], "/home/meera.homedir")
        for removed in ("diskSize", "rebalanceWeight", "fileSystemType", "autoResizeMode", "luksDiscard",
                        "luksOfflineDiscard", "recoveryKeyType", "recoveryKey"):
            self.assertNotIn(removed, record)
            self.assertNotIn(removed, record.get("privileged", {}))
        self.assertEqual(record["secret"]["password"], ["s3cret-pass"])

    def test_the_first_person_gets_the_same_record(self):
        record = self._create({"uid": 1000, "isAdmin": True}, first_home=True)
        self.assertEqual(record["storage"], "subvolume")
        self.assertNotIn("diskSize", record)
        self.assertEqual(record["uid"], 1000)
        self.assertIn("wheel", record["memberOf"])

    def test_a_directory_home_can_still_be_asked_for(self):
        record = self._create({"storage": "directory"})
        self.assertEqual(record["storage"], "directory")
        self.assertEqual(record["imagePath"], "/home/meera.homedir")
        self.assertNotIn("diskSize", record)

    def test_a_size_in_the_payload_is_ignored(self):
        record = self._create({"diskSizeGiB": 20, "diskSize": 20 * users.GIB})
        self.assertNotIn("diskSize", record)

    def test_only_directory_and_subvolume_storage_are_accepted(self):
        self.assertEqual(users.UserOperations.storage_for({}), "subvolume")
        self.assertEqual(users.UserOperations.storage_for({"storage": "directory"}), "directory")
        for bad in ("luks", "fscrypt", "cifs", "../x", "classic"):
            with self.subTest(storage=bad), self.assertRaises(DBusException):
                users.UserOperations.storage_for({"storage": bad})

    def test_the_password_only_travels_over_stdin(self):
        self._create({}, first_home=True)
        for args, _inp in self.calls:
            self.assertFalse(any("s3cret-pass" in str(a) for a in args), args)

    def test_the_portable_first_home_asks_for_it_and_root1_callers_cannot(self):
        with mock.patch.object(users.UserOperations, "create", return_value={}) as create:
            users.cli_create("meera", json.dumps({"password": "pw", "storage": "subvolume", "firstHome": True}))
        create.assert_called_once_with("meera", {"password": "pw", "storage": "subvolume"}, first_home=True)
        source = (ROOT / "mkosi.extra/usr/lib/appmage/appmage_dbus_server/users.py").read_text()
        self.assertNotIn('payload.get("firstHome")', source)

    def test_cli_create_reads_the_payload_from_stdin(self):
        with mock.patch.object(users.UserOperations, "create", return_value={}) as create:
            rc = users.cli_create("meera", json.dumps({"password": "pw", "storage": "subvolume"}))
        self.assertEqual(rc, 0)
        create.assert_called_once_with("meera", {"password": "pw", "storage": "subvolume"}, first_home=False)

    def test_the_installer_target_is_the_first_home(self):
        with mock.patch.object(users.UserOperations, "create", return_value={}) as create, \
             mock.patch.dict(users.os.environ, {"APPMAGE_HOME_TARGET_VAR": "/mnt/var",
                                                "SYSTEMD_HOME_DEBUG_SUFFIX": users.INSTALLER_HOMED_SUFFIX}):
            rc = users.cli_create("meera", json.dumps({"password": "pw", "storage": "subvolume"}))
        self.assertEqual(rc, 0)
        create.assert_called_once_with("meera", {"password": "pw", "storage": "subvolume"}, first_home=True)

    def test_cli_create_reports_failures_without_the_secret(self):
        with mock.patch.object(users.UserOperations, "create", side_effect=DBusException("homed said no")), \
             mock.patch.object(users.sys, "stderr") as stderr:
            rc = users.cli_create("meera", json.dumps({"password": "pw-9"}))
        self.assertEqual(rc, 1)
        written = "".join(str(c.args[0]) for c in stderr.write.call_args_list)
        self.assertNotIn("pw-9", written)

    def test_cli_create_never_prints_a_recovery_key(self):
        with mock.patch.object(users.UserOperations, "create", return_value={}), \
             mock.patch.object(users.sys, "stdout") as stdout:
            users.cli_create("meera", json.dumps({"password": "pw"}))
        self.assertNotIn("recoveryKey", "".join(str(c.args[0]) for c in stdout.write.call_args_list))

    def test_no_space_exit_code_is_gone(self):
        # There is no home size, so no NoSpace refusal (exit 6) any more.
        self.assertNotIn("org.appmage.Root1.Error.NoSpace", users.CLI_ERRORS)

    def test_userctl_create_delegates_to_the_one_record_builder(self):
        script = (MODULES / "appmage-userctl").read_text()
        create = script[script.index("  create)"):script.index("  remove)")]
        self.assertIn("cli_create", create)
        self.assertNotIn("homectl create", create)
        self.assertNotIn("--arg password", script)
        self.assertNotIn("luks", script)


class NeverReplaceAnExistingHomeTests(unittest.TestCase):
    """A review (2026-12-13) found that a firstboot retry after a partial success removed
    the account, its home and identity unconditionally. create now never removes an existing
    account or home: it resumes only when the existing record is the one this provisioning staged
    (same user name, uid, real name, storage and image path), and otherwise refuses."""

    STAGED = {"userName": "meera", "uid": 1000, "realName": "Meera", "storage": "subvolume", "imagePath": "/home/meera.homedir"}

    def _create(self, existing, payload, *, leftovers=False):
        ops = users.UserOperations(service=None)
        calls = []
        renamed = []

        def fake_run(args, *, input_text=None, timeout=120, check=True):
            calls.append(list(args))
            if args[:2] == ["homectl", "inspect"]:
                if existing is None:
                    return types.SimpleNamespace(returncode=1, stdout="", stderr="no such user")
                return types.SimpleNamespace(returncode=0, stdout=json.dumps(existing), stderr="")
            out = "$6$hash\n" if args[0] == "openssl" else ""
            return types.SimpleNamespace(returncode=0, stdout=out, stderr="")

        provision = mock.Mock()
        with mock.patch.object(ops, "run", side_effect=fake_run), \
             mock.patch.object(ops, "provision_user_storage", provision), \
             mock.patch.object(users.UserOperations, "machine_id", return_value="abc"), \
             mock.patch.object(users.shutil, "rmtree") as rmtree, \
             mock.patch.object(users.pathlib.Path, "exists", return_value=leftovers), \
             mock.patch.object(users.pathlib.Path, "unlink") as unlink, \
             mock.patch.object(users.pathlib.Path, "rename", side_effect=lambda self, t: renamed.append((str(self), str(t))), autospec=True):
            try:
                result = ops.create("meera", {"password": "pw", "realName": "Meera", "uid": 1000, "storage": "subvolume", **payload}, first_home=True)
                error = None
            except DBusException as exc:
                result, error = None, exc
        return types.SimpleNamespace(calls=calls, provision=provision, rmtree=rmtree, unlink=unlink, renamed=renamed, result=result, error=error)

    def _destructive(self, out):
        return [c for c in out.calls if c[:2] in (["homectl", "remove"], ["homectl", "create"])] or out.rmtree.called or out.unlink.called

    def test_retry_after_the_home_was_created_but_before_the_checkpoint_resumes(self):
        existing = {"userName": "meera", "uid": 1000, "realName": "Meera",
                    "binding": {"abc": {"storage": "subvolume", "imagePath": "/home/meera.homedir", "uid": 1000}}}
        out = self._create(existing, {"staged": self.STAGED})
        self.assertIsNone(out.error)
        self.assertEqual(out.result, {"resumed": True})
        self.assertFalse(self._destructive(out), out.calls)
        out.provision.assert_called_once_with("meera")

    def test_another_machines_binding_is_never_borrowed(self):
        # The regular section lacks storage/imagePath; only a foreign machine's
        # binding has them (matching or conflicting): never a resume.
        for foreign in ({"storage": "subvolume", "imagePath": "/home/meera.homedir", "uid": 1000},
                        {"storage": "directory", "imagePath": "/home/meera.homedir", "uid": 1001}):
            with self.subTest(foreign=foreign):
                existing = {"userName": "meera", "uid": 1000, "realName": "Meera", "binding": {"other-machine": foreign}}
                out = self._create(existing, {"staged": self.STAGED})
                self.assertIsNotNone(out.error)
                self.assertFalse(self._destructive(out), out.calls)
                out.provision.assert_not_called()

    def test_regular_fields_win_over_this_machines_binding_and_foreign_ones_are_ignored(self):
        ops = users.UserOperations(service=None)
        existing = {"userName": "meera", "uid": 1000, "realName": "Meera", "storage": "subvolume", "imagePath": "/home/meera.homedir",
                    "binding": {"abc": {"storage": "directory", "luksUuid": "1"}, "other": {"imagePath": "/x", "fileSystemUuid": "2"}}}
        with mock.patch.object(ops, "run", return_value=types.SimpleNamespace(returncode=0, stdout=json.dumps(existing), stderr="")), \
             mock.patch.object(users.UserOperations, "machine_id", return_value="abc"):
            merged = ops.existing_record("meera")
        self.assertEqual(merged["storage"], "subvolume")
        self.assertEqual(merged["imagePath"], "/home/meera.homedir")
        self.assertEqual(merged["luksUuid"], "1")
        self.assertNotIn("fileSystemUuid", merged)
        self.assertNotIn("binding", merged)

    def test_an_existing_account_that_is_not_the_staged_one_is_refused_and_untouched(self):
        for existing in (
            {"userName": "meera", "uid": 1000, "realName": "Meera", "storage": "directory", "imagePath": "/home/meera.homedir"},
            {"userName": "meera", "uid": 1001, "realName": "Meera", "storage": "subvolume", "imagePath": "/home/meera.homedir"},
            {"userName": "meera", "uid": 1000, "realName": "Someone else", "storage": "subvolume", "imagePath": "/home/meera.homedir"},
        ):
            with self.subTest(existing=existing):
                out = self._create(existing, {"staged": self.STAGED})
                self.assertIsNotNone(out.error)
                self.assertFalse(self._destructive(out), out.calls)
                out.provision.assert_not_called()

    def test_an_existing_account_without_a_staged_identity_is_refused(self):
        out = self._create({"userName": "meera", "uid": 1000, "realName": "Meera", "storage": "subvolume", "imagePath": "/home/meera.homedir"}, {})
        self.assertIsNotNone(out.error)
        self.assertIn("already exists", str(out.error))
        self.assertFalse(self._destructive(out), out.calls)

    def test_the_desktop_path_cannot_claim_a_staged_resume(self):
        # Only the root-only CLI (firstboot) may resume a staged account; Root1's
        # manage("create") from a session drops "staged" and so is refused.
        ops = users.UserOperations(service=mock.Mock(sender_uid=lambda _sender: 1000))
        seen = {}
        with mock.patch.object(ops, "create", side_effect=lambda u, p: seen.setdefault("p", p) and {}):
            ops.manage("create", "meera", json.dumps({"password": "pw", "staged": self.STAGED}), ":1.5")
        self.assertNotIn("staged", seen["p"])

    def test_leftovers_of_an_unregistered_home_are_moved_aside_never_deleted(self):
        out = self._create(None, {}, leftovers=True)
        self.assertIsNone(out.error)
        self.assertFalse(out.rmtree.called or out.unlink.called)
        self.assertTrue(out.renamed)
        self.assertTrue(all(".stale-" in target for _src, target in out.renamed))
        self.assertIn(["homectl", "create", "--identity=-", "--no-ask-password"], out.calls)
        self.assertNotIn(["homectl", "remove", "meera", "--no-ask-password"], out.calls)



class InstallTimeTargetModeTests(unittest.TestCase):
    """The installer creates the first person's home on the target through a
    second, namespaced homed (machine-groups-and-sync.md §22.5). users.create
    then works on the target's paths and leaves the storage step (subids,
    container storage) to the first boot, which needs no secret for it."""

    STAGED = NeverReplaceAnExistingHomeTests.STAGED

    def test_target_mode_requires_the_installer_homed(self):
        with mock.patch.dict(users.os.environ, {"APPMAGE_HOME_TARGET_VAR": "/run/appmage/var-mount.x"}, clear=True), \
             mock.patch.object(users.UserOperations, "create") as create, \
             mock.patch.object(users.sys, "stderr"):
            rc = users.cli_create("meera", json.dumps({"password": "pw", "storage": "subvolume"}))
        self.assertEqual(rc, 2)
        create.assert_not_called()

    def test_target_mode_is_passed_from_the_environment(self):
        env = {"APPMAGE_HOME_TARGET_VAR": "/run/appmage/var-mount.x", "SYSTEMD_HOME_DEBUG_SUFFIX": users.INSTALLER_HOMED_SUFFIX}
        seen = {}

        def fake_create(self, username, payload, **kwargs):
            seen["target"] = self.target_var
            return {}

        with mock.patch.dict(users.os.environ, env, clear=True), \
             mock.patch.object(users.UserOperations, "create", fake_create):
            rc = users.cli_create("meera", json.dumps({"password": "pw", "storage": "subvolume"}))
        self.assertEqual(rc, 0)
        self.assertEqual(seen["target"], pathlib.Path("/run/appmage/var-mount.x"))

    def test_target_mode_uses_the_target_paths_and_skips_the_storage_step(self):
        ops = users.UserOperations(service=None, target_var="/run/appmage/var-mount.x")
        checked, calls = [], []

        def fake_run(args, *, input_text=None, timeout=120, check=True):
            calls.append(list(args))
            out = "$6$hash\n" if args[0] == "openssl" else ""
            return types.SimpleNamespace(returncode=1 if args[:2] == ["homectl", "inspect"] else 0, stdout=out, stderr="")

        def exists(path):
            checked.append(str(path))
            return False

        provision = mock.Mock()
        with mock.patch.object(ops, "run", side_effect=fake_run), \
             mock.patch.object(ops, "provision_user_storage", provision), \
             mock.patch.object(users.pathlib.Path, "exists", exists):
            ops.create("meera", {"password": "pw", "realName": "Meera", "uid": 1000, "storage": "subvolume",
                                 "staged": self.STAGED}, first_home=True)
        self.assertIn(["homectl", "create", "--identity=-", "--no-ask-password"], calls)
        self.assertIn("/run/appmage/var-mount.x/home/meera.homedir", checked)
        self.assertIn("/run/appmage/var-mount.x/lib/systemd/home/meera.identity", checked)
        self.assertFalse(any(path.startswith("/home/") or path.startswith("/var/lib/systemd") for path in checked), checked)
        provision.assert_not_called()

    def _provision_storage(self, existing):
        def fake_run(self, args, *, input_text=None, timeout=120, check=True):
            if existing is None:
                return types.SimpleNamespace(returncode=1, stdout="", stderr="")
            return types.SimpleNamespace(returncode=0, stdout=json.dumps(existing), stderr="")

        with mock.patch.object(users.UserOperations, "run", fake_run), \
             mock.patch.object(users.UserOperations, "machine_id", return_value="installed"), \
             mock.patch.object(users.UserOperations, "provision_user_storage") as provision, \
             mock.patch.object(users.sys, "stderr"):
            rc = users.cli_provision_storage("meera", json.dumps({"staged": self.STAGED}))
        return rc, provision

    def test_first_boot_storage_step_runs_only_for_the_staged_home(self):
        existing = {"userName": "meera", "uid": 1000, "realName": "Meera", "storage": "subvolume", "imagePath": "/home/meera.homedir",
                    "status": {"installed": {"state": "inactive"}}}
        rc, provision = self._provision_storage(existing)
        self.assertEqual(rc, 0)
        provision.assert_called_once_with("meera")
        for other in (None, {**existing, "uid": 1001}, {**existing, "storage": "directory"},
                      {**existing, "status": {"installed": {"state": "absent"}}},
                      {**existing, "status": {"installed": {"state": "dirty"}}},
                      {**existing, "status": {"live-machine": {"state": "inactive"}}},
                      {k: v for k, v in existing.items() if k != "status"}):
            with self.subTest(existing=other):
                rc, provision = self._provision_storage(other)
                self.assertEqual(rc, 3)
                provision.assert_not_called()


class NoChildOutputInErrorsTests(unittest.TestCase):
    """No raw child stdout/stderr or exception text leaves users.run, cli_create or
    firstboot. Errors carry a fixed class and the exit code only, timeouts included."""

    SENTINEL = "SENTINEL-7f3a-secret"

    @staticmethod
    def name_of(error):
        # The fake bus here sets .name; dbus-python (or another test's fake) has get_dbus_name().
        return getattr(error, "name", None) or error.get_dbus_name()

    def test_run_failure_names_the_tool_and_exit_code_only(self):
        completed = types.SimpleNamespace(returncode=4, stdout=self.SENTINEL, stderr=self.SENTINEL)
        with mock.patch.object(users.subprocess, "run", return_value=completed):
            with self.assertRaises(DBusException) as ctx:
                users.UserOperations.run(["homectl", "create", "--identity=-"], input_text=self.SENTINEL)
        self.assertNotIn(self.SENTINEL, str(ctx.exception))
        self.assertIn("homectl failed (exit 4)", str(ctx.exception))
        self.assertEqual(self.name_of(ctx.exception), "org.appmage.Root1.Error.OperationFailed")

    def test_run_timeout_is_a_fixed_timeout_error(self):
        with mock.patch.object(users.subprocess, "run", side_effect=users.subprocess.TimeoutExpired(["homectl", self.SENTINEL], 5, output=self.SENTINEL)):
            with self.assertRaises(DBusException) as ctx:
                users.UserOperations.run(["homectl", self.SENTINEL])
        self.assertNotIn(self.SENTINEL, str(ctx.exception))
        self.assertEqual(self.name_of(ctx.exception), "org.appmage.Root1.Error.Timeout")

    def test_cli_create_prints_a_fixed_class_and_maps_exit_codes(self):
        cases = [
            (DBusException(self.SENTINEL, name="org.appmage.Root1.Error.InvalidArgument"), 2, "invalid-request"),
            (DBusException(self.SENTINEL, name="org.appmage.Root1.Error.AlreadyExists"), 3, "account-exists"),
            (DBusException(self.SENTINEL, name="org.appmage.Root1.Error.OperationFailed"), 4, "operation-failed"),
            (DBusException(self.SENTINEL, name="org.appmage.Root1.Error.Timeout"), 5, "timeout"),
            (RuntimeError(self.SENTINEL), 1, "internal-error"),
        ]
        for error, code, label in cases:
            with self.subTest(label=label), \
                 mock.patch.object(users.UserOperations, "create", side_effect=error), \
                 mock.patch.object(users.sys, "stderr") as stderr:
                rc = users.cli_create("meera", json.dumps({"password": self.SENTINEL}))
            written = "".join(str(c.args[0]) for c in stderr.write.call_args_list)
            self.assertEqual(rc, code)
            self.assertIn(label, written)
            self.assertNotIn(self.SENTINEL, written)

    def test_an_existing_account_is_its_own_error_class(self):
        ops = users.UserOperations(service=None)
        with mock.patch.object(ops, "existing_record", return_value={"userName": "meera"}), \
             mock.patch.object(ops, "run", return_value=types.SimpleNamespace(returncode=0, stdout="$6$h\n", stderr="")):
            with self.assertRaises(DBusException) as ctx:
                ops.create("meera", {"password": "pw"})
        self.assertEqual(self.name_of(ctx.exception), "org.appmage.Root1.Error.AlreadyExists")


if __name__ == "__main__":
    unittest.main()
