"""Pin user-approved directories and project them into a verified Android mount namespace."""

import ctypes
import errno
import json
import pwd
import subprocess
import sys
import os
from contextlib import ExitStack, contextmanager

# Constants from linux/mount.h. Both ends must be pinned O_PATH descriptors.
AT_EMPTY_PATH = 0x1000
OPEN_TREE_CLONE = 1
MOVE_MOUNT_F_EMPTY_PATH = 4
MOVE_MOUNT_T_EMPTY_PATH = 64
MOUNT_ATTR_RDONLY = 1
MOUNT_ATTR_NOSUID = 2
MOUNT_ATTR_NODEV = 4
MOUNT_ATTR_NOEXEC = 8
MOUNT_ATTR_IDMAP = 0x100000
MOUNT_ATTR_NOSYMFOLLOW = 0x200000
MS_PRIVATE = 1 << 18
# Android Boxes from 0.3 share these home folders as Android's own standard
# folders, so what an Android app saves lands in the (encrypted) home.
STANDARD = {"Downloads": "Download", "Documents": "Documents", "Pictures": "Pictures",
            "Music": "Music", "Videos": "Movies"}
# Android rebuilds these itself; they are never moved into the home.
REBUILT = {".thumbnails"}


class TargetNotEmpty(PermissionError):
    """Android already has files in the folder a home folder should cover."""


def checked(result):
    if result == -1:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))
    return result


@contextmanager
def media_ids(uid, gid, media_uid, media_gid):
    # Only in the single-threaded helper, never fork the D-Bus service.
    if min(uid, gid, media_uid, media_gid) < 1000:
        raise PermissionError("Invalid folder ownership mapping")
    reader, writer = os.pipe()
    done, hold = os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            os.close(reader)
            os.unshare(os.CLONE_NEWUSER)
            os.write(writer, b"1")
            os.close(hold)
            os.read(done, 1)
        finally:
            os._exit(0)
    os.close(writer)
    os.close(done)
    try:
        if os.read(reader, 1) != b"1":
            raise RuntimeError("Cannot allocate Android storage mapping")
        for name, value in (("uid_map", f"{uid} {media_uid} 1"), ("setgroups", "deny"), ("gid_map", f"{gid} {media_gid} 1")):
            with open(f"/proc/{pid}/{name}", "w") as out:
                out.write(value)
        fd = os.open(f"/proc/{pid}/ns/user", os.O_RDONLY | os.O_CLOEXEC)
        try:
            yield fd
        finally:
            os.close(fd)
    finally:
        os.close(reader)
        os.close(hold)
        os.waitpid(pid, 0)


@contextmanager
def prepared_folder(source, userns, readonly):
    libc = ctypes.CDLL(None, use_errno=True)
    tree = checked(libc.open_tree(source, b"", OPEN_TREE_CLONE | os.O_CLOEXEC | AT_EMPTY_PATH))
    try:
        flags = MOUNT_ATTR_IDMAP | MOUNT_ATTR_NOSUID | MOUNT_ATTR_NODEV | MOUNT_ATTR_NOEXEC | MOUNT_ATTR_NOSYMFOLLOW
        if readonly:
            flags |= MOUNT_ATTR_RDONLY
        attr = (ctypes.c_uint64 * 4)(flags, 0, MS_PRIVATE, userns)
        checked(libc.mount_setattr(tree, b"", AT_EMPTY_PATH, ctypes.byref(attr), ctypes.sizeof(attr)))
        yield tree
    finally:
        os.close(tree)


def mount_id(fd):
    # Android's procfs cannot address a helper from the parent PID namespace.
    # linux/stat.h fixes struct statx at 256 bytes and stx_mnt_id at 0x90.
    mask = 0x1000  # STATX_MNT_ID
    result = ctypes.create_string_buffer(256)
    libc = ctypes.CDLL(None, use_errno=True)
    checked(libc.statx(fd, b"", AT_EMPTY_PATH, mask, result))
    if not ctypes.c_uint32.from_buffer(result).value & mask:
        raise PermissionError("Cannot verify Android data mount")
    return ctypes.c_uint64.from_buffer(result, 0x90).value


