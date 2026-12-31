"""Per-account cache policy (0.3): a low-space safety valve, never a routine trim.

Where an account's cache lives is decided by the user-dirs resolver (appmage_user_dirs.py):
/var/cache/appmage/users/<uid> for every account, on a persistent No_COW Btrfs subvolume (see
appmage-portable-write-policy.sh).

The OS does not cap or trim caches. Sizing a cache is its app's job
(an OS trim under a running app can break it, e.g. WebKit's disk-cache salt), and on a
desktop a cache of tens of GB is normal. Clearing a cache is the person's choice (Settings,
storage). The only OS action is a safety valve for a nearly full disk: when the var file system
has less than LOW_SPACE_FLOOR free (2 GiB, the same free-space floor the installer keeps on a
target var, disk-encryption-and-home-storage.md), or less than LOW_SPACE_FRACTION (5%) of a small
one, the caches of accounts with no running user manager are emptied, largest first, until the
floor is met again. A running account is never touched; at its own login (before user@<uid>)
it has no manager yet, so its cache can be emptied then. What was cleared is written to
CLEARED_STATE for the person's notification.

Runs as root: `login <uid>` from appmage-cache-policy@<uid>.service (before user@<uid>), and
`low-space` from appmage-cache-trim.service (beside every login and daily, low I/O priority).
Deletion walks with directory fds and never follows a symlink, so a user cannot point it
outside the cache.
"""

from __future__ import annotations

import json
import os
import stat
import sys
import time

VAR_CACHE_USERS = "/var/cache/appmage/users"
# The one low-space threshold (system-monitor-widgets.md, One resource monitor). The session's storage model keeps the
# identical values (system-ui-server helpers/storage-space.js LOW_SPACE_FLOOR_BYTES /
# LOW_SPACE_FRACTION); tests/storage-one-monitor.test.js fails when they differ.
LOW_SPACE_FLOOR = 2 * 1024 ** 3
LOW_SPACE_FRACTION = 0.05
CLEARED_STATE = "/run/appmage/cache-cleared.json"


class Env:
    """File-system roots, injectable for tests."""

    def __init__(self, root="/", sysfs="/sys"):
        self.root = str(root)
        self.sysfs = str(sysfs)

    def p(self, absolute):
        return os.path.join(self.root, str(absolute).lstrip("/")) if self.root != "/" else str(absolute)


def _log(event, **fields):
    try:
        from appmage_logging import StructuredLogger  # type: ignore
        StructuredLogger("appmage-cache-policy").event("info", f"cache_policy.{event}", event, **fields)
    except Exception:  # noqa: BLE001 - logging must never break the policy
        print(json.dumps({"event": event, **fields}), file=sys.stderr)


def resolve_cache(uid, env=None):
    """(cache path, resolver info) from the resolver; the /var tier when it is unavailable."""
    env = env or Env()
    try:
        lib = env.p("/usr/lib/appmage")
        if lib not in sys.path:
            sys.path.insert(0, lib)
        import appmage_user_dirs  # type: ignore
        info = appmage_user_dirs.resolve(int(uid))
        return info.get("cache") or f"{VAR_CACHE_USERS}/{int(uid)}", info
    except Exception:  # noqa: BLE001 - resolver absent (pre-homedata) or account unknown
        return f"{VAR_CACHE_USERS}/{int(uid)}", None


def low_space_threshold(size):
    """Low below min(LOW_SPACE_FLOOR, LOW_SPACE_FRACTION of the volume); root-side users
    (this valve, the platform disk.varSpace leaf) call this, never their own percentage."""
    return min(LOW_SPACE_FLOOR, int(size * LOW_SPACE_FRACTION))


def free_space(path):
    """(free bytes, threshold, low?) for the file system holding path."""
    usage = os.statvfs(path)
    size, free = usage.f_blocks * usage.f_frsize, usage.f_bavail * usage.f_frsize
    threshold = low_space_threshold(size)
    return free, threshold, free < threshold


