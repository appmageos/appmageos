"""The files every account uses: AI models and the assets of Experiences.

Only root writes here, and only what is proven. An asset's name is the SHA-256 of its content; a model's files and
hashes are in the catalogue of this image (ai-models.json, on the verified system). So a caller says which file it
has, and never what may stand under a name that others use.

An entry that is proven belongs to root with mode 0644. PENDING marks one from before 0.3.1 that belongs to root
already and is still to be read once (check_all)."""
import contextlib
import fcntl
import hashlib
import json
import os
import pathlib
import re
import secrets
import select
import shutil
import stat
import subprocess
import tarfile
import time

import dbus

from appmage_dbus_server import authorization, owner_identity

MODELS = pathlib.Path("/var/lib/appmage/ai-models")
ASSETS = pathlib.Path("/var/lib/appmage/assets")
LEDGER = pathlib.Path("/var/lib/appmage/storage/shared-models")
CATALOGUE = pathlib.Path("/usr/lib/appmage/ai-models.json")
DOWNLOADS = pathlib.Path("/var/cache/appmage/downloads/ai-models")
KINDS = ("llm", "embed", "stt", "tts")
HASH = re.compile(r"[0-9a-f]{64}")
PROVEN, PENDING = 0o644, 0o444
OWNER = (0, 0)
MAX_ASSET, MAX_MODEL = 4 * 1024**3, 64 * 1024**3
ASSET_SECONDS = 300  # one asset at a time: a file that never ends must not hold up everyone else's
KEEP_FREE = 512 * 1024**2
BLOCK = 1024 * 1024
FOLDER = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


class NotAdded(RuntimeError):
    """Its text is a reason code the desktop has words for."""


def catalogue():
    """{"llm/<id>": {"files": {name: sha256}, "archive": folder or None}}"""
    return json.loads(CATALOGUE.read_text())


@contextlib.contextmanager
def folder(path):
    handle = os.open(path, FOLDER)
    try:
        yield handle
    finally:
        os.close(handle)


@contextlib.contextmanager
def changing(handle):
    """One change of names in this folder at a time, across Root1, its jobs and the check at start."""
    fcntl.flock(handle, fcntl.LOCK_EX)
    try:
        yield
    finally:
        fcntl.flock(handle, fcntl.LOCK_UN)


def is_proven(name, handle):
    try:
        found = os.stat(name, dir_fd=handle, follow_symlinks=False)
    except FileNotFoundError:
        return False
    return stat.S_ISREG(found.st_mode) and found.st_uid == OWNER[0] and stat.S_IMODE(found.st_mode) == PROVEN


def _own_folder(path):
    """A folder of the store that only root changes, made or taken over."""
    try:
        os.mkdir(path, 0o700)  # its owner and mode are set below
    except FileExistsError:
        pass
    with folder(path) as handle:
        os.fchown(handle, *OWNER)
        os.fchmod(handle, 0o755)


def copy_as(uid, source, target, *, is_cancelled=lambda: False, limit=None, progress=lambda _done: None, quiet=60,
            within=None):
    """Copy a file that `uid` can read to the open file `target`, and return its SHA-256. The person's own
    rights decide what is read: root never opens the path. `quiet` and `within`: the longest pause, and the longest
    time for all of it, in seconds."""
    account = pwd_of(uid)
    reader = subprocess.Popen(["/usr/bin/cat", "--", str(source)], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, env={"PATH": "/usr/bin"}, cwd="/", **account)
    digest, done, said = hashlib.sha256(), 0, time.monotonic()
    end = None if within is None else said + within
    try:
        while True:
            if is_cancelled():
                raise NotAdded("cancelled")
            if end is not None and time.monotonic() > end:
                raise NotAdded("write-failed")
            if not select.select([reader.stdout], [], [], 1)[0]:
                if time.monotonic() - said > quiet:
                    raise NotAdded("write-failed")
                continue
            said = time.monotonic()
            block = os.read(reader.stdout.fileno(), BLOCK)
            if not block:
                break
            done += len(block)
            if limit is not None and done > limit:
                raise NotAdded("write-failed")
            if os.fstatvfs(target).f_bavail * os.fstatvfs(target).f_frsize < KEEP_FREE + len(block):
                raise NotAdded("disk-full")
            digest.update(block)
            view = memoryview(block)
            while view:
                view = view[os.write(target, view):]
            progress(done)
        if reader.wait(timeout=30):
            # Cancelling a job signals every process of its unit, so the reader may be gone a moment before we hear it.
            if reader.returncode < 0:
                time.sleep(0.5)
            raise NotAdded("cancelled" if is_cancelled() else "not-found")
        os.fsync(target)
        return digest.hexdigest()
    finally:
        # The reader runs as the person: without CAP_KILL it ends when nobody reads from it. What went wrong above
        # is what the person is told, not this.
        reader.stdout.close()
        if reader.poll() is None:
            with contextlib.suppress(PermissionError):
                reader.kill()
            with contextlib.suppress(subprocess.TimeoutExpired):
                reader.wait(timeout=5)


