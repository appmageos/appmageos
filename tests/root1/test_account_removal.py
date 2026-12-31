"""A new account never receives anything from a removed one, and nobody can block an account change.

The numbers are the findings of the 2026-12-17 review of account removal. Directories, renames and
records are real; homed, systemd and the account database are simulated. Mounts are real in
MountTests, inside a private user and mount namespace.
"""
from __future__ import annotations

import errno
import fcntl
import importlib
import json
import os
import pathlib
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
import uuid
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
MODULES = ROOT / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(MODULES))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from dbus_isolation import FakeDBusException, fake_dbus_module, isolate, restore  # noqa: E402
from memory_folder import memory_folder  # noqa: E402
import real_dbus  # noqa: E402

_had_dbus = "dbus" in sys.modules
sys.modules.setdefault("dbus", fake_dbus_module())
users = importlib.import_module("appmage_dbus_server.users")
auth = importlib.import_module("appmage_dbus_server.auth")
sync = importlib.import_module("appmage_storage_server.sync")
account_fs = importlib.import_module("appmage_dbus_server.account_fs")
account_erase, account_journal = users.account_erase, users.account_journal
account_runtime, account_storage = users.account_runtime, users.account_storage
owner_identity, system_config = users.owner_identity, users.system_config
if not _had_dbus:  # only for the import: left behind, it would replace other modules' own fake
    del sys.modules["dbus"]
_patches = []
REFUSED = "org.appmage.Root1.Error.OperationFailed"
TIMEOUT = "org.appmage.Root1.Error.Timeout"


def setUpModule():
    isolate(_patches)


def tearDownModule():
    restore(_patches)


class PowerCut(BaseException):
    """Nothing after this point ran: not an Exception, so no handler of ours sees it."""


def done(returncode=0, stdout="", stderr=""):
    return types.SimpleNamespace(returncode=returncode, stdout=stdout, stderr=stderr)


class Computer(unittest.TestCase):
    """One computer with the account "alice"."""

    OWNER = os.geteuid()

    def setUp(self):
        temp = memory_folder()
        self.addCleanup(temp.cleanup)
        self.var = pathlib.Path(temp.name) / "var"
        self.run = pathlib.Path(temp.name) / "run"
        self.etc = pathlib.Path(temp.name) / "etc"
        self.uid = self.OWNER if self.OWNER >= 1000 else 1000
        self.accounts = {}          # homed's records
        self.answers = True         # whether homed answers at all
        self.remove_answer = None   # what `homectl remove` does instead of removing
        self.commands = []
        for folder in ("var", "run", "etc"):
            getattr(self, folder).mkdir(mode=0o755)
        self.content = self.var / "app-content"
        self.content.mkdir(mode=0o700)
        self.autologin = self.var / "lib/appmage/config/autologin.json"
        self.ops = users.UserOperations(service=None)
        self.lay_out()
        for patch in [
            mock.patch.object(users.app_content, "ROOT", self.content),
            mock.patch.object(users.app_content, "ROOT_UID", os.geteuid()),
            mock.patch.object(account_storage, "VAR", self.var),
            mock.patch.object(account_storage, "RUN", self.run),
            mock.patch.object(account_storage, "LOCK_WAIT", 0.3),
            mock.patch.object(account_runtime, "RUN", self.run),
            mock.patch.object(account_runtime, "ETC", self.etc),
            # Never the processes of the person who runs the tests.
            mock.patch.object(account_runtime, "processes", return_value=[]),
            mock.patch.object(account_runtime, "stop_processes"),
            mock.patch.object(system_config, "AUTOLOGIN_STATE", self.autologin),
            mock.patch.object(owner_identity, "homed_record", side_effect=self.homed_record),
            mock.patch.object(owner_identity, "RESOLVER", side_effect=self.resolve),
            mock.patch.object(owner_identity, "homed_record_of", side_effect=self.homed_record_of),
            mock.patch.object(account_erase, "ENABLED", True),
            # Every fixture file belongs to the test's own UID, so that is the one a new account gets.
            mock.patch.object(users, "HOMED_UIDS", [self.uid]),
            mock.patch.object(users.grp, "getgrgid", side_effect=KeyError),
            mock.patch.object(users, "ERASE_WAIT", 0),
            mock.patch.object(users.pwd, "getpwnam", side_effect=self.by_name),
            mock.patch.object(users.pwd, "getpwuid", side_effect=self.by_uid),
            mock.patch.object(users.UserOperations, "machine_id", return_value="machine"),
            mock.patch.object(users.UserOperations, "run", side_effect=self.command),
            mock.patch.object(users.UserOperations, "allocate_subids"),
        ]:
            patch.start()
            self.addCleanup(patch.stop)
        self.alice = self.account("alice")

    # homed, systemd, NSS ---------------------------------------------------------------------

    def account(self, name, uid=None):
        record = {"userName": name, "uid": uid or self.uid, "uuid": str(uuid.uuid4()), "realName": name.title()}
        self.accounts[name] = record
        (self.var / f"home/{name}.homedir").mkdir(mode=0o700)
        (self.var / f"home/{name}.homedir/diary").write_text("private")
        return record

    def view(self, name):
        record = self.accounts.get(name)
        if record is None:
            return None
        there = (self.var / f"home/{name}.homedir").exists()
        return {**record, "status": {"machine": {"state": record.get("state") or ("inactive" if there else "absent"),
                                                **({"goodAuthenticationCounter": record["signIns"]} if "signIns" in record else {})}}}

    def homed_record(self, name):
        if not self.answers:
            raise owner_identity.IdentityUnavailable("no answer")
        return self.view(name)

    def homed_record_of(self, uid):
        if not self.answers:
            raise owner_identity.IdentityUnavailable("no answer")
        return next((self.view(name) for name, r in self.accounts.items() if r["uid"] == uid), None)

    def sign_in_and_out(self, name="alice"):
        self.accounts[name]["signIns"] = 1

    def resolve(self, uid):
        return next((owner_identity.normalize(r["uuid"]) for r in self.accounts.values() if r["uid"] == uid), None)

    def by_name(self, name):
        if name not in self.accounts:
            raise KeyError(name)
        return types.SimpleNamespace(pw_uid=self.accounts[name]["uid"], pw_gid=os.getegid(), pw_name=name,
                                     pw_dir=str(self.var / "home" / f"{name}.homedir"))

    def by_uid(self, uid):
        name = next((name for name, record in self.accounts.items() if record["uid"] == uid), None)
        return self.by_name(name)

    def command(self, args, *, input_text=None, timeout=120, check=True):
        self.commands.append(list(args))
        if args[:2] == ["homectl", "inspect"]:
            record = self.view(args[2])
            return done(0, json.dumps(record)) if record else done(1, stderr="no such home")
        if args[:2] == ["homectl", "create"]:
            record = json.loads(input_text)
            if (self.var / f"home/{record['userName']}.homedir").exists():
                raise FakeDBusException("homectl failed (exit 1)", name=REFUSED)
            made = self.account(record["userName"], record["uid"])
            made["uuid"] = record["uuid"]
            (self.var / f"home/{record['userName']}.homedir/diary").unlink()
        if args[:2] == ["homectl", "remove"]:
            if self.remove_answer:
                answer = self.remove_answer()
                if answer is not None:
                    return answer
            self.accounts.pop(args[2], None)
            shutil.rmtree(self.var / f"home/{args[2]}.homedir", ignore_errors=True)
        return done()

    # what an account leaves --------------------------------------------------------------------

    def lay_out(self):
        for relative, _, whose in (*account_storage.PLACES, *account_storage.UNREGISTERED):
            folder = self.var / relative
            folder.mkdir(parents=True, exist_ok=True)
            for path in (folder, *folder.parents):
                if path == self.var:
                    break
                if not path.stat().st_mode & stat.S_ISVTX:
                    path.chmod(0o755)
            if whose == "shared":
                folder.chmod(0o1777)
        (self.var / "lib/appmage/machines").chmod(0o1777)
        (self.var / "lib/systemd/linger").mkdir()
        self.autologin.parent.mkdir(parents=True)

    def fill(self, name="alice", uid=None, text="private"):
        """Something in every place of the account, except its home."""
        uid, made = uid or self.uid, []
        for relative, template, whose in account_storage.PLACES:
            if whose in ("home", "folder"):
                continue
            entry = self.var / relative / template.format(uid=uid, username=name)
            if whose == "file" or entry.suffix == ".json":
                entry.write_text(text)
            else:
                entry.mkdir(mode=0o700, exist_ok=True)
                (entry / "data").write_text(text)
            made.append(entry)
        (self.var / "lib/systemd/linger" / name).touch()
        made.append(self.var / "lib/systemd/linger" / name)
        return made

    def record(self, folder, **fields):
        path = self.var / "lib/appmage" / folder / f"{uuid.uuid4()}.json"
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        path.write_text(json.dumps({"ownerUid": self.uid, "createdAt": int(time.time() * 1000), **fields}))
        return path

    def homes(self):
        return sorted(path.name for path in (self.var / "home").iterdir() if path.name != ".retired")

    def snapshot(self):
        """Everything under /var except empty vaults, lock files and the journal itself."""
        seen = {}
        for path in sorted(self.var.rglob("*")):
            relative = str(path.relative_to(self.var))
            if ".retired" in path.parts and path.is_dir() or "removed-accounts" in relative or "app-content" in relative:
                continue
            seen[relative] = path.read_bytes() if path.is_file() else None
        return seen

    def create(self, name="alice"):
        return self.ops.create(name, {"password": "fixture", "realName": "Alice"})

    def restart(self):
        """What the recovery unit and Root1 do at the next boot."""
        self.ops = users.UserOperations(service=None)
        return self.ops.recover_changes()

    def pending(self):
        return account_journal.pending(self.var)

    def final(self):
        return account_journal.final(self.var)


