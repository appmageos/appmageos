"""Set an account's data aside behind root-only folders, and bring it back.

Account removal and creation use this (users.py). It never walks the contents of an account,
copies between file systems, or follows a link a person could have made. What may enter or leave
is decided by the caller's durable record (account_journal.py).
"""
from contextlib import ExitStack, contextmanager
import errno
import fcntl
import logging
import os
from pathlib import Path
import stat
import time
from uuid import uuid4

from . import account_fs, account_journal, account_runtime, owner_identity

LOG = logging.getLogger("appmage-dbus-server.account-storage")
VAR = Path("/var")
RUN = Path("/run")
RESERVED_GRAPHS = {"volumes", "volumes-nocow"}
LOCK_WAIT = 15

# Every place that is named after the account: (parent, name, whose).
# "person": the account made it, and only root can create names beside it.
# "root": root made it for the account.
# "shared": the parent is world-writable and sticky, so the account's own session makes
#   its entry, and anyone can make a wrong one. Whatever has the name is moved.
# "home": the home's backing folder or image, owned by nobody, root or the person.
# "folder": the empty folder homed mounts an open home on. Never detached, only moved.
# "file": a file root made for the account.
# Records that name their owner inside are owner_identity's. A new place belongs in one of
# the two lists and in user-home-persistence.md, "When an account is deleted".
# The home comes last: once it moved, homed calls it absent and nobody can open it.
PLACES = (
    ("lib/appmage/users", "{uid}", "person"),
    ("cache/appmage/users", "{uid}", "person"),
    ("lib/appmage/containers", "{username}", "person"),
    # Scanned copies are root-owned with a read ACL for the previous UID.
    ("lib/appmage/storage/box-recovery", "{uid}", "root"),
    ("lib/appmage/machines/users", "{uid}", "shared"),
    ("lib/appmage/cache/mesa", "{uid}", "shared"),
    # Says which AppMage identity this UID is. Trusted by its owner UID alone.
    ("lib/appmage/linked-logins", "{uid}.json", "shared"),
    # The 0.2 record kept by the identity upgrade. It holds a password hash.
    ("lib/systemd/home", "{username}.identity.pre-uuid", "file"),
    ("home", "{username}.homedir", "home"),
    ("home", "{username}.home", "home"),
    ("home", "{username}", "folder"),
)
# homed's own record, only when homed itself does not know the name any more.
UNREGISTERED = (("lib/systemd/home", "{username}.identity", "file"),)
# Two entries of one parent need two names in its vault.
SUFFIXES = {"{username}.home": ".image", "{username}": ".folder", "{username}.identity": ".identity"}
# Folders any account can write to. Whatever else the account left there goes too: a set-user-ID
# file would otherwise act for the next account with the UID.
SHARED = ("lib/appmage/machines", "lib/appmage/machines/users", "lib/appmage/cache/mesa", "lib/appmage/linked-logins")
# Where the login repair puts other accounts' entries it found under a UID's name.
FOREIGN = tuple(f"lib/appmage/{place}/.foreign" for place in ("machines/users", "cache/mesa", "linked-logins"))


class Busy(Exception):
    """Another account change is running."""


def _lock_file(stack, name, run=None):
    directory = (run or RUN) / "appmage/storage"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    root = account_fs.trusted(directory, private=True)
    stack.callback(os.close, root)
    fd = os.open(name, os.O_CREAT | os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, 0o600, dir_fd=root)
    stack.callback(os.close, fd)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1:
        raise PermissionError("Unsafe account lock")
    return fd


@contextmanager
def exclusive(name="accounts", *, wait=None):
    """One account change at a time. The lock is a file only root can open: a lock on a folder
    such as /var can be taken by anyone who can read it. Raises Busy after the deadline."""
    deadline = time.monotonic() + (LOCK_WAIT if wait is None else wait)
    with ExitStack() as stack:
        fd = _lock_file(stack, f"{name}.lock")
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise Busy("Another account change is running") from None
                time.sleep(0.05)
        yield


@contextmanager
def account_use(uid, *, retiring=False, run=None):
    """Pin the UID during backup reads and final recovery publication."""
    if type(uid) is not int or not 1000 <= uid < 65534:
        raise ValueError("Invalid backup account")
    with ExitStack() as stack:
        fd = _lock_file(stack, f"account-{uid}.lock", run)
        operation = fcntl.LOCK_EX if retiring else fcntl.LOCK_SH
        fcntl.flock(fd, operation | fcntl.LOCK_NB)
        yield fd


def idle(uid):
    for path in (RUN / "user" / str(uid), RUN / "appmage/sessions" / str(uid)):
        try:
            path.lstat()
        except FileNotFoundError:
            continue
        raise PermissionError("The account still has a runtime directory")