def pwd_of(uid):
    import pwd
    account = pwd.getpwuid(int(uid))
    if os.geteuid():
        return {}  # tests: already the only account there is
    return {"user": account.pw_uid, "group": account.pw_gid, "extra_groups": os.getgrouplist(account.pw_name, account.pw_gid)}


@contextlib.contextmanager
def incoming(store):
    """A new file in the store's own root-only folder, on the same file system. Gives (path, handle)."""
    room = store / ".incoming"
    room.mkdir(mode=0o700, exist_ok=True)
    path = room / secrets.token_hex(16)
    handle = os.open(path, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        yield path, handle
    finally:
        os.close(handle)
        path.unlink(missing_ok=True)


def _publish(path, handle, target):
    os.fchmod(handle, PROVEN)
    with folder(target.parent) as names, changing(names):
        os.rename(path, target.name, dst_dir_fd=names)
        os.fsync(names)


def add_asset(uid, sha256, source):
    """Returns whether it was there already."""
    objects = ASSETS / "objects/sha256"
    with folder(objects) as names:
        if is_proven(sha256, names):
            return True
    with incoming(ASSETS) as (path, handle):
        if copy_as(uid, source, handle, limit=MAX_ASSET, within=ASSET_SECONDS) != sha256:
            raise NotAdded("checksum-mismatch")
        _publish(path, handle, objects / sha256)
    return False


def _unpack(archive, target):
    """The files of a proven archive, in place of whatever was in its folder."""
    room = MODELS / ".incoming" / secrets.token_hex(16)
    room.parent.mkdir(mode=0o700, exist_ok=True)
    room.mkdir(mode=0o700)
    try:
        with tarfile.open(archive) as packed:
            packed.extractall(room, filter="data")
        for path in room.rglob("*"):
            os.chown(path, *OWNER, follow_symlinks=False)
            if not path.is_symlink():
                path.chmod(0o755 if path.is_dir() else PROVEN)
        with folder(target) as names, changing(names):
            for item in room.iterdir():
                _discard(item.name, names)
                os.rename(item, item.name, dst_dir_fd=names)
    finally:
        shutil.rmtree(room, ignore_errors=True)


def _discard(name, handle):
    try:
        if stat.S_ISDIR(os.stat(name, dir_fd=handle, follow_symlinks=False).st_mode):
            shutil.rmtree(name, dir_fd=handle)
        else:
            os.unlink(name, dir_fd=handle)
    except FileNotFoundError:
        pass


def _ledger(model):
    return LEDGER / (model.replace("/", ".") + ".json")


def note_owner(model, uid, anew=False):
    """Who added a model may delete it. The first account stays, unless its files are gone (ANEW)."""
    LEDGER.mkdir(mode=0o700, parents=True, exist_ok=True)
    if anew or not _ledger(model).exists():
        owner_identity._atomic_write(_ledger(model), owner_identity.stamp({"ownerUid": int(uid), "model": model}))


def _drop_download(uid, source):
    """Root's download worker made this copy only to get here. It goes when it is in the account's own download
    folder; a path that names any other file, or gets there through a link, deletes nothing."""
    try:
        *between, name = pathlib.PurePath(source).relative_to(DOWNLOADS / f"u{int(uid)}").parts
    except ValueError:
        return
    if ".." in (*between, name):
        return
    handles = []
    try:
        handles.append(os.open(DOWNLOADS, FOLDER))
        for part in (f"u{int(uid)}", *between):
            handles.append(os.open(part, FOLDER, dir_fd=handles[-1]))
        os.unlink(name, dir_fd=handles[-1])
    except OSError:
        pass  # the download cache is cleaned anyway
    finally:
        for handle in handles:
            os.close(handle)


def add_model(uid, name, source, is_cancelled=lambda: False, progress=lambda _part: None):
    model, _, file = name.rpartition("/")
    entry = catalogue().get(model)
    sha256 = (entry or {}).get("files", {}).get(file)
    if not sha256:
        raise NotAdded("not-found")
    target = MODELS / model
    _own_folder(target.parent)
    _own_folder(target)
    with folder(target) as names:
        there = is_proven(file, names)
        # The check of old entries may have removed what another account had: then the model is this one's.
        anew = not there and not set(os.listdir(names)) & (set(entry["files"]) - {file})
    if not there:
        with incoming(MODELS) as (path, handle):
            if copy_as(uid, source, handle, is_cancelled=is_cancelled, limit=MAX_MODEL, progress=progress) != sha256:
                raise NotAdded("checksum-mismatch")
            _publish(path, handle, target / file)
    if entry.get("archive") and not (there and (target / entry["archive"]).is_dir()):
        _unpack(target / file, target)
    note_owner(model, uid, anew)
    _drop_download(uid, source)


def add_model_job(record, update, is_cancelled):
    metadata = record["metadata"]
    said = [0.0]

    def progress(done):
        if time.monotonic() - said[0] > 1:
            said[0] = time.monotonic()
            update(phase="installing", message="Installing the model.", metadata={**metadata, "bytesDone": done})
    try:
        add_model(record["ownerUid"], metadata["name"], metadata["path"], is_cancelled, progress)
    except NotAdded as error:
        if str(error) == "cancelled":
            return False
        raise
    return True


# Entries from before 0.3.1 ------------------------------------------------------------------------

def _closed_to_writers(handle):
    """Whether no program can write this file any more: root owns it now, and nobody had it open for writing."""
    try:
        fcntl.fcntl(handle, fcntl.F_SETLEASE, fcntl.F_RDLCK)
    except OSError:
        return False
    fcntl.fcntl(handle, fcntl.F_SETLEASE, fcntl.F_UNLCK)
    return True


def prove(name, names, sha256, pause=time.sleep):
    """Read one entry once. Proven: it stays, for everyone to use. Not what its name says: it goes.
    Returns "proven", "removed" or "busy" (a program has it open for writing: again at the next start)."""
    try:
        handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=names)
    except FileNotFoundError:
        return "removed"
    except OSError:
        handle = None  # a link, or no file at all
    try:
        good = handle is not None and stat.S_ISREG(os.fstat(handle).st_mode)
        if good:
            os.fchown(handle, *OWNER)
            os.fchmod(handle, PENDING)
            if not _closed_to_writers(handle):
                return "busy"
            digest = hashlib.sha256()
            while block := os.read(handle, 4 * BLOCK):
                digest.update(block)
                pause(0.02)  # beside the idle priority of the unit: a slow disk stays usable
            good = digest.hexdigest() == sha256
        with changing(names):
            if good:
                os.fchmod(handle, PROVEN)
                return "proven"
            here = os.stat(name, dir_fd=names, follow_symlinks=False)
            if handle is None or os.path.samestat(here, os.fstat(handle)):
                _discard(name, names)
            return "removed"
    except FileNotFoundError:
        return "removed"
    finally:
        if handle is not None:
            os.close(handle)