class RemovalTests(Computer):
    def test_unchecked_keeps_everything_root_only_and_says_so(self):
        made = self.fill()
        self.assertEqual(self.ops.remove("alice", {}), {"data": "kept"})
        for entry in made:
            self.assertFalse(os.path.lexists(entry), entry)
        self.assertEqual(self.homes(), [])
        change, = self.final()
        self.assertEqual((change["phase"], change["username"], change["uid"]), ("kept", "alice", self.uid))
        home = self.var / "home/.retired" / change["target"]
        self.assertEqual((home / "diary").read_text(), "private", "the home folder is kept, not deleted by homed")
        self.assertEqual(stat.S_IMODE(home.parent.stat().st_mode), 0o700)
        self.assertEqual(self.ops.removed_accounts()[0]["username"], "alice")

    def test_every_choice_but_true_keeps(self):
        for payload in (None, {}, {"erase": False}):
            with self.subTest(payload=payload):
                if "alice" not in self.accounts:
                    self.account("alice")
                self.assertEqual(self.ops.remove("alice", payload), {"data": "kept"})
        self.account("alice")
        for wrong in ("true", "yes", 1, None, [True]):
            with self.subTest(wrong=wrong), self.assertRaises(FakeDBusException):
                self.ops.remove("alice", {"erase": wrong})
        self.assertIn("alice", self.accounts)
        self.assertFalse([change for change in self.final() if change["phase"] == "erasing"])

    def test_checked_erases_everything_and_only_after_homed_let_go(self):
        self.fill()
        secret = self.record("storage/accounts")
        cred = self.var / "lib/appmage/storage/secrets" / f"{secret.stem}.cred"
        cred.parent.mkdir(mode=0o700)
        cred.write_text("token")
        seen = []
        def asked():
            seen.append([change["phase"] for change in self.pending()])
            self.assertEqual(self.final(), [], "nothing may be marked for erasing yet")
        self.remove_answer = asked
        self.assertEqual(self.ops.remove("alice", {"erase": True}), {"data": "erasing"})
        self.assertEqual(seen, [["moving"]])
        change, = self.final()
        self.assertEqual(change["phase"], "erasing")
        self.assertTrue(account_storage.retained(change["target"]))
        self.assertEqual(account_erase.work(), 0)
        self.assertEqual(self.final(), [])
        left = [path for path in self.var.rglob("*") if path.is_file() and path.parent != self.autologin.parent
                and "app-content" not in str(path)]
        self.assertEqual(left, [])

    def test_erased_is_only_said_when_the_data_is_gone(self):
        self.enterContext(mock.patch.object(users, "ERASE_WAIT", 5))
        # The unit is its own process: it waits until the removal lets go of the account lock.
        unit = threading.Thread(target=account_erase.work)
        with mock.patch.object(users.UserOperations, "start_erase", side_effect=unit.start):
            self.assertEqual(self.ops.remove("alice", {"erase": True}), {"data": "erased"})
        unit.join()
        self.assertEqual(self.homes(), [])

    def test_a_kept_account_is_erased_later_and_nothing_else_is(self):
        self.ops.remove("alice", {})
        self.account("bob")
        self.ops.remove("bob", {})
        alice = next(change for change in self.final() if change["username"] == "alice")
        for wrong in ("../../etc", "", "leftover-" + "0" * 32, alice["target"] + "/x", None):
            with self.subTest(wrong=wrong), self.assertRaises(FakeDBusException):
                self.ops.erase_removed(wrong)
        self.ops.erase_removed(alice["target"])
        account_erase.work()
        self.assertEqual([change["username"] for change in self.final()], ["bob"])
        self.assertTrue(account_storage.retained(self.final()[0]["target"]))

    def test_an_erase_asked_for_while_the_unit_still_works_is_done_too(self):
        self.ops.remove("alice", {"erase": True})
        self.account("bob")
        asked = []

        def space():  # the unit waits for the file system; its list of records is made already
            if not asked:
                asked.append(self.ops.remove("bob", {"erase": True}))  # systemd ignores this start
        with mock.patch.object(account_erase, "_release_space", side_effect=space):
            self.assertEqual(account_erase.main(), 0)
        self.assertEqual(asked, [{"data": "erasing"}])
        self.assertEqual(self.final(), [], "nobody has to start it again")

    def test_r1_an_erase_that_keeps_failing_stops_and_an_administrator_tries_again(self):
        self.ops.remove("alice", {"erase": True})
        with mock.patch.object(account_erase, "erase_tree", side_effect=ValueError("any error at all")) as tried:
            results = [account_erase.main() for _ in range(account_erase.TRIES + 3)]
            self.assertEqual(tried.call_count, account_erase.TRIES)
        self.assertEqual(results, [1] * (account_erase.TRIES - 1) + [0] * 4, "the unit is not started again for ever")
        row, = self.ops.removed_accounts()
        self.assertTrue(row["failed"])
        self.commands.clear()
        self.assertTrue(self.restart(), "Root1 does not start it every minute either")
        self.assertNotIn(["systemctl", "start", "--no-block", account_erase.UNIT], self.commands)
        self.ops.erase_removed(row["target"])
        self.assertFalse(self.ops.removed_accounts()[0]["failed"])
        self.assertEqual(account_erase.main(), 0)
        self.assertEqual(self.final(), [])

    def test_while_the_switch_is_off_nothing_is_erased(self):
        with mock.patch.object(account_erase, "ENABLED", False):
            with self.assertRaisesRegex(FakeDBusException, "isn't available"):
                self.ops.remove("alice", {"erase": True})
            self.assertIn("alice", self.accounts)
            self.assertEqual(self.ops.remove("alice", {}), {"data": "kept"})
            change, = self.final()
            with self.assertRaisesRegex(FakeDBusException, "isn't available"):
                self.ops.erase_removed(change["target"])
            self.ops.save({**change, "phase": "erasing", "erase": True})
            self.assertEqual(account_erase.main(), 0)
            self.assertTrue(account_storage.retained(change["target"]))

    def test_the_kept_list_gets_a_size_and_never_erases_by_itself(self):
        (self.var / "home/alice.homedir/film").write_bytes(b"x" * 300_000)
        self.ops.remove("alice", {})
        account_erase.work()
        account_erase.work()
        row, = self.ops.removed_accounts()
        self.assertGreaterEqual(row["bytes"], 300_000)
        self.assertFalse(row["erasing"])
        self.assertTrue(account_storage.retained(row["target"]))

    def test_1a_a_drive_unit_that_does_not_stop_refuses_the_removal(self):
        before = self.snapshot()
        inner = self.command
        def command(args, **kwargs):
            if args[:2] == ["systemctl", "list-units"]:
                return done(0, f"appmage-storage-drive@d:{self.uid}.service loaded active running")
            return inner(args, **kwargs)
        with mock.patch.object(users.UserOperations, "run", side_effect=command), self.assertRaises(FakeDBusException):
            self.ops.remove("alice", {})
        self.assertIn("alice", self.accounts)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.pending(), [])

    def test_1a_units_of_the_account_and_of_its_own_drives_are_stopped_before_homed_is_asked(self):
        mine = self.record("storage/drives", driveId="x")
        theirs = self.record("storage/drives", ownerUid=self.uid + 1)
        job = self.record("storage/jobs", kind="storage.sync.run", state="running")
        self.ops.remove("alice", {})
        stop = next(args for args in self.commands if args[:2] == ["systemctl", "stop"])
        self.assertIn(f"appmage-storage-drive@*:{self.uid}.service", stop)
        self.assertIn(f"appmage-storage-drive@{mine.stem}:*.service", stop)
        self.assertIn(f"appmage-job@{job.stem}.service", stop)
        self.assertNotIn(theirs.stem, " ".join(stop))
        self.assertLess(self.commands.index(stop), self.commands.index(["homectl", "remove", "alice", "--no-ask-password"]))

    def test_1a_a_running_disk_task_is_never_stopped_the_removal_is_refused(self):
        self.record("storage/jobs", kind="disk.format", state="running")
        with self.assertRaisesRegex(FakeDBusException, "disk task"):
            self.ops.remove("alice", {})
        self.assertFalse([args for args in self.commands if args[:2] == ["systemctl", "stop"]])
        self.assertIn("alice", self.accounts)

    def test_1b_somebody_elses_drive_no_longer_serves_the_uid(self):
        drive = self.record("storage/drives", ownerUid=self.uid + 1, driveId="d", assignmentMode="selected",
                            assignedUids=[self.uid, self.uid + 1])
        legacy = self.record("storage/drives", ownerUid=self.uid + 1, driveId="e", assignedUid=self.uid)
        cache = self.var / f"lib/appmage/storage/vfs/{drive.stem}/{self.uid}"
        cache.mkdir(parents=True)
        (cache / "unsent").write_text("private")
        self.ops.remove("alice", {})
        self.assertEqual(json.loads(drive.read_text())["assignedUids"], [self.uid + 1])
        self.assertEqual(json.loads(legacy.read_text())["assignedUids"], [])
        self.assertFalse(cache.exists(), "its cache of that drive is private data too")

    def test_2_a_sync_set_up_for_the_removed_account_never_serves_the_next_one(self):
        old = owner_identity.normalize(self.alice["uuid"])
        sync = self.record("storage/sync-policies", ownerUid=self.uid + 1, assignedUid=self.uid, assignedUuid=old, enabled=True)
        home = self.record("storage/home-sync", ownerUid=self.uid + 1, assignedUid=self.uid, enabled=True)
        self.ops.remove("alice", {})
        self.create()
        owner_identity.bind_unbound(self.uid, self.accounts["alice"]["uuid"], self.var / "lib/appmage")
        for path in (sync, home):
            record = json.loads(path.read_text())
            self.assertFalse(record["enabled"])
            self.assertFalse(owner_identity.serves(record))
            resource = auth.Resource("storage.sync", "x", owner_uid=self.uid + 1, owner_uuid=None,
                                     assigned_uids=[self.uid], assigned_uuid=record["assignedUuid"])
            for action in ("read", "use", "run"):
                self.assertFalse(auth.authorize(auth.Subject(self.uid), action, resource).is_allowed())

    def test_2_a_sync_the_owner_turns_on_again_still_does_not_run(self):
        record = {"policyId": "p", "sourceKind": "user-home", "assignedUid": self.uid, "relativePath": "", "enabled": True,
                  "assignedUuid": uuid.uuid4().hex, "sentinelEstablished": True}
        with mock.patch.object(sync, "home_is_active", return_value=True):
            with self.assertRaisesRegex(ValueError, "removed"):
                sync.resolve_source(record)
            with self.assertRaises(Exception) as refused:
                sync.SyncOperations(mock.Mock())._start(record)
        self.assertIn("removed", str(refused.exception))

    def test_3_a_download_that_holds_the_content_lock_never_hangs_the_change(self):
        def refuse():
            folder = self.content / f"account-{uuid.UUID(self.alice['uuid']).hex}"
            self.held = os.open(folder, os.O_RDONLY)
            fcntl.flock(self.held, fcntl.LOCK_EX)
            return done(1, stderr="Home is busy")
        self.remove_answer = refuse
        real = users.UserOperations.content_free
        with mock.patch.object(users.UserOperations, "content_free", lambda _self, identity: real(identity, wait=0.3)):
            started = time.monotonic()
            with self.assertRaisesRegex(FakeDBusException, "Home is busy"):
                self.ops.remove("alice", {})
            self.assertLess(time.monotonic() - started, 5)
            self.assertEqual(len(self.pending()), 1)
            os.close(self.held)
            self.restart()
        self.assertEqual(self.pending(), [])
        self.assertEqual(self.homes(), ["alice.homedir"])

    def test_3_a_lock_anybody_can_take_on_a_public_folder_blocks_nothing(self):
        held = []
        for folder in (self.var, self.var / "home", self.etc):
            held.append(os.open(folder, os.O_RDONLY))
            fcntl.flock(held[-1], fcntl.LOCK_EX)
        self.addCleanup(lambda: [os.close(fd) for fd in held])
        started = time.monotonic()
        self.assertEqual(self.ops.remove("alice", {}), {"data": "kept"})
        self.create()
        self.assertLess(time.monotonic() - started, 5)

    def test_3_two_changes_at_once_answer_instead_of_hanging(self):
        with account_storage.exclusive():
            started = time.monotonic()
            with self.assertRaisesRegex(FakeDBusException, "being changed"):
                self.ops.remove("alice", {})
            self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(stat.S_IMODE((self.run / "appmage/storage").stat().st_mode), 0o700)

    def test_9_a_program_that_cannot_be_ended_refuses_the_removal(self):
        before = self.snapshot()
        account_runtime.stop_processes.side_effect = account_runtime.StillRunning("A program does not end")
        with self.assertRaisesRegex(FakeDBusException, "does not end"):
            self.ops.remove("alice", {})
        self.assertEqual(self.snapshot(), before)
        account_runtime.stop_processes.side_effect = None
        account_runtime.processes.return_value = [4242]
        with self.assertRaisesRegex(FakeDBusException, "started again"):
            self.ops.remove("alice", {})
        self.assertIn("alice", self.accounts)
        self.assertEqual(self.snapshot(), before)

    def test_9_a_disk_that_is_still_written_to_refuses_the_removal(self):
        before = self.snapshot()
        with mock.patch.object(users.removable_media_end, "close_for_removal", return_value="The last data is still being written to a disk of this account") as close:
            with self.assertRaisesRegex(FakeDBusException, "still being written.*Nothing was removed"):
                self.ops.remove("alice", {})
        close.assert_called_once_with(self.uid)
        self.assertEqual(self.snapshot(), before)

    def test_9_files_the_account_left_in_public_folders_go_with_it(self):
        public = self.var / "lib/appmage/machines"
        (public / "helper").write_text("set-user-ID")
        kept = public / "someone-elses"
        kept.write_text("not alice's")
        owners = {"helper": True, "someone-elses": False}
        with mock.patch.object(account_storage, "_sweep", wraps=self.swept(owners)):
            self.ops.remove("alice", {})
        self.assertFalse((public / "helper").exists())
        self.assertTrue(kept.exists())
        change, = self.final()
        self.assertTrue([path for path in account_storage.retained(change["target"]) if path.parent.parent == public])

    def swept(self, owners):
        """The real sweep, told who owns what (a test cannot chown)."""
        real = account_storage._sweep
        def sweep(stack, record, uid, named):
            with mock.patch.object(account_storage, "_owned", side_effect=lambda _fd, name, _ranges: owners.get(name, False)), \
                    mock.patch.object(account_storage.os, "geteuid", return_value=-1), \
                    mock.patch.object(account_fs, "require_trusted"):
                return real(stack, record, uid, named)
        return sweep

    def test_10_nothing_under_run_greets_the_next_account(self):
        left = [self.run / relative / str(self.uid) for relative in account_runtime.RUNTIME]
        for folder in left:
            (folder / "inner").mkdir(parents=True)
            (folder / "status.json").write_text("exit 0")
            (folder / "inner/link").symlink_to(self.var)
        other = self.run / "appmage/apps" / str(self.uid + 1)
        other.mkdir()
        self.ops.remove("alice", {})
        self.assertFalse([folder for folder in left if folder.exists()])
        self.assertTrue(other.exists() and (self.var / "home").exists())

    def test_11_a_failure_before_homed_is_asked_gives_the_account_back(self):
        made = self.fill()
        self.autologin.write_text(json.dumps({"enabled": True, "username": "alice"}) + "\n")
        before = self.snapshot()
        with mock.patch.object(system_config, "drop_autologin", side_effect=OSError("disk full")), \
                self.assertRaises(FakeDBusException):
            self.ops.remove("alice", {})
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(all(entry.exists() for entry in made))
        self.assertFalse(list(self.content.rglob("retiring")), "no fence stays on a living account")
        self.assertEqual(self.ops.remove("alice", {}), {"data": "kept"})

    def test_homed_that_does_not_answer_is_never_taken_for_gone(self):
        def silent():
            self.answers = False
        self.remove_answer = silent
        self.fill()
        with self.assertRaisesRegex(FakeDBusException, "not confirmed"):
            self.ops.remove("alice", {"erase": True})
        self.assertEqual([change["phase"] for change in self.pending()], ["moving"])
        self.assertEqual(self.final(), [])
        self.assertFalse(self.restart())
        self.assertTrue(account_storage.retained(self.pending()[0]["target"]), "kept, and not erased")
        self.answers = True
        self.restart()
        self.assertEqual(self.pending(), [])
        self.assertEqual([change["phase"] for change in self.final()], ["erasing"], "the choice survived")

    def test_a_timeout_is_settled_later_from_what_homed_says(self):
        before = None
        for gone in (True, False):
            with self.subTest(gone=gone):
                if "alice" not in self.accounts:
                    self.account("alice")
                self.fill()
                before = self.snapshot()
                def slow():
                    if gone:
                        self.accounts.pop("alice")
                    raise FakeDBusException("homectl timed out", name=TIMEOUT)
                self.remove_answer = slow
                with self.assertRaises(FakeDBusException):
                    self.ops.remove("alice", {})
                self.assertEqual([change["phase"] for change in self.pending()], ["moving"])
                self.remove_answer = None
                self.restart()
                self.assertEqual(self.pending(), [])
                if gone:
                    self.assertEqual([change["phase"] for change in self.final()], ["kept"])
                    self.assertEqual(self.homes(), [])
                else:
                    self.assertEqual(self.snapshot(), before)

    def test_data_that_appears_during_a_refused_removal_is_never_overwritten(self):
        tree = self.fill()[0]
        def refuse():
            tree.mkdir()
            (tree / "new").write_text("new")
            return done(1, stderr="Home is busy")
        self.remove_answer = refuse
        with self.assertRaisesRegex(FakeDBusException, "Home is busy"):
            self.ops.remove("alice", {"erase": True})
        self.assertEqual([path.name for path in tree.iterdir()], ["new"])
        change, = self.final()
        self.assertEqual(change["phase"], "kept", "the account lives: its earlier data is never erased")


