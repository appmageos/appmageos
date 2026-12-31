"""Bind root-owned per-user records to the account, not only its numeric UID.

A numeric UID can be reused after an account is removed. Root1 and the storage
and security daemons keep job history, decisions, storage accounts and
policies as root-owned records under /var/lib/appmage. Each record carries the
owner's `ownerUid` and, since 0.3, the persistent homed `ownerUuid`. A record
is only the caller's when both match.

Records written before the UUID existed have no `ownerUuid`. They belong to the
UID only while the current account also has no UUID (a 0.2 account before the
upgrade step). The upgrade step that gives such an account its UUID stamps its
existing records in the same pass (`stamp_legacy`). After that, a replacement
account with the same UID never sees them.

The UUID is always resolved by root from homed, never accepted from a caller.
"""
from __future__ import annotations

import json
import logging
import os
import pathlib
import re
import shutil
import stat
import tempfile
import time
import uuid as uuidlib

LOG = logging.getLogger("appmage-dbus-server.owner-identity")

STATE = pathlib.Path("/var/lib/appmage")
# Every root-owned record directory keyed by ownerUid. Each entry is a flat
# directory of <id>.json records written atomically by its store.
RECORD_DIRS = (
    "storage/jobs",
    "storage/interactions",
    "storage/accounts",
    "storage/sync-policies",
    "storage/drives",
    "storage/home-sync",
    "storage/backup-policies",
    "security/events",
)

# Records that act on another account's home: they carry assignedUid and, since 0.3, assignedUuid.
ASSIGNED_DIRS = ("storage/sync-policies", "storage/home-sync")

# Entries named after the UID (not records with ownerUid), retired the same way.
HOME_DATA_ENTRIES = (
    ("home-data", "{uid}.json"),
    ("home-data-migrated", "{uid}-*"),
    # The 0.2 upgrade marker names the UUID it gave this UID. A later account
    # with the same name and UID must never inherit it.
    ("storage/identity-upgrade", "{uid}.json"),
)

# Data stored under a record's own ID: (record folder, data folder, name). It goes with the record.
RECORD_DATA = (
    ("storage/accounts", "storage/secrets", "{id}.cred"),
    ("storage/drives", "storage/vfs", "{id}"),
    ("storage/sync-policies", "storage/sync", "{id}"),
    ("storage/backup-policies", "storage/backup-secrets", "{id}.cred"),
    ("storage/backup-policies", "storage/backup-cache", "{id}"),
    ("storage/jobs", "storage/restores", "{id}"),
)

# What goes with a damaged record that is removed after a while. The rest stays, for nobody can get it again: a drive's
# cache may hold changes that were never sent, a backup's secret is the only key to it, and restores are people's files.
FORGOTTEN_DATA = ("storage/secrets", "storage/sync", "storage/backup-cache")

# homed's error for a name or UID it does not manage is NoSuchHome (bus-common-errors.h).
_NO_HOME = ("org.freedesktop.home1.NoSuchHome", "org.freedesktop.home1.NoHomeForUID", "org.freedesktop.home1.NoHomeForUser",
            "org.freedesktop.home1.UnknownUser")


class IdentityUnavailable(Exception):
    """homed could not answer; callers must fail closed, never treat as legacy."""


def _homed(method, value, matches, timeout):
    """homed's record for one name or UID, or None when homed says there is none. Any other answer
    raises IdentityUnavailable: "homed did not answer" must never read as "the account is gone"."""
    answer = _ask(method, value, timeout=timeout)
    if answer is None:
        return None
    try:
        record = json.loads(str(answer[0]))
    except ValueError as error:
        raise IdentityUnavailable("invalid homed record") from error
    if not isinstance(record, dict) or not matches(record):
        raise IdentityUnavailable("homed returned another account")
    return record


def homed_names():
    """The name of every account homed knows."""
    return [str(home[0]) for home in (_ask("ListHomes", timeout=15) or [])]


def _ask(method, *arguments, timeout):
    """homed's answer, or None when it says that there is no such account."""
    import dbus  # Lazy: unit tests replace RESOLVER instead of D-Bus.
    from dbus.mainloop import NULL_MAIN_LOOP
    bus = None
    try:
        # Its own connection: callers also work outside Root1's main loop thread.
        bus = dbus.SystemBus(private=True, mainloop=NULL_MAIN_LOOP)
        manager = dbus.Interface(
            bus.get_object("org.freedesktop.home1", "/org/freedesktop/home1"), "org.freedesktop.home1.Manager")
        return getattr(manager, method)(*arguments, timeout=timeout)
    except dbus.exceptions.DBusException as error:
        name = error.get_dbus_name() if hasattr(error, "get_dbus_name") else getattr(error, "name", "")
        if name in _NO_HOME:
            return None
        raise IdentityUnavailable(str(name or "homed unavailable")) from None
    finally:
        if bus is not None:
            bus.close()


