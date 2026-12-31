"""Home folder limits on /var's btrfs: simple quotas only (disk-encryption-and-home-storage.md §5.7).

Root1 sets the limit of a home itself (`limit`); homed would ask for the person's password. When a
person changes their own account with a password, homed applies the diskSize of the record too, and turns
quotas on in *full* qgroup mode when they are off (homework-quota.c, v262). The kernel's quota enable is a
no-op when quotas are already on, so simple quotas (squota) first keep homed on squota. Full qgroups
across all of /var (Boxes, incus, podman) carry the known qgroup costs; squota does not. Root1 never
turns full qgroups on itself, and refuses a limit when they are on (HomeLimitsUnavailable).
"""

import logging
import os
import subprocess

import dbus

LOG = logging.getLogger("appmage-dbus-server.home-quota")

SYSFS_BTRFS = "/sys/fs/btrfs"
OFF, SIMPLE, FULL = "off", "squota", "qgroup"
UNKNOWN = "unknown"  # it could not be read: a limit may count
WAIT = 20  # seconds; both are quick, and Settings waits for the answer


def _run(args, timeout):
    return subprocess.run(args, text=True, capture_output=True, timeout=timeout, check=False)


def fsid(var="/var", *, run=_run):
    """The btrfs file system UUID under VAR (its /sys/fs/btrfs/<uuid> directory); None when VAR is another
    file system, UNKNOWN when nothing says what it is."""
    try:
        completed = run(["findmnt", "-n", "-o", "FSTYPE,UUID", "--target", var], 10)
    except (OSError, subprocess.SubprocessError) as error:
        LOG.warning("findmnt failed: %s", type(error).__name__)
        return UNKNOWN
    fields = (completed.stdout or "").split()
    if completed.returncode != 0 or not fields or (fields[0] == "btrfs" and len(fields) != 2):
        LOG.warning("findmnt doesn't say what %s is (exit %s)", var, completed.returncode)
        return UNKNOWN
    return fields[1] if fields[0] == "btrfs" else None


def mode(var="/var", *, run=_run, sysfs=SYSFS_BTRFS):
    """"off", "squota" or "qgroup" for VAR's btrfs; "off" also when VAR is not btrfs; "unknown" when it
    can't be read."""
    uuid = fsid(var, run=run)
    if not uuid:
        return OFF
    if uuid == UNKNOWN:
        return UNKNOWN
    qgroups = os.path.join(sysfs, uuid, "qgroups")
    try:
        with open(os.path.join(qgroups, "mode"), encoding="ascii") as handle:
            value = handle.read().strip()
    except FileNotFoundError:
        # No qgroups directory: quotas are off. A kernel without the mode file runs full qgroups.
        return FULL if os.path.isdir(qgroups) else OFF
    except OSError as error:
        LOG.warning("the quota mode of %s can't be read: %s", var, type(error).__name__)
        return UNKNOWN
    return SIMPLE if value == SIMPLE else FULL if value == FULL else OFF


def unavailable(message="Home folder limits can't be used on this computer."):
    return dbus.exceptions.DBusException(message, name="org.appmage.Root1.Error.HomeLimitsUnavailable")


def ensure_simple(var="/var", *, run=_run, sysfs=SYSFS_BTRFS):
    """Simple quotas on VAR (enabled now when quotas are off). Refused on full qgroups, a file
    system that is not btrfs, or when the mode can't be read."""
    current = mode(var, run=run, sysfs=sysfs)
    if current == SIMPLE:
        return SIMPLE
    if current == FULL:
        LOG.warning("home folder limit refused: full qgroups are on")
        raise unavailable()
    if current == UNKNOWN:
        raise unavailable()
    if not fsid(var, run=run):
        raise unavailable()
    try:
        completed = run(["btrfs", "quota", "enable", "--simple", var], WAIT)
    except (OSError, subprocess.SubprocessError) as error:
        LOG.error("btrfs quota enable failed: %s", type(error).__name__)
        raise unavailable() from None
    if completed.returncode != 0:
        LOG.error("btrfs quota enable --simple failed (exit %s)", completed.returncode)
        raise unavailable()
    if mode(var, run=run, sysfs=sysfs) != SIMPLE:
        raise unavailable()
    LOG.info("simple quotas enabled on %s", var)
    return SIMPLE


def limit(home, size, *, run=_run):
    """SIZE bytes at most in the subvolume HOME; None: no limit. It counts at once, signed in or not."""
    try:
        completed = run(["btrfs", "qgroup", "limit", "none" if size is None else str(size), str(home)], WAIT)
    except (OSError, subprocess.SubprocessError) as error:
        LOG.error("btrfs qgroup limit failed: %s", type(error).__name__)
        raise unavailable() from None
    if completed.returncode != 0:
        LOG.error("btrfs qgroup limit failed (exit %s)", completed.returncode)
        raise unavailable()
