"""Where each account's per-user app data and settings live: the one resolver.

Since 0.3 (a release gate): a person's app data and settings live in their
home folder. Every consumer asks this module:
user-session-server@.service (ExecStartPre writes its EnvironmentFile), the user manager
(user-environment generator), the gateway and scripts (the `appmage-user-dirs` CLI) and Root1
(import). No other file builds these paths. Spec: user-home-persistence.md section 1b.

Account classes:
  human  - a homed account (backing store /home/<name>.homedir: a subvolume home, or a 0.2
           directory home) on a persistent /var. Layout "home": ~/.config, ~/.local/share,
           ~/.local/state.
  live   - the same account kind on the live/installer medium (/var is a tmpfs seeded by the
           initrd, marker /run/appmage/live-var-size). Its home is on that same tmpfs, nothing
           persists, so it keeps the "var" layout and is never migrated: no copy doubling RAM
           during an install.
  system - the greeter, root, system and non-homed accounts. Layout "var":
           /var/lib/appmage/users/<uid>/{config,data,state}, readable before any login.

The cache: every account keeps /var/cache/appmage/users/<uid>, the cache tier managed by the cache
policy (persistent, slow-device write limits). On a protected install it is inside
the encrypted var like everything else (disk-encryption-and-home-storage.md). Bulk software
stores stay in /var/lib/appmage/users/<uid> for every
class (scope A for 0.3): the Flatpak user installation (software, not personal data; Flatpak app
data is ~/.var/app in the home) and Waydroid's data (Android UIDs cannot be chowned inside an
idmapped homed home). Podman layers are /var/lib/appmage/containers/<user> (containers.md).

A human account whose home is not active (logged out, locked) never gets home paths: creating
/home/<name>/... then would write under the bare mount point and break homed activation.
"""

from __future__ import annotations

import json
import os
import pathlib
import pwd
import re
import shutil
import stat
import subprocess
import sys
import time
import types

if __name__ == "__main__":
    # _run_as_user() starts this file with -I, which finds no neighbours: name their folder, which is root's.
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import appmage_modes  # noqa: E402

VAR_USERS = "/var/lib/appmage/users"
VAR_CACHE_USERS = "/var/cache/appmage/users"
STATUS_DIR = "/var/lib/appmage/home-data"
QUARANTINE_DIR = "/var/lib/appmage/home-data-migrated"
LIVE_MARKER = "/run/appmage/live-var-size"
HOME_ROOT = "/home"

MARKER = ".local/state/appmage/home-data.json"
STAGING = ".local/state/appmage/.home-data-staging"
JOURNAL = ".local/state/appmage/.home-data-journal"
LAYOUT_VERSION = 1

# What moves where, relative to the old /var root and to the home.
TREES = (("config", ".config"), ("data", ".local/share"), ("state", ".local/state"))
# Loose files and folders in the old /var root (session secrets, agent token, Supernet state, ...).
LOOSE_TARGET = ".local/state/appmage"
# Stays in /var for every class (see module docstring). Relative to the old /var root.
# Waydroid's launchers: the Android box writes them with XDG_DATA_HOME=<store>/data
# (waydroidEnvironment), so they stay beside its data.
STAYS = ("data/flatpak", "data/waydroid", "data/containers", "data/applications/waydroid.*")
# Root's stamp of the homed account uuid that owns the store (never moved; see _check_owner).
OWNER_FILE = ".owner-uuid"
# Rotated, re-creatable files deleted before the move is sized (trimmed, never copied). The
# Assistant turn trace keeps one rotation (AgentTurnTrace MAX_BYTES); the rotation is dropped.
DISPOSABLE = ("config/desktop-config/agent/turn-trace.jsonl.1",)
# Pure caches kept in data folders before 0.3 (claude-cache): WebKit's disk cache and
# Cache Storage of the browser and its profiles (…/browser/profiles/<id>/). The browser now keeps
# them in the cache tier; directories of these names are never copied or counted.
DISPOSABLE_DIRS = ("WebKitCache", "CacheStorage")
# Never copied into the home (claude-boxes, 2026-12-16): the keyring's old plaintext key. Its
# replacement default.key.cred (systemd-creds, bound to the account, not the path) moves with the
# keyring; the old key goes to the root-only holding folder with the rest of the old copy.
NEVER_COPIED = ("config/appmage/keyring/default.key",)
KEYRING_CRED = "config/appmage/keyring/default.key.cred"
# Kept free on the home file system after the move.
MIN_HEADROOM = 64 * 1024 * 1024
HEADROOM_RATIO = 0.05
# A move must finish well inside appmage-home-data@.service's TimeoutStartSec (30 min): the copy
# is killed at COPY_TIMEOUT, and a move estimated (at a slow USB home's rate) to take longer than
# MAX_LOGIN_MOVE_SECONDS is not started at login at all ("too-large", shown as a warning).
COPY_TIMEOUT = 25 * 60
MAX_LOGIN_MOVE_SECONDS = 20 * 60
MOVE_BYTES_PER_SECOND = 20 * 1024 * 1024
# Status codes that keep the old layout and are shown to the person.
WARNING_CODES = ("low-space", "copy-failed", "interrupted", "too-large", "keyring-not-converted", "foreign-data", "unreadable")

KEYS = ("config", "data", "state", "cache", "store", "appState", "flatpak", "waydroid", "home", "layout", "class")


class HomeInactive(RuntimeError):
    """A human account's home is not active; its home paths must not be used."""


