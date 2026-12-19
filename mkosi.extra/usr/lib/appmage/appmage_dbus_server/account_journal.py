"""One durable record for every account change that has more than one step.

Root only, written and synced before the step it describes. A record in pending/ is a change
that is not finished: Root1 finishes or undoes it at its next start (users.settle), from what
homed says about the account's UUID. A record beside it is an account that is gone and whose
data is still on this computer:

  pending/  creating   its name and UID are being cleared; homed is not asked for it yet
            cleared    homed makes it, or has made it. Nothing is ever cleared again from here on
            undoing    it is being taken back
            moving     an account is being removed; homed may still have it
            finishing  homed confirmed that it is gone
  ./        kept       its data is kept, root only
            erasing    its data is being erased; always finished, never turned into "kept"

Fields: user-home-persistence.md, "When an account is deleted".
"""
import json
import os
from pathlib import Path
import re
import tempfile
import time
from uuid import uuid4

from . import account_fs

PENDING = ("creating", "cleared", "undoing", "moving", "finishing")
FINAL = ("kept", "erasing")
TARGET = re.compile(r"(?:[0-9a-f]{32}|leftover)-[0-9a-f]{32}")


def root(var):
    return Path(var) / "lib/appmage/removed-accounts"


def new(phase, username, *, uid=None, identity=None, real_name="", erase=False, leftover=False):
    """leftover: the data set aside under this target is not IDENTITY's, but an earlier account's."""
    owner = "leftover" if leftover or not identity else identity.hex
    return {"schemaVersion": 1, "target": f"{owner}-{uuid4().hex}", "phase": phase,
            "username": username, "realName": real_name, "uid": uid, "uuid": str(identity) if identity else None,
            "erase": erase is True, "createdAt": int(time.time() * 1000)}


def _folder(var, pending):
    base = root(var)
    fd = account_fs.private_folder(base)
    os.close(fd)
    path = base / "pending" if pending else base
    return path, account_fs.private_folder(path)


def write(var, record):
    """Save a record durably, and only then drop its earlier place."""
    if not TARGET.fullmatch(record["target"]) or record["phase"] not in PENDING + FINAL:
        raise ValueError("Invalid account record")
    pending = record["phase"] in PENDING
    path, fd = _folder(var, pending)
    temporary = None
    try:
        handle, temporary = tempfile.mkstemp(prefix=".record.", dir=path)
        with os.fdopen(handle, "w", encoding="utf-8") as output:
            json.dump(record, output, sort_keys=True)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path / f"{record['target']}.json")
        temporary = None
        os.fsync(fd)
    finally:
        os.close(fd)
        if temporary:
            Path(temporary).unlink(missing_ok=True)
    if not pending:
        _drop(var, record["target"], True)


def _drop(var, target, pending):
    path, fd = _folder(var, pending)
    try:
        (path / f"{target}.json").unlink(missing_ok=True)
        os.fsync(fd)
    finally:
        os.close(fd)


def remove(var, record):
    _drop(var, record["target"], True)
    _drop(var, record["target"], False)


def _read(path, phases):
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    good = isinstance(record, dict) and record.get("target") == path.stem and record.get("phase") in phases
    return record if good and TARGET.fullmatch(path.stem) else None


def _load(folder, phases):
    try:
        names = sorted(folder.glob("*.json"))
    except OSError:
        return []
    return [record for path in names if (record := _read(path, phases))]


def pending(var):
    """Unfinished changes, oldest first. A change whose final record was saved is finished."""
    done = {record["target"] for record in final(var)}
    return sorted((record for record in _load(root(var) / "pending", PENDING) if record["target"] not in done),
                  key=lambda record: record.get("createdAt", 0))


def final(var):
    return sorted(_load(root(var), FINAL), key=lambda record: record.get("createdAt", 0))


def get(var, target):
    if not isinstance(target, str) or not TARGET.fullmatch(target):
        raise ValueError("Invalid account record")
    return _read(root(var) / f"{target}.json", FINAL) or _read(root(var) / "pending" / f"{target}.json", PENDING)


def targets(var):
    """Every transaction with a readable or unreadable record: its data is accounted for."""
    folder = root(var)
    return {path.stem for where in (folder, folder / "pending") for path in where.glob("*.json")}