def check_all(log, pause=time.sleep):
    """Prove what every account could add before 0.3.1. Returns whether all of it is done."""
    counts = {"proven": 0, "removed": 0, "busy": 0}

    def one(name, names, sha256):
        if not is_proven(name, names):
            counts[prove(name, names, sha256, pause)] += 1
    with folder(ASSETS / "objects/sha256") as names:
        for name in sorted(os.listdir(names)):
            if HASH.fullmatch(name):
                one(name, names, name)
            else:
                _discard(name, names)
    listed = catalogue()
    for kind in KINDS:
        with folder(MODELS / kind) as kinds:
            for identifier in sorted(os.listdir(kinds)):
                model, path = f"{kind}/{identifier}", MODELS / kind / identifier
                try:
                    found = os.stat(identifier, dir_fd=kinds, follow_symlinks=False)
                    if not stat.S_ISDIR(found.st_mode):
                        _discard(identifier, kinds)
                        continue
                    if found.st_uid != OWNER[0]:
                        with contextlib.suppress(owner_identity.IdentityUnavailable):  # then an administrator deletes it
                            note_owner(model, found.st_uid)
                    _own_folder(path)
                except FileNotFoundError:
                    continue
                entry = listed.get(model)
                if entry is None:
                    continue  # nothing uses a model that this version does not know
                with folder(path) as names:
                    for name in set(os.listdir(names)) & set(entry["files"]):
                        one(name, names, entry["files"][name])
                    keep = {*entry["files"], *filter(None, [entry.get("archive")])}
                    for name in set(os.listdir(names)) - keep:
                        _discard(name, names)
                    if entry.get("archive"):
                        [packed] = entry["files"]
                        # What was unpacked from it can't be proven on its own, so it is unpacked again.
                        unpacked = path / entry["archive"]
                        if not is_proven(packed, names):
                            _discard(entry["archive"], names)
                        elif not unpacked.is_dir() or unpacked.lstat().st_uid != OWNER[0]:
                            _unpack(path / packed, path)
    log.event("info", "shared-store.checked", "Shared models and assets from before were read once.", **counts)
    return not counts["busy"]