def parse_folders(payload):
    if len(payload.encode()) > 49152:
        raise ValueError("Android folder list too long")
    data = json.loads(payload)
    if not isinstance(data, list) or not 1 <= len(data) <= 32:
        raise ValueError("Invalid Android folder list")
    seen = set()
    for grant in data:
        if not isinstance(grant, dict) or set(grant) - {"standard"} != {"id", "mode", "device", "inode"}:
            raise ValueError("Invalid Android folder grant")
        if "standard" in grant and (grant["standard"] is not True or grant["id"] not in STANDARD):
            raise ValueError("Invalid Android standard folder")
        if grant["mode"] not in ("ro", "rw"):
            raise ValueError("Invalid Android folder mode")
        for key in ("device", "inode"):
            value = grant[key]
            if not isinstance(value, str) or not 1 <= len(value) <= 20 or not value.isascii() or not value.isdecimal():
                raise ValueError("Invalid Android folder identity")
        name = grant["id"]
        if not isinstance(name, str) or not 1 <= len(name) <= 240 or any(
            not part or part.startswith(".") or part != part.strip() or len(part.encode()) > 255
            or any(ord(c) < 32 or c in ',:"\\<>|?*\x7f' for c in part)
            for part in name.split("/")
        ):
            raise ValueError("Invalid Android folder")
        key = name.casefold() + "/"
        if key.startswith("desktop/") or any(key.startswith(p) or p.startswith(key) for p in seen):
            raise ValueError("Overlapping or reserved Android folder")
        seen.add(key)
    return data


