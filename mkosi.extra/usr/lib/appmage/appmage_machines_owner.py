#!/usr/bin/python3 -I
"""Make sure the folders named after one account in the shared places belong to that account.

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
  (users/.foreign).
- Absent, or moved aside: made here, empty and private, so the name is never free while a session runs.

The graphics driver's folder (/var/lib/appmage/cache/mesa/<uid>) follows the same rules: the driver takes
ready-made programs from it and doesn't ask whose they are. So does the file that names the account's AppMage
identity (/var/lib/appmage/linked-logins/<uid>.json), which starts as an empty record.
"""
import os
import secrets
import stat
import sys
import time

BASE = "/var/lib/appmage/machines/users"
BASES = (BASE, "/var/lib/appmage/cache/mesa")
ATTEMPTS = 20
LINKED = "/var/lib/appmage/linked-logins"
FIRST_PERSON = 1000   # system accounts (the login screen) get no folder made for them ...
LIVE_ACCOUNT = "appmage"   # ... except the live session's: a desktop in use, whose UID differs per image
ROOT_UID = 0   # the identity whose directories are trusted (tests substitute their own uid)


def _log(event, **fields):
    """Structured journal event (appmage_logging); a missing logger never blocks the repair."""
    try:
        sys.path.insert(0, "/usr/lib/appmage")
        from appmage_logging import StructuredLogger
        StructuredLogger("appmage-machines-owner").event("warning" if event != "repaired" else "info",
                                                         f"machines_owner.{event}", "Account folder ownership", **fields)
    except Exception:  # noqa: BLE001 - logging is best effort here
        pass


def repair(uid, base=BASE, getpwuid=None, suffix=""):
    """Return what was done: "absent" (no such place), "made", "ok", "repaired", "moved-aside" or "skipped"."""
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
        name = f"{uid}{suffix}"
        try:
            info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            return "made" if _make(parent, name, account) else "absent"
        if not (stat.S_ISREG if suffix else stat.S_ISDIR)(info.st_mode):
            return _move_aside(parent, name, account, "another-kind")
        if info.st_uid == uid:
            return "ok"
        if info.st_uid != ROOT_UID or suffix:
            return _move_aside(parent, name, account, f"owner-{info.st_uid}")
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


def _make(parent, name, account):
    """An empty private folder, or an empty record all may read, for the account. It fails when somebody was faster, and then nothing is given away."""
    uid, gid = account.pw_uid, account.pw_gid
    if uid < FIRST_PERSON and account.pw_name != LIVE_ACCOUNT:
        return False
    record = name.endswith(".json")
    if record:
        made = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=parent)  # shared-mode: fchmod() below sets it whatever the umask is
    else:
        os.mkdir(name, 0o700, dir_fd=parent)
        made = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        if record:
            os.write(made, b"{}\n")
        os.fchmod(made, 0o644 if record else 0o700)
        os.fchown(made, uid, gid)
    finally:
        os.close(made)
    return True


def _move_aside(parent, name, account, reason):
    uid = account.pw_uid
    try:
        os.mkdir(".foreign", 0o700, dir_fd=parent)
    except FileExistsError:
        pass
    holder = os.stat(".foreign", dir_fd=parent, follow_symlinks=False)
    if not stat.S_ISDIR(holder.st_mode) or holder.st_uid != ROOT_UID:
        # tmpfiles makes it at every start; whoever took the name since then doesn't stop the repair.
        os.rename(".foreign", f".untrusted-{secrets.token_hex(16)}", src_dir_fd=parent, dst_dir_fd=parent)
        os.mkdir(".foreign", 0o700, dir_fd=parent)
    holder_fd = os.open(".foreign", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        if os.fstat(holder_fd).st_uid != ROOT_UID:
            raise PermissionError("the holder is not root's")
        os.fchmod(holder_fd, 0o700)
        for attempt in range(ATTEMPTS):
            target = f"{name}-{int(time.time())}-{os.getpid()}-{attempt}"
            os.rename(name, target, src_dir_fd=parent, dst_dir_fd=holder_fd)
            try:
                _make(parent, name, account)
                break
            except FileExistsError:   # taken again in between
                if attempt == ATTEMPTS - 1:
                    raise
    finally:
        os.close(holder_fd)
    _log("moved-aside", uid=uid, reason=reason)
    return "moved-aside"


def main(argv):
    if len(argv) != 2 or not argv[1].isdigit():
        sys.stderr.write("usage: appmage_machines_owner.py <uid>\n")
        return 2
    for base, suffix in [*((base, "") for base in BASES), (LINKED, ".json")]:
        try:
            repair(argv[1], base, suffix=suffix)
        except OSError as error:
            # Never blocks the login: the session then shows its own explained Boxes message.
            _log("failed", uid=argv[1], error=error.__class__.__name__, errno=error.errno)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