def _unescape_mountinfo(field):
    return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), field)


def is_mount_point(path, mountinfo="/proc/self/mountinfo"):
    """True when `path` is a mount point in this mount namespace.

    `os.path.ismount` compares device numbers with the parent, so it misses a bind
    mount from the same file system: homed's directory and subvolume homes are such
    bind mounts of /home (found on a test VM, 2026-12-16), and were then taken for
    inactive. The kernel's mount table is the authority.
    """
    target = os.path.normpath(str(path))
    try:
        with open(mountinfo, encoding="utf-8", errors="surrogateescape") as handle:
            for line in handle:
                fields = line.split(" ")
                if len(fields) > 4 and _unescape_mountinfo(fields[4]) == target:
                    return True
    except OSError:
        return os.path.ismount(target)
    return False


class Env:
    """File-system roots, injectable for tests."""

    def __init__(self, root="/", getpwuid=pwd.getpwuid, ismount=is_mount_point, account_uuid=None):
        self.root = str(root)
        self.getpwuid = getpwuid
        self.ismount = ismount
        self.account_uuid = account_uuid or _account_uuid

    def p(self, absolute):
        return os.path.join(self.root, str(absolute).lstrip("/")) if self.root != "/" else str(absolute)


def _account_uuid(name):
    """The homed record's uuid (the identity upgrade stamps one on every account), or None."""
    try:
        out = subprocess.run(["userdbctl", "--output=json", "user", name], capture_output=True,
                             text=True, timeout=5, check=False)
        value = json.loads(out.stdout or "{}").get("uuid") if out.returncode == 0 else None
        return value if isinstance(value, str) and value else None
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def _exists(path):
    return os.path.lexists(path)


def has_homed_home(name, env=None):
    """Whether NAME has a homed home here: /home/<name>.homedir (a subvolume or directory home), or
    an image home a development build made before 0.3 (/home/<name>.home), which is still a
    person's home and keeps their app data in it."""
    env = env or Env()
    return any(_exists(env.p(f"{HOME_ROOT}/{name}{suffix}")) for suffix in (".homedir", ".home"))


def account_class(uid, env=None):
    env = env or Env()
    uid = int(uid)
    try:
        account = env.getpwuid(uid)
    except KeyError:
        return "system", None
    name, home = account.pw_name, account.pw_dir
    if uid < 1000 or uid == 65534:
        return "system", account
    if not has_homed_home(name, env):
        return "system", account
    if home == "/":
        # systemd-homed reports an inactive (signed-out, locked) home as "/" with its fallback
        # shell (test VM, 2026-12-16). Its home is still /home/<name>: same class, home not active.
        account = types.SimpleNamespace(pw_name=name, pw_uid=account.pw_uid, pw_gid=account.pw_gid,
                                        pw_dir=f"{HOME_ROOT}/{name}", pw_shell=getattr(account, "pw_shell", ""))
    elif home != f"{HOME_ROOT}/{name}":
        return "system", account
    if _exists(env.p(LIVE_MARKER)):
        return "live", account
    return "human", account


def var_root(uid):
    return f"{VAR_USERS}/{int(uid)}"


def read_marker(home, uid, env):
    try:
        # Root reads it from a tree the account controls: no link, no FIFO, the account's own file.
        data = json.loads(_read_small(os.path.join(env.p(home), MARKER), uid=uid))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("uid") != int(uid) or data.get("version") != LAYOUT_VERSION:
        return None
    return data


def read_status(uid, env):
    try:
        data = json.loads(pathlib.Path(env.p(STATUS_DIR), f"{int(uid)}.json").read_text())
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _relative_skipped(rel):
    import fnmatch
    return any(fnmatch.fnmatchcase(rel, pattern) for pattern in STAYS)


def movable(uid, env):
    """[(relative path in the old /var root, destination relative to the home)] still to move."""
    root = pathlib.Path(env.p(var_root(uid)))
    plan = []
    try:
        entries = sorted(os.listdir(root))
    except OSError:
        return plan
    trees = dict(TREES)
    for name in entries:
        if name in trees and (root / name).is_dir() and not (root / name).is_symlink():
            for child in sorted(os.listdir(root / name)):
                rel = f"{name}/{child}"
                if _relative_skipped(rel):
                    continue
                if any(d == rel or d.startswith(rel + "/") for d in STAYS):
                    # A tree holding a store that stays: move its other children one level down.
                    for grandchild in sorted(os.listdir(root / rel)):
                        sub = f"{rel}/{grandchild}"
                        if not _relative_skipped(sub):
                            plan.append((sub, f"{trees[name]}/{child}/{grandchild}"))
                    continue
                if not _relative_skipped(rel):
                    plan.append((rel, f"{trees[name]}/{child}"))
        elif name not in trees and name != OWNER_FILE:
            plan.append((name, f"{LOOSE_TARGET}/{name}"))
    return plan