def cache_size(path):
    total = 0
    for _current, _dirs, names, dirfd in os.fwalk(path, follow_symlinks=False):
        for name in names:
            try:
                st = os.stat(name, dir_fd=dirfd, follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISREG(st.st_mode):
                total += st.st_blocks * 512
    return total


def clear(path):
    """Empties the cache directory (keeps the directory itself). Never follows a symlink: the
    walk opens every directory with O_NOFOLLOW below the cache root and unlinks links as links."""
    if not os.path.isdir(path) or os.path.islink(path):
        return {"path": path, "skipped": "missing"}
    freed = cache_size(path)
    for _current, dirs, names, dirfd in os.fwalk(path, topdown=False, follow_symlinks=False):
        for name in names:
            try:
                os.unlink(name, dir_fd=dirfd)
            except OSError:
                pass
        for name in dirs:
            try:
                os.rmdir(name, dir_fd=dirfd)
            except OSError:
                try:
                    os.unlink(name, dir_fd=dirfd)  # a symlink to a directory is listed in dirs
                except OSError:
                    pass
    return {"path": path, "freed": freed}


def account_active(uid, env=None):
    """True while the account's user manager runs (its private socket exists)."""
    env = env or Env()
    return os.path.exists(env.p(f"/run/user/{int(uid)}/systemd/private"))


def _listdir(path):
    try:
        return sorted(os.listdir(path))
    except OSError:
        return []


def _record(env, cleared):
    path = env.p(CLEARED_STATE)
    try:
        os.makedirs(os.path.dirname(path), mode=0o755, exist_ok=True)  # shared-mode: /run/appmage, which tmpfiles makes
        previous = []
        if os.path.exists(path):
            with open(path) as handle:
                previous = json.load(handle).get("cleared", [])
        stamped = [{**entry, "at": int(time.time())} for entry in cleared]
        # Readable by every session (no paths beyond the cache tier's, which are not secret):
        # each signed-in person is told at login what was cleared and for whom.
        with open(path + ".tmp", "w") as handle:
            json.dump({"cleared": (previous + stamped)[-50:]}, handle)
        os.chmod(path + ".tmp", 0o644)
        os.replace(path + ".tmp", path)
    except (OSError, ValueError):
        pass


def _account_name(uid):
    try:
        import pwd
        return pwd.getpwuid(int(uid)).pw_name
    except (KeyError, ImportError):
        return None


def accounts(env=None):
    """UIDs with a /var cache tier or a runtime directory."""
    env = env or Env()
    uids = set()
    for name in _listdir(env.p(VAR_CACHE_USERS)) + _listdir(env.p("/run/user")):
        if name.isdecimal():
            uids.add(int(name))
    return sorted(uids)


def low_space(env=None, only_uid=None):
    """The safety valve: nothing unless the var file system is below its free-space floor; then
    the caches of accounts without a running user manager are emptied, largest first, until it
    is above the floor again."""
    env = env or Env()
    base = env.p(VAR_CACHE_USERS)
    probe = base if os.path.isdir(base) else env.p("/var")
    free, threshold, low = free_space(probe)
    result = {"free": free, "threshold": threshold, "low": low, "cleared": [], "keptRunning": []}
    if not low:
        return result
    candidates = []
    for uid in ([int(only_uid)] if only_uid is not None else accounts(env)):
        cache, _info = resolve_cache(uid, env)
        if account_active(uid, env):
            result["keptRunning"].append(uid)
            continue
        candidates.append((cache_size(env.p(cache)) if os.path.isdir(env.p(cache)) else 0, uid, cache))
    for size, uid, cache in sorted(candidates, reverse=True):
        if size <= 0:
            continue
        done = clear(env.p(cache))
        result["cleared"].append({"uid": uid, "name": _account_name(uid), "cache": cache,
                                  "freed": done.get("freed", 0)})
        free, threshold, low = free_space(probe)
        if not low:
            break
    result.update(free=free, low=low)
    if result["cleared"]:
        _record(env, result["cleared"])
    _log("low_space", **result)
    return result


def login(uid, env=None):
    """Before the user manager starts: records where the account's cache is and, only when the
    disk is critically low, empties this account's cache while none of its apps runs."""
    env = env or Env()
    cache, _info = resolve_cache(uid, env)
    result = {"uid": int(uid), "cache": cache}
    valve = low_space(env, only_uid=uid)
    if valve["low"] or valve["cleared"]:
        result["lowSpace"] = valve
    _log("login", **result)
    return result


def main(argv):
    if len(argv) >= 3 and argv[1] == "login" and argv[2].isdecimal():
        print(json.dumps(login(int(argv[2]))))
        return 0
    if len(argv) == 2 and argv[1] == "low-space":
        print(json.dumps(low_space()))
        return 0
    print("usage: appmage-cache-policy login <uid> | low-space", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