class PowerCutTests(Computer):
    """5: the computer stops after any durable step. The next start ends in one of two states."""

    def steps(self, action):
        """Run ACTION once per durable step, stopping at that step, each time on a fresh computer."""
        step = 1
        while True:
            count = [0]
            def cut(real):
                def wrapped(*args, **kwargs):
                    count[0] += 1
                    if count[0] == step:
                        raise PowerCut
                    result = real(*args, **kwargs)
                    count[0] += 1
                    if count[0] == step:
                        raise PowerCut
                    return result
                return wrapped
            # Step N is the Nth moment: the one before and the one after each of these.
            with mock.patch.object(account_journal, "write", cut(account_journal.write)), \
                    mock.patch.object(account_fs, "move", cut(account_fs.move)), \
                    mock.patch.object(owner_identity, "retire_records", cut(owner_identity.retire_records)), \
                    mock.patch.object(users.app_content, "begin_retirement", cut(users.app_content.begin_retirement)), \
                    mock.patch.object(users.app_content, "retire_account", cut(users.app_content.retire_account)):
                finished = True
                try:
                    action()
                except PowerCut:
                    finished = False
            yield step, finished
            if finished:
                return
            step += 1

    def fresh(self):
        shutil.rmtree(self.var)
        self.var.mkdir(mode=0o755)
        self.content.mkdir(mode=0o700)
        self.accounts.clear()
        self.lay_out()
        self.account("alice")
        self.fill()
        self.record("storage/jobs", kind="x", state="succeeded")
        self.autologin.write_text(json.dumps({"enabled": True, "username": "alice"}) + "\n")

    def check_removal(self, erase):
        self.fresh()
        before = self.snapshot()
        for step, finished in self.steps(lambda: self.ops.remove("alice", {"erase": erase})):
            with self.subTest(step=step, erase=erase):
                self.restart()
                self.restart()
                self.assertEqual(self.pending(), [])
                if "alice" in self.accounts:
                    self.assertEqual(self.snapshot(), before)
                    self.assertEqual(self.final(), [])
                    self.assertFalse(list(self.content.rglob("retiring")))
                else:
                    self.assertEqual(self.homes(), [])
                    change, = self.final()
                    self.assertEqual(change["phase"], "erasing" if erase else "kept")
                    self.create()
                    self.assertEqual(self.reach("alice"), [])
                    if erase:
                        account_erase.work()
                        self.assertEqual([c["phase"] for c in self.final()], [])
            if not finished:
                self.fresh()
                before = self.snapshot()
        self.assertGreater(step, 20)

    def reach(self, name):
        """Files an account with this name and UID can get at."""
        found = []
        for relative, template, whose in account_storage.PLACES:
            entry = self.var / relative / template.format(uid=self.uid, username=name)
            if entry.is_dir():
                found += [path for path in entry.rglob("*") if path.is_file()]
            elif entry.exists():
                found.append(entry)
        records = self.var / "lib/appmage/storage/jobs"
        return found + (list(records.glob("*.json")) if records.exists() else [])

    def test_5_removal_that_keeps(self):
        self.check_removal(False)

    def test_5_removal_that_erases(self):
        self.check_removal(True)

    def test_5_creation(self):
        def old_data():
            self.fresh()
            self.accounts.clear()
        old_data()
        for step, finished in self.steps(self.create):
            with self.subTest(step=step):
                self.restart()
                self.assertEqual(self.pending(), [])
                if "alice" not in self.accounts:
                    self.create()
                self.assertEqual(self.reach("alice"), [])
                self.assertTrue(self.final(), "the earlier data is kept and listed")
            if not finished:
                old_data()
        self.assertGreater(step, 20)

    def test_r3_creation_cut_anywhere_then_used_before_it_is_settled(self):
        """The computer (or Root1 alone) stops at any step. The person signs in, saves files and
        signs out, or is still signed in, before anything is settled: every file stays theirs."""
        def old_data():
            self.fresh()
            self.accounts.clear()
        for still_in in (False, True):
            old_data()
            used = 0
            for step, finished in self.steps(self.create):
                with self.subTest(step=step, still_in=still_in):
                    if "alice" in self.accounts:
                        used += 1
                        self.assertEqual(self.reach("alice"), [], "an earlier person's files at first sign-in")
                        self.sign_in_and_out()
                        if still_in:
                            self.accounts["alice"]["state"] = "active"
                        mine = [*self.fill(text="NEW"), self.record("storage/accounts", ownerUuid=self.accounts["alice"]["uuid"])]
                        (self.var / "home/alice.homedir/novel").write_text("NEW")
                        self.restart()
                        self.accounts["alice"]["state"] = None
                        self.restart()
                        self.assertTrue((self.var / "home/alice.homedir/novel").exists())
                        self.assertEqual([entry for entry in mine if not os.path.lexists(entry)], [])
                    self.restart()
                    self.assertEqual(self.pending(), [])
                if not finished:
                    old_data()
            self.assertGreaterEqual(used, 3)

    def test_a_power_cut_that_takes_back_what_homed_did_not_sync(self):
        """homed's removal is on the disk only after a sync. An account that is back is a whole one:
        it can be removed again."""
        self.fresh()
        disk = dict(self.accounts)

        def synced(_fd):
            disk.clear()
            disk.update(self.accounts)
        back = 0
        with mock.patch.object(account_fs, "sync_filesystem", side_effect=synced):
            for step, finished in self.steps(lambda: self.ops.remove("alice", {})):
                with self.subTest(step=step):
                    if not finished:
                        self.accounts.clear()
                        self.accounts.update(disk)
                    self.restart()
                    self.assertEqual(self.pending(), [])
                    if "alice" in self.accounts:
                        back += 1
                        self.ops.remove("alice", {})
                    self.assertEqual([change["phase"] for change in self.final()], ["kept"])
                if not finished:
                    self.fresh()
                    disk = dict(self.accounts)
        self.assertGreater(back, 10)

    def test_a_power_cut_during_erase_goes_on_at_the_next_start(self):
        for index in range(8):
            (self.var / f"home/alice.homedir/folder{index}/deep").mkdir(parents=True)
            (self.var / f"home/alice.homedir/folder{index}/deep/file").write_text("private")
        self.ops.remove("alice", {"erase": True})
        real, count = account_erase._unlink, [0]
        def cut(*args):
            count[0] += 1
            if count[0] == 4:
                raise PowerCut
            real(*args)
        with mock.patch.object(account_erase, "_unlink", cut), self.assertRaises(PowerCut):
            account_erase.work()
        self.assertEqual([change["phase"] for change in self.final()], ["erasing"])
        self.commands.clear()
        self.restart()
        self.assertIn(["systemctl", "start", "--no-block", account_erase.UNIT], self.commands)
        self.assertEqual(account_erase.work(), 0)
        self.assertEqual(self.final(), [])

    def test_a_half_written_record_is_ignored_and_its_data_is_listed(self):
        self.ops.remove("alice", {})
        change, = self.final()
        (self.var / "lib/appmage/removed-accounts" / f"{change['target']}.json").unlink()
        self.assertTrue(account_storage.unlisted())
        account_erase.work()
        found, = self.final()
        self.assertEqual((found["target"], found["phase"]), (change["target"], "kept"))