def _parent(stack, relative, sticky):
    """The pinned parent folder of a place, or None when it does not exist yet."""
    fd = account_fs.trusted(VAR)
    stack.callback(os.close, fd)
    for part in relative.split("/"):
        holder, loose = fd, os.fstat(fd).st_mode & stat.S_ISVTX
        try:
            if not loose:
                fd = account_fs.trusted(part, holder, sticky=sticky)
                stack.callback(os.close, fd)
                continue
            fd = account_fs.open_detached(part, holder, account_fs.DIRECTORY)
            stack.callback(os.close, fd)
            account_fs.require_trusted(fd, sticky=sticky)
        except FileNotFoundError:
            return None
        except OSError:
            if not loose:
                raise
            # Somebody made this name before the system did. It is not ours, so nothing of
            # the account is in it, and it must not stop the change.
            account_fs.move(holder, part, holder, f".untrusted-{uuid4().hex}")
            return None
    return fd


def _vault(stack, parent, shared):
    until = time.monotonic() + account_fs.DETACH_SECONDS
    for _ in range(account_fs.ATTEMPTS):
        try:
            os.mkdir(".retired", mode=0o700, dir_fd=parent)
            os.fsync(parent)
        except FileExistsError:
            pass
        try:
            fd = account_fs.open_detached(".retired", parent, account_fs.DIRECTORY, until)
            stack.callback(os.close, fd)
            account_fs.require_trusted(fd, private=True)
            return fd
        except OSError:
            if not shared or time.monotonic() >= until:
                raise
            # Another account took the name first. It must not be able to stop a
            # removal, or to own the folder private data is moved into.
            account_fs.move(parent, ".retired", parent, f".untrusted-{uuid4().hex}", until=until)
    raise PermissionError("Unsafe account storage parent")


def _check(parent, name, uid, whose):
    """Removal only: something unexpected under the name stops it before anything moved.

    Creation moves whatever has the name: the parent is root's, and a leftover can belong to
    any earlier UID."""
    fd = account_fs.open_detached(name, parent) if whose != "folder" else account_fs.open_entry(name, parent)
    try:
        info = os.fstat(fd)
    finally:
        os.close(fd)
    directory = stat.S_ISDIR(info.st_mode)
    good = {"shared": True,
            "person": directory and info.st_uid == uid,
            "root": directory and info.st_uid == os.geteuid(),
            "home": directory or stat.S_ISREG(info.st_mode),
            "folder": directory,
            "file": stat.S_ISREG(info.st_mode)}[whose]
    if not good:
        raise PermissionError("Account storage has unexpected type or owner")


def _places(uid, username, unregistered=False):
    values = {"uid": uid, "username": username}
    for relative, name, whose in PLACES + (UNREGISTERED if unregistered else ()):
        field = "uid" if "{uid}" in name else "username"
        if values[field] is not None:
            yield relative, name.format(**values), whose, SUFFIXES.get(name, "")


def _entries(stack, record, uid, username, *, strict, unregistered=False):
    if username in RESERVED_GRAPHS:
        raise PermissionError("Reserved volume directory")
    entries = []
    for relative, name, whose, suffix in _places(uid, username, unregistered):
        parent = _parent(stack, relative, whose == "shared")
        if parent is None:
            continue
        try:
            if strict:
                _check(parent, name, uid, whose)
            else:
                os.close(account_fs.open_entry(name, parent))
        except FileNotFoundError:
            continue
        except OSError as error:
            if error.errno != errno.EXDEV:
                raise  # a mount on the name is detached by the move
        entries.append((relative, parent, name, _vault(stack, parent, whose == "shared"),
                        record["target"] + suffix, whose))
    return entries


def _owned(parent, name, ranges):
    def ours(owner):
        return owner is not None and any(start <= owner < end for start, end in ranges)
    try:
        fd = account_fs.open_entry(name, parent)
    except OSError as error:
        if error.errno != errno.EXDEV:
            return False
        return ours(account_fs.fuse_owner(account_fs.path_of(parent, name)))
    try:
        return ours(os.fstat(fd).st_uid)
    finally:
        os.close(fd)


def _sweep(stack, record, uid, named):
    """What else the account owns in the folders everybody can write to. A file of its Boxes
    belongs to one of its subordinate IDs."""
    if uid is None or uid == os.geteuid():
        return []
    ranges = account_runtime.id_ranges(uid, record["username"])
    found = []
    for relative in (*SHARED, *FOREIGN):
        parent = _parent(stack, relative, True)
        if parent is None:
            continue
        holder = _parent(stack, relative.removesuffix("/.foreign"), True)
        for name in sorted(os.listdir(parent)):
            if name == ".retired" or (relative, name) in named or not _owned(parent, name, ranges):
                continue
            vault = _vault(stack, holder, True)
            found.append((relative, parent, name, vault, f"{record['target']}.{uuid4().hex[:12]}", "shared"))
    return found


def _move(entry):
    _, parent, name, vault, kept, whose = entry
    try:
        return account_fs.move(parent, name, vault, kept, detachable=whose != "folder")
    except FileExistsError:
        # A repeated isolation found the name again. Both stay, side by side.
        return account_fs.move(parent, name, vault, f"{kept}.{uuid4().hex[:12]}", detachable=whose != "folder")


