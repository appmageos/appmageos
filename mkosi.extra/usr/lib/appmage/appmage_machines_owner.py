#!/usr/bin/python3 -I
"""Repair the ownership of one account's Machines metadata directory.

Machines (Boxes, VMs, containers) keeps each person's definitions in /var/lib/appmage/machines/users/<uid>
(user-home-persistence.md "Stays in /var for every class"), owned by that account, mode 0700. Its parent is
mode 1777 so the account's own session creates it at first use.

Found on a fresh portable install, 2026-12-17: a root process resolved its uid with `getuid() || 1000`, so
uid 0 became 1000 and it created users/1000 as root:root 0700 while 1000 was not signed in. The
person's session then failed every Box listing with EACCES: App Center could not list or install an Android,
Windows, Ubuntu or Arch app. The store is fixed, but an install that already carries the directory needs
this repair. It runs as root once per login, before the account's session server
(appmage-home-data@<uid>.service), and never needs the person to do anything.

Rules (machines-app.md section 15, "Permissions must isolate user stores"):
- Owned by the account already: nothing is touched and nothing is walked.
- Owned by root: made by our own root process, so trusted. Every entry is given to the account without
  following a link, and the directory gets mode 0700.
- Owned by another account (the 1777 parent lets anyone create any name): never adopted, since its contents
  are not trusted. It is moved aside, still under that account's own ownership, to a root-only folder
  (users/.foreign), and the session creates a fresh one.
"""
import os
import stat
import sys
import time

BASE = "/var/lib/appmage/machines/users"
ROOT_UID = 0   # the identity whose directories are trusted (tests substitute their own uid)


def _log(event, **fields):
    """Structured journal event (appmage_logging); a missing logger never blocks the repair."""
    try:
        sys.path.insert(0, "/usr/lib/appmage")
        from appmage_logging import StructuredLogger
        StructuredLogger("appmage-machines-owner").event("warning" if event != "repaired" else "info",
                                                         f"machines_owner.{event}", "Machines directory ownership", **fields)
    except Exception:  # noqa: BLE001 - logging is best effort here
        pass


def repair(uid, base=BASE, getpwuid=None):
    """Return what was done: "absent", "ok", "repaired", "moved-aside" or "skipped"."""
    import pwd
    uid = int(uid)
    if uid <= 0 or uid == ROOT_UID:
        return "skipped"
    try:
        account = (getpwuid or pwd.getpwuid)(uid)
    except KeyError:
        return "skipped"
    gid = account.pw_gid
    try:
        parent = os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return "absent"
    try:
        name = str(uid)
        try:
            info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            return "absent"
        if not stat.S_ISDIR(info.st_mode):
            return _move_aside(parent, name, uid, "not-a-directory")
        if info.st_uid == uid:
            return "ok"
        if info.st_uid != ROOT_UID:
            return _move_aside(parent, name, uid, f"owner-{info.st_uid}")
        top = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            count = 0
            for _root, dirs, files, root_fd in os.fwalk(dir_fd=top, follow_symlinks=False):
                for entry in dirs + files:
                    entry_info = os.stat(entry, dir_fd=root_fd, follow_symlinks=False)
                    if entry_info.st_uid == ROOT_UID:
                        os.chown(entry, uid, gid, dir_fd=root_fd, follow_symlinks=False)
                        count += 1
            os.fchown(top, uid, gid)
            os.fchmod(top, 0o700)
        finally:
            os.close(top)
        _log("repaired", uid=uid, entries=count)
        return "repaired"
    finally:
        os.close(parent)


def _move_aside(parent, name, uid, reason):
    try:
        os.mkdir(".foreign", 0o700, dir_fd=parent)
    except FileExistsError:
        pass
    holder = os.stat(".foreign", dir_fd=parent, follow_symlinks=False)
    if not stat.S_ISDIR(holder.st_mode) or holder.st_uid != ROOT_UID:
        _log("refused", uid=uid, reason="foreign-holder-not-root")
        return "skipped"
    holder_fd = os.open(".foreign", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        os.fchmod(holder_fd, 0o700)
        target = f"{name}-{int(time.time())}-{os.getpid()}"
        os.rename(name, target, src_dir_fd=parent, dst_dir_fd=holder_fd)
    finally:
        os.close(holder_fd)
    _log("moved-aside", uid=uid, reason=reason)
    return "moved-aside"


def main(argv):
    if len(argv) != 2 or not argv[1].isdigit():
        sys.stderr.write("usage: appmage_machines_owner.py <uid>\n")
        return 2
    try:
        repair(argv[1])
    except OSError as error:
        # Never blocks the login: the session then shows its own explained Boxes message.
        _log("failed", uid=argv[1], error=error.__class__.__name__, errno=error.errno)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
