"""Consistent copies of a home's app databases for a backup run.

Restic reads the live home. An SQLite database that an app has open can be copied mid-
checkpoint, and the copy may then not open or may miss committed changes. Before each run of a
whole-home backup, this module (run as the account, never as root) copies every app database
with SQLite's online backup API into EXPORT_DIR inside the same home: the copy is one read
transaction, so it is consistent however busy the app is, and it stays inside the home. The run then excludes the live database and its -wal,
-shm and -journal, and backs up the copy. A restore puts each copy back at its original path
(unfold_restored). A database that could not be copied (no space, unreadable) is left out of
the result and backed up live, as before.

Root side: export_as_user() starts this file in a transient unit with the account's UID
(systemd-run), so nothing it writes in the home is owned by root. release_as_user() puts a
scanned restore's files back the same way, streamed from root-only /var staging
(restore_staging.py).
Spec: backup-restore-and-snapshot-browsing.md, "Consistent app databases".
"""
from __future__ import annotations

import json
import os
import pathlib
import re
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import time

# Where the apps keep their databases (appmage_user_dirs.TREES moved them here), relative to the home.
ROOTS = (".local/share/appmage", ".config/desktop-config", ".config/appmage")
EXPORT_DIR = ".local/share/appmage/.backup-export"
HEADER = b"SQLite format 3\x00"
MAX_DATABASES = 2000
# Kept free in the home after each copy.
HEADROOM = 64 * 1024 * 1024
SIDECARS = ("-wal", "-shm", "-journal")


def _rule_regex(rule):
    out, i = "", 0
    while i < len(rule):
        if rule.startswith("**/", i):
            out += "(?:.*/)?"; i += 3
        elif rule.startswith("**", i):
            out += ".*"; i += 2
        elif rule[i] == "*":
            out += "[^/]*"; i += 1
        elif rule[i] == "?":
            out += "[^/]"; i += 1
        else:
            out += re.escape(rule[i]); i += 1
    return re.compile(out + "(?:/.*)?")


def excluded(relative, rules):
    """Restic's reading of a relative exclusion: it matches the path or any trailing part of it."""
    parts = relative.split("/")
    compiled = [_rule_regex(rule) for rule in rules if rule and not rule.startswith("/")]
    return any(regex.fullmatch("/".join(parts[i:])) for regex in compiled for i in range(len(parts)))


def _is_database(path):
    try:
        with open(path, "rb") as handle:
            return handle.read(16) == HEADER
    except OSError:
        return False


def find_databases(home, rules=()):
    """Home-relative paths of the app databases a run with these exclusions would back up."""
    home = pathlib.Path(home)
    found = []
    for root in ROOTS:
        base = home / root
        if base.is_symlink() or not base.is_dir():
            continue
        for current, dirs, files in os.walk(base):
            rel_dir = os.path.relpath(current, home)
            dirs[:] = sorted(d for d in dirs if not os.path.islink(os.path.join(current, d))
                             and os.path.join(rel_dir, d) != EXPORT_DIR)
            for name in sorted(files):
                rel = os.path.join(rel_dir, name)
                full = os.path.join(current, name)
                if name.endswith(SIDECARS) or os.path.islink(full) or excluded(rel, rules):
                    continue
                if _is_database(full):
                    found.append(rel)
                    if len(found) >= MAX_DATABASES:
                        return found
    return found