class CreationTests(Computer):
    def setUp(self):
        super().setUp()
        self.accounts.clear()
        shutil.rmtree(self.var / "home/alice.homedir")

    def test_6_created_is_denied_only_when_homed_says_it_is_gone(self):
        with mock.patch.object(users.UserOperations, "provision_user_storage", side_effect=OSError()):
            with self.assertRaisesRegex(FakeDBusException, "was not created"):
                self.create()
            self.assertNotIn("alice", self.accounts)
            self.remove_answer = lambda: done(1, stderr="busy")
            with self.assertRaisesRegex(FakeDBusException, "could not be removed again"):
                self.create()
        self.assertIn("alice", self.accounts)
        self.assertEqual([change["phase"] for change in self.pending()], ["undoing"])
        self.remove_answer = None
        self.restart()
        self.assertNotIn("alice", self.accounts)
        self.assertEqual(self.pending(), [])

    def test_r3_name_and_uid_are_cleared_before_homed_is_asked(self):
        """No account ever exists that could reach an earlier one's data, not even for a moment."""
        self.fill()
        self.record("storage/accounts")
        seen = []
        real = self.command
        def command(args, **kwargs):
            if args[:2] == ["homectl", "create"]:
                seen.append((PowerCutTests.reach(self, "alice"), [c["phase"] for c in self.pending()]))
            return real(args, **kwargs)
        with mock.patch.object(users.UserOperations, "run", side_effect=command):
            self.create()
        self.assertEqual(seen, [([], ["cleared"])])

    def test_r3_a_uid_counts_as_free_only_on_a_clear_no(self):
        self.account("bob")
        self.enterContext(mock.patch.object(users, "HOMED_UIDS", [self.uid]))
        before = self.snapshot()
        with mock.patch.object(users.pwd, "getpwuid", side_effect=KeyError):  # NSS has lost homed
            with self.assertRaisesRegex(FakeDBusException, "no room"):
                self.create()
            with self.assertRaisesRegex(FakeDBusException, "already used"):
                self.ops.create("alice", {"password": "fixture", "uid": self.uid})
            self.answers = False
            with self.assertRaises((FakeDBusException, owner_identity.IdentityUnavailable)):
                self.create()
        self.assertEqual(self.snapshot(), before, "nothing of the account that has the UID was touched")

    def test_r3_an_account_somebody_used_is_never_taken_back(self):
        self.remove_answer = lambda: done(1, stderr="busy")
        with mock.patch.object(users.UserOperations, "provision_user_storage", side_effect=OSError()), \
                self.assertRaises(FakeDBusException):
            self.create()
        self.assertEqual([change["phase"] for change in self.pending()], ["undoing"])
        self.remove_answer = None
        self.sign_in_and_out()
        (self.var / "home/alice.homedir/novel").write_text("the new person's")
        made = self.fill()
        self.restart()
        self.assertEqual(self.pending(), [])
        self.assertEqual((self.var / "home/alice.homedir/novel").read_text(), "the new person's")
        self.assertTrue(all(entry.exists() for entry in made))

    def test_r5_a_late_removal_leaves_the_next_account_with_the_uid_alone(self):
        self.account("alice")
        self.fill()
        def slow():
            self.accounts.pop("alice")
            raise FakeDBusException("homectl timed out", name=TIMEOUT)
        self.remove_answer = slow
        with mock.patch.object(users.UserOperations, "settle", return_value=False), self.assertRaises(FakeDBusException):
            self.ops.remove("alice", {})
        self.remove_answer = None
        # Creation itself settles it first; here the next account came by another way.
        self.account("bob")
        folder = self.run / "appmage/cloud-drives" / str(self.uid) / "drive"
        folder.mkdir(parents=True)
        drive = self.record("storage/drives", ownerUid=self.uid + 1, assignmentMode="selected", assignedUids=[self.uid])
        self.restart()
        self.assertEqual(self.pending(), [])
        self.assertTrue(folder.exists(), "bob's drive folder")
        self.assertEqual(json.loads(drive.read_text())["assignedUids"], [self.uid], "bob's drive")

    def test_r5_creation_settles_every_open_change_of_the_uid_first(self):
        self.account("alice")
        def slow():
            self.accounts.pop("alice")
            raise FakeDBusException("homectl timed out", name=TIMEOUT)
        self.remove_answer = slow
        with self.assertRaises(FakeDBusException):
            self.ops.remove("alice", {})
        self.remove_answer = None
        self.assertEqual(len(self.pending()), 1)
        with mock.patch.object(users.os, "chown"):
            self.create("bob")
        self.assertEqual(self.pending(), [])
        self.assertEqual([change["username"] for change in self.final()], ["alice"])

    def test_6_the_name_is_cleared_before_homed_makes_the_account(self):
        self.fill()
        order = []
        real = self.command
        def command(args, **kwargs):
            if args[:2] == ["homectl", "create"]:
                order.append((self.var / "lib/appmage/containers/alice").exists())
                order.append((self.var / "lib/systemd/linger/alice").exists())
            return real(args, **kwargs)
        with mock.patch.object(users.UserOperations, "run", side_effect=command):
            self.create()
        self.assertEqual(order, [False, False])

    def test_7_a_leftover_of_another_uid_or_type_never_blocks_the_name(self):
        # Every fixture file belongs to the test's UID. The new account gets another one.
        new = self.uid + 1
        containers = self.var / "lib/appmage/containers/alice"
        containers.mkdir()
        (containers / "data").write_text("private")
        (self.var / f"lib/appmage/users/{new}").symlink_to(self.etc)
        (self.var / f"cache/appmage/users/{new}").write_text("a file")
        with mock.patch.object(users, "HOMED_UIDS", [new]), mock.patch.object(users.os, "chown"):
            self.create()
        self.assertEqual(self.accounts["alice"]["uid"], new)
        self.assertEqual(list(containers.iterdir()), [])
        self.assertFalse(os.path.lexists(self.var / f"lib/appmage/users/{new}"))
        self.assertFalse(os.path.lexists(self.var / f"cache/appmage/users/{new}"))
        self.assertEqual([change["phase"] for change in self.final()], ["kept"])

    def test_8_a_home_homed_does_not_know_goes_to_a_root_only_folder(self):
        home = self.var / "home/alice.homedir"
        home.mkdir(mode=0o755)
        (home / "diary").write_text("private")
        identity = self.var / "lib/systemd/home/alice.identity"
        identity.write_text("password hash")
        self.create()
        self.assertEqual(self.homes(), ["alice.homedir"])
        self.assertEqual(list(home.iterdir()), [])
        self.assertFalse(identity.exists())
        change, = self.final()
        kept = account_storage.retained(change["target"])
        self.assertEqual(len(kept), 2)
        self.assertTrue(all(stat.S_IMODE(path.parent.stat().st_mode) == 0o700 for path in kept))

    def test_8_homes_older_versions_renamed_in_place_are_collected_and_listed(self):
        for name in (".alice.homedir.stale-1", ".bob.homedir.stale-2"):
            (self.var / "home" / name).mkdir(mode=0o755)
            (self.var / "home" / name / "diary").write_text("private")
        (self.var / "lib/systemd/home/.alice.identity.stale-1").write_text("hash")
        self.restart()
        self.assertIn(["systemctl", "start", "--no-block", account_erase.UNIT], self.commands)
        account_erase.work()
        self.assertEqual(self.homes(), [])
        self.assertEqual(sorted(change["username"] for change in self.final()), ["alice", "alice", "bob"])
        self.assertEqual({change["phase"] for change in self.final()}, {"kept"}, "never erased by itself")
        self.assertFalse(account_storage.unlisted())

    def test_leftovers_from_before_there_were_records_are_listed_not_erased(self):
        vault = self.var / "lib/appmage/users/.retired"
        vault.mkdir(mode=0o700)
        target = "leftover-" + uuid.uuid4().hex
        (vault / target).mkdir()
        (vault / target / "mail").write_text("private")
        (vault / "unknown-folder").mkdir()
        account_erase.work()
        account_erase.work()
        change, = self.final()
        self.assertEqual((change["target"], change["phase"]), (target, "kept"))
        self.assertTrue((vault / target / "mail").exists() and (vault / "unknown-folder").exists())

    def test_the_first_person_and_the_second_keep_their_own(self):
        self.create()
        mine = self.var / f"lib/appmage/users/{self.uid}"
        mine.mkdir(mode=0o700)
        with mock.patch.object(users, "HOMED_UIDS", [self.uid, self.uid + 1]), mock.patch.object(users.os, "chown"):
            self.create("bob")
        self.assertTrue(mine.exists())
        self.assertEqual(self.homes(), ["alice.homedir", "bob.homedir"])