def homed_record(username):
    """homed's record of the account with this name. Account changes are finished or undone on this."""
    return _homed("GetUserRecordByName", str(username), lambda record: record.get("userName") == username, 15)


def homed_record_of(uid):
    """homed's record of the account with this UID."""
    import dbus
    return _homed("GetUserRecordByUID", dbus.UInt32(uid), lambda record: record.get("uid", uid) == uid, 5)


def _homed_uuid(uid):
    record = homed_record_of(uid)
    value = record.get("uuid") if record else None
    if not value:
        return None
    try:
        parsed = uuidlib.UUID(str(value))
    except ValueError as error:
        raise IdentityUnavailable("invalid homed record") from error
    return parsed.hex if parsed.int else None


# Replaced in unit tests. Returns a 32-hex UUID, None for an account without
# one (system users, 0.2 accounts before upgrade), or raises IdentityUnavailable.
RESOLVER = _homed_uuid


def resolve(uid):
    uid = int(uid)
    if uid < 1000 or uid >= 65534:
        return None
    return RESOLVER(uid)


def normalize(value):
    if value in (None, ""):
        return None
    try:
        parsed = uuidlib.UUID(str(value))
    except (ValueError, TypeError):
        return None
    return parsed.hex if parsed.int else None


def stamp(record):
    """Set ownerUuid from ownerUid at creation. Mutates and returns record."""
    owner = record.get("ownerUid")
    if owner is None:
        return record
    identity = resolve(owner)
    if identity:
        record["ownerUuid"] = identity
    else:
        record.pop("ownerUuid", None)
    return record


def matches(record_uuid, account_uuid):
    """True when a record's UUID binding belongs to the current account."""
    record_uuid = normalize(record_uuid)
    if record_uuid is None:
        return account_uuid is None
    return record_uuid == account_uuid


def owns(record, uid, account_uuid=None, *, resolved=False):
    """Whether `uid` (whose current UUID is account_uuid) owns record."""
    try:
        if int(record.get("ownerUid")) != int(uid):
            return False
    except (TypeError, ValueError):
        return False
    if not resolved:
        account_uuid = resolve(uid)
    return matches(record.get("ownerUuid"), account_uuid)


def _atomic_write(path, record):
    descriptor, temporary = tempfile.mkstemp(prefix=f".{path.stem}.", dir=path.parent)
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            descriptor = -1
            json.dump(record, output, sort_keys=True, separators=(",", ":"))
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        if descriptor >= 0:
            os.close(descriptor)
        pathlib.Path(temporary).unlink(missing_ok=True)


def _records(root):
    for relative in RECORD_DIRS:
        directory = pathlib.Path(root) / relative
        try:
            entries = sorted(directory.iterdir())
        except FileNotFoundError:
            continue
        for path in entries:
            if path.suffix != ".json" or path.name.startswith(".") or path.is_symlink():
                continue
            try:
                record = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(record, dict):
                yield relative, path, record


# Names of files that were no whole record any more (record_files, JobStore.set_damaged_aside).
DAMAGED = re.compile(r"\.json\.(damaged|corrupt\.\d+)$")
DAMAGED_KEPT_DAYS = 30


def _damaged(root):
    for relative in RECORD_DIRS:
        try:
            entries = sorted((pathlib.Path(root) / relative).iterdir())
        except FileNotFoundError:
            continue
        yield from ((relative, path) for path in entries if DAMAGED.search(path.name))


def owner_in(path):
    """The UID a damaged record names, or None. Its fields are in the order of the alphabet, and only what a job or a
    decision holds comes before the owner: the last one named is the record's own."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        with os.fdopen(descriptor, "rb") as source:
            found = re.findall(rb'"ownerUid"\s*:\s*(\d{1,10})\b', source.read(16 * 1024 * 1024))
    except OSError:
        return None
    return int(found[-1]) if found else None


def _remove(path):
    """First the data, then its record: when this fails, the record stays and the next start tries again."""
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    else:
        path.unlink(missing_ok=True)


def forget_damaged(root=STATE, now=None):
    """Remove damaged records after a while, with the data that is of no use without them: many no longer say whose
    they are, so no removal takes them along. Returns the number removed."""
    limit, removed = (now or time.time()) - DAMAGED_KEPT_DAYS * 86400, 0
    for relative, path in list(_damaged(root)):
        try:
            info = os.lstat(path)
            if info.st_ctime < limit and not stat.S_ISDIR(info.st_mode):  # ctime: when it got this name
                identifier = path.name.partition(".")[0]
                if identifier and not os.path.lexists(path.with_name(f"{identifier}.json")):  # else a new record uses the data
                    for folder, data, name in RECORD_DATA:
                        if folder == relative and data in FORGOTTEN_DATA:
                            _remove(pathlib.Path(root) / data / name.format(id=identifier))
                path.unlink()
                removed += 1
        except OSError as problem:
            LOG.warning("The damaged record %s stays: %s", path, problem)
    return removed


def stamp_legacy(uid, account_uuid, root=STATE):
    """Upgrade step: bind this UID's unbound records to its new UUID.

    Idempotent. Never rebinds a record that already names another account.
    Returns the number of records changed.
    """
    changed = bind_unbound(uid, account_uuid, root)
    if changed:
        LOG.info("Bound %d existing records of UID %d to its account", changed, int(uid))
    return changed


def _device(path):
    return os.stat(path).st_dev


def _vault_base(root, relative):
    """Where a retired entry from root/relative is kept: on its own file
    system, since a rename never crosses one. storage and security are btrfs
    subvolumes (appmage-storage-subvolumes.conf); per-UID entries such as
    home-data sit in the state directory itself. storage/.retired when the
    entry shares storage's file system, as before."""
    root = pathlib.Path(root)
    top = root / pathlib.PurePath(relative).parts[0]
    source = _device(top) if top.exists() else _device(root)
    storage = root / "storage"
    if storage.exists() and _device(storage) == source:
        return storage / ".retired"
    return (top if source != _device(root) else root) / ".retired"


