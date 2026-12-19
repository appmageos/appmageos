"""Device content store. Internal storage worker only, never session RPC input.

Provider code supplies the authenticated account, private generation, trusted
release metadata and policy callbacks. No home path or user-supplied descriptor
is accepted. All blocking filesystem work belongs in the worker process.
"""
from contextlib import contextmanager, ExitStack, suppress
import ctypes
from dataclasses import dataclass
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import time
from uuid import UUID

ROOT = Path("/var/lib/appmage/app-content")
ROOT_UID = 0
_DIR = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
_FILE = os.O_NOFOLLOW | os.O_NONBLOCK | os.O_RDONLY
# <linux/btrfs.h>: commit the running transaction, then wait until it is on disk.
_BTRFS_START_SYNC = 0x80089418
_BTRFS_WAIT_SYNC = 0x40089416
# What open() reports for a file whose fs-verity data is missing or wrong.
_LOST_VERITY = frozenset((errno.EMSGSIZE, errno.EUCLEAN, errno.EINVAL, errno.ENODATA, errno.EIO))
# No lock here is ever waited for without a limit: a stuck holder must not freeze Root1.
# Opening an app waits on Root1's main loop, so it gives up much sooner than a worker.
LOCK_WAIT = 15
OPEN_WAIT = 3


class Busy(TimeoutError):
    """Somebody else kept the lock too long. Nothing was changed; try again."""


def _flock(fd, mode, wait=None):
    deadline = time.monotonic() + (LOCK_WAIT if wait is None else wait)
    while True:
        try:
            return fcntl.flock(fd, mode | fcntl.LOCK_NB)
        except BlockingIOError:
            if time.monotonic() >= deadline:
                raise Busy(errno.ETIMEDOUT, "Device app storage is in use") from None
            time.sleep(0.05)


@dataclass(frozen=True)
class Object:
    format: str
    sha256: str
    size: int

    def __post_init__(self):
        if (self.format not in ("erofs", "asset", "ostree", "oci")
                or not re.fullmatch("[0-9a-f]{64}", self.sha256)
                or type(self.size) is not int or self.size <= 0):
            raise ValueError("Invalid device object")


@dataclass(frozen=True)
class Binding:
    account: UUID
    installation: UUID
    generation: UUID

    def pin(self):
        ids = (self.account, self.installation, self.generation)
        if any(not isinstance(item, UUID) or not item.int for item in ids):
            raise ValueError("Expected persistent account and installation identities")
        return "pin-" + hashlib.sha256(b"".join(item.bytes for item in ids)).hexdigest()


def _require(approved):
    if approved is not True:
        raise PermissionError("Content unavailable")


@contextmanager
def _open(name, flags, parent=None, mode=0o400):
    fd = os.open(name, flags, mode, dir_fd=parent)
    try:
        info = os.fstat(fd)
        _require(info.st_uid == ROOT_UID and stat.S_IMODE(info.st_mode) == mode)
        if not flags & os.O_DIRECTORY:
            _require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        yield fd
    finally:
        os.close(fd)


def _mkdir(parent, name):
    try:
        os.mkdir(name, 0o700, dir_fd=parent)
    except FileExistsError:
        return
    os.fsync(parent)


class Damaged(OSError):
    """The stored payload cannot be opened any more: installing again replaces it."""


def unreadable(error):
    """True when the kernel refuses to open a file because its fs-verity data is
    missing or wrong (after a power cut, or on a failing drive)."""
    return isinstance(error, OSError) and error.errno in _LOST_VERITY


@contextmanager
def _payload(directory):
    with ExitStack() as handles:
        try:
            fd = handles.enter_context(_open("payload", _FILE, directory))
        except OSError as error:
            if unreadable(error):
                raise Damaged(error.errno, "Stored content is damaged") from error
            raise
        yield fd


def commit(fd):
    """Make an fs-verity file survive a power cut. Call once, before publishing it.

    Btrfs does not write verity data to its fsync log: after fsync alone, a power
    cut leaves a file that is marked as verity and can never be opened again. Only
    a transaction commit saves it. Not syncfs where avoidable: that also waits for
    every other program's unwritten data.
    """
    os.fsync(fd)
    number = bytearray(8)
    try:
        fcntl.ioctl(fd, _BTRFS_START_SYNC, number, True)
        fcntl.ioctl(fd, _BTRFS_WAIT_SYNC, bytes(number))
    except OSError as error:
        if error.errno not in (errno.ENOTTY, errno.EOPNOTSUPP):
            raise
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.syncfs(fd):
            raise OSError(ctypes.get_errno(), "syncfs") from None


