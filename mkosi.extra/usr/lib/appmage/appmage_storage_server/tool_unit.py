"""Runs a storage tool (rclone, restic) over a person's files, outside the root worker.

A folder a person can write changes while a tool works in it, so a check made beforehand proves nothing.
What the tool can reach is therefore decided by the kernel, in a transient unit of its own:

* as the person: their own files, with their own storage account. The unit has their rights.
* as root, confined: files of someone else, of everybody, or of the system. The unit sees an empty system
  with the programs, the network settings and only the folders named here, and says why it is root.

Keys reach the unit as systemd credentials, readable by that unit alone, never as arguments."""
import os
import pathlib
import pwd
import stat
import sys

import appmage_user_dirs

# All a confined tool sees of this computer besides the folders it works in.
SYSTEM = ("/usr", "-/etc/resolv.conf", "-/etc/hosts", "-/etc/nsswitch.conf", "-/etc/host.conf", "-/etc/gai.conf",
          "-/etc/ssl", "-/etc/ca-certificates", "-/etc/passwd", "-/etc/group", "-/etc/localtime", "-/run/systemd/resolve",
          "-/run/NetworkManager", "/usr/bin:/bin", "/usr/lib:/lib", "/usr/lib:/lib64")
READ = "CAP_DAC_READ_SEARCH"
WRITE = "CAP_DAC_READ_SEARCH CAP_DAC_OVERRIDE CAP_FOWNER"


class Place:
    """What one run needs besides its arguments. credentials: {name: file only root reads}; folders and
    writable: the folders shown to a confined tool, each one below folders only root can change; hidden:
    a root-only folder whose child in `folders` a person's own tool still has to read; shared: what the tool
    writes is for every account of this computer to read, as in the shared folder."""

    def __init__(self, credentials=None, folders=(), writable=(), hidden=None, job=None, shared=False):
        self.credentials, self.folders, self.writable = dict(credentials or {}), tuple(folders), tuple(writable)
        self.hidden, self.job, self.shared = hidden, job, shared


def command(args, place, *, unit, as_uid, reason=None, environment=None):
    """The systemd-run command that runs args. Its exit status is the tool's."""
    as_uid = int(as_uid)
    result = ["systemd-run", "--wait", "--pipe", "--quiet", "--collect", "--expand-environment=no", f"--unit={unit}",
              "-p", "KillSignal=SIGINT", "-p", "TimeoutStopSec=30", "-p", f"UMask={'0022' if place.shared else '0077'}", "-p", "NoNewPrivileges=yes",
              "-p", "PrivateTmp=yes", "-p", "PrivateDevices=yes", "-p", "RestrictSUIDSGID=yes", "-p", "LockPersonality=yes"]
    if place.job and os.environ.get("INVOCATION_ID"):
        # The tool never outlives its job.
        result += ["-p", f"BindsTo=appmage-job@{place.job}.service", "-p", f"After=appmage-job@{place.job}.service"]
    if as_uid:
        # An account that can't be read ends the step here; it never runs as root instead.
        account = pwd.getpwuid(as_uid)
        result += [f"--uid={as_uid}", f"--gid={account.pw_gid}"]
        if place.hidden:
            result += ["-p", f"TemporaryFileSystem={place.hidden}:ro,mode=0755"]
            result += [part for folder in place.folders for part in ("-p", f"BindReadOnlyPaths={folder}")]
    else:
        if not reason:
            raise ValueError("running a storage tool as root needs a reason")
        print(f"appmage-storage: {args[0]} runs as root, confined: {reason}", file=sys.stderr, flush=True)
        result += ["-p", "TemporaryFileSystem=/:ro", "-p", "PrivatePIDs=yes", "-p", "ProcSubset=pid", "-p", "ProtectKernelTunables=yes",
                   "-p", "ProtectControlGroups=yes", "-p", "PrivateIPC=yes", "-E", "HOME=/tmp",
                   "-p", f"CapabilityBoundingSet={WRITE if place.writable else READ}"]
        result += [part for path in SYSTEM for part in ("-p", f"BindReadOnlyPaths={path}")]
        result += [part for path in place.folders for part in ("-p", f"BindReadOnlyPaths={path}")]
        result += [part for path in place.writable for part in ("-p", f"BindPaths={path}")]
    inside = {}
    for name, path in place.credentials.items():
        result += ["-p", f"LoadCredential={name}:{path}"]
        inside[str(path)] = f"/run/credentials/{unit}.service/{name}"
    for name, value in (environment or {}).items():
        if name.startswith(("RESTIC_", "AWS_")):
            result += ["-E", f"{name}={inside.get(value, value)}"]
    return [*result, "--", *(inside.get(str(arg), str(arg)) for arg in args)]


def hand_over(folder, account):
    """Give a person what root once made inside their own folder: files a sync downloaded, and its state.
    Works on open folders, never follows a link and never leaves this file system. A file with a second
    name is left alone. Returns how many changed hands."""
    changed = 0
    top = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        device = os.fstat(top).st_dev
        for _path, folders, files, handle in os.fwalk(".", topdown=False, dir_fd=top, follow_symlinks=False):
            for name in (*files, *folders):
                try:
                    found = os.stat(name, dir_fd=handle, follow_symlinks=False)
                    if found.st_uid or found.st_dev != device or not (stat.S_ISREG(found.st_mode) and found.st_nlink == 1
                                                                       or stat.S_ISDIR(found.st_mode)):
                        continue
                    os.chown(name, account.pw_uid, account.pw_gid, dir_fd=handle, follow_symlinks=False)
                    changed += 1
                except OSError:
                    continue  # gone meanwhile, or not changeable: the tool reports what it can't read
        if not os.fstat(top).st_uid:
            os.fchown(top, account.pw_uid, account.pw_gid)
            changed += 1
    finally:
        os.close(top)
    return changed


def base_folder(path):
    """The folder a confined tool is shown for `path`: the part of it that only root can change."""
    path = pathlib.PurePath(path)
    for root, depth in (("/home", 1), (appmage_user_dirs.VAR_USERS, 1), ("/var/lib/appmage/shared", 0),
                        ("/var/lib/appmage/etc", 0), ("/var/lib/appmage/state", 0), ("/var/lib/appmage/storage/restores", 2)):
        if path.is_relative_to(root):
            parts = path.relative_to(root).parts
            if len(parts) >= depth:
                return str(pathlib.PurePath(root, *parts[:depth]))
    raise ValueError("a storage tool has no place there")