class ProcessTests(unittest.TestCase):
    def test_9_processes_are_ended_by_pidfd_and_only_with_these_ids(self):
        child = subprocess.Popen(["sleep", "600"])
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        ids = {child.pid: (70001,) * 4}
        with mock.patch.object(account_runtime.os, "geteuid", return_value=0), \
                mock.patch.object(account_runtime, "_uids", side_effect=lambda pid: ids.get(int(pid), ())
                                  if child.poll() is None else ()):
            account_runtime.stop_processes([(60001, 60002)], wait=1)
            self.assertIsNone(child.poll(), "another UID")
            account_runtime.stop_processes([(60001, 60002), (70000, 70010)], wait=10)
        self.assertEqual(child.wait(timeout=10), -9)

    def test_never_the_callers_own_or_a_system_user(self):
        with self.assertRaises(PermissionError):
            account_runtime.stop_processes([(0, 1)])
        with mock.patch.object(account_runtime.os, "geteuid", return_value=0), self.assertRaises(PermissionError):
            account_runtime.stop_processes([(60001, 60002), (999, 1005)])

    def test_the_subordinate_range_of_the_account_only(self):
        with tempfile.TemporaryDirectory() as etc, mock.patch.object(account_runtime, "ETC", pathlib.Path(etc)):
            (pathlib.Path(etc) / "subuid").write_text(
                "bob:131072:65536\nalice:196608:65536\n60001:300000:5\nalice:0:70000\nbroken\n")
            self.assertEqual(account_runtime.id_ranges(60001, "alice"),
                             [(60001, 60002), (196608, 262144), (300000, 300005)])


class EraseTreeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = pathlib.Path(temp.name)
        self.outside = self.root / "outside"
        self.outside.mkdir()
        (self.outside / "keep").write_text("keep")
        self.tree = self.root / "vault/tree"
        self.tree.mkdir(parents=True)
        self.vault = os.open(self.tree.parent, account_fs.DIRECTORY)
        self.addCleanup(os.close, self.vault)

    def test_links_are_removed_and_never_followed(self):
        (self.tree / "link").symlink_to(self.outside)
        os.link(self.outside / "keep", self.tree / "hard")
        os.mkfifo(self.tree / "pipe")
        account_erase.erase_tree(self.vault, "tree")
        self.assertFalse(self.tree.exists())
        self.assertEqual((self.outside / "keep").read_text(), "keep")
        (self.tree.parent / "top").symlink_to(self.outside)
        account_erase.erase_tree(self.vault, "top")
        self.assertTrue((self.outside / "keep").exists())
        account_erase.erase_tree(self.vault, "top")  # gone already

    def test_a_folder_swapped_for_a_link_is_not_followed(self):
        (self.tree / "a").mkdir()
        real = account_erase._open_directory
        def swap(name, parent):
            if name == "a":
                (self.tree / "a").rmdir()
                (self.tree / "a").symlink_to(self.outside)
            return real(name, parent)
        with mock.patch.object(account_erase, "_open_directory", swap), self.assertRaises(OSError):
            account_erase.erase_tree(self.vault, "tree")
        self.assertTrue((self.outside / "keep").exists())

    def test_depth_costs_no_descriptors_and_width_no_time(self):
        fd = os.open(self.tree, account_fs.DIRECTORY)
        for _ in range(1500):  # far longer than PATH_MAX
            os.mkdir("directory", dir_fd=fd)
            inner = os.open("directory", account_fs.DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = inner
        os.close(fd)
        for index in range(3000):
            (self.tree / f"wide{index}").mkdir()
        most, real = [0], account_erase._enter
        def enter(stack, *args):
            real(stack, *args)
            most[0] = max(most[0], len(stack))
        with mock.patch.object(account_erase, "_enter", enter):
            account_erase.erase_tree(self.vault, "tree")
        self.assertEqual(os.listdir(self.vault), [])
        self.assertLessEqual(most[0], account_erase.DEPTH)

    def test_r1_the_real_subvolume_call_reaches_the_kernel(self):
        """Python refuses a fixed buffer this long before the kernel sees it. The whole call, for real."""
        with self.assertRaises(OSError) as refused:
            account_erase._destroy_subvolume(self.vault, "no-such-subvolume")
        self.assertNotIsInstance(refused.exception, ValueError)
        self.assertIn(refused.exception.errno, (errno.ENOTTY, errno.ENOENT, errno.EPERM, errno.EINVAL, errno.ENOTDIR))

    def test_the_worker_reports_failure_and_keeps_the_record(self):
        self.addCleanup(os.umask, os.umask(0o022))
        with mock.patch.object(account_storage, "VAR", self.root), \
                mock.patch.object(account_storage, "RUN", self.root / "run"):
            vault = self.root / "home/.retired"
            vault.mkdir(parents=True, mode=0o700)
            vault.parent.chmod(0o755)
            change = account_journal.new("erasing", "alice", uid=1000, identity=uuid.uuid4(), erase=True)
            (vault / change["target"]).mkdir()
            account_journal.write(self.root, change)
            self.enterContext(mock.patch.object(account_erase, "ENABLED", True))
            with mock.patch.object(account_erase, "erase_tree", side_effect=OSError("I/O error")):
                self.assertEqual(account_erase.main(), 1)
            self.assertEqual(len(account_journal.final(self.root)), 1)
            self.assertEqual(account_erase.main(), 0)
            self.assertEqual(account_journal.final(self.root), [])


NAMESPACE = ["unshare", "--user", "--map-root-user", "--mount"]


@unittest.skipUnless(shutil.which("unshare") and subprocess.run([*NAMESPACE, "true"], capture_output=True).returncode == 0,
                     "needs a user namespace")
class MountTests(unittest.TestCase):
    """4: a person can mount a FUSE file system under a folder everybody can write to."""

    def inside(self, body):
        script = f"""
import os, pathlib, subprocess, sys, tempfile
sys.path[:0] = [{str(MODULES)!r}, {str(pathlib.Path(__file__).parent)!r}]
from dbus_isolation import fake_dbus_module
sys.modules["dbus"] = fake_dbus_module()
from appmage_dbus_server import account_erase, account_fs, account_journal, account_storage
root = pathlib.Path(tempfile.mkdtemp())
def mount(path, *options):
    subprocess.run(["mount", "-t", "tmpfs", *options, "tmpfs", str(path)], check=True)
mount(root, "-o", "mode=0755")
account_storage.VAR, account_storage.RUN = root, root / "run"
account_erase.ENABLED = True
os.umask(0o022)
places = root / "lib/appmage/machines/users"
places.mkdir(parents=True)
places.chmod(0o1777); places.parent.chmod(0o1777)
mine = places / "60001"
mine.mkdir(); (mine / "box").write_text("private")
change = account_journal.new("kept", "alice", uid=60001, leftover=True)
{body}
"""
        result = subprocess.run([*NAMESPACE, sys.executable, "-c", script], capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_4_a_mount_on_or_in_the_entry_is_detached_and_the_entry_moves(self):
        self.inside("""
mount(mine); (mine / "in").mkdir(); mount(mine / "in")
assert account_storage.isolate(change, uid=60001) == 1
assert not os.path.lexists(mine) and not account_fs.mounts_below(places)
kept, = account_storage.retained(change["target"])
assert (kept / "box").read_text() == "private"
""")

    def test_4_a_mount_on_the_vault_name_or_the_folder_itself_blocks_nothing(self):
        self.inside("""
(places / ".retired").mkdir(); mount(places / ".retired")
assert account_storage.isolate(change, uid=60001) == 1
assert not os.path.lexists(mine)
vault = places / ".retired"
assert vault.stat().st_mode & 0o777 == 0o700 and not account_fs.mounts_below(vault)
""")

    def test_b_hundreds_of_stacked_mounts_are_all_detached(self):
        for where in ("mine", 'mine / "in"', 'places / ".retired"'):
            with self.subTest(where=where):
                self.inside(f"""
at = {where}; at.mkdir(exist_ok=True)
for _ in range(120): mount(at)
assert account_storage.isolate(change, uid=60001) == 1
assert not os.path.lexists(mine) and not account_fs.mounts_below(places)
kept, = account_storage.retained(change["target"])
assert (kept / "box").read_text() == "private"
""")

    def test_b_a_mount_that_keeps_coming_back_or_never_goes_ends_at_the_limit(self):
        self.inside("""
import time
mount(mine)
real = account_fs._umount_at
def again(parent, name):
    real(parent, name); mount(mine)
account_fs.DETACH_SECONDS = 1
for umount, longest in ((again, 10), (lambda *_: account_fs._fail(), 1)):
    account_fs._umount_at = umount
    account_fs.ctypes.set_errno(22)
    began = time.monotonic()
    try:
        account_storage.isolate(change, uid=60001)
    except OSError:
        pass
    else:
        raise AssertionError("it must stop")
    assert time.monotonic() - began < longest, "it must end"
    assert os.path.lexists(mine)
""")

    def test_r2_a_folder_swapped_for_a_link_never_detaches_another_mount(self):
        """Another signed-in account swaps a folder on the way to its mount, at the worst moment."""
        for where in ("in", "on"):
            with self.subTest(where=where):
                self.inside(f"""
on_it = {where == "on"!r}
victim = root / "victim/home"; victim.mkdir(parents=True); mount(victim)
if on_it:
    mount(mine)
(mine / "a/home").mkdir(parents=True); mount(mine / "a/home")
held = os.open(mine, account_fs.DIRECTORY)   # what is moved away stays reachable for who had it open
real, swaps = account_fs.mounts_below, []
def listed(*args, **options):
    points = real(*args, **options)
    if any(point.endswith("a/home") for point in points) and not swaps:
        swaps.append(points)
        os.rename("a", "b", src_dir_fd=held, dst_dir_fd=held)
        os.symlink(root / "victim", "a", dir_fd=held)
    return points
account_fs.mounts_below = listed
assert account_storage.isolate(change, uid=60001) == 1
assert swaps, "the swap must have happened"
assert str(victim) in list(account_fs.mount_points()), "root detached somebody else's mount"
assert not os.path.lexists(mine)
kept, = account_storage.retained(change["target"])
assert not real(kept), "its own mounts are gone"
""")

    def test_r2_the_entry_moves_first_and_its_mounts_go_with_it(self):
        self.inside("""
(mine / "in").mkdir(); mount(mine / "in")
calls = []
for name in ("_umount_at",):
    def spy(parent, entry, real=getattr(account_fs, name)):
        calls.append(account_fs.path_of(parent, entry)); return real(parent, entry)
    setattr(account_fs, name, spy)
assert account_storage.isolate(change, uid=60001) == 1
assert calls and all("/.retired/" in call for call in calls), calls
""")

    def test_erase_never_enters_a_mount(self):
        self.inside("""
vault = root / "home/.retired"; vault.mkdir(parents=True, mode=0o700)
tree = vault / change["target"]; (tree / "mounted").mkdir(parents=True)
mount(tree / "mounted"); (tree / "mounted/keep").write_text("keep")
fd = os.open(vault, account_fs.DIRECTORY)
held = os.open(tree / "mounted", account_fs.DIRECTORY)
try:
    account_erase.erase_tree(fd, tree.name)
except OSError:
    pass
else:
    raise SystemExit("went through a mount")
assert os.listdir(held) == ["keep"]
account_erase.erase(change["target"])
assert not tree.exists() and os.listdir(held) == ["keep"]
""")


class LookupTests(unittest.TestCase):
    def test_only_homeds_own_no_means_gone(self):
        from contextlib import ExitStack
        fake = types.ModuleType("dbus")
        fake.exceptions = types.SimpleNamespace(DBusException=FakeDBusException)
        fake.UInt32 = int
        loop = types.ModuleType("dbus.mainloop")
        loop.NULL_MAIN_LOOP = None
        answer = mock.Mock()
        manager = types.SimpleNamespace(GetUserRecordByName=answer, GetUserRecordByUID=answer)
        fake.SystemBus = mock.Mock()
        fake.Interface = lambda *_: manager
        with ExitStack() as stack:
            stack.enter_context(mock.patch.dict(sys.modules, {"dbus": fake, "dbus.mainloop": loop}))
            answer.side_effect = FakeDBusException("", name="org.freedesktop.home1.NoSuchHome")
            self.assertIsNone(owner_identity.homed_record("alice"))
            fake.SystemBus.reset_mock()
            self.assertIsNone(owner_identity._homed_uuid(60001), "homed has no such UID: not an error")
            # Workers ask too: never over the connection Root1's main loop uses.
            fake.SystemBus.assert_called_once_with(private=True, mainloop=None)
            fake.SystemBus.return_value.close.assert_called_once()
            for name in ("org.freedesktop.DBus.Error.NoReply", "org.freedesktop.DBus.Error.ServiceUnknown", None):
                answer.side_effect = FakeDBusException("", name=name)
                with self.assertRaises(owner_identity.IdentityUnavailable):
                    owner_identity.homed_record("alice")
            answer.side_effect = None
            for raw in ("{}", "[]", "x", '{"userName":"bob"}'):
                answer.return_value = real_dbus.answer("org.freedesktop.home1.Manager", "GetUserRecordByName", raw, False, "/")
                with self.assertRaises(owner_identity.IdentityUnavailable):
                    owner_identity.homed_record("alice")


if __name__ == "__main__":
    unittest.main()