@contextmanager
def _locked(obj, create=False, wait=None):
    """Pin one object directory. Never queue other downloads behind its lock."""
    deadline = time.monotonic() + (LOCK_WAIT if wait is None else wait)
    _require(os.geteuid() == ROOT_UID)
    shard, name = obj.sha256[:2], obj.format + "-sha256-" + obj.sha256
    with _open(ROOT, _DIR, mode=0o700) as root:
        if create:
            _mkdir(root, shard)
        with _open(shard, _DIR, root, 0o700) as guard:
            while True:
                if create:
                    _mkdir(guard, name)
                with ExitStack() as handles:
                    try:
                        directory = handles.enter_context(_open(name, _DIR, guard, 0o700))
                        _flock(directory, fcntl.LOCK_EX, deadline - time.monotonic())
                        current = os.stat(name, dir_fd=guard, follow_symlinks=False)
                    except FileNotFoundError:
                        if create:
                            continue
                        raise
                    if os.path.samestat(current, os.fstat(directory)):
                        yield directory, guard, name
                        return


def _publish(directory, obj, blocks, prepare, verify):
    # Only this worker can own staging in this shard. Recover an interrupted
    # write without ever publishing a partial object.
    try:
        os.unlink("pending", dir_fd=directory)
    except FileNotFoundError:
        pass
    try:
        with _open("pending", os.O_WRONLY | os.O_CREAT | os.O_EXCL, directory) as output:
            digest = hashlib.sha256()
            left = obj.size
            for block in blocks():
                if not isinstance(block, bytes) or not block or len(block) > left:
                    raise ValueError("Invalid payload length")
                left -= len(block)
                digest.update(block)
                view = memoryview(block)
                while view:
                    count = os.write(output, view)
                    if not count:
                        raise OSError("Short content write")
                    view = view[count:]
            if left or digest.hexdigest() != obj.sha256:
                raise ValueError("Content integrity check failed")
            os.fsync(output)
        with _open("pending", _FILE, directory) as fd:
            prepare(fd)
            _require(os.fstat(fd).st_size == obj.size and verify(fd, obj) is True)
            os.fsync(fd)
        os.rename("pending", "payload", src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        try:
            os.unlink("pending", dir_fd=directory)
        except FileNotFoundError:
            pass


def acquire(obj, binding, *, authorize, blocks, verify, prepare=lambda fd: None):
    """Reserve before committing private state. Reuse the same IDs on retry."""
    pin = binding.pin()
    _require(authorize(binding, obj))
    with _locked(obj, create=True) as (directory, _, _):
        _require(authorize(binding, obj))
        try:
            with _payload(directory) as fd:
                _require(os.fstat(fd).st_size == obj.size and verify(fd, obj) is True)
        except (FileNotFoundError, Damaged):
            # Verified bytes from this account replace a damaged copy in one
            # rename, which repairs it for every account that uses it.
            _publish(directory, obj, blocks, prepare, verify)
        _require(authorize(binding, obj))
        with _open(pin, _FILE | os.O_CREAT, directory) as marker:
            os.fsync(marker)
        os.fsync(directory)


@contextmanager
def lease(obj, binding, *, authorize, verify):
    """Borrow only the verified read descriptor, never a directory handle."""
    pin = binding.pin()
    _require(authorize(binding, obj))
    with _locked(obj, wait=OPEN_WAIT) as (directory, _, _):
        with _open(pin, _FILE, directory):
            _require(authorize(binding, obj))
        with _payload(directory) as fd:
            _flock(fd, fcntl.LOCK_SH, OPEN_WAIT)
            _require(os.fstat(fd).st_size == obj.size and verify(fd, obj) is True)
            borrowed = os.dup(fd)
    try:
        yield borrowed
    finally:
        os.close(borrowed)
        # A concurrent uninstall may have retired the final durable pin. The
        # next holder collects it when this one can't get the lock in time.
        with suppress(FileNotFoundError, Busy):
            with _locked(obj, wait=OPEN_WAIT) as location:
                _collect(*location)


def _collect(directory, guard, name):
    # Only the object lock holder can stage a payload. If a writer died
    # mid-stream, its partial file is never a pin or a launchable image.
    with suppress(FileNotFoundError):
        os.unlink("pending", dir_fd=directory)
        os.fsync(directory)
    # Unknown files, other pins and running apps prevent deletion.
    with os.scandir(directory) as entries:
        if any(entry.name != "payload" for entry in entries):
            return
    try:
        with _payload(directory) as fd:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            os.unlink("payload", dir_fd=directory)
    except Damaged:
        # Nobody can hold it open. It must never block an uninstall.
        os.unlink("payload", dir_fd=directory)
    except BlockingIOError:
        return
    except FileNotFoundError:
        pass
    os.fsync(directory)
    os.rmdir(name, dir_fd=guard)
    os.fsync(guard)


def _unpin(binding, location):
    directory, guard, name = location
    try:
        os.unlink(binding.pin(), dir_fd=directory)
        os.fsync(directory)
    except FileNotFoundError:
        pass
    _collect(directory, guard, name)


def release(obj, binding, *, authorize):
    """Retire only the authenticated generation after private state commits."""
    _require(authorize(binding, obj))
    try:
        with _locked(obj) as location:
            _require(authorize(binding, obj))
            _unpin(binding, location)
    except FileNotFoundError:
        pass


@dataclass(frozen=True)
class Grant:
    """Root-owned approval for one provider slot, separate from retention."""
    provider: str
    app_id: str
    slot: int
    binding: Binding
    obj: Object
    verification: str

    @staticmethod
    def key(provider, app_id, slot, account):
        if (provider not in ("store", "flatpak", "boxes") or not isinstance(app_id, str)
                or not app_id or len(app_id) > 256 or type(slot) is not int or slot < 1
                or not isinstance(account, UUID) or not account.int):
            raise ValueError("Invalid grant identity")
        identity = json.dumps([provider, app_id, slot, account.hex], separators=(",", ":"))
        return "grant-" + hashlib.sha256(identity.encode()).hexdigest()

    def name(self):
        return self.key(self.provider, self.app_id, self.slot, self.binding.account)

    def encode(self):
        return _encode(self.binding, self.obj, self.verification)


def _encode(binding, obj, verification):
    binding.pin()
    if not re.fullmatch("[0-9a-f]{64}", verification):
        raise ValueError("Invalid verification digest")
    return json.dumps([binding.installation.hex, binding.generation.hex,
                       obj.format, obj.sha256, obj.size, verification],
                      separators=(",", ":")).encode()


@contextmanager
def _account(account, *, create=False):
    _require(os.geteuid() == ROOT_UID and isinstance(account, UUID) and account.int != 0)
    name = "account-" + account.hex
    with _open(ROOT, _DIR, mode=0o700) as root:
        if create:
            _mkdir(root, name)
        with _open(name, _DIR, root, 0o700) as directory:
            yield directory


def _live(directory):
    # Pending can become confirmed between checks. Read in transition order.
    for name in ("retiring", "removed"):
        try:
            os.stat(name, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            continue
        raise PermissionError("Content unavailable")


def begin_retirement(account):
    """Fence grants before homed runs. A retry cannot cancel a prior fence."""
    with _account(account, create=True) as directory:
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            os.stat("removed", dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise PermissionError("Account already retired")
        try:
            with _open("retiring", _FILE | os.O_CREAT | os.O_EXCL, directory) as marker:
                os.fsync(marker)
        except FileExistsError:
            with _open("retiring", _FILE, directory) as marker:
                _require(os.fstat(marker).st_size == 0)
            return False
        os.fsync(directory)
        return True


def cancel_retirement(account):
    """Only after a definitive refusal for the same inactive identity."""
    with _account(account) as directory:
        _flock(directory, fcntl.LOCK_EX)
        os.unlink("retiring", dir_fd=directory)
        os.fsync(directory)


def _record(directory, name, account):
    with _open(name, _FILE, directory) as fd:
        raw = os.read(fd, 513)
        _require(len(raw) <= 512 and len(raw) == os.fstat(fd).st_size)
        installation, generation, fmt, digest, size, verification = json.loads(raw)
        binding = Binding(account, UUID(installation), UUID(generation))
        obj = Object(fmt, digest, size)
        _require(_encode(binding, obj, verification) == raw)
        return binding, obj, verification


def lookup(provider, app_id, slot, account):
    """No locks or catalogue scan. Only trusted workers may read grants."""
    name = Grant.key(provider, app_id, slot, account)
    with _account(account) as directory:
        result = Grant(provider, app_id, slot, *_record(directory, name, account))
        _live(directory)
        return result


def _withdraw(directory, name, account):
    # A durable intent is never launchable. Leave it in place until the
    # corresponding pin is gone, so a crash can be retried idempotently.
    binding, obj, _ = _record(directory, name, account)
    with ExitStack() as held:
        # Wait for the object before the first change: giving up here leaves
        # the app installed exactly as it was.
        try:
            location = held.enter_context(_locked(obj))
        except FileNotFoundError:
            location = None
        if name != "intent":
            os.rename(name, "intent", src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
        if location is not None:
            _unpin(binding, location)
    os.unlink("intent", dir_fd=directory)
    os.fsync(directory)


def _finish_intent(directory, account):
    with suppress(FileNotFoundError):
        os.unlink("pending", dir_fd=directory)
    try:
        os.stat("intent", dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        _withdraw(directory, "intent", account)


@contextmanager
def _writer(account, *, removing=False):
    """One durable intent per account. Readers never wait on the writer."""
    with _account(account, create=True) as directory:
        _flock(directory, fcntl.LOCK_EX)
        if removing:
            try:
                with _open("retiring", _FILE, directory) as marker:
                    _require(os.fstat(marker).st_size == 0)
            except FileNotFoundError:
                with _open("removed", _FILE | os.O_CREAT, directory) as marker:
                    _require(os.fstat(marker).st_size == 0)
                    os.fsync(marker)
            else:
                os.rename("retiring", "removed", src_dir_fd=directory, dst_dir_fd=directory)
            os.fsync(directory)
        else:
            _live(directory)
        _finish_intent(directory, account)
        yield directory


def publish(grant, *, authorize, blocks, verify, prepare=lambda fd: None):
    """Worker-only. Provider approval covers the complete signed generation."""
    name, data = grant.name(), grant.encode()
    account = grant.binding.account
    _require(authorize(grant))
    with _writer(account) as directory:
        _require(authorize(grant))
        try:
            existing = _record(directory, name, account)
        except FileNotFoundError:
            existing = None
        if existing is not None:
            _require(existing == (grant.binding, grant.obj, grant.verification))
        else:
            with _open("pending", os.O_WRONLY | os.O_CREAT | os.O_EXCL, directory) as fd:
                if os.write(fd, data) != len(data):
                    raise OSError("Short grant write")
                os.fsync(fd)
            os.rename("pending", "intent", src_dir_fd=directory, dst_dir_fd=directory)
            os.fsync(directory)
        try:
            acquire(grant.obj, grant.binding, authorize=lambda *_: authorize(grant),
                    blocks=blocks, verify=verify, prepare=prepare)
            if existing is not None:
                return
            _require(authorize(grant))
            os.rename("intent", name, src_dir_fd=directory, dst_dir_fd=directory)
        except Busy:
            # The object was never reached, so there is nothing to release.
            if existing is None:
                os.unlink("intent", dir_fd=directory)
                os.fsync(directory)
            raise
        except Exception:
            if existing is None:
                # The intent stays if this can't finish; the next change replays it.
                with suppress(Busy):
                    _withdraw(directory, "intent", account)
            raise
        os.fsync(directory)


def retire(grant, *, authorize):
    """Withdraw visibility before releasing only this generation's pin."""
    name = grant.name()
    account = grant.binding.account
    _require(authorize(grant))
    with _writer(account) as directory:
        _require(authorize(grant))
        try:
            existing = _record(directory, name, account)
        except FileNotFoundError:
            return
        _require(existing == (grant.binding, grant.obj, grant.verification))
        _withdraw(directory, name, account)


def retire_account(account):
    """Root-only, after confirmed homed removal. Never accept a session UUID."""
    with _writer(account, removing=True) as directory:
        _retire_grants(directory, account)


def _retire_grants(directory, account):
    for name in os.listdir(directory):
        if re.fullmatch("grant-[0-9a-f]{64}", name):
            _withdraw(directory, name, account)


def recover_accounts():
    """Replay root-owned intents only. Absence from homed is never consent."""
    failures = 0
    with _open(ROOT, _DIR, mode=0o700) as root, os.scandir(root) as entries:
        for entry in entries:
            if not re.fullmatch("account-[0-9a-f]{32}", entry.name):
                continue
            try:
                account = UUID(entry.name[8:])
                with _account(account) as directory:
                    try:
                        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        # The active writer replays its own interrupted intent.
                        continue
                    # Absence from homed cannot distinguish deletion from a
                    # disconnected home. Report an ambiguous outcome and keep
                    # every grant pinned until the account manager confirms removal.
                    try:
                        os.stat("retiring", dir_fd=directory, follow_symlinks=False)
                    except FileNotFoundError:
                        pass
                    else:
                        failures += 1
                        continue
                    _finish_intent(directory, account)
                    try:
                        with _open("removed", _FILE, directory) as marker:
                            _require(os.fstat(marker).st_size == 0)
                    except FileNotFoundError:
                        continue
                    _retire_grants(directory, account)
            except (OSError, ValueError, TypeError, AttributeError, RecursionError):
                # Keep damaged records isolated without starving other accounts.
                failures += 1
    return failures