def resolve(uid, env=None):
    """The account's per-user locations. Never creates anything."""
    env = env or Env()
    uid = int(uid)
    klass, account = account_class(uid, env)
    store = var_root(uid)
    result = {
        "uid": uid, "name": account.pw_name if account else None, "home": account.pw_dir if account else None,
        "class": klass, "store": store, "cache": f"{VAR_CACHE_USERS}/{uid}",
        "flatpak": f"{store}/data/flatpak", "waydroid": f"{store}/data/waydroid",
        "homeActive": None, "warning": None,
    }
    layout = "var"
    if klass == "human":
        home = account.pw_dir
        active = bool(env.ismount(env.p(home)))
        result["homeActive"] = active
        status = read_status(uid, env)
        if read_marker(home, uid, env) is not None:
            layout = "home"
        elif not movable(uid, env):
            layout = "home"
        if layout == "var" and status and status.get("status") == "failed" and status.get("code") in WARNING_CODES:
            result["warning"] = status.get("code") or "failed"
    if layout == "home":
        home = account.pw_dir
        result.update(config=f"{home}/.config", data=f"{home}/.local/share", state=f"{home}/.local/state",
                      appState=f"{home}/{LOOSE_TARGET}")
    else:
        # appState: the session's own loose files (session/elevation secrets, agent token, machine
        # account, Supernet and update state). In the var layout they stay in the store root.
        result.update(config=f"{store}/config", data=f"{store}/data", state=f"{store}/state", appState=store)
    result["layout"] = layout
    return result


def environment(info):
    """The session environment for one account (EnvironmentFile / user environment generator)."""
    in_home = info["layout"] == "home" or info["cache"].startswith(f"{info['home']}/")
    if info["class"] == "human" and in_home and not info["homeActive"]:
        raise HomeInactive(f"home of uid {info['uid']} is not active")
    return {
        "XDG_CONFIG_HOME": info["config"], "XDG_DATA_HOME": info["data"], "XDG_STATE_HOME": info["state"],
        "XDG_CACHE_HOME": info["cache"], "FLATPAK_USER_DIR": info["flatpak"], "APPMAGE_USER_STORE": info["store"],
        "APPMAGE_STATE_DIR": info["appState"],
        "APPMAGE_HOME_DATA": info["layout"], "APPMAGE_HOME_DATA_WARNING": info["warning"] or "",
    }


def shell_environment(info):
    """The web-native shell's own units (appmage-web-shell.conf): only the cache and data homes, as
    before 0.3. XDG_CONFIG_HOME/XDG_STATE_HOME stay GLib's defaults (~/.config, where GTK and the
    skeleton settings live) for every class, so a greeter, live or not-yet-moved account is not
    pointed at /var for its GTK settings."""
    values = environment(info)
    return {key: values[key] for key in ("XDG_CACHE_HOME", "XDG_DATA_HOME")}


def format_env(values):
    for key, value in values.items():
        if "\n" in value or "\0" in value:
            raise ValueError(f"unsafe value for {key}")
    return "".join(f"{key}={value}\n" for key, value in values.items())


def get(info, key):
    return {"store": info["store"], "class": info["class"], "layout": info["layout"]}.get(key, info.get(key))


# ---------------------------------------------------------------------------------------------
# Migration (0.2 and 0.3-dev /var layout -> home). Root runs `migrate`; the copy itself runs as
# the account (`copy_as_user`) so ownership and homed's idmapping are never in question.
#
# Root never acts by path inside a tree the account controls (review 2026-12-16): it reads only
# regular files opened O_NOFOLLOW|O_NONBLOCK, moves the old copy aside by renaming the whole
# /var/lib/appmage/users/<uid> entry (its parent is root-owned) into the root-only holding folder,
# moves the stores that stay back with directory fds opened O_NOFOLLOW, and deletes with
# shutil.rmtree's fd-based walk, which never follows a link.
# ---------------------------------------------------------------------------------------------

def tree_size(path):
    total = 0
    path = pathlib.Path(path)
    if path.is_symlink() or not path.is_dir():
        try:
            return path.lstat().st_size + 4096
        except OSError:
            return 0
    for current, dirs, files in os.walk(path):
        dirs[:] = [d for d in dirs if d not in DISPOSABLE_DIRS]
        total += 4096
        for name in files:
            try:
                total += os.lstat(os.path.join(current, name)).st_size + 4096
            except OSError:
                pass
    return total


def _write_status(uid, env, **fields):
    directory = pathlib.Path(env.p(STATUS_DIR))
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(directory, 0o755)
    target = directory / f"{int(uid)}.json"
    tmp = directory / f".{int(uid)}.json.tmp"
    data = {"uid": int(uid), "at": int(time.time()), **fields}
    with open(tmp, "w") as handle:
        json.dump(data, handle)
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(tmp, 0o644)
    os.replace(tmp, target)
    return data


def _fsync_dir(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    except OSError:
        return
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _syncfs(path):
    """Flushes the whole file system holding path (every file the move wrote, not only parents)."""
    import ctypes
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.syncfs(fd) != 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error))
    finally:
        os.close(fd)


def _open_dir(name, dir_fd=None):
    return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dir_fd)


def _backup_name(path):
    candidate = f"{path}.pre-0.3"
    n = 1
    while os.path.lexists(candidate):
        n += 1
        candidate = f"{path}.pre-0.3.{n}"
    return candidate


def _merge(src, dst, journal, moved):
    """Moves src (in staging) to dst (in the home). The copy from /var wins; a different home file
    is kept beside it as <name>.pre-0.3. Paths already moved by an interrupted run are replaced.
    Only used before the account has a marker: after it, the home always wins (leftovers go to a
    separate recovery folder, see _recover_leftovers)."""
    if dst in moved and os.path.lexists(dst):
        # Moved by an interrupted earlier run: replace it with this run's copy.
        if os.path.isdir(dst) and not os.path.islink(dst):
            shutil.rmtree(dst)
        else:
            os.unlink(dst)
    if os.path.isdir(src) and not os.path.islink(src) and os.path.isdir(dst) and not os.path.islink(dst):
        for name in sorted(os.listdir(src)):
            _merge(os.path.join(src, name), os.path.join(dst, name), journal, moved)
        os.rmdir(src)
        return
    if os.path.lexists(dst):
        os.rename(dst, _backup_name(dst))
    os.makedirs(os.path.dirname(dst), mode=0o755, exist_ok=True)  # shared-mode: the person passes through
    journal.write(dst + "\n")
    journal.flush()
    os.fsync(journal.fileno())
    os.rename(src, dst)