def _fsync(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def copy_database(source, target):
    """One consistent copy of a live database (SQLite online backup, one read transaction)."""
    tmp = f"{target}.part"
    for leftover in (tmp, *(tmp + s for s in SIDECARS)):
        try:
            os.unlink(leftover)
        except FileNotFoundError:
            pass
    src = sqlite3.connect(source, timeout=60)
    try:
        src.execute("PRAGMA query_only=1")
        dst = sqlite3.connect(tmp)
        try:
            src.backup(dst)
            # The copy stands alone: no -wal beside it after a restore.
            dst.execute("PRAGMA journal_mode=DELETE")
            if dst.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise sqlite3.DatabaseError("copy failed its check")
        finally:
            dst.close()
    finally:
        src.close()
    _fsync(tmp)
    os.replace(tmp, target)


def export(home, rules=()):
    """Runs as the account. Returns {"exported": [rel...], "failed": [{"path", "reason"}]}."""
    home = pathlib.Path(home)
    parent = home / pathlib.Path(EXPORT_DIR).parent
    out = home / EXPORT_DIR
    result = {"exported": [], "failed": []}
    if parent.is_symlink() or not parent.is_dir():
        return result
    clean(home)
    out.mkdir(mode=0o700)
    for rel in find_databases(home, rules):
        source = home / rel
        target = out / rel
        try:
            size = source.stat().st_size + sum(
                os.path.getsize(f"{source}{s}") for s in SIDECARS if os.path.exists(f"{source}{s}"))
            usage = shutil.disk_usage(out)
            if usage.free < size + HEADROOM:
                result["failed"].append({"path": rel, "reason": "low-space"})
                continue
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            copy_database(str(source), str(target))
            result["exported"].append(rel)
        except (OSError, sqlite3.Error) as error:
            result["failed"].append({"path": rel, "reason": error.__class__.__name__})
    return result


def clean(home):
    """Removes the copies after a run (and any left by an interrupted one)."""
    target = pathlib.Path(home) / EXPORT_DIR
    if target.is_symlink():
        target.unlink()
    elif target.exists():
        shutil.rmtree(target)


def live_exclusions(home, exported):
    """Absolute restic exclusions for the live files a run replaces with their copies."""
    escape = lambda text: re.sub(r"([*?\[\]\\])", r"\\\1", text)
    rules = []
    for rel in exported:
        base = escape(os.path.join(str(home), rel))
        rules += [base, *(base + suffix for suffix in SIDECARS)]
    return rules


def unfold_restored(target):
    """In a restore's staging tree, put each database copy back at its original path."""
    target = pathlib.Path(target)
    moved = 0
    for export_root in sorted(target.glob(f"home/*/{EXPORT_DIR}")):
        home = export_root.parents[len(pathlib.Path(EXPORT_DIR).parts) - 1]
        step = export_root
        while step != target:
            if step.is_symlink():
                raise RuntimeError("restore-staging-symlink-rejected")
            step = step.parent
        for copy in sorted(export_root.rglob("*")):
            if copy.is_symlink():
                raise RuntimeError("restore-staging-symlink-rejected")
            if not copy.is_file():
                continue
            destination = home / copy.relative_to(export_root)
            destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            for suffix in SIDECARS:
                pathlib.Path(f"{destination}{suffix}").unlink(missing_ok=True)
            os.replace(copy, destination)
            moved += 1
        shutil.rmtree(export_root)
    return moved


# A restore staging folder that earlier builds kept inside a home: never put back from a backup.
STAGING_DIR = ".local/state/appmage/restores"


# ---- root side --------------------------------------------------------------------------------

def _unit(backup_id, uid):
    return f"appmage-backup-db-export-{backup_id}-{int(uid)}"


def export_as_user(account, rules, backup_id, is_cancelled, *, run=subprocess.Popen, timeout=1800):
    """Root: run export() as the account in a transient unit. Returns its result, or None when
    cancelled. Any failure returns an empty result: the run then backs up the live files."""
    unit = _unit(backup_id, account.pw_uid)
    command = ["systemd-run", "--wait", "--pipe", "--quiet", "--collect", f"--unit={unit}",
               f"--uid={account.pw_uid}", f"--gid={account.pw_gid}", "-p", "NoNewPrivileges=yes",
               "-p", "PrivateNetwork=yes", "-p", f"RuntimeMaxSec={timeout}", "-E", f"HOME={account.pw_dir}",
               sys.executable, "-I", os.path.abspath(__file__), "export", account.pw_dir]
    process = run(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    try:
        process.stdin.write(json.dumps(list(rules)))
        process.stdin.close()
    except (OSError, ValueError):
        pass
    deadline = time.monotonic() + timeout + 30
    while process.poll() is None:
        if is_cancelled() or time.monotonic() > deadline:
            subprocess.run(["systemctl", "stop", f"{unit}.service"], capture_output=True, timeout=60, check=False)
            process.wait(timeout=60)
            return None if is_cancelled() else {"exported": [], "failed": [{"path": "", "reason": "timeout"}]}
        time.sleep(0.2)
    try:
        data = json.loads(process.stdout.read() or "{}")
    except ValueError:
        data = {}
    exported = [rel for rel in data.get("exported", []) if isinstance(rel, str)
                and not rel.startswith("/") and ".." not in rel.split("/")]
    return {"exported": exported if process.returncode == 0 else [], "failed": data.get("failed", [])}


def clean_as_user(account, backup_id, *, run=subprocess.run):
    run(["systemd-run", "--wait", "--quiet", "--collect", f"--unit={_unit(backup_id, account.pw_uid)}-clean",
         f"--uid={account.pw_uid}", f"--gid={account.pw_gid}", "-p", "NoNewPrivileges=yes",
         "-p", "PrivateNetwork=yes", sys.executable, "-I", os.path.abspath(__file__), "clean", account.pw_dir],
        capture_output=True, timeout=300, check=False)


def _tar_tree(source, output):
    """Write source's plain files and folders as a tar (paths relative to source). Links and
    devices are left out; each file is opened with O_NOFOLLOW and described from its open handle,
    so a path swapped for a link after listing is never read through."""
    source = os.path.abspath(source)
    with tarfile.open(fileobj=output, mode="w|") as archive:
        for dirpath, dirnames, filenames in os.walk(source):
            keep = []
            for name in sorted(dirnames):
                path = os.path.join(dirpath, name)
                info = os.lstat(path)
                if stat_isdir(info):
                    keep.append(name)
                    member = tarfile.TarInfo(os.path.relpath(path, source))
                    member.type, member.mode, member.mtime = tarfile.DIRTYPE, info.st_mode & 0o777, int(info.st_mtime)
                    archive.addfile(member)
            dirnames[:] = keep
            for name in sorted(filenames):
                path = os.path.join(dirpath, name)
                try:
                    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                except OSError:
                    continue
                with os.fdopen(fd, "rb") as handle:
                    info = os.fstat(handle.fileno())
                    if not stat_isreg(info):
                        continue
                    member = tarfile.TarInfo(os.path.relpath(path, source))
                    member.size, member.mode, member.mtime = info.st_size, info.st_mode & 0o777, int(info.st_mtime)
                    archive.addfile(member, handle)


def stat_isdir(info):
    return (info.st_mode & 0o170000) == 0o040000


def stat_isreg(info):
    return (info.st_mode & 0o170000) == 0o100000


def release_as_user(account, job_id, source, mode, folder, is_cancelled, *, popen=subprocess.Popen, timeout=6 * 3600):
    """Root: run release() as the account. source is the root-only /var staging tree of this
    home, which root streams in as a tar so nothing is ever written into the home as root."""
    import threading
    unit = f"appmage-backup-restore-release-{job_id}-{int(account.pw_uid)}"
    tail = ["release", account.pw_dir, mode, folder]
    writer = popen(["systemd-run", "--wait", "--pipe", "--quiet", "--collect", f"--unit={unit}",
                    f"--uid={account.pw_uid}", f"--gid={account.pw_gid}", "-p", "NoNewPrivileges=yes",
                    "-p", "PrivateNetwork=yes", "-p", f"RuntimeMaxSec={timeout}", "-E", f"HOME={account.pw_dir}",
                    sys.executable, "-I", os.path.abspath(__file__), *tail],
                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    failure = []

    def feed():
        try:
            _tar_tree(source, writer.stdin)
        except (OSError, ValueError) as error:
            failure.append(error)
        finally:
            try:
                writer.stdin.close()
            except OSError:
                pass
    thread = threading.Thread(target=feed, daemon=True)
    thread.start()
    deadline = time.monotonic() + timeout + 60
    while writer.poll() is None:
        if is_cancelled() or time.monotonic() > deadline:
            subprocess.run(["systemctl", "stop", f"{unit}.service"], capture_output=True, timeout=60, check=False)
            writer.wait(timeout=60)
            if is_cancelled():
                return None
            raise RuntimeError("restore-release-timeout")
        time.sleep(0.2)
    thread.join(timeout=60)
    try:
        data = json.loads(writer.stdout.read() or b"{}")
    except ValueError:
        data = {}
    if failure or writer.returncode or "written" not in data:
        raise RuntimeError("restore-release-failed")
    return data


RELEASE_FOLDER = re.compile(r"Restored \d{4}-\d{2}-\d{2}")


def _write_new(target, source, member):
    # shared-mode: never more than the owner's own bits
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, (member.mode & 0o700) | 0o600)
    with os.fdopen(fd, "wb") as output:
        shutil.copyfileobj(source, output, 1024 * 1024)
    os.utime(target, (member.mtime, member.mtime))


def _plain_path(home, target):
    """True when every folder from the home down to target's parent is a real folder (no link)."""
    step = pathlib.Path(target).parent
    while step != home:
        if step.is_symlink() or (step.exists() and not step.is_dir()):
            return False
        step = step.parent
    return True


def release(home, mode, folder, stream):
    """Runs as the account: put a scanned restore's files (a tar stream, paths relative to the
    home) back into the home. mode "folder": everything goes into a new "Restored <date>" folder,
    nothing is overwritten. mode "replace": each file goes back to its own path, and a file it
    replaces (with an open database's -wal/-shm/-journal) is moved into that folder first. Only
    plain files and folders; links, devices, absolute paths and `..` are skipped; a path with a
    link or a non-folder on the way is kept aside in the folder instead."""
    home = pathlib.Path(home)
    if mode not in {"folder", "replace"} or not RELEASE_FOLDER.fullmatch(folder):
        raise ValueError("invalid release request")
    name, n = folder, 1
    while (home / name).exists() or (home / name).is_symlink():
        n += 1
        name = f"{folder} ({n})"
    aside = home / name
    aside.mkdir(mode=0o700)
    result = {"folder": name, "written": 0, "replaced": 0, "keptAside": 0, "skipped": 0}

    def put_aside(rel, source, member):
        target = aside / rel
        if not _plain_path(aside, target):
            result["skipped"] += 1
            return
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if target.exists() or target.is_symlink():
            result["skipped"] += 1
            return
        _write_new(target, source, member)

    def move_aside(path, rel):
        target = aside / rel
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        shutil.move(str(path), str(target))

    with tarfile.open(fileobj=stream, mode="r|") as archive:
        for member in archive:
            parts = pathlib.PurePosixPath(member.name).parts
            if not parts or member.name.startswith("/") or ".." in parts or not (member.isdir() or member.isreg()):
                result["skipped"] += 1
                continue
            rel = pathlib.Path(*parts)
            if str(rel) == STAGING_DIR or str(rel).startswith(STAGING_DIR + "/") or str(rel).startswith(EXPORT_DIR + "/"):
                result["skipped"] += 1
                continue
            if mode == "folder":
                if member.isdir():
                    if _plain_path(aside, aside / rel / "x"):
                        (aside / rel).mkdir(parents=True, exist_ok=True, mode=0o700)
                    continue
                put_aside(rel, archive.extractfile(member), member)
                result["written"] += 1
                continue
            target = home / rel
            if member.isdir():
                if _plain_path(home, target / "x") and not target.is_symlink() and not (target.exists() and not target.is_dir()):
                    target.mkdir(parents=True, exist_ok=True, mode=0o700)
                continue
            source = archive.extractfile(member)
            # App data stays with the running apps: their databases are open while the account is
            # signed in, so replace mode puts these copies in the folder instead of under them.
            app_data = any(str(rel).startswith(root + "/") for root in ROOTS)
            if app_data or not _plain_path(home, target) or target.is_symlink() or (target.exists() and not target.is_file()):
                put_aside(rel, source, member)
                result["keptAside"] += 1
                continue
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            if target.exists():
                move_aside(target, rel)
                for suffix in SIDECARS:
                    sidecar = pathlib.Path(f"{target}{suffix}")
                    if sidecar.is_file() and not sidecar.is_symlink():
                        move_aside(sidecar, pathlib.Path(f"{rel}{suffix}"))
                result["replaced"] += 1
            _write_new(target, source, member)
            result["written"] += 1
    if mode == "replace" and not any(aside.iterdir()):
        aside.rmdir()
        result["folder"] = None
    return result


def _main(argv):
    if len(argv) == 5 and argv[1] == "release":
        sys.stdout.write(json.dumps(release(argv[2], argv[3], argv[4], sys.stdin.buffer)) + "\n")
        return 0
    if len(argv) != 3 or argv[1] not in {"export", "clean"}:
        sys.stderr.write("usage: db_export.py export|clean HOME | release HOME MODE FOLDER\n")
        return 2
    if argv[1] == "clean":
        clean(argv[2])
        return 0
    rules = json.loads(sys.stdin.read() or "[]")
    sys.stdout.write(json.dumps(export(argv[2], rules if isinstance(rules, list) else [])) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(_main(sys.argv))