def directory(stack, parent, name):
    fd = os.open(name, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
    stack.callback(os.close, fd)
    return fd


def identity(fd):
    info = os.fstat(fd)
    return info.st_dev, info.st_ino


def source_fd(stack, home, uid, grant):
    base = home
    for part in grant["id"].split("/"):
        base = directory(stack, base, part)
        if os.fstat(base).st_uid != uid or mount_id(base) != mount_id(home):
            raise PermissionError("Android sharing requires local folders owned by this user")
    if identity(base) != (int(grant["device"]), int(grant["inode"])):
        raise PermissionError("Shared folder changed")
    return base


def folder_sources(stack, path, uid, grants):
    from .android_box import open_directory
    home = stack.enter_context(open_directory(path))
    if os.fstat(home).st_uid != uid:
        raise PermissionError("Android sharing home owner mismatch")
    visible = [source_fd(stack, home, uid, item) for item in grants]
    # Directory-backed homed sessions already have an ID mapping. Linux
    # refuses a second mapping. Pin the identical unmodified backing tree.
    try:
        backing = stack.enter_context(open_directory(path + ".homedir"))
    except FileNotFoundError:
        return visible
    if identity(home) != identity(backing) or os.fstat(backing).st_uid != uid:
        raise PermissionError("Android sharing home identity mismatch")
    return [source_fd(stack, backing, uid, item) for item in grants]


def mount_folders(uid, media_uid, grants, check, mode="mount"):
    """Project the grants into Android, or (mode "move") first move what
    Android already saved in its standard folders into the granted home
    folders. Returns the helper's result."""
    from .android_box import open_directory
    # Imported here, not at module level: the helper below re-runs this file with
    # "python3 -I -S", whose sys.path has no /usr/lib/appmage.
    import appmage_user_dirs
    if mode not in ("mount", "move") or (mode == "move" and not all(g.get("standard") for g in grants)):
        raise ValueError("Invalid Android folder request")
    account = pwd.getpwuid(uid)
    if account.pw_dir != "/home/" + account.pw_name or uid < 1000 or account.pw_gid < 1000:
        raise PermissionError("Invalid Android sharing account")
    if not 10000 <= media_uid <= 19999:
        raise PermissionError("Missing primary Android media provider")
    with ExitStack() as stack:
        sources = folder_sources(stack, account.pw_dir, uid, grants)
        pid = check()
        ns = os.open(f"/proc/{pid}/ns/mnt", os.O_RDONLY | os.O_CLOEXEC)
        stack.callback(os.close, ns)
        if identity(ns) == (os.stat("/proc/self/ns/mnt").st_dev, os.stat("/proc/self/ns/mnt").st_ino):
            raise PermissionError("Android mount namespace unavailable")
        root = os.open(f"/proc/{pid}/root", os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
        stack.callback(os.close, root)
        data = directory(stack, root, "data")
        expected = stack.enter_context(open_directory(f"{appmage_user_dirs.resolve(uid)['waydroid']}/data"))
        if identity(data) != identity(expected):
            raise PermissionError("Android data changed")
        media = directory(stack, directory(stack, data, "media"), "0")
        if mount_id(media) != mount_id(data) or os.fstat(media).st_uid != 1023:
            raise PermissionError("Android primary storage unavailable")
        check()
        # Keep setns, account impersonation and user namespace setup out of Root1.
        # Only the pinned descriptors below cross the child boundary.
        request = {"uid": uid, "gid": account.pw_gid, "media_uid": media_uid,
                   "namespace": ns, "media": media, "sources": sources, "grants": grants}
        try:
            helper = subprocess.run(["/usr/bin/python3", "-I", "-S", __file__, mode], input=json.dumps(request).encode(),
                                    pass_fds=(ns, media, *sources), check=False, timeout=15 if mode == "mount" else 900,
                                    cwd="/", stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        except (subprocess.SubprocessError, OSError) as error:
            raise RuntimeError("Android could not attach the shared folders") from error
        if helper.returncode == TARGET_NOT_EMPTY_EXIT:
            raise TargetNotEmpty("Android files are waiting to move into your home folders")
        if helper.returncode:
            raise RuntimeError("Android could not attach the shared folders")
        check()
        return json.loads(helper.stdout or b"{}")


def guest_parts(grant):
    return [STANDARD[grant["id"]]] if grant.get("standard") else ["AppMage", *grant["id"].split("/")]


def guest_target(stack, media, grant, media_uid, source, readonly):
    parent = media
    parts = guest_parts(grant)
    for index, part in enumerate(parts):
        try:
            os.mkdir(part, mode=0o770, dir_fd=parent)  # shared-mode: this process set its umask to 0007
        except FileExistsError:
            pass
        parent = directory(stack, parent, part)
        if os.fstat(parent).st_uid != media_uid:
            raise PermissionError("Unexpected Android folder owner")
        if mount_id(parent) != mount_id(media):
            if index != len(parts) - 1 or identity(parent) != identity(source):
                raise PermissionError("Unexpected Android storage mount")
            if bool(os.fstatvfs(parent).f_flag & os.ST_RDONLY) != readonly:
                raise PermissionError("Android folder permissions changed")
            return None
    # Never cover existing guest files with a grant. Android's media scanner makes
    # .thumbnails in Pictures, Music and Movies on first boot; it rebuilds them, so
    # they are removed rather than counted as files (as the one-time move does).
    pinned = os.open(".", os.O_RDONLY | os.O_DIRECTORY, dir_fd=parent)
    stack.callback(os.close, pinned)
    with os.scandir(pinned) as entries:
        names = [entry.name for entry in entries]
    if any(name not in REBUILT for name in names):
        raise TargetNotEmpty("Android sharing target is not empty")
    for name in names:
        remove_tree(pinned, name)
    return parent


def project_folders(uid, gid, media_uid, namespace, media, sources, grants):
    os.setgroups([])
    os.umask(0o007)
    # Android's media process has a matching primary UID/GID. Its supplementary
    # media_rw group (1023) grants access to the setgid media parent, but
    # creations inside ordinary user directories use its primary GID.
    with ExitStack() as stack, media_ids(uid, gid, media_uid, media_uid) as userns:
        # open_tree must clone the source in its original mount namespace.
        # The detached trees are never attached on the host.
        trees = [stack.enter_context(prepared_folder(source, userns, grant["mode"] == "ro"))
                 for source, grant in zip(sources, grants, strict=True)]
        libc = ctypes.CDLL(None, use_errno=True)
        os.setns(namespace, os.CLONE_NEWNS)
        os.setegid(1023)
        os.seteuid(media_uid)
        targets = [guest_target(stack, media, grant, media_uid, source, grant["mode"] == "ro")
                   for grant, source in zip(grants, sources, strict=True)]
        os.seteuid(0)
        os.setegid(0)
        for tree, target in zip(trees, targets, strict=True):
            if target is not None:
                checked(libc.move_mount(tree, b"", target, b"", MOVE_MOUNT_F_EMPTY_PATH | MOVE_MOUNT_T_EMPTY_PATH))


TARGET_NOT_EMPTY_EXIT = 3


def unique_name(dir_fd, name):
    """name, else "stem (Android)ext", "stem (Android 2)ext", ... never an existing entry."""
    stem, dot, ext = name.rpartition(".") if not name.startswith(".") and "." in name else (name, "", "")
    for index in range(0, 1000):
        candidate = name if index == 0 else f"{stem} (Android{'' if index == 1 else ' ' + str(index)}){dot}{ext}"
        try:
            os.stat(candidate, dir_fd=dir_fd, follow_symlinks=False)
        except FileNotFoundError:
            return candidate
    raise FileExistsError(name)


def as_owner(uid, gid, action):
    os.setegid(gid)
    os.seteuid(uid)
    try:
        return action()
    finally:
        os.seteuid(0)
        os.setegid(0)


def remove_tree(parent, name):
    import stat
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if not stat.S_ISDIR(info.st_mode):
        os.unlink(name, dir_fd=parent)
        return
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
    try:
        for entry in os.listdir(fd):
            remove_tree(fd, entry)
    finally:
        os.close(fd)
    os.rmdir(name, dir_fd=parent)


def move_tree(source, target, uid, gid):
    """Move Android's files into a home folder, as the home's owner.

    Never overwrites: a name already in the home gets " (Android)". Only
    regular files and folders move; anything else stays and is counted.
    Each source file is removed only after its copy is complete and synced.
    """
    import stat
    moved = kept = 0
    for name in sorted(os.listdir(source)):
        info = os.stat(name, dir_fd=source, follow_symlinks=False)
        if name in REBUILT:
            remove_tree(source, name)
            continue
        if stat.S_ISDIR(info.st_mode):
            inner = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=source)
            try:
                def open_target():
                    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
                    try:
                        return os.open(name, flags, dir_fd=target)  # Merge into an existing folder.
                    except OSError as error:
                        # Missing, a file, or a symlink (ELOOP): make a new folder beside it.
                        if error.errno not in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP):
                            raise
                    fresh = unique_name(target, name)
                    os.mkdir(fresh, mode=0o755, dir_fd=target)  # shared-mode: this process set its umask to 0022
                    return os.open(fresh, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=target)
                destination = as_owner(uid, gid, open_target)
                try:
                    count, left = move_tree(inner, destination, uid, gid)
                finally:
                    os.close(destination)
            finally:
                os.close(inner)
            moved, kept = moved + count, kept + left
            if not left:
                os.rmdir(name, dir_fd=source)
        elif stat.S_ISREG(info.st_mode):
            reader = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=source)
            try:
                def copy():
                    fresh = unique_name(target, name)
                    # shared-mode: this process set its umask to 0022
                    writer = os.open(fresh, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                                     0o644, dir_fd=target)
                    try:
                        while os.sendfile(writer, reader, None, 1 << 24):
                            pass
                        os.utime(writer, ns=(info.st_atime_ns, info.st_mtime_ns))
                        os.fsync(writer)
                    finally:
                        os.close(writer)
                as_owner(uid, gid, copy)
            finally:
                os.close(reader)
            os.unlink(name, dir_fd=source)
            moved += 1
        else:
            kept += 1
    return moved, kept