FICLONE = 0x40049409


def _copy_file(src, dst):
    """A regular file only (opened O_NOFOLLOW|O_NONBLOCK, so a FIFO can never block); reflink when
    the file system can, else a plain copy."""
    import fcntl
    sfd = os.open(src, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        info = os.fstat(sfd)
        if not stat.S_ISREG(info.st_mode):
            return False
        dfd = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            try:
                fcntl.ioctl(dfd, FICLONE, sfd)
            except OSError:
                offset = 0
                while offset < info.st_size:
                    sent = os.sendfile(dfd, sfd, offset, min(info.st_size - offset, 64 * 1024 * 1024))
                    if sent == 0:
                        break
                    offset += sent
        finally:
            os.close(dfd)
    finally:
        os.close(sfd)
    shutil.copystat(src, dst, follow_symlinks=False)
    return True


def _copy_entry(src, dst, skip):
    """Directories, regular files and symlinks (as links). FIFOs, sockets and devices are never
    copied: a FIFO would block the login, a device cannot be made by the account anyway."""
    info = os.lstat(src)
    if stat.S_ISLNK(info.st_mode):
        os.symlink(os.readlink(src), dst)
    elif stat.S_ISREG(info.st_mode):
        _copy_file(src, dst)
    elif stat.S_ISDIR(info.st_mode):
        os.mkdir(dst, 0o700)
        for name in sorted(os.listdir(src)):
            child = os.path.join(src, name)
            if name in DISPOSABLE_DIRS and os.path.isdir(child) and not os.path.islink(child):
                continue
            if child not in skip:
                _copy_entry(child, os.path.join(dst, name), skip)
        shutil.copystat(src, dst, follow_symlinks=False)


def copy_as_user(plan, env=None):
    """Runs as the account. plan = {uid, home, store, entries: [[rel, dest], ...], uuid,
    copyPlainKey, recover}. recover: leftovers found after the marker go to a fresh folder,
    nothing in the home is replaced and the marker is left as it is."""
    env = env or Env()
    home = env.p(plan["home"])
    store = env.p(plan["store"])
    recover = bool(plan.get("recover"))
    staging = os.path.join(home, STAGING)
    journal_path = os.path.join(home, JOURNAL)
    for rel in DISPOSABLE:
        # Trimmed by the account itself (its own files), never followed by root.
        try:
            os.unlink(os.path.join(store, rel))
        except OSError:
            pass
    os.makedirs(os.path.dirname(staging), mode=0o700, exist_ok=True)
    shutil.rmtree(staging, ignore_errors=True)
    os.makedirs(staging, mode=0o700)
    never = () if plan.get("copyPlainKey") else NEVER_COPIED
    skip = {os.path.join(store, n) for n in never + DISPOSABLE}
    try:
        for index, (rel, _dest) in enumerate(plan["entries"]):
            source = os.path.join(store, rel)
            if source in skip or not os.path.lexists(source):
                continue
            _copy_entry(source, os.path.join(staging, str(index)), skip)
        if not recover:
            rewrite_json_paths(staging, plan["store"], plan["home"])
            rewrite_sqlite_paths(staging, plan["entries"], plan["store"], plan["home"])
        for current, dirs, files in os.walk(staging):
            for name in files:
                path = os.path.join(current, name)
                if os.path.islink(path):
                    continue
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
            _fsync_dir(current)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    moved = set()
    try:
        with open(journal_path) as previous:
            moved = set(line.strip() for line in previous if line.strip())
    except OSError:
        pass
    with open(journal_path, "a") as journal:
        os.chmod(journal_path, 0o600)
        for index, (_rel, dest) in enumerate(plan["entries"]):
            if not os.path.lexists(os.path.join(staging, str(index))):
                continue
            _merge(os.path.join(staging, str(index)), os.path.join(home, dest), journal, moved)
    shutil.rmtree(staging, ignore_errors=True)
    # Every moved file is on disk before the marker says the home holds the data.
    _syncfs(home)
    if not recover:
        marker = os.path.join(home, MARKER)
        os.makedirs(os.path.dirname(marker), mode=0o700, exist_ok=True)
        tmp = marker + ".tmp"
        with open(tmp, "w") as handle:
            json.dump({"version": LAYOUT_VERSION, "uid": int(plan["uid"]), "name": plan.get("name"), "uuid": plan.get("uuid"),
                       "migratedAt": int(time.time()), "entries": len(plan["entries"]),
                       "moved": [dest for _rel, dest in plan["entries"]]}, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, marker)
        _fsync_dir(os.path.dirname(marker))
    os.unlink(journal_path)
    _syncfs(home)


REWRITE_MAX = 4 * 1024 * 1024


def path_rewrites(store, home):
    """Old absolute prefixes -> new ones; stores that stay in /var are kept."""
    keep = [f"{store}/{rel.rstrip('*')}" for rel in STAYS]
    moves = [(f"{store}/{old}", f"{home}/{new}") for old, new in TREES]
    return keep, moves + [(f"{store}/", f"{home}/{LOOSE_TARGET}/")]


def rewrite_json_paths(root, store, home):
    """Settings files hold absolute paths (the keyring's settings.json names its default.db): point
    the ones into the old /var copy at the moved files. Only JSON files, only whole path parts."""
    for current, _dirs, files in os.walk(root):
        for name in files:
            target = os.path.join(current, name)
            if not name.endswith(".json") or os.path.islink(target) or os.path.getsize(target) > REWRITE_MAX:
                continue
            try:
                with open(target, encoding="utf-8") as handle:
                    text = handle.read()
            except (OSError, UnicodeDecodeError):
                continue
            if store + "/" not in text:
                continue
            text = _rewrite_text(text, store, home)
            mode = stat.S_IMODE(os.stat(target).st_mode)
            tmp = target + ".home-data.tmp"
            with open(tmp, "w", encoding="utf-8") as handle:
                handle.write(text)
            os.chmod(tmp, mode)
            os.replace(tmp, target)


# SQLite columns that feed paths back to a model or an app (a test-laptop scan 2026-12-16: only the Assistant's
# thread summaries and memory texts; message transcripts are history and stay as they were said).
SQLITE_REWRITES = (("config/desktop-config/ai-agent/threads.db", "threads", "compacted_summary"),
                   ("config/desktop-config/ai-agent/threads.db", "memory_vectors", "text"))


def _rewrite_text(text, store, home):
    """Each old prefix only where a whole path part ends (…/config, not …/configuration: that one is
    a loose entry and goes to the loose target)."""
    import re
    keep, moves = path_rewrites(store, home)
    table = dict(moves)
    table.update({prefix: prefix for prefix in keep})
    alternatives = sorted(table, key=len, reverse=True)
    pattern = re.compile("|".join(
        re.escape(prefix) + ("" if prefix.endswith(("/", ".")) else r"(?![A-Za-z0-9_.\-])") for prefix in alternatives))
    return pattern.sub(lambda match: table[match.group(0)], text)


def rewrite_sqlite_paths(staging, entries, store, home):
    """One transaction per database; a database that cannot be opened is left as it was."""
    import sqlite3
    for db_rel, table, column in SQLITE_REWRITES:
        for index, (rel, _dest) in enumerate(entries):
            if not db_rel.startswith(rel + "/"):
                continue
            db = os.path.join(staging, str(index), db_rel[len(rel) + 1:])
            if not os.path.isfile(db) or os.path.islink(db):
                continue
            try:
                con = sqlite3.connect(db, timeout=5)
                with con:
                    rows = con.execute(f'SELECT rowid, "{column}" FROM "{table}" WHERE "{column}" LIKE ?',
                                       (f"%{store}/%",)).fetchall()
                    for rowid, value in rows:
                        con.execute(f'UPDATE "{table}" SET "{column}" = ? WHERE rowid = ?',
                                    (_rewrite_text(value, store, home), rowid))
                con.close()
            except sqlite3.Error:
                pass


def _run_as_user(account, plan):
    """Re-executes this module as the account to copy into its home."""
    cmd = ["setpriv", f"--reuid={account.pw_uid}", f"--regid={account.pw_gid}", "--init-groups",
           "--reset-env", sys.executable, "-I", os.path.abspath(__file__), str(account.pw_uid), "--copy-as-user"]
    result = subprocess.run(cmd, input=json.dumps(plan), text=True, capture_output=True, timeout=COPY_TIMEOUT)
    if result.returncode != 0:
        raise RuntimeError((result.stderr or "copy failed").strip().splitlines()[-1][:300])


def _read_small(path, uid=None, limit=1024 * 1024):
    """A small regular file, read without following a final link and without blocking on a FIFO.
    uid: the file must belong to that account (root reads files in a tree the account controls)."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit or (uid is not None and info.st_uid != int(uid)):
            raise OSError(f"{path}: not a small regular file of the account")
        return os.read(fd, limit + 1).decode("utf-8")
    finally:
        os.close(fd)


def _check_owner(uid, env, uuid):
    """The store belongs to this account: a directory it owns, and (once stamped) the same homed
    uuid. A reused uid must not inherit an earlier account's data. Stamped on first
    sight by root; account removal moves the store away (account_storage retire)."""
    store = env.p(var_root(uid))
    try:
        info = os.lstat(store)
    except FileNotFoundError:
        return None
    except OSError:
        return "unreadable"
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != int(uid):
        return "foreign-data"
    try:
        owner = _read_small(os.path.join(store, OWNER_FILE), limit=256).strip()
    except FileNotFoundError:
        owner = None
    except OSError:
        return "foreign-data"
    if uuid and owner and owner != uuid:
        return "foreign-data"
    if uuid and not owner:
        try:
            fd = _open_dir(store)
            try:
                out = appmage_modes.create(OWNER_FILE, 0o644, dir_fd=fd)
                try:
                    os.write(out, (uuid + "\n").encode())
                    os.fsync(out)
                finally:
                    os.close(out)
            finally:
                os.close(fd)
        except OSError:
            pass
    return None


def _marker_verified(marker, home, env):
    """Every destination the marker names exists in the home (a power cut after the marker but
    before the data reached the disk would fail this; the old copy is then kept)."""
    moved = marker.get("moved")
    if not isinstance(moved, list):
        return False
    return all(isinstance(dest, str) and ".." not in dest.split("/") and os.path.lexists(env.p(f"{home}/{dest}"))
               for dest in moved)


def ensure_var_cache(uid, env=None):
    """Creates the cache tier folder for the accounts that use it (root, before the session; was
    CacheDirectory= on user-session-server@, which also recreated it for encrypted homes)."""
    env = env or Env()
    info = resolve(uid, env)
    if not info["cache"].startswith(f"{VAR_CACHE_USERS}/"):
        return
    path = env.p(info["cache"])
    if os.path.lexists(path):
        return
    os.makedirs(os.path.dirname(path), mode=0o755, exist_ok=True)  # shared-mode: the person passes through
    os.mkdir(path, 0o700)
    try:
        account = env.getpwuid(int(uid))
        fd = _open_dir(path)
        try:
            os.fchown(fd, account.pw_uid, account.pw_gid)
        finally:
            os.close(fd)
    except (KeyError, PermissionError):
        pass


def _space_and_time(uid, env, home, entries):
    """(bytes needed, None) or (bytes needed, failure code)."""
    store = pathlib.Path(env.p(var_root(uid)))
    need = sum(tree_size(store / rel) for rel, _ in entries)
    need -= sum(tree_size(store / rel) for rel in DISPOSABLE if os.path.lexists(store / rel))
    need = max(need, 0)
    if need / MOVE_BYTES_PER_SECOND > MAX_LOGIN_MOVE_SECONDS:
        return need, "too-large"
    total = need + max(MIN_HEADROOM, int(need * HEADROOM_RATIO))
    usage = os.statvfs(env.p(home))
    if usage.f_bavail * usage.f_frsize < total:
        return total, "low-space"
    return total, None


def migrate(uid, env=None, run_as_user=None, log=None):
    """One-time, idempotent move of one account's /var data into its active home.

    Runs as root before the account's user manager starts (appmage-home-data@<uid>.service).
    Never partial: the old copy is only moved aside after the marker is written and verified; on
    any failure the old copy stays in use and the status records a code the session shows as a
    warning. A move that never finished (killed by the unit timeout or a power cut) is not
    retried at login: `appmage-user-dirs <uid> --retry-migration` asks for one more try. After
    the marker the home always wins: anything found in /var later (a rollback to 0.2, a store
    recreating a file) is copied into a separate recovery folder, never over the home's data.
    The old copy is moved to a root-only folder and deleted at the next login, once the marker
    and every moved destination are confirmed."""
    env = env or Env()
    run = run_as_user or _run_as_user
    uid = int(uid)
    klass, account = account_class(uid, env)
    if klass != "human":
        return {"status": "skipped", "class": klass}
    home = account.pw_dir
    if not env.ismount(env.p(home)):
        # Nothing can happen with a closed home. Keep what the last real attempt recorded: an
        # "interrupted" or "held" move must stay so, and its attempt count with it (found on a
        # test VM, 2026-12-16: overwriting it here let the next login retry the move unasked).
        previous = read_status(uid, env)
        if previous:
            return previous
        return _write_status(uid, env, status="pending", code="home-inactive")
    _finish_pending_quarantine(uid, env, account)
    previous = read_status(uid, env) or {}
    if previous.get("status") == "held":
        # Held by an administrator (`--hold-migration`), e.g. until the account is backed up:
        # nothing moves; the old layout stays in use. `--retry-migration` lifts it.
        return previous
    carry = {key: previous[key] for key in ("attempts", "keyringDeferred") if key in previous}
    uuid = env.account_uuid(account.pw_name)
    refused = _check_owner(uid, env, uuid)
    if refused:
        return _write_status(uid, env, status="failed", code=refused, **carry)
    marker = read_marker(home, uid, env)
    if marker is not None:
        if _marker_verified(marker, home, env):
            _delete_quarantine(uid, env, log)
        elif log:
            log.event("warning", "home_data.marker_unverified", "Kept the old /var copy: a moved folder is missing", uid=uid)
        leftovers = movable(uid, env)
        if not leftovers:
            return _write_status(uid, env, status="ok", moved=0)
        return _recover_leftovers(uid, env, account, leftovers, run, previous, log)
    entries = movable(uid, env)
    if not entries:
        run(account, {"uid": uid, "name": account.pw_name, "home": home, "store": var_root(uid), "entries": [], "uuid": uuid})
        return _write_status(uid, env, status="ok", moved=0)
    if previous.get("status") == "in-progress" or previous.get("code") == "interrupted":
        # A move started at an earlier login and never finished (SIGKILL at the unit timeout, a
        # power cut): never block another login on it. The old copy is still the one in use.
        if log and previous.get("status") == "in-progress":
            log.event("error", "home_data.interrupted", "An earlier move of app data never finished; kept in /var", uid=uid)
        return _write_status(uid, env, status="failed", code="interrupted", **carry)
    store = env.p(var_root(uid))
    plain_key = os.path.lexists(os.path.join(store, NEVER_COPIED[0])) and not os.path.lexists(os.path.join(store, KEYRING_CRED))
    if plain_key and not carry.get("keyringDeferred"):
        # The keyring still uses its old plaintext key: give it one session to seal it
        # (default.key.cred). A machine that cannot seal (no TPM2 and no persistent host
        # credential) keeps the plain key; it then moves with the keyring at the next login: a
        # plain key inside the (encrypted) home is no worse than in /var. Remembered across
        # other failures (low space), so the two never alternate.
        carry["keyringDeferred"] = True
        return _write_status(uid, env, status="failed", code="keyring-not-converted", **carry)
    need, problem = _space_and_time(uid, env, home, entries)
    if problem:
        if log:
            log.event("warning", f"home_data.{problem}", "App data not moved into the home", uid=uid, needBytes=need)
        return _write_status(uid, env, status="failed", code=problem, needBytes=need, **carry)
    carry["attempts"] = int(carry.get("attempts", 0)) + 1
    _write_status(uid, env, status="in-progress", needBytes=need, **carry)
    plan = {"uid": uid, "name": account.pw_name, "home": home, "store": var_root(uid), "entries": entries, "uuid": uuid,
            "copyPlainKey": plain_key}
    try:
        run(account, plan)
        _syncfs(env.p(home))
        marker = read_marker(home, uid, env)
        if marker is None or not _marker_verified(marker, home, env):
            raise RuntimeError("the marker or a moved folder is missing after the copy")
    except Exception as error:  # noqa: BLE001 - every failure keeps the old copy in use
        if log:
            log.event("error", "home_data.copy_failed", "Moving app data into the home failed; kept in /var",
                      uid=uid, causalClass=error.__class__.__name__, detail=str(error)[:300])
        return _write_status(uid, env, status="failed", code="copy-failed", **carry)
    if not _quarantine_or_log(uid, env, entries, log):
        return _write_status(uid, env, status="ok", moved=len(entries), attempts=carry["attempts"], code="old-copy-pending")
    if log:
        log.event("info", "home_data.moved", "Moved app data into the home", uid=uid, entries=len(entries))
    return _write_status(uid, env, status="ok", moved=len(entries), attempts=carry["attempts"])


def _recover_leftovers(uid, env, account, entries, run, previous, log):
    """After the marker: /var data that appeared again goes to
    ~/.local/state/appmage/from-var-<ms>/ (nothing in the home is replaced), then aside."""
    home = account.pw_dir
    if previous.get("status") == "in-progress":
        return _write_status(uid, env, status="ok", moved=0, code="leftovers-kept")
    folder = f"from-var-{int(time.time() * 1000)}"
    need, problem = _space_and_time(uid, env, home, entries)
    if problem:
        return _write_status(uid, env, status="ok", moved=0, code="leftovers-kept", reason=problem, needBytes=need)
    _write_status(uid, env, status="in-progress", recovering=folder)
    plan = {"uid": uid, "name": account.pw_name, "home": home, "store": var_root(uid), "uuid": env.account_uuid(account.pw_name),
            "entries": [(rel, f"{LOOSE_TARGET}/{folder}/{rel}") for rel, _dest in entries], "recover": True,
            "copyPlainKey": True}
    try:
        run(account, plan)
        _syncfs(env.p(home))
    except Exception as error:  # noqa: BLE001
        if log:
            log.event("error", "home_data.recover_failed", "Copying later /var data into the home failed; kept in /var",
                      uid=uid, detail=str(error)[:300])
        return _write_status(uid, env, status="ok", moved=0, code="leftovers-kept", reason="copy-failed")
    if not _quarantine_or_log(uid, env, entries, log):
        return _write_status(uid, env, status="ok", moved=0, recovered=f"{LOOSE_TARGET}/{folder}", code="old-copy-pending")
    if log:
        log.event("warning", "home_data.leftovers_recovered", "Copied app data found in /var after the move to a recovery folder",
                  uid=uid, folder=folder)
    return _write_status(uid, env, status="ok", moved=0, recovered=f"{LOOSE_TARGET}/{folder}")


def _quarantine_or_log(uid, env, entries, log):
    """The marker is valid, so the home is in use either way; a failure here is finished by the
    next run (_finish_pending_quarantine) and never fails the login."""
    try:
        _quarantine(uid, env, entries)
        return True
    except OSError as error:
        if log:
            log.event("error", "home_data.quarantine_failed", "Could not move the old /var copy aside yet",
                      uid=uid, causalClass=error.__class__.__name__, detail=str(error)[:300])
        return False


def _quarantine_fd(env):
    base = env.p(QUARANTINE_DIR)
    os.makedirs(base, mode=0o700, exist_ok=True)
    fd = _open_dir(base)
    os.fchmod(fd, 0o700)
    return fd


def _quarantine(uid, env, entries=None):
    """Moves the account's whole /var folder into the root-only holding folder in one rename of an
    entry in a root-owned directory (nothing inside the account's tree is followed), then moves the
    stores that stay back. Crash-safe: a `.pending` entry is finished by the next run."""
    users_fd = _open_dir(env.p(VAR_USERS))
    try:
        qfd = _quarantine_fd(env)
        try:
            name = f"{int(uid)}-{int(time.time() * 1000)}"
            os.rename(str(int(uid)), f"{name}.pending", src_dir_fd=users_fd, dst_dir_fd=qfd)
            os.fsync(users_fd)
            os.fsync(qfd)
            _restore_stays(uid, env, users_fd, qfd, f"{name}.pending")
            os.rename(f"{name}.pending", name, src_dir_fd=qfd, dst_dir_fd=qfd)
            os.fsync(qfd)
        finally:
            os.close(qfd)
    finally:
        os.close(users_fd)


def _finish_pending_quarantine(uid, env, account=None):
    base = env.p(QUARANTINE_DIR)
    try:
        names = [n for n in os.listdir(base) if n.startswith(f"{int(uid)}-") and n.endswith(".pending")]
    except OSError:
        return
    if not names:
        return
    users_fd = _open_dir(env.p(VAR_USERS))
    qfd = _quarantine_fd(env)
    try:
        for name in names:
            _restore_stays(uid, env, users_fd, qfd, name)
            os.rename(name, name[: -len(".pending")], src_dir_fd=qfd, dst_dir_fd=qfd)
        os.fsync(qfd)
    finally:
        os.close(qfd)
        os.close(users_fd)


def _restore_stays(uid, env, users_fd, qfd, pending):
    try:
        old = _open_dir(pending, qfd)
    except OSError:
        return
    try:
        info = os.fstat(old)
        try:
            os.mkdir(str(int(uid)), 0o700, dir_fd=users_fd)
            created = True
        except FileExistsError:
            created = False
        new = _open_dir(str(int(uid)), users_fd)
        try:
            if created:
                os.fchown(new, info.st_uid, info.st_gid)
                os.fchmod(new, stat.S_IMODE(info.st_mode))
            for pattern in STAYS + (OWNER_FILE,):
                _restore_one(old, new, pattern.split("/"))
            os.fsync(new)
        finally:
            os.close(new)
        os.fsync(users_fd)
    finally:
        os.close(old)


def _restore_one(old_fd, new_fd, parts):
    import fnmatch
    if len(parts) == 1:
        for name in sorted(os.listdir(old_fd)):
            if not fnmatch.fnmatchcase(name, parts[0]):
                continue
            try:
                os.stat(name, dir_fd=new_fd, follow_symlinks=False)
                continue  # already back (an earlier, interrupted run)
            except FileNotFoundError:
                pass
            os.rename(name, name, src_dir_fd=old_fd, dst_dir_fd=new_fd)
        return
    try:
        sub_old = _open_dir(parts[0], old_fd)
    except OSError:
        return  # missing, or swapped for a link: nothing of the account's to restore there
    try:
        info = os.fstat(sub_old)
        try:
            os.mkdir(parts[0], 0o700, dir_fd=new_fd)
            created = True
        except FileExistsError:
            created = False
        try:
            sub_new = _open_dir(parts[0], new_fd)
        except OSError:
            return
        try:
            if created:
                os.fchown(sub_new, info.st_uid, info.st_gid)
                os.fchmod(sub_new, stat.S_IMODE(info.st_mode))
            _restore_one(sub_old, sub_new, parts[1:])
            os.fsync(sub_new)
        finally:
            os.close(sub_new)
    finally:
        os.close(sub_old)


def _delete_quarantine(uid, env, log=None):
    base = pathlib.Path(env.p(QUARANTINE_DIR))
    try:
        names = [n for n in os.listdir(base) if n.split("-", 1)[0] == str(int(uid)) and not n.endswith(".pending")]
    except OSError:
        return
    for name in names:
        # rmtree's fd-based walk never follows a link the account left in its old tree.
        shutil.rmtree(base / name, ignore_errors=True)
        if log:
            log.event("info", "home_data.old_copy_deleted", "Deleted the old /var copy after a confirmed move", uid=uid)


def hold_migration(uid, env=None):
    """Root: keep this account on its current layout (no move at login) until retry_migration."""
    env = env or Env()
    previous = read_status(uid, env) or {}
    return _write_status(uid, env, status="held", **{k: previous[k] for k in ("attempts", "keyringDeferred") if k in previous})


def retry_migration(uid, env=None):
    """Root: allow one more move at the next login after an interrupted one."""
    env = env or Env()
    previous = read_status(uid, env) or {}
    return _write_status(uid, env, status="retry", **{k: previous[k] for k in ("attempts", "keyringDeferred") if k in previous})


def _main(argv):
    if len(argv) < 2 or not argv[1].isdecimal():
        print("usage: appmage-user-dirs <uid> [--json|--env|--env-file PATH|--get KEY|--migrate]", file=sys.stderr)
        return 2
    uid = int(argv[1])
    mode = argv[2] if len(argv) > 2 else "--json"
    if mode == "--hold-migration":
        print(json.dumps(hold_migration(uid)))
        return 0
    if mode == "--retry-migration":
        print(json.dumps(retry_migration(uid)))
        return 0
    if mode == "--copy-as-user":
        copy_as_user(json.loads(sys.stdin.read()))
        return 0
    if mode == "--migrate":
        try:
            from appmage_logging import StructuredLogger
            log = StructuredLogger("appmage-home-data")
        except ImportError:
            log = None
        result = migrate(uid, log=log)
        print(json.dumps(result))
        return 0
    info = resolve(uid)
    if mode == "--json":
        print(json.dumps(info))
        return 0
    if mode == "--get":
        if len(argv) < 4 or argv[3] not in KEYS:
            print(f"--get needs one of: {', '.join(KEYS)}", file=sys.stderr)
            return 2
        value = get(info, argv[3])
        print("" if value is None else value)
        return 0
    try:
        text = format_env(environment(info))
    except HomeInactive as error:
        print(str(error), file=sys.stderr)
        return 3
    if mode == "--env":
        sys.stdout.write(text)
        return 0
    if mode == "--env-file" and len(argv) > 3:
        if os.geteuid() == 0:
            ensure_var_cache(uid)
        target = argv[3]
        shell_target = target[: -len(".env")] + ".shell.env" if target.endswith(".env") else f"{target}.shell"
        for path, content in ((target, text), (shell_target, format_env(shell_environment(info)))):
            tmp = f"{path}.tmp"
            with open(tmp, "w") as handle:
                handle.write(content)
            os.chmod(tmp, 0o644)
            os.replace(tmp, path)
        return 0
    print(f"unknown mode {mode}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(_main(sys.argv))
