"""Closes the disks that an account left open: after its last sign-out, and before the account is removed
(project/docs/architecture/specs/removable-media.md). Nothing waits for a slow disk here: signing out, shutting down and the
other calls of Root1 go on, and the disk is closed when it has everything."""
import logging
import subprocess
import threading

from . import removable_media
from .removable_media import LOGIND, Refused, RemovableMediaOperations, own_place

LOG = logging.getLogger("appmage-dbus-server.removable-media")
AGAIN = (2, 5, 10, 20, 40, 60)  # seconds; programs of a session that has just ended still hold their files for a moment
REMOVAL_WAIT = 60


class DisksLeftOpen:
    def __init__(self, media, later=None, start=None):
        self.media = media
        self.later = later or _later
        self.start = start or (lambda work: threading.Thread(target=work, name="disks-left-open", daemon=True).start())
        self._closing = set()

    def watch(self, bus):
        """Listens to logind, and looks once now: an account may have signed out while Root1 was not running."""
        bus.add_signal_receiver(self.look, signal_name="SessionRemoved", dbus_interface=f"{LOGIND}.Manager",
                                bus_name=LOGIND, path="/org/freedesktop/login1")
        self.later(1, self.look)

    def look(self, *_signal, tries=0):
        """On the bus thread. An account that is signed in again, or whose state logind does not say, is left alone."""
        if not removable_media.MOUNT_ROOT.is_dir():
            return
        for uid in sorted(self.media._accounts_gone() - self._closing):
            if self.open_disks(uid):
                self._closing.add(uid)
                self.start(lambda uid=uid: self._work(uid, tries))

    def _work(self, uid, tries):
        try:
            left = self.close(uid)
        except Exception:  # noqa: BLE001 -- whatever a disk made happen, the next look tries again
            LOG.exception("The disks of a signed-out account could not be closed")
            left = ["FAILED"]
        finally:
            self._closing.discard(uid)
        if left and tries < len(AGAIN):
            self.later(AGAIN[tries], lambda: self.look(tries=tries + 1))
        elif left:
            LOG.warning("A disk of a signed-out account stays open (%s)", ", ".join(left))

    def open_disks(self, uid):
        return [row for row in self.media.disks.mounts() if (own_place(row["path"]) or (None,))[0] == uid]

    def close(self, uid):
        """Writes out and closes, as long as it takes, never by force. Returns why something is still open."""
        left = []
        for row in reversed(self.open_disks(uid)):
            if not self.media.disks.is_plugged_in(row):
                continue  # tidied below
            mark = None
            try:
                mark = self.media._start(self.media.disks.disk_of(self.media.disks.name_of(row))[0])
                self.media._flush_and_unmount(row, uid)
            except Refused as refusal:
                left.append(refusal.answer["code"])
            except (OSError, subprocess.SubprocessError) as error:
                LOG.warning("A disk could not be closed (%s)", type(error).__name__)
                left.append("FAILED")
            finally:
                if mark:
                    with self.media._guard:
                        self.media._working.discard(mark)
        with self.media._folder_lock(uid):  # someone who signs in again at once may be opening a disk
            self.media.tidy(uid)
        return left


def close_for_removal(uid, *, media=None, wait=None):
    """Before an account goes: "" when nothing of it is open any more, else a sentence that says what is."""
    end = DisksLeftOpen(media or RemovableMediaOperations(None, present=lambda _uid: False, sessions=object()))
    if end.open_disks(uid):
        left = []
        work = threading.Thread(target=lambda: left.extend(end.close(uid)), name="disks-left-open", daemon=True)
        work.start()
        work.join(REMOVAL_WAIT if wait is None else wait)
        if work.is_alive():
            return "The last data is still being written to a disk of this account"
        if end.open_disks(uid):
            return "The last data could not be written to a disk of this account" if "WRITE_FAILED" in left else "A disk of this account is still in use"
    try:
        (removable_media.MOUNT_ROOT / str(uid)).rmdir()
    except OSError:
        pass  # it had none
    return ""


def _later(seconds, work):
    from gi.repository import GLib
    GLib.timeout_add_seconds(seconds, lambda: work() and False)