def move_into_home(uid, gid, media_uid, namespace, media, sources, grants):
    """Helper (root, single-threaded): move each standard folder's contents."""
    os.setgroups([])
    os.umask(0o022)
    result = {"moved": 0, "kept": 0}
    for source, grant in zip(sources, grants, strict=True):
        if grant["mode"] != "rw":
            continue
        try:
            folder = os.open(STANDARD[grant["id"]], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=media)
        except FileNotFoundError:
            continue
        try:
            if mount_id(folder) != mount_id(media):
                continue  # Already covered by the home folder.
            home = os.open(".", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=source)
            try:
                if os.fstat(home).st_uid != uid:
                    raise PermissionError("Home folder owner changed")
                moved, kept = move_tree(folder, home, uid, gid)
                os.fsync(home)
            finally:
                os.close(home)
        finally:
            os.close(folder)
        result["moved"] += moved
        result["kept"] += kept
    return result


if __name__ == "__main__":
    request = json.load(sys.stdin)
    mode = sys.argv[1] if len(sys.argv) > 1 else "mount"
    try:
        if mode == "move":
            print(json.dumps(move_into_home(**request)))
        else:
            project_folders(**request)
    except TargetNotEmpty:
        sys.exit(TARGET_NOT_EMPTY_EXIT)