def _vault_bases(root):
    root = pathlib.Path(root)
    bases = {root / "storage/.retired", root / ".retired"}
    bases |= {_vault_base(root, relative) for relative in RECORD_DIRS}
    bases |= {_vault_base(root, relative) for relative, _ in HOME_DATA_ENTRIES}
    return sorted(bases)


def last_retirement(uid, root=STATE):
    """When this UID was last retired (epoch seconds), or None.

    Retirement moves every record and per-UID entry of the UID into one
    vault folder; that folder's modification time is the retirement time.
    """
    uid, latest = int(uid), None
    folders = []
    for vaults in _vault_bases(root):
        try:
            folders += [path for path in vaults.iterdir() if path.is_dir() and not path.is_symlink()]
        except FileNotFoundError:
            continue
    for vault in folders:
        found = any(record.get("ownerUid") == uid for _, _, record in _records(vault)) or any(
            any((vault / relative).glob(pattern.format(uid=uid))) for relative, pattern in HOME_DATA_ENTRIES)
        if found:
            stamp = vault.stat().st_mtime
            latest = stamp if latest is None else max(latest, stamp)
    return latest


def bind_unbound(uid, account_uuid, root=STATE):
    """Bind this UID's unbound records to an account that already has a UUID.

    Accounts created with a UUID before records were stamped would otherwise
    be refused their own records. A record from before the UID's last
    retirement (or without a creation time when there was one) is never
    bound: it may belong to a removed account. Returns the number bound.
    """
    uid, account_uuid = int(uid), normalize(account_uuid)
    if account_uuid is None:
        raise ValueError("account UUID required")
    retired = last_retirement(uid, root)
    changed = 0
    for _, path, record in _records(root):
        if record.get("ownerUid") != uid or record.get("ownerUuid"):
            continue
        created = record.get("createdAt")
        if retired is not None and (not isinstance(created, (int, float)) or created / 1000 <= retired):
            LOG.warning("Unbound record from before UID %d was last retired left unbound", uid)
            continue
        record["ownerUuid"] = account_uuid
        _atomic_write(path, record)
        changed += 1
    _bind_assigned(uid, account_uuid, retired, root)
    return changed


# In the vault: what a Cloud Drive someone else owns kept for this account, one folder per drive.
ASSIGNED_CACHES = "storage/vfs-assigned"


def _original(root, relative, name, uid):
    if relative == ASSIGNED_CACHES:
        return pathlib.Path(root) / "storage/vfs" / name / str(uid)
    return pathlib.Path(root) / relative / name


