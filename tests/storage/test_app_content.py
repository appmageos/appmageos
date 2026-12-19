"""One machine store, no home paths or session-provided file names."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
import errno
import fcntl
import hashlib
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
from appmage_storage_server import app_content as store


class DeviceContent(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(store, "ROOT", self.root))
        self.enterContext(patch.object(store, "ROOT_UID", os.geteuid()))
        self.a, self.b = (store.Binding(uuid4(), uuid4(), uuid4()) for _ in range(2))
        self.data = b"verified asset" * 1024
        self.obj = store.Object("asset", hashlib.sha256(self.data).hexdigest(), len(self.data))
        self.allowed = {self.a, self.b}
        self.calls = 0

    def allowed_now(self, binding, obj):
        return binding in self.allowed

    def blocks(self):
        self.calls += 1
        yield self.data[:20]
        yield self.data[20:]

    def verify(self, fd, obj):
        return hashlib.sha256(os.pread(fd, obj.size, 0)).hexdigest() == obj.sha256

    def acquire(self, owner, **options):
        args = dict(authorize=self.allowed_now, verify=self.verify, blocks=self.blocks)
        store.acquire(self.obj, owner, **{**args, **options})

    def lease(self, owner):
        return store.lease(self.obj, owner, authorize=self.allowed_now, verify=self.verify)

    def release(self, owner):
        store.release(self.obj, owner, authorize=self.allowed_now)

    def tree(self):
        return {str(p.relative_to(self.root)): p.read_bytes() if p.is_file() else None for p in self.root.rglob("*")}

    def gives_up(self, path, call):
        """Hold the lock as a stuck process would. The call must return in time and change nothing."""
        held = os.open(path, os.O_RDONLY)
        fcntl.flock(held, fcntl.LOCK_EX)
        before, outcome = self.tree(), []

        def run():
            try:
                outcome.append(call())
            except BaseException as error:  # noqa: BLE001 - checked below
                outcome.append(error)
        worker = threading.Thread(target=run, daemon=True)
        try:
            worker.start()
            worker.join(5)
            self.assertFalse(worker.is_alive(), "waited for the lock without a limit")
            self.assertIsInstance(outcome[0], store.Busy)
            self.assertEqual(self.tree(), before)
        finally:
            os.close(held)
            worker.join(5)

    def test_a_stuck_lock_never_holds_anyone_and_changes_nothing(self):
        for limit in ("LOCK_WAIT", "OPEN_WAIT"):
            if hasattr(store, limit):
                self.enterContext(patch.object(store, limit, 0.2))
        grant = store.Grant("store", "org.example.App", 1, self.a, self.obj, "a" * 64)
        other = replace(grant, app_id="org.example.Other", binding=replace(self.a, installation=uuid4()))
        yes = dict(authorize=lambda *_: True)

        def publish(item):
            store.publish(item, blocks=self.blocks, verify=self.verify, **yes)

        def opened():
            with store.lease(self.obj, self.a, verify=self.verify, **yes):
                self.fail()
        publish(grant)
        account = self.root / f"account-{self.a.account.hex}"
        payload = next(self.root.rglob("payload"))
        for what, path, call in (
            ("install, account", account, lambda: publish(other)),
            ("uninstall, account", account, lambda: store.retire(grant, **yes)),
            ("account removed", account, lambda: store.retire_account(self.a.account)),
            ("account kept", account, lambda: store.cancel_retirement(self.a.account)),
            ("install, object", payload.parent, lambda: publish(other)),
            ("uninstall, object", payload.parent, lambda: store.retire(grant, **yes)),
            ("open, object", payload.parent, opened),
            ("open, payload", payload, opened),
        ):
            with self.subTest(what):
                self.gives_up(path, call)
        # Nothing was lost: the app opens, and every change works once the holder is gone.
        with store.lease(self.obj, self.a, verify=self.verify, **yes):
            pass
        publish(other)
        store.retire(other, **yes)
        store.retire(grant, **yes)
        self.assertFalse(list(self.root.rglob("payload")))

    def test_simultaneous_users_retry_and_last_lease(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(self.acquire, [self.a, self.b] * 4))
        self.assertEqual(self.calls, 1)
        self.assertEqual(len(list(self.root.rglob("pin-*"))), 2)
        with self.lease(self.a) as a, self.lease(self.b) as b:
            self.assertTrue(os.path.samestat(os.fstat(a), os.fstat(b)))
            self.assertEqual(os.fstat(a).st_mode & 0o777, 0o400)
            with self.assertRaises(OSError):
                os.write(a, b"change")
            self.release(self.a)
            self.release(self.a)
            with self.assertRaises(FileNotFoundError), self.lease(self.a):
                self.fail()
            self.release(self.b)
            self.assertEqual(len(list(self.root.rglob("payload"))), 1)
            self.assertEqual(os.read(b, len(self.data)), self.data)
        self.assertFalse(list(self.root.rglob("payload")))

    def test_update_and_rollback_keep_independent_generations(self):
        self.acquire(self.a)
        self.acquire(self.b)
        new = replace(self.a, generation=uuid4())
        self.allowed.add(new)
        updated = self.data + b"2"
        obj = replace(self.obj, size=len(updated), sha256=hashlib.sha256(updated).hexdigest())
        store.acquire(obj, new, authorize=self.allowed_now, blocks=lambda: [updated], verify=self.verify)
        with store.lease(obj, new, authorize=self.allowed_now, verify=self.verify) as fd:
            self.assertEqual(os.read(fd, obj.size), updated)
        store.release(obj, new, authorize=self.allowed_now)
        with self.lease(self.a) as a, self.lease(self.b) as b:
            self.assertEqual(os.read(a, self.obj.size), self.data)
            self.assertEqual(os.read(b, self.obj.size), self.data)

    def test_no_authority_from_digest_or_other_installation(self):
        self.acquire(self.a)
        with self.assertRaises(FileNotFoundError), self.lease(self.b):
            self.fail()
        self.allowed.remove(self.b)
        for operation in (self.acquire, self.release):
            with self.assertRaises(PermissionError):
                operation(self.b)
        self.allowed.clear()
        with self.assertRaises(PermissionError), self.lease(self.a):
            self.fail()
        self.assertEqual(len(list(self.root.rglob("pin-*"))), 1)

    def test_failed_verification_and_interrupted_write(self):
        def interrupted():
            yield self.data[:10]
            raise InterruptedError()
        for source in (interrupted, lambda: [b"x" * self.obj.size], lambda: [self.data + b"!"]):
            with self.assertRaises((InterruptedError, ValueError)):
                self.acquire(self.a, blocks=source)
        with self.assertRaises(PermissionError):
            self.acquire(self.a, verify=lambda *_: False)
        self.assertFalse(list(self.root.rglob("pending")))
        self.assertFalse(list(self.root.rglob("payload")))
        self.acquire(self.a)
        with self.assertRaises(PermissionError):
            self.acquire(self.b, verify=lambda *_: False)
        self.assertEqual(self.calls, 2)
        self.assertEqual(len(list(self.root.rglob("pin-*"))), 1)

    def lose_verity(self):
        """The payload on disk now refuses to open, as after a power cut (measured on Btrfs)."""
        lost = {path.stat().st_ino for path in self.root.rglob("payload")}
        real = os.open

        def refusing(path, flags, mode=0o777, *, dir_fd=None):
            if path == "payload" and os.stat(path, dir_fd=dir_fd).st_ino in lost:
                raise OSError(errno.EMSGSIZE, "Message too long")
            return real(path, flags, mode, dir_fd=dir_fd)
        self.enterContext(patch.object(store.os, "open", refusing))

    def test_damaged_payload_is_reported_and_repaired_for_everyone(self):
        self.acquire(self.a)
        self.acquire(self.b)
        self.lose_verity()
        with self.assertRaises(store.Damaged), self.lease(self.b):
            pass
        self.acquire(self.a)
        self.assertEqual(self.calls, 2)
        for owner in (self.a, self.b):
            with self.lease(owner) as fd:
                self.assertEqual(os.pread(fd, self.obj.size, 0), self.data)

    def test_damaged_payload_never_blocks_uninstall(self):
        self.acquire(self.a)
        self.acquire(self.b)
        self.lose_verity()
        self.release(self.a)
        self.assertTrue(list(self.root.rglob("payload")))
        self.release(self.b)
        self.assertFalse(list(self.root.rglob("payload")))

    def test_commit_falls_back_and_reports_failure(self):
        path = self.root / "file"
        path.write_bytes(b"x")
        fd = os.open(path, os.O_RDONLY)
        self.addCleanup(os.close, fd)
        store.commit(fd)
        with patch.object(store.fcntl, "ioctl", side_effect=OSError(errno.EIO, "gone")), self.assertRaises(OSError):
            store.commit(fd)

    def test_access_mode_and_symlink_refusals(self):
        self.root.chmod(0o755)
        with self.assertRaises(PermissionError):
            self.acquire(self.a)
        self.root.chmod(0o700)
        (self.root / self.obj.sha256[:2]).symlink_to(self.root)
        with self.assertRaises(OSError):
            self.acquire(self.a)
        self.assertEqual(self.calls, 0)
        with self.assertRaises(ValueError):
            replace(self.obj, format="../private")

    def test_grants_survive_reopen_and_are_separate_from_retention(self):
        first = store.Grant("store", "local.me.Water", 1, self.a, self.obj, "aa"*32)
        second = replace(first, binding=self.b)
        def publish(grant):
            store.publish(grant, authorize=lambda item: item.binding in self.allowed,
                          blocks=self.blocks, verify=self.verify)
        def lookup(grant):
            return store.lookup(grant.provider, grant.app_id, grant.slot, grant.binding.account)
        self.acquire(self.b)
        with self.assertRaises(FileNotFoundError):
            lookup(second)
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(publish, [first, second] * 4))
        self.assertEqual(self.calls, 1)
        self.assertEqual(lookup(first), first)
        self.assertEqual(lookup(second), second)
        stale = replace(first, binding=replace(self.a, generation=uuid4()))
        with self.assertRaises(PermissionError):
            store.retire(stale, authorize=lambda _: True)
        self.allowed.add(stale.binding)
        with self.assertRaises(PermissionError):
            publish(stale)
        self.assertEqual(len(list(self.root.rglob("pin-*"))), 2)
        self.allowed.remove(self.a)
        with self.assertRaises(PermissionError):
            publish(first)
        store.retire(first, authorize=lambda item: item == first)
        with self.assertRaises(FileNotFoundError):
            lookup(first)
        self.assertEqual(lookup(second), second)
        self.assertEqual(len(list(self.root.rglob("payload"))), 1)
        store.retire(second, authorize=lambda item: item == second)
        self.assertFalse(list(self.root.rglob("payload")))

    def publish(self, grant):
        store.publish(grant, authorize=lambda _: True, blocks=self.blocks, verify=self.verify)

    def test_removed_account_with_multiple_slots_other_user_and_open_lease(self):
        first = store.Grant("store", "example.app", 1, self.a, self.obj, "aa"*32)
        other = replace(first, binding=self.b)
        rollback = replace(first, slot=2, binding=replace(self.a, generation=uuid4()))
        for grant in (first, rollback, other):
            self.publish(grant)
        self.assertEqual(self.calls, 1)
        store.retire_account(self.a.account)
        store.retire_account(self.a.account)
        for grant in (first, rollback):
            with self.assertRaises(FileNotFoundError):
                store.lookup("store", "example.app", grant.slot, self.a.account)
            with self.assertRaises(PermissionError):
                self.publish(grant)
        self.assertEqual(len(list(self.root.rglob("pin-*"))), 1)
        self.assertEqual(store.lookup("store", "example.app", 1, self.b.account), other)
        with self.lease(self.b) as fd:
            store.retire_account(self.b.account)
            self.assertEqual(os.read(fd, len(self.data)), self.data)
        self.assertFalse(list(self.root.rglob("payload")))

    def test_unpublished_pin_recovered_after_interrupted_publication(self):
        grant = store.Grant("store", "example.app", 1, self.a, self.obj, "aa"*32)
        acquire = store.acquire

        def interrupted(*args, **kwargs):
            acquire(*args, **kwargs)
            raise SystemExit()

        with patch.object(store, "acquire", interrupted), self.assertRaises(SystemExit):
            self.publish(grant)
        self.assertEqual(len(list(self.root.rglob("pin-*"))), 1)
        with self.assertRaises(FileNotFoundError):
            store.lookup("store", "example.app", 1, self.a.account)
        replacement = replace(grant, binding=replace(self.a, generation=uuid4()))
        self.publish(replacement)
        self.assertEqual(len(list(self.root.rglob("pin-*"))), 1)
        self.assertEqual(store.lookup("store", "example.app", 1, self.a.account), replacement)
        store.retire_account(self.a.account)
        self.assertFalse(list(self.root.rglob("payload")))

    def test_interrupted_withdrawal_denies_remaining_slots_before_cleanup(self):
        grant = store.Grant("store", "example.app", 1, self.a, self.obj, "aa"*32)
        self.publish(grant)
        self.publish(replace(grant, slot=2, binding=replace(self.a, generation=uuid4())))
        with patch.object(store, "_unpin", side_effect=OSError()), self.assertRaises(OSError):
            store.retire_account(self.a.account)
        for slot in (1, 2):
            with self.assertRaises((FileNotFoundError, PermissionError)):
                store.lookup("store", "example.app", slot, self.a.account)
        store.retire_account(self.a.account)
        self.assertFalse(list(self.root.rglob("payload")))
        self.assertFalse(list(self.root.rglob("intent")))

    def test_pending_removal_preserves_grants_but_blocks_reads_and_writes(self):
        first = store.Grant("store", "example.app", 1, self.a, self.obj, "aa"*32)
        other = replace(first, binding=self.b)
        self.publish(first)
        self.publish(other)
        self.assertTrue(store.begin_retirement(self.a.account))
        self.assertFalse(store.begin_retirement(self.a.account))
        for _ in range(2):
            self.assertEqual(store.recover_accounts(), 1)
            self.assertEqual(len(list(self.root.rglob("pin-*"))), 2)
            self.assertEqual(store.lookup("store", "example.app", 1, self.b.account), other)
            with self.assertRaises(PermissionError):
                store.lookup("store", "example.app", 1, self.a.account)
            with self.assertRaises(PermissionError):
                self.publish(first)
        store.cancel_retirement(self.a.account)
        self.assertEqual(store.lookup("store", "example.app", 1, self.a.account), first)
        self.assertTrue(store.begin_retirement(self.a.account))
        store.retire_account(self.a.account)
        self.assertEqual(store.recover_accounts(), 0)
        self.assertEqual(len(list(self.root.rglob("pin-*"))), 1)
        with self.assertRaises(PermissionError):
            store.begin_retirement(self.a.account)

    def test_startup_replays_confirmed_removal_and_preserves_live_account(self):
        grant = store.Grant("store", "example.app", 1, self.a, self.obj, "aa"*32)
        other = replace(grant, binding=self.b)
        for item in (grant, other, replace(grant, slot=2, binding=replace(self.a, generation=uuid4()))):
            self.publish(item)
        with patch.object(store, "_unpin", side_effect=OSError()), self.assertRaises(OSError):
            store.retire_account(self.a.account)
        with self.lease(self.b) as opened:
            for _ in range(2):
                self.assertEqual(store.recover_accounts(), 0)
                self.assertEqual(store.lookup("store", "example.app", 1, self.b.account), other)
                self.assertEqual([p.name for p in self.root.rglob("pin-*")], [self.b.pin()])
                self.assertTrue(self.verify(opened, self.obj))
        with self.assertRaises(PermissionError):
            self.publish(grant)
        store.retire_account(self.b.account)
        self.assertFalse(list(self.root.rglob("payload")))

    def test_startup_cleans_interrupted_stream_without_another_install(self):
        grant = store.Grant("store", "example.app", 1, self.a, self.obj, "aa"*32)
        def interrupted():
            yield self.data[:10]
            os._exit(27)
        child = os.fork()
        if not child:
            try:
                store.publish(grant, authorize=lambda _: True, blocks=interrupted, verify=self.verify)
            finally:
                os._exit(1)
        self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]), 27)
        self.assertEqual(len(list(self.root.rglob("pending"))), 1)
        self.assertEqual(store.recover_accounts(), 0)
        self.assertFalse(list(self.root.rglob("pending")))
        self.assertFalse(list(self.root.rglob("intent")))
        self.publish(grant)

    def test_recovery_skips_live_writer_and_rejects_invalid_removal_marker(self):
        grant = store.Grant("store", "example.app", 1, self.a, self.obj, "aa"*32)
        self.publish(grant)
        directory = self.root / ("account-" + self.a.account.hex)
        marker = directory / "removed"
        with store._writer(self.a.account):
            marker.symlink_to(directory / grant.name())
            self.assertEqual(store.recover_accounts(), 0)
        self.assertEqual(store.recover_accounts(), 1)
        marker.unlink()
        self.assertEqual(store.lookup("store", "example.app", 1, self.a.account), grant)

    def test_removal_serializes_with_inflight_publisher(self):
        from threading import Event
        started, resume = Event(), Event()
        grant = store.Grant("store", "example.app", 1, self.a, self.obj, "aa"*32)

        def source():
            started.set()
            self.assertTrue(resume.wait(5))
            yield self.data

        with ThreadPoolExecutor(max_workers=2) as pool:
            publishing = pool.submit(store.publish, grant, authorize=lambda _: True,
                                     blocks=source, verify=self.verify)
            self.assertTrue(started.wait(5))
            retiring = pool.submit(store.retire_account, self.a.account)
            resume.set()
            publishing.result(timeout=5)
            retiring.result(timeout=5)
        self.assertFalse(list(self.root.rglob("payload")))
        with self.assertRaises(PermissionError):
            self.publish(grant)
