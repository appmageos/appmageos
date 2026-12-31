"""What still runs for an account: drive and job units, processes, mounts, files under /run.

Data is only set aside, and only erased, when none of these is left. Every wait has a deadline,
and a step that cannot be confirmed raises: the account then stays as it was.
"""
import errno
import json
import logging
import os
from pathlib import Path
import re
import select
import signal
import stat
import time

from . import account_fs, sign_in_photos

LOG = logging.getLogger("appmage-dbus-server.account-runtime")
PROC = Path("/proc")
ETC = Path("/etc")
RUN = Path("/run")
KILL_WAIT = 15
# Job states in which a unit may be running. "disk." jobs change a drive and are never stopped.
RUNNING = {"queued", "blocked", "running", "pausing", "paused", "cancelling"}
# Per-UID folders root makes under /run. Mounts in them are detached first.
RUNTIME = ("appmage/cloud-drives", "appmage/backup-browse", "appmage/apps", "appmage/agent-root/status")


class StillRunning(Exception):
    """Something of the account cannot be stopped."""


def id_ranges(uid, username):
    """The UID itself and its subordinate range (rootless containers)."""
    ranges = [(uid, uid + 1)]
    try:
        lines = (ETC / "subuid").read_text(encoding="utf-8").splitlines()
    except OSError:
        return ranges
    for line in lines:
        fields = line.split(":")
        if len(fields) == 3 and fields[0] in (username, str(uid)) and fields[1].isdigit() and fields[2].isdigit():
            start = int(fields[1])
            if start >= 65536:  # a wrong line must never reach another account or a system user
                ranges.append((start, start + int(fields[2])))
    return ranges


def _uids(pid):
    """The four UIDs of a process, or () when it is gone."""
    try:
        status = (PROC / str(pid) / "status").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ()
    match = re.search(r"^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)", status, re.M)
    zombie = re.search(r"^State:\s+[ZX]", status, re.M)
    return tuple(map(int, match.groups())) if match and not zombie else ()


def processes(ranges):
    """PIDs that run with any of these UIDs."""
    return [int(entry) for entry in os.listdir(PROC) if entry.isdigit()
            and any(start <= uid < end for uid in _uids(entry) for start, end in ranges)]


def stop_processes(ranges, *, wait=None):
    """End every process of these UIDs. A pidfd pins each one, so a reused PID is never hit."""
    if os.geteuid() != 0 or any(start < 1000 for start, _ in ranges):
        raise PermissionError("Only root ends another account's processes")
    deadline = time.monotonic() + (KILL_WAIT if wait is None else wait)
    while pids := processes(ranges):
        if time.monotonic() >= deadline:
            raise StillRunning("A program of this account does not end")
        for pid in pids:
            try:
                fd = os.pidfd_open(pid)
            except OSError as error:
                if error.errno == errno.ESRCH:
                    continue
                raise
            try:
                if any(start <= uid < end for uid in _uids(pid) for start, end in ranges):
                    signal.pidfd_send_signal(fd, signal.SIGKILL)
                    select.select([fd], [], [], max(0, min(1, deadline - time.monotonic())))
            except ProcessLookupError:
                pass
            finally:
                os.close(fd)


def _owned_records(folder, uid):
    for path in sorted(Path(folder).glob("*.json")):
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(record, dict) and record.get("ownerUid") == uid and re.fullmatch(r"[0-9a-fA-F-]{8,64}", path.stem):
            yield path.stem, record


def units_of(uid, storage):
    """systemd units that work for the account: its drives, drives it owns, its jobs."""
    units = [f"appmage-storage-drive@*:{uid}.service"]
    for drive, _ in _owned_records(storage / "drives", uid):
        units += [f"appmage-storage-drive@{drive}:*.service", f"appmage-storage-drive@{drive}.service"]
    for job, record in _owned_records(storage / "jobs", uid):
        if record.get("state") not in RUNNING:
            continue
        if str(record.get("kind", "")).startswith("disk."):
            raise StillRunning("A disk task of this account is still running")
        units.append(f"appmage-job@{job}.service")
    return units


def stop_units(units, run):
    run(["systemctl", "stop", *units], timeout=120, check=False)
    shown = run(["systemctl", "list-units", "--no-legend", "--plain", "--full",
                 "--state=active,activating,deactivating,reloading", *units], timeout=30, check=False)
    if shown.returncode != 0 or (shown.stdout or "").strip():
        raise StillRunning("A drive or task of this account does not stop")


def detach_runtime(uid):
    """Detach what is mounted under the account's folders in /run. True when nothing is left."""
    for relative in RUNTIME:
        try:
            parent = os.open(RUN / relative, account_fs.DIRECTORY)
        except (FileNotFoundError, NotADirectoryError):
            continue
        try:
            account_fs.detach(parent, str(uid))
        finally:
            os.close(parent)


def stop(uid, username, storage, run):
    """Stop the account's units, mounts and processes. Raises when anything is left."""
    if not 1000 <= uid < 65534:
        raise ValueError("Invalid account")
    stop_units(units_of(uid, storage), run)
    detach_runtime(uid)
    stop_processes(id_ranges(uid, username))


def quiet(uid, username, storage, run):
    """Nothing of the account runs (checked again right before homed is asked)."""
    if processes(id_ranges(uid, username)) or any(
            account_fs.mounts_below(RUN / relative / str(uid)) for relative in RUNTIME):
        raise StillRunning("A program of this account started again")


def _clear(parent, name):
    """Remove an empty-by-now folder tree of small root-made files. Never crosses a mount."""
    try:
        fd = account_fs.open_entry(name, parent, account_fs.DIRECTORY)
    except NotADirectoryError:
        os.unlink(name, dir_fd=parent)
        return
    except FileNotFoundError:
        return
    try:
        for child in os.listdir(fd):
            if stat.S_ISDIR(os.stat(child, dir_fd=fd, follow_symlinks=False).st_mode):
                _clear(fd, child)
            else:
                os.unlink(child, dir_fd=fd)
    finally:
        os.close(fd)
    os.rmdir(name, dir_fd=parent)


def forget(uid):
    """After homed let the account go: nothing under /run, and no photo on the
    sign-in screen, may greet the next one with the UID."""
    sign_in_photos.clear(uid)
    detach_runtime(uid)
    for relative in RUNTIME:
        try:
            parent = os.open(RUN / relative, account_fs.DIRECTORY)
        except (FileNotFoundError, NotADirectoryError):
            continue
        try:
            _clear(parent, str(uid))
        finally:
            os.close(parent)