def _sync_folder(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def retire_records(uid, vault_name, root=STATE, *, strict=True):
    """Move every record owned by uid, and the data stored under each record's ID, into a
    root-only vault.

    Called inside an account change, while the account lock is held exclusively. A later
    account with the same UID starts with no history, decisions or storage accounts.
    strict: a link under a per-UID name stops a removal. Creation moves the link itself.
    Returns a list of (folder, name) moved, for rollback.
    """
    uid, root = int(uid), pathlib.Path(root)
    moved = []

    def move(relative, name):
        source = _original(root, relative, name, uid)
        if not os.path.lexists(source):
            return
        target = _vault_base(root, relative) / str(vault_name) / relative
        target.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(_vault_base(root, relative), 0o700)
        if os.path.lexists(target / name):
            name = f"{name}.{uuidlib.uuid4().hex[:12]}"  # a repeated pass: keep both
        os.replace(source, target / name)
        moved.append((relative, name))
        _sync_folder(target)
        _sync_folder(source.parent)

    try:
        for relative, path, record in list(_records(root)):
            if record.get("ownerUid") == uid:
                for folder, data, name in RECORD_DATA:
                    if folder == relative:
                        move(data, name.format(id=path.stem))
                move(relative, path.name)
        for relative, path in list(_damaged(root)):
            if owner_in(path) == uid:
                for folder, data, name in RECORD_DATA:
                    if folder == relative:
                        move(data, name.format(id=path.name.partition(".")[0]))
                move(relative, path.name)
        for cache in sorted((root / "storage/vfs").glob(f"*/{uid}")):
            move(ASSIGNED_CACHES, cache.parent.name)
        # Per-UID state named by UID: the home-data migration status file and
        # the folders it kept aside. Never follow a link out of the state
        # directory.
        for relative, pattern in HOME_DATA_ENTRIES:
            for path in sorted((root / relative).glob(pattern.format(uid=uid))):
                if strict and path.is_symlink():
                    raise PermissionError("Unexpected link in account state")
                move(relative, path.name)
    except Exception:
        restore_records(moved, vault_name, root=root, uid=uid)
        raise
    return moved


def restore_records(moved, vault_name, root=STATE, *, uid=None):
    """Undo retire_records after a failed removal. Never overwrites.
    Returns the number of entries that could not go back."""
    left = 0
    for relative, name in reversed(moved):
        vault = _vault_base(root, relative) / str(vault_name)
        destination = _original(root, relative, name, uid)
        if os.path.lexists(destination):
            LOG.error("Record recreated during removal, retained in root-only storage")
            left += 1
            continue
        destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.replace(vault / relative / name, destination)
        _sync_folder(destination.parent)
        for folder in (vault / relative, *(vault / relative).parents):
            try:
                folder.rmdir()  # only the empty layout retire_records made
            except OSError:
                break
            if folder == vault:
                break
    return left


def restore_retired(uid, vault_name, root=STATE):
    """Undo retire_records from what is in the vaults, after a restart."""
    moved = []
    for relative in (*RECORD_DIRS, *(data for _, data, _ in RECORD_DATA), ASSIGNED_CACHES,
                     *(relative for relative, _ in HOME_DATA_ENTRIES)):
        try:
            names = sorted(os.listdir(_vault_base(root, relative) / str(vault_name) / relative))
        except (FileNotFoundError, NotADirectoryError):
            continue
        moved += [(relative, name) for name in names]
    return restore_records(moved, vault_name, root=root, uid=uid)


def stamp_assigned(record):
    """Bind a record that serves another account's home to that account, not only its UID."""
    uid = record.get("assignedUid")
    identity = resolve(uid) if uid is not None else None
    if identity:
        record["assignedUuid"] = identity
    else:
        record.pop("assignedUuid", None)
    return record


def serves(record):
    """Whether a record that names an assigned UID still means the account that has it now."""
    uid = record.get("assignedUid")
    return uid is None or matches(record.get("assignedUuid"), resolve(uid))


def _bind_assigned(uid, account_uuid, retired, root):
    """Records made before assignments were bound. As bind_unbound: never one from before the
    UID was last retired."""
    changed = 0
    for relative, path, record in list(_records(root)):
        if relative not in ASSIGNED_DIRS or record.get("assignedUid") != uid or record.get("assignedUuid"):
            continue
        created = record.get("createdAt")
        if retired is not None and (not isinstance(created, (int, float)) or created / 1000 <= retired):
            continue
        record["assignedUuid"] = account_uuid
        _atomic_write(path, record)
        changed += 1
    return changed


def end_assignments(uid, account_uuid, root=STATE):
    """The account is gone: nothing another person set up for its UID may serve the next one.

    Cloud Drives no longer name the UID. Sync of its home is turned off and stays bound to the
    account that is gone. Returns the number of records changed."""
    uid, account_uuid, changed = int(uid), normalize(account_uuid), 0
    for relative, path, record in list(_records(root)):
        if relative == "storage/drives":
            old = record.get("assignedUids", [record["assignedUid"]] if "assignedUid" in record else [])
            if uid not in old:
                continue
            record["assignedUids"] = [other for other in old if other != uid]
            record.setdefault("assignmentMode", "selected")
            record.pop("assignedUid", None)
        elif relative in ASSIGNED_DIRS and record.get("assignedUid") == uid:
            bound = normalize(record.get("assignedUuid"))
            if record.get("reason") == "account-removed" or (account_uuid and bound and bound != account_uuid):
                continue
            record.update(enabled=False, state="disabled", reason="account-removed",
                          assignedUuid=bound or account_uuid or uuidlib.uuid4().hex)
        else:
            continue
        record["updatedAt"] = int(time.time() * 1000)
        _atomic_write(path, record)
        _sync_folder(path.parent)
        changed += 1
    return changed