def check(uid, username):
    """Everything isolate() would refuse, before the first change."""
    with ExitStack() as stack:
        _entries(stack, {"target": "check"}, uid, username, strict=True)


def isolate(record, *, uid=None, username=None, strict=False, unregistered=False, save=None):
    """Move everything named after the UID and the name into this record's vault folders.
    Returns the number of entries moved. Safe to repeat."""
    with ExitStack() as stack:
        entries = _entries(stack, record, uid, username, strict=strict, unregistered=unregistered)
        swept = _sweep(stack, record, uid, {(entry[0], entry[2]) for entry in entries})
        if swept:
            # Their original names are only here, so this is saved before they move.
            record.setdefault("swept", []).extend([entry[0], entry[2], entry[4]] for entry in swept)
            if save:
                save(record)
        homes = [entry for entry in entries if entry[0] == "home"]
        moved = sum(_move(entry) for entry in [*swept, *(entry for entry in entries if entry[0] != "home")])
        # Job history, decisions, storage accounts and policies are keyed by UID. A later account
        # with the same UID starts empty.
        if uid is not None:
            moved += len(owner_identity.retire_records(uid, record["target"], root=VAR / "lib/appmage", strict=strict))
        return moved + sum(_move(entry) for entry in homes)


def restore(record):
    """Put everything of an account that still exists back, the home first. Never overwrites.
    Returns the number of entries that could not go back; they stay in the vaults."""
    target, left = record["target"], 0
    places = [(relative, name, target + suffix, whose)
              for relative, name, whose, suffix in _places(record["uid"], record["username"])]
    places.sort(key=lambda place: place[0] != "home")
    places += [(relative, name, kept, "shared") for relative, name, kept in record.get("swept", [])]
    with ExitStack() as stack:
        for relative, name, kept, whose in places:
            holder = _parent(stack, relative.removesuffix("/.foreign"), whose == "shared")
            parent = _parent(stack, relative, whose == "shared")
            if parent is None or holder is None:
                continue
            try:
                vault = account_fs.trusted(".retired", holder, private=True)
            except FileNotFoundError:
                continue
            stack.callback(os.close, vault)
            try:
                account_fs.move(vault, kept, parent, name)
            except FileExistsError:
                LOG.error("Account state was created again during removal; the earlier one is kept, root only")
                left += 1
    return left + owner_identity.restore_retired(record["uid"], target, root=VAR / "lib/appmage")


def vaults():
    """Every folder that can hold set-aside data."""
    bases = {VAR / relative / ".retired" for relative, _, _ in PLACES + UNREGISTERED}
    bases |= {VAR / relative / ".retired" for relative in SHARED}
    return sorted(bases | set(owner_identity._vault_bases(VAR / "lib/appmage")))


def retained(target):
    """Every folder and file kept under this transaction name."""
    found = []
    for base in vaults():
        try:
            names = os.listdir(base)
        except (FileNotFoundError, NotADirectoryError):
            continue
        found += [base / name for name in names if name.split(".")[0] == target]
    return sorted(found)


def forget_linger(username):
    # An empty marker by name: it would start a session for a new account at boot.
    try:
        (VAR / "lib/systemd/linger" / username).unlink(missing_ok=True)
    except OSError:
        LOG.warning("Could not remove the linger marker of a removed account")


def _stale(stack):
    """Homes and records that older versions renamed beside the live ones: /home itself is
    readable, so the next account with the UID could read them."""
    for relative, ending in (("home", ".homedir.stale-"), ("home", ".home.stale-"),
                             ("lib/systemd/home", ".identity.stale-")):
        parent = _parent(stack, relative, False)
        for name in sorted(os.listdir(parent)) if parent is not None else ():
            if name.startswith(".") and ending in name:
                yield parent, name, name[1:name.index(ending)]


def _set_aside():
    """{target: newest change in milliseconds} of everything in the vaults."""
    found = {}
    for base in vaults():
        try:
            names = os.listdir(base)
        except (FileNotFoundError, NotADirectoryError):
            continue
        for name in names:
            target = name.split(".")[0]
            if account_journal.TARGET.fullmatch(target):
                found[target] = max(found.get(target, 0), int(os.lstat(base / name).st_ctime * 1000))
    return found


def unlisted():
    """Whether adopt() has anything to do."""
    with ExitStack() as stack:
        return bool(set(_set_aside()) - account_journal.targets(VAR)) or any(_stale(stack))


def adopt():
    """[(target, username or "", milliseconds)] of set-aside data that no record names: from
    accounts removed before there were records, or after a record was lost."""
    names = {}
    with ExitStack() as stack:
        for parent, name, username in list(_stale(stack)):
            target = f"leftover-{uuid4().hex}"
            if account_fs.move(parent, name, _vault(stack, parent, False), target):
                names[target] = username
    known = account_journal.targets(VAR)
    return [(target, names.get(target, ""), changed)
            for target, changed in sorted(_set_aside().items()) if target not in known]
