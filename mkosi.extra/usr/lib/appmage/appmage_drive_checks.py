"""Looking at a drive before an installation, beside the installer service and never in it.

A read on a failing drive can hang where no signal ends it. So each check is a program of its own, in its own mount and
process namespace (UNSHARE): the service goes on answering, what the check mounts is seen by nobody else, and ending the
check ends everything it started. One check runs at a time, because two would find each other's drives in use.
"""
import contextlib
import errno
import json
import logging
import os
import pathlib
import re
import signal
import subprocess
import threading
import time

LOG = logging.getLogger("appmage-installerd")
UNSHARE = ("unshare", "--mount", "--propagation", "private", "--pid", "--fork", "--kill-child", "--mount-proc")
TOO_SLOW, STOPPED, NOT_CHECKED = "DRIVE_CHECK_TOO_SLOW", "CHECK_STOPPED", "OTHER_SYSTEM_NOT_CHECKED"
DEADLINE = 100   # seconds with the wait for an earlier check; appmage-installerctl waits 120


def _children(pid):
    try:
        return [int(child) for child in pathlib.Path(f"/proc/{pid}/task/{pid}/children").read_text().split()]
    except (OSError, ValueError):
        return []


def _family(pid):
    """PID and every program below it."""
    found = [pid]
    for one in found:
        found += [child for child in _children(one) if child not in found]
    return found


def _uses(pid, disk_path):
    """Whether PID or a program below it uses DISK_PATH or a partition of it."""
    disk = os.path.realpath(disk_path)
    part = re.compile(re.escape(disk) + (r"p" if disk[-1:].isdigit() else "") + r"\d+")

    def ours(name):
        name = os.path.realpath(name) if name.startswith("/dev/") else name
        return name == disk or part.fullmatch(name) is not None

    for one in _family(pid):
        proc = pathlib.Path(f"/proc/{one}")
        try:
            names = _names(proc)
        except (OSError, IndexError):
            if proc.exists():
                return True
            continue
        if any(ours(name) for name in names):
            return True
    return False


def _names(proc):
    """What a program names in its command line, has mounted and has open. A killed one that still waits for its last
    child has given all of it back already: the kernel then answers EINVAL and ENOENT."""
    if (proc / "stat").read_text().rpartition(")")[2].split()[0] in "ZX":
        return []
    names = (proc / "cmdline").read_bytes().decode(errors="replace").split("\0")
    try:
        names += [line.partition(" - ")[2].split(" ")[1] for line in (proc / "mountinfo").read_text().splitlines()]
    except OSError as error:
        if error.errno != errno.EINVAL:
            raise
    with contextlib.suppress(FileNotFoundError):
        for entry in (proc / "fd").iterdir():
            with contextlib.suppress(FileNotFoundError):
                names.append(os.readlink(entry))
    return names


def end(process, wait):
    """Ends the check; False when it still hangs in a read after WAIT seconds. The first process of the namespace is
    killed, not `unshare` itself: that one goes only when everything in the namespace is gone."""
    until = time.monotonic() + wait
    while process.poll() is None:
        for pid in _children(process.pid) or [process.pid]:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if time.monotonic() >= until:
            return False
        time.sleep(0.05)
    return True


class DriveChecks:
    """COMMAND(drive) is the program that prints {"refused": code or null, ...}."""

    def __init__(self, command, deadline=DEADLINE):
        self.command, self.deadline = command, deadline
        self.changed = threading.Condition()
        self.asked = {}       # drive: those who wait for its answer
        self.current = None   # the running check
        self.current_drive = None
        self.hanging = {}     # drive: a check that could not be ended
        self.stops = 0

    def ask(self, drive, answer):
        """ANSWER({"refused": code or None, ...}) is called later, from another thread. A drive that is being checked isn't checked twice."""
        with self.changed:
            if drive in self.asked:
                self.asked[drive].append(answer)
                return
            self.asked[drive] = [answer]
            stops = self.stops
        threading.Thread(target=self._check, args=(drive, stops), name="drive-check", daemon=True).start()

    def _check(self, drive, stops):
        found = {"refused": NOT_CHECKED}
        try:
            found = self._look(drive, stops)
        except Exception as error:  # an answer in any case, and never a yes
            LOG.error("the check of a drive failed: %s", type(error).__name__)
        finally:
            with self.changed:
                waiting = self.asked.pop(drive)
            for answer in waiting:
                answer(found)

    def _look(self, drive, stops):
        until = time.monotonic() + self.deadline
        with self.changed:
            self.hanging = {name: process for name, process in self.hanging.items() if process.poll() is None}
            if drive in self.hanging:
                return {"refused": TOO_SLOW}
            while self.current is not None and self.stops == stops and time.monotonic() < until:
                self.changed.wait(until - time.monotonic())
            if self.stops != stops:
                return {"refused": STOPPED}
            if self.current is not None:
                return {"refused": TOO_SLOW}
            self.current_drive = drive
            process = self.current = subprocess.Popen(self.command(drive), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True)
        try:
            while True:
                try:
                    out, _ = process.communicate(timeout=0.5)
                    break
                except subprocess.TimeoutExpired:
                    late = time.monotonic() >= until
                    if not late and self.stops == stops:
                        continue
                    if not end(process, 5):
                        LOG.warning("a check hangs in a read and could not be ended")
                        with self.changed:
                            self.hanging[drive] = process
                    return {"refused": TOO_SLOW if late else STOPPED}
            if self.stops != stops:
                return {"refused": STOPPED}
            answer = json.loads(out) if process.returncode == 0 else {}
            return answer if "refused" in answer else {"refused": NOT_CHECKED}
        finally:
            with self.changed:
                self.current = None
                self.changed.notify_all()

    def stop(self, wait=3):
        """Ends every check, also those that still wait. True when none is left that could still look at a drive."""
        with self.changed:
            self.stops += 1
            running = [process for process in {id(p): p for p in (self.current, *self.hanging.values()) if p}.values()]
            self.changed.notify_all()
        until = time.monotonic() + wait
        return all([end(process, max(0, until - time.monotonic())) for process in running])

    def holds(self, stable_id, disk_path):
        """Whether a check that could not be ended may still use the drive that is about to be written: it was asked for this
        drive, or one of its programs has the drive or a partition of it mounted, open or named in its command line (a mount
        that isn't finished, a file system check). What can't be read counts as in use."""
        with self.changed:
            left = {drive: process for drive, process in self.hanging.items() if process.poll() is None}
            if self.current and self.current.poll() is None:
                left[self.current_drive] = self.current
        return any(drive == stable_id or _uses(process.pid, disk_path) for drive, process in left.items())