# Root1 --------------------------------------------------------------------------------------------

def _invalid(message):
    return dbus.exceptions.DBusException(message, name="org.appmage.Root1.Error.InvalidArgument")


def _request(payload, *keys):
    try:
        data = json.loads(str(payload))
    except ValueError:
        data = None
    if not isinstance(data, dict) or set(data) != set(keys) or not all(isinstance(data[key], str) and len(data[key]) <= 4096 for key in keys):
        raise _invalid("invalid shared file request")
    if "path" in data and (not data["path"].startswith("/") or "\0" in data["path"]):
        raise _invalid("invalid shared file request")
    return data


class SharedStoreOperations:
    def __init__(self, service):
        self.service = service

    def add_asset(self, payload, sender):
        data = _request(payload, "sha256", "path")
        if not HASH.fullmatch(data["sha256"]):
            raise _invalid("invalid shared file request")
        try:
            there = add_asset(self.service.sender_uid(sender), data["sha256"], data["path"])
        except NotAdded as error:
            raise dbus.exceptions.DBusException(str(error), name="org.appmage.Root1.Error.OperationFailed") from None
        return json.dumps({"ok": True, "alreadyThere": there})

    def add_model(self, payload, sender):
        data = _request(payload, "name", "path")
        model, _, file = data["name"].rpartition("/")
        if file not in catalogue().get(model, {}).get("files", {}):
            raise _invalid("this model is not in the catalogue")
        record = self.service.jobs.start(kind="storage.shared.add-model", owner_uid=self.service.sender_uid(sender), title="AI model",
                                         message="Installing the model.", metadata=data)
        return json.dumps({"ok": True, "jobId": record["jobId"]})

    def remove_model(self, model, sender):
        model = str(model)
        if not re.fullmatch(r"(?:" + "|".join(KINDS) + r")/[a-z0-9][a-z0-9._-]{0,100}", model):
            raise _invalid("invalid model")
        kind, _, identifier = model.partition("/")
        if not os.path.lexists(MODELS / model) and not _ledger(model).exists():
            return json.dumps({"ok": True})
        uid = self.service.sender_uid(sender)
        try:
            record = json.loads(_ledger(model).read_text())
        except FileNotFoundError:
            record = {}
        if not owner_identity.owns(record, uid) and not authorization.is_administrator(uid):
            raise authorization.refused("Another account on this computer downloaded this model.")
        with folder(MODELS / kind) as names, changing(names):
            _discard(identifier, names)
        _ledger(model).unlink(missing_ok=True)
        return json.dumps({"ok": True})
